import fs from "fs";
import path from "path";
import { APP_DATA_ROOT, readJson, writeJson } from "./shared.js";
import {
  verifyConnectTicket,
  getConnectTicketPublicKey,
  normalizeTikTokTarget,
} from "./connect-ticket-verifier.js";
import { TikTokAuthSessionManager } from "./tiktok-auth-session.js";

let electron = null;
try {
  electron = await import("electron");
} catch {}
const session = electron?.session || electron?.default?.session || null;

export const OBS_STREAM_ADDON_KEY = "SA-CHAOS-OBS-KEY";
// Dedicated isolated partition for the streamer's MAIN LIVE-capable TikTok account.
// Intentionally separate from the Reader/Connector partition (`persist:sa-chaos-tiktok-beta`),
// which streamers often sign in with a secondary/burner account to read chat & gifts.
export const TIKTOK_OBS_PARTITION = "persist:sa-chaos-tiktok-obs-live";
const TIKTOK_PARTITION = TIKTOK_OBS_PARTITION;
const TIKTOK_HOME_URL = "https://www.tiktok.com/";
const ROOM_CREATE_URL =
  "https://webcast.tiktok.com/webcast/room/create/?aid=8311&device_platform=web_pc&app_language=en-US&webcast_language=en-US&version_code=180800";
const ROOM_FINISH_URL =
  "https://webcast.tiktok.com/webcast/room/finish_abnormal/?aid=8311&app_name=tiktok_live_studio&channel=studio&device_platform=windows&live_mode=6";
const CATALOG_URLS = [
  "https://webcast.tiktok.com/webcast/room/hashtag/list/?aid=8311&app_language=en-US&webcast_language=en-US",
];
const DESKTOP_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

function toPositiveId(val) {
  if (typeof val === "number" && Number.isInteger(val) && val > 0) return String(val);
  if (typeof val === "string" && /^\d{1,20}$/.test(val.trim()) && val.trim() !== "0") {
    return val.trim();
  }
  return null;
}

/**
 * Splits a TikTok RTMP/RTMPS push URL into `{ server, key }` formatted for OBS Studio.
 * Query params (`?expire=...&sign=...`) stay on `key`, which TikTok ingest requires.
 */
export function splitPushUrl(url) {
  const raw = String(url || "").trim();
  if (!raw || (!raw.startsWith("rtmp://") && !raw.startsWith("rtmps://"))) {
    return null;
  }

  // Named query param (`stream_key=`, `key=`, `streamKey=`) takes precedence
  for (const paramName of ["stream_key", "key", "streamKey"]) {
    const token = `${paramName}=`;
    const start = raw.indexOf(token);
    if (start !== -1) {
      const rest = raw.slice(start + token.length);
      const endOffset = rest.indexOf("&");
      const keyVal = endOffset === -1 ? rest : rest.slice(0, endOffset);
      if (keyVal) {
        const endIdx = endOffset === -1 ? raw.length : start + token.length + endOffset;
        let server = `${raw.slice(0, start)}${raw.slice(endIdx)}`
          .replace("?&", "?")
          .replace(/[?&]+$/, "");
        return { server, key: keyVal };
      }
    }
  }

  const queryIdx = raw.indexOf("?");
  const basePart = queryIdx === -1 ? raw : raw.slice(0, queryIdx);
  const pathEnd = basePart.lastIndexOf("/");
  if (pathEnd === -1) return null;

  const streamName = basePart.slice(pathEnd + 1);
  if (streamName.length < 6 || !/[0-9_-]/.test(streamName)) {
    return null;
  }

  const server = raw.slice(0, pathEnd);
  const key = raw.slice(pathEnd + 1);
  return { server, key };
}

function collectRtmpFields(value, found) {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) collectRtmpFields(item, found);
    return;
  }
  for (const [rawKey, val] of Object.entries(value)) {
    if (typeof val === "string") {
      const normKey = rawKey.toLowerCase().replace(/_/g, "");
      const isRtmp = val.startsWith("rtmp://") || val.startsWith("rtmps://");
      if (isRtmp) {
        if ((normKey === "streamurl" || normKey === "rtmpurl") && !found.streamUrl) {
          found.streamUrl = val;
        } else if ((normKey === "pushurl" || normKey === "rtmppushurl") && !found.pushUrl) {
          found.pushUrl = val;
        }
      }
      if ((normKey === "streamkey" || normKey === "streamkeys") && !found.streamKey && val.trim()) {
        found.streamKey = val.trim();
      }
    } else if (val && typeof val === "object") {
      collectRtmpFields(val, found);
    }
  }
}

export function parseRoomResponse(bodyText) {
  let json;
  try {
    json = typeof bodyText === "string" ? JSON.parse(bodyText) : bodyText;
  } catch {
    return {
      ok: false,
      code: "OBS_INVALID_RESPONSE",
      message: "TikTok returned a non-JSON response.",
    };
  }

  const statusCode = Number(json?.status_code ?? -1);
  if (statusCode !== 0) {
    const data = json?.data || {};
    const reason =
      data.message || data.prompts || json?.status_msg || json?.message || "No reason returned by TikTok.";
    if (statusCode === 20003) {
      return {
        ok: false,
        code: "TIKTOK_SESSION_EXPIRED",
        statusCode,
        message: "TikTok rejected the login session (20003). Please sign in to TikTok again.",
      };
    }
    if (statusCode === 20800 || /no live auth/i.test(String(reason))) {
      return {
        ok: false,
        code: "OBS_NO_LIVE_AUTH",
        statusCode,
        message: `TikTok account does not have PC LIVE / LIVE Studio permission (code ${statusCode}): ${reason}`,
      };
    }
    return {
      ok: false,
      code: statusCode === 4003202 ? "OBS_ROOM_NOT_ALLOWED" : "OBS_ROOM_REFUSED",
      statusCode,
      message: `TikTok refused room creation (code ${statusCode}): ${reason}`,
    };
  }

  const data = json?.data || {};
  const found = { streamUrl: null, pushUrl: null, streamKey: null };
  collectRtmpFields(data, found);

  let server = null;
  let key = null;
  if (found.streamKey && (found.streamUrl || found.pushUrl)) {
    server = found.streamUrl || found.pushUrl;
    key = found.streamKey;
  } else if (found.streamUrl || found.pushUrl) {
    const split = splitPushUrl(found.streamUrl || found.pushUrl);
    if (split) {
      server = split.server;
      key = split.key;
    }
  }

  if (!server || !key) {
    return {
      ok: false,
      code: "OBS_NO_RTMP_URL",
      message: "TikTok created a room but did not return an RTMP server or stream key.",
    };
  }

  const roomId = data.id_str || (data.id ? String(data.id) : null);
  const shareUrl = typeof data.share_url === "string" && data.share_url ? data.share_url : null;

  return {
    ok: true,
    room: {
      server,
      key,
      roomId,
      shareUrl,
    },
  };
}

export function parseEndResponse(bodyText) {
  let json;
  try {
    json = typeof bodyText === "string" ? JSON.parse(bodyText) : bodyText;
  } catch {
    return {
      ok: false,
      code: "OBS_INVALID_RESPONSE",
      message: "TikTok returned a non-JSON response while ending LIVE.",
    };
  }

  const statusCode = Number(json?.status_code ?? -1);
  // 0: room closed; 30001: room already ended / does not exist
  if (statusCode === 0 || statusCode === 30001) {
    return { ok: true, statusCode };
  }
  const data = json?.data || {};
  const reason =
    data.message || data.prompts || json?.status_msg || json?.message || "Unknown TikTok error.";
  if (statusCode === 20003) {
    return {
      ok: false,
      code: "TIKTOK_SESSION_EXPIRED",
      statusCode,
      message: "TikTok rejected the login session (20003). Sign in again.",
    };
  }
  return {
    ok: false,
    code: "OBS_END_FAILED",
    statusCode,
    message: `TikTok did not end the LIVE room (code ${statusCode}): ${reason}`,
  };
}

/**
 * Recursively extracts LIVE topics & game tags from TikTok JSON payloads (avoiding user objects).
 */
export function mergeCatalogJson(catalog, url, bodyText) {
  let value;
  try {
    value = typeof bodyText === "string" ? JSON.parse(bodyText) : bodyText;
  } catch {
    return 0;
  }
  if (!catalog.topics) catalog.topics = [];
  if (!catalog.games) catalog.games = [];
  const before = catalog.topics.length + catalog.games.length;
  const topicIds = new Set(catalog.topics.map((t) => String(t.id)));
  const gameIds = new Set(catalog.games.map((g) => String(g.id)));

  // Fast-path explicit extraction for TikTok's official /webcast/room/hashtag/list/ schema
  const rootData = value?.data && typeof value.data === "object" ? value.data : null;
  if (rootData) {
    const topicLists = [
      rootData.third_party_hashtag,
      rootData.hashtag,
      rootData.hashtags,
      rootData.game_hashtag ? [rootData.game_hashtag] : null,
    ];
    for (const list of topicLists) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (!item || typeof item !== "object") continue;
        const id = toPositiveId(item.id ?? item.hashtag_id ?? item.id_str);
        const title = String(item.title || item.name || "").trim();
        if (id && title && !topicIds.has(id)) {
          topicIds.add(id);
          catalog.topics.push({ id, title });
        }
      }
    }

    if (Array.isArray(rootData.game_tag_list)) {
      for (const item of rootData.game_tag_list) {
        if (!item || typeof item !== "object") continue;
        const id = toPositiveId(item.id ?? item.game_tag_id ?? item.id_str);
        const name = String(item.show_name || item.full_name || item.name || item.title || "").trim();
        const shortName = String(item.short_name || "").trim();
        if (id && name && !gameIds.has(id)) {
          gameIds.add(id);
          catalog.games.push(shortName && shortName !== name ? { id, name, shortName } : { id, name });
        }
      }
    }

    if (catalog.topics.length + catalog.games.length > before) {
      return catalog.topics.length + catalog.games.length - before;
    }
  }

  // Recursive fallback for alternate TikTok payload structures
  const hint = String(url || "").toLowerCase();

  const walk = (node, pathParts) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, pathParts);
      return;
    }

    const keys = Object.keys(node).map((k) => k.toLowerCase());
    const hasWord = (words) => keys.some((k) => words.some((w) => k.includes(w)));
    const isPerson = hasWord(["nickname", "unique_id", "avatar", "sec_uid"]);

    const id = ["game_tag_id", "hashtag_id", "tag_id", "id", "id_str"]
      .map((k) => toPositiveId(node[k]))
      .find(Boolean);
    const name = ["full_name", "show_name", "title", "name", "game_name", "hashtag_name", "tag_name"]
      .map((k) => (typeof node[k] === "string" ? node[k].trim() : ""))
      .find((s) => s.length > 0 && s.length <= 80);

    if (id && name && !isPerson) {
      const above = pathParts.join("/");
      const isGame =
        hasWord(["game"]) ||
        above.includes("game") ||
        (!above.includes("hashtag") && !above.includes("topic") && hint.includes("game"));
      const isTopic =
        !isGame &&
        (hasWord(["hashtag"]) ||
          ["hashtag", "topic", "categor"].some((w) => above.includes(w) || hint.includes(w)));

      if (isGame && !gameIds.has(id)) {
        gameIds.add(id);
        catalog.games.push({ id, name });
      } else if (isTopic && !topicIds.has(id)) {
        topicIds.add(id);
        catalog.topics.push({ id, title: name });
      }
    }

    for (const [k, inner] of Object.entries(node)) {
      if (inner && typeof inner === "object") {
        pathParts.push(k.toLowerCase());
        walk(inner, pathParts);
        pathParts.pop();
      }
    }
  };

  walk(value, []);
  return catalog.topics.length + catalog.games.length - before;
}

/**
 * Authoritative Free Add-on engagement verification:
 * Requests an Ed25519-signed ticket from SA-CHAOS API (/api/addons/obs-key/ticket)
 * and verifies auth, TikTok bind, signature, and `addon === 'SA-CHAOS-OBS-KEY'` locally with the bundled public key.
 */
export async function verifyObsAddonTicket({
  accessToken,
  boundTikTok = null,
  apiBaseUrl = process.env.SA_CHAOS_API_URL || "https://api.sa-chaos.id",
  publicKeyPem = getConnectTicketPublicKey(),
  fetchImpl = fetch,
  nowSec = Math.floor(Date.now() / 1000),
} = {}) {
  if (!accessToken) {
    return {
      allowed: false,
      code: "UNAUTHORIZED",
      message: "Sign in to your SA-CHAOS account to use the OBS Stream Key Add-on.",
    };
  }

  const base = String(apiBaseUrl || "https://api.sa-chaos.id").replace(/\/+$/, "");
  let res;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    res = await fetchImpl(`${base}/api/addons/obs-key/ticket`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessToken}`,
      },
      body: "{}",
      signal: controller.signal,
    });
    clearTimeout(timer);
  } catch {
    return {
      allowed: false,
      code: "SERVER_UNREACHABLE",
      message: "Could not reach SA-CHAOS API to verify OBS Stream Key Add-on license.",
    };
  }

  let payload = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }

  if (!res.ok || !payload?.success) {
    return {
      allowed: false,
      code: payload?.error?.code || (res.status === 403 ? "ADDON_REQUIRED" : "UNAUTHORIZED"),
      message:
        payload?.error?.message ||
        payload?.message ||
        "An active TikTok OBS Stream Key Add-on license is required.",
      status: res.status,
    };
  }

  const ticket = payload?.data?.ticket;
  const expectedTarget = normalizeTikTokTarget(boundTikTok || payload?.data?.target);
  const check = verifyConnectTicket(ticket, publicKeyPem, {
    expectedTarget,
    nowSec,
  });

  if (!check.valid) {
    return {
      allowed: false,
      code: check.code,
      message: check.message,
    };
  }

  if (check.claims?.addon !== OBS_STREAM_ADDON_KEY || check.claims?.connector !== "obs_stream_key") {
    return {
      allowed: false,
      code: "ADDON_REQUIRED",
      message: "Ticket does not grant access to TikTok OBS Stream Key Add-on.",
    };
  }

  return {
    allowed: true,
    code: "OK",
    target: check.target,
    claims: check.claims,
    expiresAt: payload?.data?.expires_at || null,
  };
}

export class TikTokObsStreamService {
  constructor(options = {}) {
    this.partition = options.partition || TIKTOK_PARTITION;
    this.fetchImpl = options.fetchImpl || fetch;
    this.catalogPath =
      options.catalogPath !== undefined
        ? options.catalogPath
        : APP_DATA_ROOT
          ? path.join(APP_DATA_ROOT, "tiktok-obs-catalog.json")
          : null;
    this.authManager =
      options.authManager ||
      new TikTokAuthSessionManager({
        partition: this.partition,
        storagePath:
          options.sessionStoragePath !== undefined
            ? options.sessionStoragePath
            : APP_DATA_ROOT
              ? path.join(APP_DATA_ROOT, "tiktok-obs-live-session.json")
              : null,
        windowTitle: "TikTok LIVE Broadcast Login — Masuk ke Akun Utama (Wajib Akses LIVE)",
      });
    this.activeRoom = null;
    this.catalog = this._loadCatalogFromDisk();
  }

  _loadCatalogFromDisk() {
    if (!this.catalogPath) return { topics: [], games: [], fetchedAt: null };
    try {
      if (fs.existsSync(this.catalogPath)) {
        const saved = readJson(this.catalogPath, null);
        if (saved && (Array.isArray(saved.topics) || Array.isArray(saved.games))) {
          return {
            topics: Array.isArray(saved.topics) ? saved.topics : [],
            games: Array.isArray(saved.games) ? saved.games : [],
            fetchedAt: saved.fetchedAt || null,
          };
        }
      }
    } catch {}
    return { topics: [], games: [], fetchedAt: null };
  }

  _saveCatalogToDisk() {
    if (!this.catalogPath) return;
    try {
      const dir = path.dirname(this.catalogPath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      writeJson(this.catalogPath, this.catalog);
    } catch (err) {
      console.warn("[TikTokObsStream] Failed to save catalog cache:", err.message);
    }
  }

  async _getTikTokCookieHeader() {
    const seen = new Map();

    // 1. Seed from persisted encrypted broadcast session (works immediately after restart)
    if (this.authManager && typeof this.authManager.getCookies === "function") {
      try {
        const savedCookies = this.authManager.getCookies();
        for (const [k, v] of Object.entries(savedCookies || {})) {
          if (k && v) seen.set(k, String(v));
        }
      } catch {}
    }

    // 2. Overlay freshest cookies from Electron's dedicated OBS broadcast partition
    if (session && typeof session.fromPartition === "function") {
      try {
        const partSess = session.fromPartition(this.partition);
        const cookies = await partSess.cookies.get({ domain: ".tiktok.com" });
        for (const c of cookies) {
          if (c?.name && c?.value !== undefined) {
            seen.set(c.name, c.value);
          }
        }
      } catch {}
    }

    const hasSession =
      seen.has("sessionid") && String(seen.get("sessionid") || "").length > 8;
    const cookieHeader = Array.from(seen.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
    return { hasSession, cookieHeader };
  }

  async loginBroadcastAccount(parentWindow = null) {
    if (!this.authManager) {
      return { status: "error", message: "OBS Broadcast Auth Manager unavailable." };
    }
    const result = await this.authManager.openLoginWindow(parentWindow);
    return {
      ...result,
      broadcastAccount: this.getBroadcastAccountStatus(),
    };
  }

  async logoutBroadcastAccount() {
    if (this.authManager) {
      await this.authManager.clearSession();
    }
    this.activeRoom = null;
    return {
      status: "success",
      broadcastAccount: this.getBroadcastAccountStatus(),
    };
  }

  getBroadcastAccountStatus() {
    const authenticated = Boolean(this.authManager?.isAuthenticated?.());
    const connectedAs = authenticated ? this.authManager.getConnectedAs() : null;
    return {
      authenticated,
      connectedAs,
      partition: this.partition,
    };
  }

  async fetchCatalog() {
    const nextCatalog = { topics: [], games: [], fetchedAt: null };
    const { cookieHeader } = await this._getTikTokCookieHeader();

    for (const url of CATALOG_URLS) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 12000);
        const res = await this.fetchImpl(url, {
          method: "GET",
          headers: {
            "User-Agent": DESKTOP_UA,
            Accept: "application/json, text/plain, */*",
            Referer: TIKTOK_HOME_URL,
            ...(cookieHeader ? { Cookie: cookieHeader } : {}),
          },
          signal: controller.signal,
        });
        clearTimeout(timer);
        const body = await res.text();
        if (body) {
          mergeCatalogJson(nextCatalog, url, body);
        }
      } catch (err) {
        console.warn("[TikTokObsStream] Catalog fetch failed:", err?.message || err);
      }
    }

    if (nextCatalog.topics.length > 0 || nextCatalog.games.length > 0) {
      nextCatalog.fetchedAt = new Date().toISOString();
      this.catalog = nextCatalog;
      this._saveCatalogToDisk();
    }

    return this.catalog;
  }

  async createRoom({ title = "Live", hashtagId = null, gameTagId = null } = {}) {
    const { hasSession, cookieHeader } = await this._getTikTokCookieHeader();
    if (!hasSession || !cookieHeader) {
      const err = new Error("Please sign in to TikTok in SA-CHAOS first.");
      err.code = "TIKTOK_NOT_LOGGED_IN";
      throw err;
    }

    const cleanTitle = String(title || "").trim() || "Live";
    const formPairs = [["title", cleanTitle]];
    if (hashtagId && /^\d+$/.test(String(hashtagId))) {
      formPairs.push(["hashtag_id", String(hashtagId)]);
    }
    if (gameTagId && /^\d+$/.test(String(gameTagId))) {
      formPairs.push(["game_tag_id", String(gameTagId)]);
    }

    let rawBody;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15000);
      const res = await this.fetchImpl(ROOM_CREATE_URL, {
        method: "POST",
        headers: {
          "User-Agent": DESKTOP_UA,
          Accept: "application/json, text/plain, */*",
          "Content-Type": "application/x-www-form-urlencoded",
          Origin: "https://www.tiktok.com",
          Referer: TIKTOK_HOME_URL,
          Cookie: cookieHeader,
        },
        body: new URLSearchParams(formPairs).toString(),
        signal: controller.signal,
      });
      clearTimeout(timer);
      rawBody = await res.text();
    } catch (fetchErr) {
      const err = new Error(fetchErr?.message || "TikTok room creation request failed.");
      err.code = "OBS_ROOM_REFUSED";
      throw err;
    }

    const parsed = parseRoomResponse(rawBody);
    if (!parsed.ok) {
      const err = new Error(parsed.message);
      err.code = parsed.code;
      err.statusCode = parsed.statusCode;
      throw err;
    }

    this.activeRoom = {
      ...parsed.room,
      title: cleanTitle,
      hashtagId: hashtagId || null,
      gameTagId: gameTagId || null,
      createdAt: new Date().toISOString(),
    };

    return this.activeRoom;
  }

  async endRoom() {
    const { hasSession, cookieHeader } = await this._getTikTokCookieHeader();
    if (!hasSession || !cookieHeader) {
      const err = new Error("Please sign in to TikTok in SA-CHAOS first.");
      err.code = "TIKTOK_NOT_LOGGED_IN";
      throw err;
    }

    let rawBody;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15000);
      const res = await this.fetchImpl(ROOM_FINISH_URL, {
        method: "POST",
        headers: {
          "User-Agent": DESKTOP_UA,
          Accept: "application/json, text/plain, */*",
          Origin: "https://www.tiktok.com",
          Referer: TIKTOK_HOME_URL,
          Cookie: cookieHeader,
        },
        signal: controller.signal,
      });
      clearTimeout(timer);
      rawBody = await res.text();
    } catch (fetchErr) {
      const err = new Error(fetchErr?.message || "TikTok room end request failed.");
      err.code = "OBS_END_FAILED";
      throw err;
    }

    const parsed = parseEndResponse(rawBody);
    if (!parsed.ok) {
      const err = new Error(parsed.message);
      err.code = parsed.code;
      err.statusCode = parsed.statusCode;
      throw err;
    }

    this.activeRoom = null;
    return { ended: true, statusCode: parsed.statusCode };
  }

  getStatus() {
    return {
      activeRoom: this.activeRoom,
      broadcastAccount: this.getBroadcastAccountStatus(),
      catalog: {
        topicsCount: this.catalog.topics.length,
        gamesCount: this.catalog.games.length,
        fetchedAt: this.catalog.fetchedAt,
        topics: this.catalog.topics,
        games: this.catalog.games,
      },
    };
  }
}

export const globalTikTokObsStreamService = new TikTokObsStreamService();
