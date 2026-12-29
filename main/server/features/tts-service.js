import path from "path";
import crypto from "crypto";
import WebSocket from "ws";
import axios from "axios";
import {
  EDGE_WSS_URL,
  EDGE_SEC_MS_GEC_VERSION,
  EDGE_CHROMIUM_MAJOR,
  generateSecMsGecV2,
  generateMuid,
} from "./edge-tts-drm.js";

export const TTS_VOICES = [
  { id: "id-ID-GadisNeural", engine: "edge", label: "Edge Neural - Gadis (Indonesia, Wanita)", lang: "id-ID" },
  { id: "id-ID-ArdiNeural", engine: "edge", label: "Edge Neural - Ardi (Indonesia, Pria)", lang: "id-ID" },
  { id: "google-id", engine: "google", label: "Google TTS - Indonesia (Klasik Saweria/Live)", lang: "id" },
  { id: "ms-MY-YasminNeural", engine: "edge", label: "Edge Neural - Yasmin (Melayu, Wanita)", lang: "ms-MY" },
  { id: "ms-MY-OsmanNeural", engine: "edge", label: "Edge Neural - Osman (Melayu, Pria)", lang: "ms-MY" },
  { id: "en-US-AriaNeural", engine: "edge", label: "Edge Neural - Aria (English US, Female)", lang: "en-US" },
  { id: "en-US-GuyNeural", engine: "edge", label: "Edge Neural - Guy (English US, Male)", lang: "en-US" },
  { id: "ja-JP-NanamiNeural", engine: "edge", label: "Edge Neural - Nanami (Japanese, Female)", lang: "ja-JP" },
];

// Keep backwards-compatible export name
export const EDGE_TTS_VOICES = TTS_VOICES;

const DEFAULT_TTS_CONFIG = {
  enabled: false,
  engine: "edge", // "edge" (auto-fallback google -> webspeech) | "google" | "webspeech"
  voice: "id-ID-GadisNeural",
  rate: 0, // -50 to +100 (%)
  pitch: 0, // -50 to +50 (Hz)
  volume: 90, // 0 to 100
  outputTarget: "both", // "obs" | "electron" | "both"
  showSubtitle: true,
  readUsername: true,
  template: "{username} bilang, {message}",
  allowedRole: "all", // "all" | "follower" | "subscriber" | "gifter" | "moderator"
  requirePrefix: "",
  userCooldownSeconds: 5,
  maxLength: 150,
  maxQueueSize: 25,
  skipLinks: true,
  skipCommands: true,
  blacklistedWords: [],
  blacklistedUsers: [],
};

let edgeClockSkewSec = 0;

function escapeXml(text) {
  return String(text || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function formatSigned(value, suffix) {
  const n = Math.round(Number(value) || 0);
  return `${n >= 0 ? "+" : ""}${n}${suffix}`;
}

function synthesizeEdgeOnce(text, { voice = "id-ID-GadisNeural", rate = 0, pitch = 0, timeoutMs = 9000 } = {}) {
  const connectionId = crypto.randomBytes(16).toString("hex");
  const secMsGec = generateSecMsGecV2(edgeClockSkewSec);
  const wssUrl = `${EDGE_WSS_URL}&Sec-MS-GEC=${secMsGec}&Sec-MS-GEC-Version=${EDGE_SEC_MS_GEC_VERSION}&ConnectionId=${connectionId}`;

  return new Promise((resolve, reject) => {
    const chunks = [];
    let settled = false;
    const finish = (err, buffer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {}
      if (err) reject(err);
      else resolve(buffer);
    };

    const ws = new WebSocket(wssUrl, {
      headers: {
        Pragma: "no-cache",
        "Cache-Control": "no-cache",
        Origin: "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold",
        "User-Agent": `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${EDGE_CHROMIUM_MAJOR}.0.0.0 Safari/537.36 Edg/${EDGE_CHROMIUM_MAJOR}.0.0.0`,
        "Accept-Encoding": "gzip, deflate, br, zstd",
        "Accept-Language": "en-US,en;q=0.9",
        Cookie: `muid=${generateMuid()};`,
      },
    });

    const timer = setTimeout(() => {
      finish(new Error("Edge TTS synthesis timeout"));
    }, timeoutMs);

    ws.on("unexpected-response", (_req, res) => {
      const err = new Error(`Edge TTS HTTP ${res.statusCode}`);
      err.statusCode = res.statusCode;
      err.serverDate = res.headers?.date || "";
      finish(err);
    });

    ws.on("open", () => {
      const configMsg =
        `X-Timestamp:${new Date().toString()}\r\n` +
        `Content-Type:application/json; charset=utf-8\r\n` +
        `Path:speech.config\r\n\r\n` +
        `{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},"outputFormat":"audio-24khz-48kbitrate-mono-mp3"}}}}\r\n`;
      ws.send(configMsg);

      const requestId = crypto.randomBytes(16).toString("hex");
      const ssml =
        `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='en-US'>` +
        `<voice name='${escapeXml(voice)}'>` +
        `<prosody pitch='${formatSigned(pitch, "Hz")}' rate='${formatSigned(rate, "%")}' volume='+0%'>` +
        `${escapeXml(text)}` +
        `</prosody></voice></speak>`;

      const ssmlMsg =
        `X-RequestId:${requestId}\r\n` +
        `Content-Type:application/ssml+xml\r\n` +
        `X-Timestamp:${new Date().toString()}\r\n` +
        `Path:ssml\r\n\r\n${ssml}`;
      ws.send(ssmlMsg);
    });

    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
        const marker = Buffer.from("Path:audio\r\n");
        const idx = buf.indexOf(marker);
        if (idx !== -1) {
          const audioData = buf.subarray(idx + marker.length);
          if (audioData.length > 0) chunks.push(audioData);
        }
      } else {
        const msg = String(data || "");
        if (msg.includes("Path:turn.end")) {
          if (chunks.length === 0) finish(new Error("Edge TTS returned empty audio"));
          else finish(null, Buffer.concat(chunks));
        }
      }
    });

    ws.on("error", (err) => finish(err || new Error("Edge TTS WebSocket error")));

    ws.on("close", () => {
      if (!settled) {
        if (chunks.length > 0) finish(null, Buffer.concat(chunks));
        else finish(new Error("Edge TTS connection closed before audio completed"));
      }
    });
  });
}

async function synthesizeEdgeTts(text, options = {}) {
  try {
    return await synthesizeEdgeOnce(text, options);
  } catch (err) {
    // Auto-adjust clock skew on 403 and retry once
    if (err?.statusCode === 403 && err.serverDate) {
      const serverMs = Date.parse(err.serverDate);
      if (!Number.isNaN(serverMs)) {
        edgeClockSkewSec = Math.round((serverMs - Date.now()) / 1000);
        return await synthesizeEdgeOnce(text, options);
      }
    }
    throw err;
  }
}

async function synthesizeGoogleTts(text, lang = "id") {
  const cleanLang = String(lang || "id").split("-")[0] || "id";
  // Google Translate TTS accepts up to ~200 chars per chunk
  const chunks = [];
  const words = String(text || "").trim().split(/\s+/);
  let current = "";
  for (const w of words) {
    if ((current + " " + w).trim().length > 180) {
      if (current) chunks.push(current);
      current = w;
    } else {
      current = (current + " " + w).trim();
    }
  }
  if (current) chunks.push(current);

  const buffers = [];
  for (const part of chunks) {
    const url = `https://translate.google.com/translate_tts?ie=UTF-8&tl=${encodeURIComponent(cleanLang)}&client=tw-ob&q=${encodeURIComponent(part)}`;
    const res = await axios.get(url, {
      responseType: "arraybuffer",
      timeout: 8000,
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/143.0.0.0 Safari/537.36",
      },
    });
    const buf = Buffer.from(res.data);
    if (buf.length > 0) buffers.push(buf);
  }
  if (buffers.length === 0) throw new Error("Google TTS returned empty audio");
  return Buffer.concat(buffers);
}

/**
 * TTS Comment Reader Service (#5):
 * Supports Edge Neural TTS (v2 DRM), Google Translate TTS, and Web Speech API fallback.
 */
export class TtsService {
  constructor({ localConfig, sseHub }) {
    this.localConfig = localConfig;
    this.sseHub = sseHub;
    this.configPath = path.resolve(localConfig.rootPath, "tts-config.json");
    this.config = this.loadConfig();

    this.queue = [];
    this.currentItem = null;
    this.audioCache = new Map(); // id -> { buffer, createdAt }
    this.userCooldowns = new Map();
    this.knownGifters = new Set();
    this.processing = false;
    this.ackTimeoutTimer = null;

    this.sseHub.registerSnapshotProvider("tts", () => this.getPublicState());
  }

  loadConfig() {
    const saved = this.localConfig.readJSON(this.configPath, null);
    if (!saved || typeof saved !== "object") {
      this.localConfig.writeJSON(this.configPath, DEFAULT_TTS_CONFIG);
      return { ...DEFAULT_TTS_CONFIG };
    }
    return {
      ...DEFAULT_TTS_CONFIG,
      ...saved,
      blacklistedWords: Array.isArray(saved.blacklistedWords) ? saved.blacklistedWords : [],
      blacklistedUsers: Array.isArray(saved.blacklistedUsers) ? saved.blacklistedUsers : [],
    };
  }

  saveConfig(partial = {}) {
    const parseList = (val, fallback) => {
      if (Array.isArray(val)) return val.map((s) => String(s).trim().toLowerCase()).filter(Boolean);
      if (typeof val === "string") {
        return val
          .split(/[,\n]/)
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean);
      }
      return fallback;
    };

    const nextVoice = partial.voice ? String(partial.voice).trim() : this.config.voice;
    let nextEngine = ["edge", "google", "webspeech"].includes(partial.engine) ? partial.engine : this.config.engine;
    if (nextVoice === "google-id" && partial.engine === undefined) {
      nextEngine = "google";
    }

    const next = {
      ...this.config,
      enabled: partial.enabled !== undefined ? Boolean(partial.enabled) : this.config.enabled,
      engine: nextEngine,
      voice: nextVoice,
      rate: partial.rate !== undefined ? Math.max(-50, Math.min(100, Number(partial.rate) || 0)) : this.config.rate,
      pitch: partial.pitch !== undefined ? Math.max(-50, Math.min(50, Number(partial.pitch) || 0)) : this.config.pitch,
      volume: partial.volume !== undefined ? Math.max(0, Math.min(100, Number(partial.volume) || 0)) : this.config.volume,
      outputTarget: ["obs", "electron", "both"].includes(partial.outputTarget)
        ? partial.outputTarget
        : this.config.outputTarget,
      showSubtitle: partial.showSubtitle !== undefined ? Boolean(partial.showSubtitle) : this.config.showSubtitle,
      readUsername: partial.readUsername !== undefined ? Boolean(partial.readUsername) : this.config.readUsername,
      template: partial.template !== undefined ? String(partial.template || "{message}") : this.config.template,
      allowedRole: ["all", "follower", "subscriber", "gifter", "moderator"].includes(partial.allowedRole)
        ? partial.allowedRole
        : this.config.allowedRole,
      requirePrefix: partial.requirePrefix !== undefined ? String(partial.requirePrefix || "").trim() : this.config.requirePrefix,
      userCooldownSeconds:
        partial.userCooldownSeconds !== undefined
          ? Math.max(0, Math.min(300, Number(partial.userCooldownSeconds) || 0))
          : this.config.userCooldownSeconds,
      maxLength:
        partial.maxLength !== undefined
          ? Math.max(20, Math.min(500, Number(partial.maxLength) || 150))
          : this.config.maxLength,
      maxQueueSize:
        partial.maxQueueSize !== undefined
          ? Math.max(1, Math.min(100, Number(partial.maxQueueSize) || 25))
          : this.config.maxQueueSize,
      skipLinks: partial.skipLinks !== undefined ? Boolean(partial.skipLinks) : this.config.skipLinks,
      skipCommands: partial.skipCommands !== undefined ? Boolean(partial.skipCommands) : this.config.skipCommands,
      blacklistedWords: parseList(partial.blacklistedWords, this.config.blacklistedWords),
      blacklistedUsers: parseList(partial.blacklistedUsers, this.config.blacklistedUsers),
    };

    this.config = next;
    this.localConfig.writeJSON(this.configPath, next);
    this.sseHub.broadcast("tts", "config", this.getPublicState());
    return next;
  }

  markGifter(username) {
    const norm = String(username || "").trim().toLowerCase().replace(/^@+/, "");
    if (norm) this.knownGifters.add(norm);
  }

  getPublicState() {
    return {
      config: this.config,
      voices: TTS_VOICES,
      currentItem: this.currentItem,
      queueLength: this.queue.length,
      queuePreview: this.queue.slice(0, 10).map((item) => ({
        id: item.id,
        username: item.username,
        text: item.displayText,
        source: item.source,
      })),
    };
  }

  checkRoleAllowed(chatMeta) {
    const role = this.config.allowedRole;
    if (role === "all") return true;
    const isMod = Boolean(chatMeta.isModerator);
    const isSub = Boolean(chatMeta.isSubscriber);
    const isFollower = Boolean(chatMeta.isFollower);
    const normUser = String(chatMeta.uniqueId || "").trim().toLowerCase().replace(/^@+/, "");
    const isGifter = Boolean(chatMeta.isGifter) || this.knownGifters.has(normUser);

    if (isMod) return true;
    if (role === "moderator") return isMod;
    if (role === "subscriber") return isSub;
    if (role === "gifter") return isGifter || isSub;
    if (role === "follower") return isFollower || isSub || isGifter;
    return true;
  }

  handleTikTokComment(chatMeta) {
    if (!this.config.enabled) return { accepted: false, reason: "disabled" };

    const rawText = String(chatMeta.comment || "").trim();
    if (!rawText) return { accepted: false, reason: "empty" };

    const uniqueId = String(chatMeta.uniqueId || chatMeta.nickname || "viewer").trim();
    const normUser = uniqueId.toLowerCase().replace(/^@+/, "");
    if (this.config.blacklistedUsers.includes(normUser)) {
      return { accepted: false, reason: "blacklisted_user" };
    }

    if (!this.checkRoleAllowed(chatMeta)) {
      return { accepted: false, reason: "role_not_allowed" };
    }

    let message = rawText;
    const prefix = String(this.config.requirePrefix || "").trim();
    if (prefix) {
      if (!message.toLowerCase().startsWith(prefix.toLowerCase())) {
        return { accepted: false, reason: "missing_prefix" };
      }
      message = message.slice(prefix.length).trim();
    } else if (this.config.skipCommands && message.startsWith("!")) {
      return { accepted: false, reason: "command_skipped" };
    }

    if (this.config.skipLinks && /https?:\/\/|www\./i.test(message)) {
      return { accepted: false, reason: "link_skipped" };
    }

    const lowerMsg = message.toLowerCase();
    for (const badWord of this.config.blacklistedWords) {
      if (badWord && lowerMsg.includes(badWord)) {
        return { accepted: false, reason: "blacklisted_word" };
      }
    }

    if (!message) return { accepted: false, reason: "empty_after_filter" };

    const now = Date.now();
    const cooldownMs = (Number(this.config.userCooldownSeconds) || 0) * 1000;
    const lastSpoke = this.userCooldowns.get(normUser) || 0;
    if (cooldownMs > 0 && now - lastSpoke < cooldownMs) {
      return { accepted: false, reason: "cooldown" };
    }
    this.userCooldowns.set(normUser, now);

    const trimmedMsg = message.slice(0, this.config.maxLength);
    const displayName = String(chatMeta.nickname || uniqueId || "Penonton").trim();
    const spokenText = this.config.readUsername
      ? String(this.config.template || "{username} bilang, {message}")
          .replace(/\{username\}/gi, displayName)
          .replace(/\{message\}/gi, trimmedMsg)
      : trimmedMsg;

    return this.enqueue({
      username: displayName,
      displayText: trimmedMsg,
      spokenText,
      source: "chat",
    });
  }

  enqueue({ username = "System", displayText = "", spokenText = "", source = "manual", voice = null, force = false } = {}) {
    const textToSpeak = String(spokenText || displayText || "").trim();
    if (!textToSpeak) return { accepted: false, reason: "empty" };

    if (!force && this.queue.length >= this.config.maxQueueSize) {
      return { accepted: false, reason: "queue_full" };
    }

    const item = {
      id: `tts_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`,
      username: String(username || "System"),
      displayText: String(displayText || textToSpeak),
      spokenText: textToSpeak.slice(0, 400),
      voice: voice || this.config.voice,
      source,
      createdAt: Date.now(),
    };

    this.queue.push(item);
    this.sseHub.broadcast("tts", "queue", this.getPublicState());
    this.processNext();
    return { accepted: true, item };
  }

  pruneAudioCache() {
    if (this.audioCache.size <= 30) return;
    const entries = Array.from(this.audioCache.entries()).sort((a, b) => a[1].createdAt - b[1].createdAt);
    while (entries.length > 30) {
      const [oldId] = entries.shift();
      this.audioCache.delete(oldId);
    }
  }

  async synthesizeToCache(id, text, { engine, voice, rate, pitch } = {}) {
    const selectedVoice = voice || this.config.voice || "id-ID-GadisNeural";
    const voiceMeta = TTS_VOICES.find((v) => v.id === selectedVoice);
    const effectiveEngine =
      engine || (selectedVoice === "google-id" ? "google" : voiceMeta?.engine || this.config.engine || "edge");
    const lang = voiceMeta?.lang || "id-ID";

    if (effectiveEngine === "edge") {
      try {
        const mp3Buffer = await synthesizeEdgeTts(text, {
          voice: selectedVoice === "google-id" ? "id-ID-GadisNeural" : selectedVoice,
          rate: rate ?? this.config.rate,
          pitch: pitch ?? this.config.pitch,
        });
        this.audioCache.set(id, { buffer: mp3Buffer, createdAt: Date.now() });
        this.pruneAudioCache();
        return { audioUrl: `/config/tts/audio/${encodeURIComponent(id)}`, fallback: "none", usedEngine: "edge", lang };
      } catch (err) {
        console.warn(`[TTS] Edge TTS failed (${err?.message || err}), falling back to Google TTS`);
        try {
          const gBuf = await synthesizeGoogleTts(text, lang);
          this.audioCache.set(id, { buffer: gBuf, createdAt: Date.now() });
          this.pruneAudioCache();
          return { audioUrl: `/config/tts/audio/${encodeURIComponent(id)}`, fallback: "none", usedEngine: "google", lang };
        } catch (gErr) {
          console.warn(`[TTS] Google TTS fallback failed (${gErr?.message || gErr}), falling back to Web Speech API`);
          return { audioUrl: "", fallback: "webspeech", usedEngine: "webspeech", lang };
        }
      }
    }

    if (effectiveEngine === "google") {
      try {
        const gBuf = await synthesizeGoogleTts(text, lang);
        this.audioCache.set(id, { buffer: gBuf, createdAt: Date.now() });
        this.pruneAudioCache();
        return { audioUrl: `/config/tts/audio/${encodeURIComponent(id)}`, fallback: "none", usedEngine: "google", lang };
      } catch (gErr) {
        console.warn(`[TTS] Google TTS failed (${gErr?.message || gErr}), falling back to Web Speech API`);
        return { audioUrl: "", fallback: "webspeech", usedEngine: "webspeech", lang };
      }
    }

    return { audioUrl: "", fallback: "webspeech", usedEngine: "webspeech", lang };
  }

  async processNext() {
    if (this.processing || this.currentItem) return;
    if (this.queue.length === 0) return;

    this.processing = true;
    const item = this.queue.shift();

    try {
      const synth = await this.synthesizeToCache(item.id, item.spokenText, {
        voice: item.voice || this.config.voice,
      });

      const payload = {
        id: item.id,
        username: item.username,
        displayText: item.displayText,
        spokenText: item.spokenText,
        source: item.source,
        audioUrl: synth.audioUrl,
        fallback: synth.fallback,
        usedEngine: synth.usedEngine,
        lang: synth.lang,
        rate: this.config.rate,
        pitch: this.config.pitch,
        volume: Math.max(0, Math.min(1, (this.config.volume || 90) / 100)),
        outputTarget: this.config.outputTarget,
        showSubtitle: this.config.showSubtitle,
        timestamp: Date.now(),
      };

      this.currentItem = payload;
      this.sseHub.broadcast("tts", "speak", payload);
      this.sseHub.broadcast("tts", "queue", this.getPublicState());

      const estimatedMs = Math.min(30000, Math.max(4500, item.spokenText.length * 95 + 2500));
      clearTimeout(this.ackTimeoutTimer);
      this.ackTimeoutTimer = setTimeout(() => {
        if (this.currentItem && this.currentItem.id === item.id) {
          this.currentItem = null;
          this.sseHub.broadcast("tts", "idle", { timestamp: Date.now() });
          this.processNext();
        }
      }, estimatedMs);
    } finally {
      this.processing = false;
    }
  }

  ackFinished(id) {
    if (!this.currentItem) return;
    if (id && this.currentItem.id !== id) return;
    clearTimeout(this.ackTimeoutTimer);
    this.currentItem = null;
    this.sseHub.broadcast("tts", "idle", { timestamp: Date.now() });
    this.sseHub.broadcast("tts", "queue", this.getPublicState());
    this.processNext();
  }

  skipCurrent() {
    clearTimeout(this.ackTimeoutTimer);
    this.currentItem = null;
    this.sseHub.broadcast("tts", "skip", { timestamp: Date.now() });
    this.sseHub.broadcast("tts", "queue", this.getPublicState());
    this.processNext();
  }

  clearQueue() {
    this.queue = [];
    this.skipCurrent();
  }

  registerRoutes(router) {
    router.get("/tts/state", (_req, res) => {
      return res.json({ status: "success", ...this.getPublicState() });
    });

    router.post("/tts/config", (req, res) => {
      const config = this.saveConfig(req.body || {});
      return res.json({ status: "success", config, ...this.getPublicState() });
    });

    router.post("/tts/preview", async (req, res) => {
      try {
        const text = String(
          req.body?.text || "Halo semuanya! Terima kasih sudah nonton live SA-CHAOS hari ini, jangan lupa tap tap layar ya!"
        )
          .trim()
          .slice(0, 300);
        const voice = String(req.body?.voice || this.config.voice || "id-ID-GadisNeural").trim();
        const engine = req.body?.engine || undefined;
        const rate = req.body?.rate !== undefined ? Number(req.body.rate) : this.config.rate;
        const pitch = req.body?.pitch !== undefined ? Number(req.body.pitch) : this.config.pitch;
        const previewId = `preview_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;

        const synth = await this.synthesizeToCache(previewId, text, { engine, voice, rate, pitch });
        return res.json({
          status: "success",
          id: previewId,
          voice,
          ...synth,
        });
      } catch (err) {
        return res.status(500).json({ status: "error", message: err?.message || "Preview gagal" });
      }
    });

    router.post("/tts/test", (req, res) => {
      const text = String(req.body?.text || "Halo! Ini adalah tes suara pembaca komentar SA-CHAOS.").trim();
      const username = String(req.body?.username || "Tester").trim();
      const resEnq = this.enqueue({
        username,
        displayText: text,
        spokenText: this.config.readUsername
          ? String(this.config.template || "{username} bilang, {message}")
              .replace(/\{username\}/gi, username)
              .replace(/\{message\}/gi, text)
          : text,
        source: "test",
        force: true,
      });
      return res.json({ status: "success", ...resEnq });
    });

    router.post("/tts/ack", (req, res) => {
      this.ackFinished(req.body?.id);
      return res.json({ status: "success" });
    });

    router.post("/tts/skip", (_req, res) => {
      this.skipCurrent();
      return res.json({ status: "success" });
    });

    router.post("/tts/clear", (_req, res) => {
      this.clearQueue();
      return res.json({ status: "success" });
    });

    router.get("/tts/audio/:id", (req, res) => {
      const entry = this.audioCache.get(req.params.id);
      if (!entry) return res.status(404).send("Not Found");
      res.setHeader("Content-Type", "audio/mpeg");
      res.setHeader("Cache-Control", "no-store");
      return res.send(entry.buffer);
    });
  }

  destroy() {
    clearTimeout(this.ackTimeoutTimer);
  }
}
