import http from "http";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import express from "express";
import cors from "cors";
import { WebSocketServer } from "ws";
import {
  SUPPORTED_PLATFORMS,
  normalizeDonationPayload,
  verifyWebhookSecret,
} from "./normalizers.js";
import {
  setMobileRules,
  matchDonationRule,
  startMobileTikTokSession,
  stopMobileTikTokSession,
  getMobileSessionStatus,
} from "./mobile-tiktok-session.js";

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || "0.0.0.0";
const GLOBAL_RELAY_SECRET = String(process.env.RELAY_SERVER_SECRET || "").trim();
const DEDUPE_TTL_MS = Number(process.env.DEDUPE_TTL_MS || 10 * 60 * 1000);
const OFFLINE_QUEUE_TTL_MS = Number(process.env.OFFLINE_QUEUE_TTL_MS || 60 * 1000);
const OFFLINE_QUEUE_MAX = Number(process.env.OFFLINE_QUEUE_MAX || 20);
const HEARTBEAT_INTERVAL_MS = Number(process.env.HEARTBEAT_INTERVAL_MS || 30 * 1000);

// Map<userKey, Set<WebSocket>>
const clientsByKey = new Map();
// Map<userKey, string> — optional per-user webhook secret registered by Electron client
const userWebhookSecrets = new Map();
// Map<userKey, object> — optional per-user IndoFinity reforward config
const REFORWARD_STORE_PATH = process.env.REFORWARD_STORE_PATH || path.join(process.cwd(), "reforward-store.json");
const userReforwardConfigs = new Map();

function loadReforwardStore() {
  try {
    if (fs.existsSync(REFORWARD_STORE_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(REFORWARD_STORE_PATH, "utf8"));
      if (parsed && typeof parsed === "object") {
        for (const [k, v] of Object.entries(parsed)) {
          if (k && v && typeof v === "object") {
            userReforwardConfigs.set(k, v);
          }
        }
      }
    }
  } catch (err) {
    console.warn("[Relay] Failed to load reforward store:", err.message);
  }
}

function saveReforwardStore() {
  try {
    const obj = Object.fromEntries(userReforwardConfigs.entries());
    fs.writeFileSync(REFORWARD_STORE_PATH, JSON.stringify(obj, null, 2), "utf8");
  } catch (err) {
    console.warn("[Relay] Failed to persist reforward store:", err.message);
  }
}

loadReforwardStore();

function sanitizeReforwardConfig(raw) {
  if (!raw || typeof raw !== "object") {
    return { enabled: false };
  }
  const platforms = ["saweria", "sociabuzz", "trakteer", "bagibagi", "tako"];
  const clean = { enabled: Boolean(raw.enabled) };
  for (const p of platforms) {
    const entry = raw[p] && typeof raw[p] === "object" ? raw[p] : {};
    const urlStr = String(entry.url || "").trim();
    let safeUrl = "";
    if (/^https?:\/\//i.test(urlStr)) {
      try {
        const parsed = new URL(urlStr);
        // Prevent self-forwarding loop back into relay.sa-chaos.id
        if (!/relay\.sa-chaos\.id/i.test(parsed.hostname)) {
          safeUrl = parsed.toString();
        }
      } catch {
        safeUrl = "";
      }
    }
    clean[p] = {
      url: safeUrl,
      secret: String(entry.secret || "").trim(),
    };
  }
  return clean;
}

async function reforwardToIndofinity(platform, userKey, req) {
  const cfg = userReforwardConfigs.get(userKey);
  if (!cfg || !cfg.enabled) {
    console.log(
      `[Relay -> IndoFinity] SKIP ${platform.toUpperCase()} for ${userKey.slice(0, 6)}... (reforward disabled)`
    );
    return;
  }

  const target = cfg[platform];
  if (!target || !target.url) {
    console.log(
      `[Relay -> IndoFinity] SKIP ${platform.toUpperCase()} for ${userKey.slice(0, 6)}... (URL ${platform} kosong/belum diisi)`
    );
    return;
  }

  const rawBody =
    typeof req.rawBody === "string" && req.rawBody.length > 0
      ? req.rawBody
      : JSON.stringify(req.body || {});

  const outHeaders = {
    "Content-Type": req.headers["content-type"] || "application/json",
    "User-Agent": req.headers["user-agent"] || "SA-CHAOS-Donation-Relay/1.0",
  };

  // Preserve ALL incoming custom/auth headers from the donation platform (skip hop-by-hop/Cloudflare headers)
  const skipHeaders = new Set([
    "host",
    "connection",
    "content-length",
    "accept-encoding",
    "transfer-encoding",
    "x-forwarded-for",
    "x-forwarded-proto",
    "x-forwarded-host",
    "x-real-ip",
    "cdn-loop",
    "true-client-ip",
  ]);
  const incomingTokenHeaders = [];
  for (const [hKey, hVal] of Object.entries(req.headers || {})) {
    const lk = hKey.toLowerCase();
    if (skipHeaders.has(lk) || lk.startsWith("cf-")) continue;
    if (
      lk.includes("token") ||
      lk.includes("sig") ||
      lk.includes("secret") ||
      lk.includes("auth") ||
      lk.startsWith("x-")
    ) {
      outHeaders[hKey] = hVal;
      incomingTokenHeaders.push(lk);
    }
  }

  // Apply configured secret-key / streamKey per platform (never overwrite valid incoming Saweria signature!)
  const secret = String(target.secret || "").trim();
  if (secret) {
    if (platform === "saweria") {
      if (!req.headers["saweria-callback-signature"]) {
        const sig = crypto
          .createHmac("sha256", secret)
          .update(rawBody, "utf8")
          .digest("hex");
        outHeaders["Saweria-Callback-Signature"] = sig;
      }
    } else if (platform === "sociabuzz") {
      outHeaders["sb-webhook-token"] = secret;
      outHeaders["x-sociabuzz-webhook-token"] = secret;
      outHeaders["x-sociabuzz-token"] = secret;
      outHeaders["x-webhook-token"] = secret;
      outHeaders["x-callback-token"] = secret;
    } else if (platform === "trakteer") {
      outHeaders["X-Webhook-Token"] = secret;
    } else if (platform === "bagibagi") {
      outHeaders["X-Webhook-Token"] = secret;
      outHeaders["x-bagibagi-token"] = secret;
    } else if (platform === "tako") {
      outHeaders["X-Webhook-Token"] = secret;
      outHeaders["x-tako-token"] = secret;
    }
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const resp = await fetch(target.url, {
      method: "POST",
      headers: outHeaders,
      body: rawBody,
      signal: controller.signal,
    });
    clearTimeout(timer);
    const respText = (await resp.text()).replace(/\s+/g, " ").slice(0, 240);
    console.log(
      `[Relay -> IndoFinity] ${platform.toUpperCase()} for ${userKey.slice(0, 6)}... (inHdrs=${incomingTokenHeaders.join(",")}, hasSecret=${Boolean(secret)}) -> HTTP ${resp.status} | body=${respText}`
    );
  } catch (err) {
    console.warn(
      `[Relay -> IndoFinity] Failed ${platform.toUpperCase()} for ${userKey.slice(0, 6)}...: ${err.message}`
    );
  }
}
// Map<dedupeKey, expiresAtMs>
const processedDonations = new Map();
// Map<userKey, Array<{ payload, expiresAt }>>
const offlineQueues = new Map();

function sanitizeUserKey(rawKey) {
  const cleaned = String(rawKey || "").trim();
  if (!/^[a-zA-Z0-9_-]{8,128}$/.test(cleaned)) {
    return null;
  }
  return cleaned;
}

function isDuplicateDonation(dedupeKey) {
  const now = Date.now();
  const existing = processedDonations.get(dedupeKey);
  if (existing && existing > now) {
    return true;
  }
  processedDonations.set(dedupeKey, now + DEDUPE_TTL_MS);
  return false;
}

function enqueueOfflineDonation(userKey, payload) {
  const now = Date.now();
  const list = (offlineQueues.get(userKey) || []).filter((item) => item.expiresAt > now);
  list.push({ payload, expiresAt: now + OFFLINE_QUEUE_TTL_MS });
  if (list.length > OFFLINE_QUEUE_MAX) {
    list.splice(0, list.length - OFFLINE_QUEUE_MAX);
  }
  offlineQueues.set(userKey, list);
}

function flushOfflineQueue(userKey, ws) {
  const now = Date.now();
  const list = (offlineQueues.get(userKey) || []).filter((item) => item.expiresAt > now);
  if (list.length === 0) {
    offlineQueues.delete(userKey);
    return 0;
  }
  let sent = 0;
  for (const item of list) {
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify({ type: "donation", data: item.payload, queued: true }));
      sent++;
    }
  }
  offlineQueues.delete(userKey);
  return sent;
}

function dispatchToUser(userKey, donationPayload) {
  const sockets = clientsByKey.get(userKey);
  const message = JSON.stringify({
    type: "donation",
    data: donationPayload,
    receivedAt: new Date().toISOString(),
  });

  let deliveredCount = 0;
  if (sockets && sockets.size > 0) {
    for (const ws of sockets) {
      if (ws.readyState === ws.OPEN) {
        ws.send(message);
        deliveredCount++;
      }
    }
  }

  if (deliveredCount === 0) {
    enqueueOfflineDonation(userKey, donationPayload);
  }

  return deliveredCount;
}

// Periodic cleanup of expired dedupe & offline queue entries
setInterval(() => {
  const now = Date.now();
  for (const [key, expiresAt] of processedDonations.entries()) {
    if (expiresAt <= now) processedDonations.delete(key);
  }
  for (const [userKey, items] of offlineQueues.entries()) {
    const valid = items.filter((item) => item.expiresAt > now);
    if (valid.length === 0) offlineQueues.delete(userKey);
    else offlineQueues.set(userKey, valid);
  }
}, 60 * 1000).unref();

const app = express();
app.disable("x-powered-by");
app.use(cors());

// Capture rawBody so HMAC signatures (e.g. Saweria-Callback-Signature) can be verified accurately
app.use(
  express.json({
    limit: "512kb",
    verify: (req, _res, buf) => {
      req.rawBody = buf.toString("utf8");
    },
  })
);
app.use(express.urlencoded({ extended: true, limit: "512kb" }));

app.get("/health", (_req, res) => {
  let totalSockets = 0;
  for (const set of clientsByKey.values()) totalSockets += set.size;
  res.json({
    ok: true,
    service: "sa-chaos-donation-relay",
    connectedUsers: clientsByKey.size,
    connectedSockets: totalSockets,
    supportedPlatforms: SUPPORTED_PLATFORMS,
    uptimeSeconds: Math.round(process.uptime()),
  });
});

// Test endpoint: POST /webhook/test/:userKey
app.post("/webhook/test/:userKey", (req, res) => {
  const userKey = sanitizeUserKey(req.params.userKey);
  if (!userKey) {
    return res.status(400).json({ ok: false, error: "Invalid userKey" });
  }

  const expectedSecret = userWebhookSecrets.get(userKey) || "";
  const verification = verifyWebhookSecret(expectedSecret, req, req.rawBody || "");
  if (!verification.valid) {
    return res.status(401).json({ ok: false, error: "Invalid webhook secret" });
  }

  const body = req.body && Object.keys(req.body).length > 0
    ? req.body
    : { donator_name: "Test Donatur", amount: 5000, message: "Test callback relay" };

  const normalized = normalizeDonationPayload("test", body);
  if (!normalized || normalized.amount <= 0) {
    return res.status(400).json({ ok: false, error: "Amount must be > 0" });
  }

  const delivered = dispatchToUser(userKey, normalized);
  return res.status(200).json({
    ok: true,
    delivered,
    queued: delivered === 0,
    data: normalized,
  });
});

// Main webhook endpoint: POST /webhook/:platform/:userKey
app.post("/webhook/:platform/:userKey", (req, res) => {
  const platform = String(req.params.platform || "").trim().toLowerCase();
  const userKey = sanitizeUserKey(req.params.userKey);

  if (!SUPPORTED_PLATFORMS.includes(platform)) {
    return res.status(400).json({
      ok: false,
      error: `Unsupported platform '${platform}'. Supported: ${SUPPORTED_PLATFORMS.join(", ")}`,
    });
  }

  if (!userKey) {
    return res.status(400).json({ ok: false, error: "Invalid userKey" });
  }

  const expectedSecret = userWebhookSecrets.get(userKey) || "";
  const verification = verifyWebhookSecret(expectedSecret, req, req.rawBody || "");
  if (!verification.valid) {
    console.warn(`[Relay] Rejected ${platform} webhook for ${userKey.slice(0, 6)}...: ${verification.reason}`);
    return res.status(401).json({ ok: false, error: "Unauthorized webhook signature/token" });
  }

  const normalized = normalizeDonationPayload(platform, req.body);
  if (!normalized || normalized.amount <= 0) {
    return res.status(400).json({ ok: false, error: "Invalid donation payload or amount <= 0" });
  }

  const dedupeKey = `${userKey}:${platform}:${normalized.id}`;
  const isTestPayload =
    /^test[-_]/i.test(String(normalized.id || "")) ||
    String(normalized.id || "") === "00000000-0000-0000-0000-000000000000" ||
    /this is a fake message|ini hanya test notifikasi|stream test/i.test(
      `${normalized.message || ""} ${normalized.donator_name || ""}`
    );
  if (!isTestPayload && isDuplicateDonation(dedupeKey)) {
    return res.status(200).json({ ok: true, duplicate: true });
  }

  // Reply 200 OK immediately so Saweria/Trakteer/SociaBuzz never time out or retry
  const delivered = dispatchToUser(userKey, normalized);
  const donationRule = matchDonationRule(userKey, normalized.amount);
  if (donationRule) {
    dispatchToUser(userKey, {
      type: "effect",
      id: donationRule.effectId,
      ...(donationRule.model ? { model: donationRule.model } : {}),
      source: `donation_${platform}`,
      user: normalized.donator_name || "Viewer",
      label: `${platform.toUpperCase()} Rp${normalized.amount}`,
      ts: Date.now(),
    });
  }
  const extraStr = normalized.etc ? ` | etc=${JSON.stringify(normalized.etc)}` : "";
  const mediaStr = normalized.media ? ` | media=${JSON.stringify(normalized.media)}` : "";
  console.log(
    `[Relay] ${platform.toUpperCase()} Rp${normalized.amount} from "${normalized.donator_name}" | id=${normalized.id} | type=${normalized.raw_type} | msg="${normalized.message}"${extraStr}${mediaStr} -> user ${userKey.slice(0, 6)}... (delivered=${delivered})`
  );

  res.status(200).json({
    ok: true,
    delivered,
    queued: delivered === 0,
  });

  // Async reforward to IndoFinity if configured for this user & platform
  reforwardToIndofinity(platform, userKey, req).catch(() => {});
  return;
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: "/ws" });

wss.on("connection", (ws, req) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const userKey = sanitizeUserKey(url.searchParams.get("key"));
  const clientRelaySecret = url.searchParams.get("serverSecret") || "";
  const webhookSecret = String(url.searchParams.get("webhookSecret") || "").trim();

  if (!userKey) {
    ws.close(4001, "Invalid or missing key");
    return;
  }

  if (GLOBAL_RELAY_SECRET && clientRelaySecret !== GLOBAL_RELAY_SECRET) {
    ws.close(4003, "Invalid relay server secret");
    return;
  }

  ws.isAlive = true;
  ws.userKey = userKey;

  if (!clientsByKey.has(userKey)) {
    clientsByKey.set(userKey, new Set());
  }
  clientsByKey.get(userKey).add(ws);

  if (webhookSecret) {
    userWebhookSecrets.set(userKey, webhookSecret);
  } else {
    userWebhookSecrets.delete(userKey);
  }

  ws.on("pong", () => {
    ws.isAlive = true;
  });

  ws.on("message", (raw) => {
    try {
      const msg = JSON.parse(raw.toString("utf8"));
      if (msg?.type === "ping") {
        ws.send(JSON.stringify({ type: "pong", ts: Date.now() }));
      } else if (msg?.type === "setWebhookSecret") {
        const nextSecret = String(msg.webhookSecret || "").trim();
        if (nextSecret) userWebhookSecrets.set(userKey, nextSecret);
        else userWebhookSecrets.delete(userKey);
      } else if (msg?.type === "setReforwardConfig") {
        const sanitized = sanitizeReforwardConfig(msg.reforward);
        userReforwardConfigs.set(userKey, sanitized);
        saveReforwardStore();
        const activeTargets = ["saweria", "sociabuzz", "trakteer", "bagibagi", "tako"].filter(
          (p) => Boolean(sanitized[p]?.url)
        );
        console.log(
          `[Relay] Updated IndoFinity reforward config for ${userKey.slice(0, 6)}... (enabled=${sanitized.enabled}, targets=[${activeTargets.join(",")}])`
        );
      } else if (msg?.type === "setRules") {
        const stats = setMobileRules(userKey, msg);
        ws.send(JSON.stringify({ type: "rulesUpdated", ...stats, ts: Date.now() }));
      } else if (msg?.type === "startTikTok") {
        startMobileTikTokSession(userKey, msg, (payload) => dispatchToUser(userKey, payload)).catch(() => {});
      } else if (msg?.type === "stopTikTok") {
        stopMobileTikTokSession(userKey, (payload) => dispatchToUser(userKey, payload), true).catch(() => {});
      } else if (msg?.type === "getTikTokStatus") {
        ws.send(JSON.stringify({ type: "tiktokStatus", ...getMobileSessionStatus(userKey), ts: Date.now() }));
      }
    } catch {
      // Ignore malformed client frames
    }
  });

  ws.on("close", () => {
    const set = clientsByKey.get(userKey);
    if (set) {
      set.delete(ws);
      if (set.size === 0) {
        clientsByKey.delete(userKey);
      }
    }
  });

  ws.send(
    JSON.stringify({
      type: "connected",
      userKey,
      supportedPlatforms: SUPPORTED_PLATFORMS,
      ts: Date.now(),
    })
  );

  // Flush any donations received while client was briefly reconnecting
  flushOfflineQueue(userKey, ws);
});

const heartbeatTimer = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, HEARTBEAT_INTERVAL_MS);

wss.on("close", () => clearInterval(heartbeatTimer));

server.listen(PORT, HOST, () => {
  console.log(`[SA-CHAOS Donation Relay] Listening on http://${HOST}:${PORT}`);
  console.log(`[SA-CHAOS Donation Relay] WebSocket endpoint: ws://${HOST}:${PORT}/ws?key=<USER_KEY>`);
  console.log(`[SA-CHAOS Donation Relay] Webhook endpoint:   POST http://${HOST}:${PORT}/webhook/<platform>/<USER_KEY>`);
});
