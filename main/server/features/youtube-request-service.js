import path from "path";
import crypto from "crypto";
import axios from "axios";
import { YouTubeAuthSession } from "./youtube-auth-session.js";

const DEFAULT_YT_CONFIG = {
  enabled: true,
  commandPrefix: "!play",
  allowSearchByTitle: true,
  allowedTier: "all", // "all" | "follower" | "subscriber" | "gifter" | "moderator" | "whitelist"
  minGifterCoins: 10,
  allowModeratorsSkip: true,
  whitelist: [],
  blacklist: [],
  userCooldownSeconds: 60,
  maxDurationSeconds: 420, // 7 min
  maxQueueSize: 20,
  maxPerUserInQueue: 2,
  volume: 70,
  outputTarget: "electron", // "electron" | "obs" | "both"
  playbackMode: "audio_api", // "audio_api" | "electron_direct"
  audioBaseUrl: "https://audio.sa-chaos.id/yt-audio",
  showOverlayCard: true,
  showVideoInOverlay: false,
};

function buildYtHeaders(cookieHeader = "") {
  const headers = {
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36",
    "Accept-Language": "id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7",
  };
  if (cookieHeader) {
    headers.Cookie = cookieHeader;
  }
  return headers;
}

export function extractYouTubeVideoId(input) {
  const str = String(input || "").trim();
  if (!str) return "";
  const patterns = [
    /(?:youtube\.com\/watch\?(?:[^&\s]*&)*v=|youtu\.be\/|youtube\.com\/embed\/|youtube\.com\/shorts\/|music\.youtube\.com\/watch\?(?:[^&\s]*&)*v=)([a-zA-Z0-9_-]{11})/i,
    /^([a-zA-Z0-9_-]{11})$/,
  ];
  for (const re of patterns) {
    const m = str.match(re);
    if (m && m[1]) return m[1];
  }
  return "";
}

function parseDurationTextToSeconds(text) {
  // Indonesian YouTube locale formats duration with dots (e.g. "7.59" or "1.05.30") instead of colons ("7:59")
  const parts = String(text || "")
    .trim()
    .split(/[:.]/)
    .map((n) => Number(n));
  if (parts.some((n) => Number.isNaN(n))) return 0;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 1) return parts[0];
  return 0;
}

function parseIsoDurationToSeconds(iso) {
  const m = String(iso || "").match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/i);
  if (!m) return 0;
  return (Number(m[1]) || 0) * 3600 + (Number(m[2]) || 0) * 60 + (Number(m[3]) || 0);
}

async function resolveVideoById(videoId, cookieHeader = "") {
  const url = `https://www.youtube.com/watch?v=${videoId}`;
  const headers = buildYtHeaders(cookieHeader);
  let title = `YouTube Video (${videoId})`;
  let author = "YouTube";
  let thumbnail = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
  let durationSeconds = 0;

  try {
    const oembed = await axios.get(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`,
      { timeout: 6000, headers }
    );
    if (oembed.data?.title) title = String(oembed.data.title);
    if (oembed.data?.author_name) author = String(oembed.data.author_name);
    if (oembed.data?.thumbnail_url) thumbnail = String(oembed.data.thumbnail_url);
  } catch {}

  try {
    const page = await axios.get(url, { timeout: 8000, headers });
    const html = String(page.data || "");

    // 1. Prefer exact videoDetails block matching this videoId (avoids matching ad/short lengthSeconds!)
    const escapedId = videoId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const detailsMatch = html.match(
      new RegExp(`"videoDetails":\\{[^}]*"videoId":"${escapedId}"[^}]*"lengthSeconds":"(\\d+)"`)
    );
    if (detailsMatch && detailsMatch[1]) {
      durationSeconds = Number(detailsMatch[1]) || 0;
    }

    // 2. Fallback: <meta itemprop="duration" content="PT6M14S">
    if (!durationSeconds) {
      const metaMatch = html.match(/itemprop="duration"\s+content="(PT[^"]+)"/i);
      if (metaMatch && metaMatch[1]) {
        durationSeconds = parseIsoDurationToSeconds(metaMatch[1]);
      }
    }

    // 3. Fallback: approxDurationMs inside streamingData
    if (!durationSeconds) {
      const approxMatch = html.match(/"approxDurationMs":"(\d+)"/);
      if (approxMatch && approxMatch[1]) {
        durationSeconds = Math.round(Number(approxMatch[1]) / 1000);
      }
    }
  } catch {}

  return { videoId, url, title, author, thumbnail, durationSeconds };
}

async function searchYouTubeResults(query, cookieHeader = "", limit = 8) {
  const searchUrl = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`;
  const res = await axios.get(searchUrl, { timeout: 9000, headers: buildYtHeaders(cookieHeader) });
  const html = String(res.data || "");

  const match =
    html.match(/var ytInitialData = (\{[\s\S]*?\});<\/script>/) ||
    html.match(/window\["ytInitialData"\] = (\{[\s\S]*?\});/);

  if (!match || !match[1]) {
    throw new Error("Gagal membaca hasil pencarian YouTube (coba Login YouTube Anti-Bot).");
  }

  const data = JSON.parse(match[1]);
  const sections =
    data?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents || [];

  const results = [];
  const seen = new Set();

  for (const section of sections) {
    const items = section?.itemSectionRenderer?.contents || [];
    for (const item of items) {
      const vr = item?.videoRenderer;
      if (!vr || !vr.videoId || seen.has(vr.videoId)) continue;
      seen.add(vr.videoId);
      const title =
        vr.title?.runs?.map((r) => r.text).join("") ||
        vr.title?.simpleText ||
        `YouTube (${vr.videoId})`;
      const author =
        vr.ownerText?.runs?.map((r) => r.text).join("") ||
        vr.longBylineText?.runs?.map((r) => r.text).join("") ||
        "YouTube";
      const durationText = vr.lengthText?.simpleText || "";
      const durationSeconds = parseDurationTextToSeconds(durationText);
      const thumbnail =
        vr.thumbnail?.thumbnails?.[vr.thumbnail.thumbnails.length - 1]?.url ||
        `https://i.ytimg.com/vi/${vr.videoId}/hqdefault.jpg`;

      results.push({
        videoId: vr.videoId,
        url: `https://www.youtube.com/watch?v=${vr.videoId}`,
        title,
        author,
        thumbnail,
        durationSeconds,
      });
      if (results.length >= limit) return results;
    }
  }

  return results;
}

async function searchYouTubeFirstResult(query, cookieHeader = "") {
  const results = await searchYouTubeResults(query, cookieHeader, 1);
  if (results.length === 0) {
    throw new Error("Lagu tidak ditemukan di YouTube.");
  }
  return results[0];
}

/**
 * YouTube Request Service (#6):
 * Handles !play <query|url> chat commands with tier-based permission system,
 * YouTube Anti-Bot login session, audio.sa-chaos.id MP3 streaming, and queue player.
 */
export class YouTubeRequestService {
  constructor({ localConfig, sseHub }) {
    this.localConfig = localConfig;
    this.sseHub = sseHub;
    this.configPath = path.resolve(localConfig.rootPath, "youtube-request-config.json");
    this.config = this.loadConfig();
    this.authSession = new YouTubeAuthSession({ localConfig, sseHub });

    this.queue = [];
    this.currentTrack = null;
    this.isPaused = false;
    this.playbackProgress = { currentTime: 0, duration: 0, updatedAt: 0 };
    this.history = [];
    this.userCooldowns = new Map();
    this.sessionGifterCoins = new Map();

    this.sseHub.registerSnapshotProvider("youtube", () => this.getPublicState());
  }

  loadConfig() {
    const saved = this.localConfig.readJSON(this.configPath, null);
    if (!saved || typeof saved !== "object") {
      this.localConfig.writeJSON(this.configPath, DEFAULT_YT_CONFIG);
      return { ...DEFAULT_YT_CONFIG };
    }
    return {
      ...DEFAULT_YT_CONFIG,
      ...saved,
      whitelist: Array.isArray(saved.whitelist) ? saved.whitelist : [],
      blacklist: Array.isArray(saved.blacklist) ? saved.blacklist : [],
    };
  }

  saveConfig(partial = {}) {
    const parseUsers = (val, fallback) => {
      if (Array.isArray(val)) {
        return val.map((u) => String(u).trim().toLowerCase().replace(/^@+/, "")).filter(Boolean);
      }
      if (typeof val === "string") {
        return val
          .split(/[,\n]/)
          .map((u) => u.trim().toLowerCase().replace(/^@+/, ""))
          .filter(Boolean);
      }
      return fallback;
    };

    const next = {
      ...this.config,
      enabled: partial.enabled !== undefined ? Boolean(partial.enabled) : this.config.enabled,
      commandPrefix:
        partial.commandPrefix !== undefined
          ? String(partial.commandPrefix || "!play").trim().toLowerCase() || "!play"
          : this.config.commandPrefix,
      allowSearchByTitle:
        partial.allowSearchByTitle !== undefined ? Boolean(partial.allowSearchByTitle) : this.config.allowSearchByTitle,
      allowedTier: ["all", "follower", "subscriber", "gifter", "moderator", "whitelist"].includes(partial.allowedTier)
        ? partial.allowedTier
        : this.config.allowedTier,
      minGifterCoins:
        partial.minGifterCoins !== undefined
          ? Math.max(1, Number(partial.minGifterCoins) || 1)
          : this.config.minGifterCoins,
      allowModeratorsSkip:
        partial.allowModeratorsSkip !== undefined
          ? Boolean(partial.allowModeratorsSkip)
          : this.config.allowModeratorsSkip,
      whitelist: parseUsers(partial.whitelist, this.config.whitelist),
      blacklist: parseUsers(partial.blacklist, this.config.blacklist),
      userCooldownSeconds:
        partial.userCooldownSeconds !== undefined
          ? Math.max(0, Math.min(3600, Number(partial.userCooldownSeconds) || 0))
          : this.config.userCooldownSeconds,
      maxDurationSeconds:
        partial.maxDurationSeconds !== undefined
          ? Math.max(30, Math.min(3600, Number(partial.maxDurationSeconds) || 420))
          : this.config.maxDurationSeconds,
      maxQueueSize:
        partial.maxQueueSize !== undefined
          ? Math.max(1, Math.min(100, Number(partial.maxQueueSize) || 20))
          : this.config.maxQueueSize,
      maxPerUserInQueue:
        partial.maxPerUserInQueue !== undefined
          ? Math.max(1, Math.min(20, Number(partial.maxPerUserInQueue) || 2))
          : this.config.maxPerUserInQueue,
      volume: partial.volume !== undefined ? Math.max(0, Math.min(100, Number(partial.volume) || 0)) : this.config.volume,
      outputTarget: ["obs", "electron", "both"].includes(partial.outputTarget)
        ? partial.outputTarget
        : this.config.outputTarget,
      playbackMode: ["audio_api", "electron_direct"].includes(partial.playbackMode)
        ? partial.playbackMode
        : this.config.playbackMode,
      showOverlayCard:
        partial.showOverlayCard !== undefined ? Boolean(partial.showOverlayCard) : this.config.showOverlayCard,
      showVideoInOverlay:
        partial.showVideoInOverlay !== undefined ? Boolean(partial.showVideoInOverlay) : this.config.showVideoInOverlay,
    };

    this.config = next;
    this.localConfig.writeJSON(this.configPath, next);
    this.sseHub.broadcast("youtube", "state", this.getPublicState());
    return next;
  }

  recordUserGiftCoins(username, coins) {
    const norm = String(username || "").trim().toLowerCase().replace(/^@+/, "");
    const amt = Number(coins) || 0;
    if (!norm || amt <= 0) return;
    this.sessionGifterCoins.set(norm, (this.sessionGifterCoins.get(norm) || 0) + amt);
  }

  evaluatePermission(chatMeta) {
    const normUser = String(chatMeta.uniqueId || chatMeta.nickname || "")
      .trim()
      .toLowerCase()
      .replace(/^@+/, "");

    if (normUser && this.config.blacklist.includes(normUser)) {
      return { allowed: false, reason: "User ada di daftar blacklist." };
    }

    const isMod = Boolean(chatMeta.isModerator);
    const isWhitelisted = Boolean(normUser && this.config.whitelist.includes(normUser));
    if (isMod || isWhitelisted) {
      return { allowed: true, reason: isMod ? "moderator" : "whitelist" };
    }

    const tier = this.config.allowedTier;
    if (tier === "all") return { allowed: true, reason: "all" };
    if (tier === "whitelist") return { allowed: false, reason: "Hanya user di whitelist/moderator." };
    if (tier === "moderator") return { allowed: false, reason: "Hanya moderator." };

    const isSub = Boolean(chatMeta.isSubscriber);
    const isFollower = Boolean(chatMeta.isFollower);
    const userCoins = this.sessionGifterCoins.get(normUser) || 0;
    const isQualifiedGifter = Boolean(chatMeta.isGifter) || userCoins >= this.config.minGifterCoins;

    if (tier === "subscriber") {
      return isSub ? { allowed: true, reason: "subscriber" } : { allowed: false, reason: "Khusus Subscriber." };
    }
    if (tier === "gifter") {
      return isQualifiedGifter || isSub
        ? { allowed: true, reason: "gifter" }
        : { allowed: false, reason: `Khusus Gifter (min ${this.config.minGifterCoins} coins).` };
    }
    if (tier === "follower") {
      return isFollower || isSub || isQualifiedGifter
        ? { allowed: true, reason: "follower" }
        : { allowed: false, reason: "Khusus Follower." };
    }

    return { allowed: true, reason: "default" };
  }

  async handleTikTokChat(chatMeta) {
    if (!this.config.enabled) return { handled: false };
    const text = String(chatMeta.comment || "").trim();
    if (!text) return { handled: false };

    const lower = text.toLowerCase();
    const prefix = String(this.config.commandPrefix || "!play").toLowerCase();

    if (this.config.allowModeratorsSkip && chatMeta.isModerator) {
      if (lower === "!skip") {
        this.skip();
        return { handled: true, action: "skip" };
      }
      if (lower === "!clearqueue") {
        this.clearQueue();
        return { handled: true, action: "clear" };
      }
    }

    if (!lower.startsWith(`${prefix} `)) {
      return { handled: false };
    }

    const query = text.slice(prefix.length).trim();
    if (!query) return { handled: true, accepted: false, reason: "Query kosong" };

    const perm = this.evaluatePermission(chatMeta);
    if (!perm.allowed) {
      console.log(`[YouTubeRequest] Ditolak (${chatMeta.uniqueId}): ${perm.reason}`);
      return { handled: true, accepted: false, reason: perm.reason };
    }

    const normUser = String(chatMeta.uniqueId || chatMeta.nickname || "viewer")
      .trim()
      .toLowerCase()
      .replace(/^@+/, "");

    if (!chatMeta.isModerator && !this.config.whitelist.includes(normUser)) {
      const now = Date.now();
      const cooldownMs = (Number(this.config.userCooldownSeconds) || 0) * 1000;
      const lastReq = this.userCooldowns.get(normUser) || 0;
      if (cooldownMs > 0 && now - lastReq < cooldownMs) {
        return { handled: true, accepted: false, reason: "Cooldown aktif" };
      }

      const inQueueCount = this.queue.filter((t) => t.requestedById === normUser).length;
      if (inQueueCount >= this.config.maxPerUserInQueue) {
        return { handled: true, accepted: false, reason: "Batas antrean per user tercapai" };
      }
    }

    const roleLabel = chatMeta.isModerator
      ? "Mod"
      : chatMeta.isSubscriber
        ? "Sub"
        : chatMeta.isGifter
          ? "Gifter"
          : "Viewer";

    const result = await this.addRequest(query, {
      requestedBy: chatMeta.uniqueId || chatMeta.nickname || "Viewer",
      requestedById: normUser,
      requestedByRole: roleLabel,
      bypassLimits: Boolean(chatMeta.isModerator),
    });

    if (result.ok) {
      this.userCooldowns.set(normUser, Date.now());
    }
    return { handled: true, accepted: result.ok, ...result };
  }

  async addRequest(
    query,
    { requestedBy = "Admin", requestedById = "admin", requestedByRole = "Admin", bypassLimits = false, preResolved = null } = {}
  ) {
    const trimmed = String(query || "").trim();
    if (!trimmed && !preResolved?.videoId) return { ok: false, reason: "Judul atau URL YouTube kosong." };

    if (!bypassLimits && this.queue.length >= this.config.maxQueueSize) {
      return { ok: false, reason: "Antrean lagu sedang penuh." };
    }

    const cookieHeader = this.authSession.getCookieHeader();
    let videoInfo;
    if (preResolved && preResolved.videoId) {
      videoInfo = {
        videoId: String(preResolved.videoId),
        url: preResolved.url || `https://www.youtube.com/watch?v=${preResolved.videoId}`,
        title: String(preResolved.title || `YouTube (${preResolved.videoId})`),
        author: String(preResolved.author || "YouTube"),
        thumbnail: String(preResolved.thumbnail || `https://i.ytimg.com/vi/${preResolved.videoId}/hqdefault.jpg`),
        durationSeconds: Number(preResolved.durationSeconds || 0) || 0,
      };
    } else {
      const directId = extractYouTubeVideoId(trimmed);
      try {
        if (directId) {
          videoInfo = await resolveVideoById(directId, cookieHeader);
        } else {
          if (!this.config.allowSearchByTitle && !bypassLimits) {
            return { ok: false, reason: "Hanya URL YouTube yang diizinkan." };
          }
          videoInfo = await searchYouTubeFirstResult(trimmed, cookieHeader);
        }
      } catch (err) {
        return { ok: false, reason: err?.message || "Gagal menemukan video YouTube." };
      }
    }

    if (
      !bypassLimits &&
      videoInfo.durationSeconds > 0 &&
      videoInfo.durationSeconds > this.config.maxDurationSeconds
    ) {
      return {
        ok: false,
        reason: `Durasi video (${videoInfo.durationSeconds}s) melebihi batas (${this.config.maxDurationSeconds}s).`,
      };
    }

    const track = {
      id: `yt_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`,
      videoId: videoInfo.videoId,
      url: videoInfo.url,
      audioUrl: `${this.config.audioBaseUrl || "https://audio.sa-chaos.id/yt-audio"}?id=${encodeURIComponent(videoInfo.videoId)}&format=mp3`,
      title: videoInfo.title,
      author: videoInfo.author,
      thumbnail: videoInfo.thumbnail,
      durationSeconds: videoInfo.durationSeconds,
      requestedBy: String(requestedBy || "Viewer"),
      requestedById: String(requestedById || "viewer").toLowerCase(),
      requestedByRole: String(requestedByRole || "Viewer"),
      addedAt: Date.now(),
    };

    if (!this.currentTrack) {
      this.currentTrack = track;
      this.isPaused = false;
      this.playbackProgress = { currentTime: 0, duration: track.durationSeconds || 0, updatedAt: Date.now() };
      this.sseHub.broadcast("youtube", "play", {
        track,
        state: this.getPublicState(),
      });
    } else {
      this.queue.push(track);
      this.sseHub.broadcast("youtube", "state", this.getPublicState());
    }

    console.log(`[YouTubeRequest] + "${track.title}" (${track.videoId}) oleh ${track.requestedBy}`);
    return { ok: true, track, state: this.getPublicState() };
  }

  advanceNext(endedTrackId = null) {
    if (endedTrackId && this.currentTrack && this.currentTrack.id !== endedTrackId) {
      return this.getPublicState();
    }

    if (this.currentTrack) {
      this.history.unshift({ ...this.currentTrack, finishedAt: Date.now() });
      if (this.history.length > 30) this.history.length = 30;
    }

    this.currentTrack = this.queue.shift() || null;
    this.isPaused = false;
    this.playbackProgress = {
      currentTime: 0,
      duration: this.currentTrack?.durationSeconds || 0,
      updatedAt: Date.now(),
    };

    if (this.currentTrack) {
      this.sseHub.broadcast("youtube", "play", {
        track: this.currentTrack,
        state: this.getPublicState(),
      });
    } else {
      this.sseHub.broadcast("youtube", "stop", { state: this.getPublicState() });
    }
    return this.getPublicState();
  }

  playNowFromQueue(trackId) {
    const idx = this.queue.findIndex((t) => t.id === trackId);
    if (idx === -1) return null;
    const [chosen] = this.queue.splice(idx, 1);
    if (this.currentTrack) {
      this.history.unshift({ ...this.currentTrack, finishedAt: Date.now() });
      if (this.history.length > 30) this.history.length = 30;
    }
    this.currentTrack = chosen;
    this.isPaused = false;
    this.playbackProgress = { currentTime: 0, duration: chosen.durationSeconds || 0, updatedAt: Date.now() };
    this.sseHub.broadcast("youtube", "play", {
      track: chosen,
      state: this.getPublicState(),
    });
    return this.getPublicState();
  }

  reorderQueue(fromIndex, toIndex) {
    const from = Number(fromIndex);
    const to = Number(toIndex);
    if (
      !Number.isInteger(from) ||
      !Number.isInteger(to) ||
      from < 0 ||
      to < 0 ||
      from >= this.queue.length ||
      to >= this.queue.length
    ) {
      return this.getPublicState();
    }
    const [moved] = this.queue.splice(from, 1);
    this.queue.splice(to, 0, moved);
    this.sseHub.broadcast("youtube", "state", this.getPublicState());
    return this.getPublicState();
  }

  updateProgress(currentTime, duration) {
    this.playbackProgress = {
      currentTime: Math.max(0, Number(currentTime) || 0),
      duration: Math.max(0, Number(duration) || this.currentTrack?.durationSeconds || 0),
      updatedAt: Date.now(),
    };
    this.sseHub.broadcast("youtube", "progress", this.playbackProgress);
  }

  skip() {
    return this.advanceNext(null);
  }

  togglePause(paused = null) {
    if (!this.currentTrack) return this.getPublicState();
    this.isPaused = paused === null ? !this.isPaused : Boolean(paused);
    this.sseHub.broadcast("youtube", this.isPaused ? "pause" : "resume", {
      state: this.getPublicState(),
    });
    return this.getPublicState();
  }

  removeFromQueue(trackId) {
    const idx = this.queue.findIndex((t) => t.id === trackId);
    if (idx === -1) return false;
    this.queue.splice(idx, 1);
    this.sseHub.broadcast("youtube", "state", this.getPublicState());
    return true;
  }

  clearQueue() {
    this.queue = [];
    this.currentTrack = null;
    this.isPaused = false;
    this.playbackProgress = { currentTime: 0, duration: 0, updatedAt: Date.now() };
    this.sseHub.broadcast("youtube", "stop", { state: this.getPublicState() });
    return this.getPublicState();
  }

  getPublicState() {
    return {
      config: this.config,
      auth: this.authSession.getStatus(),
      currentTrack: this.currentTrack,
      isPaused: this.isPaused,
      playbackProgress: this.playbackProgress,
      queue: this.queue,
      history: this.history.slice(0, 20),
    };
  }

  registerRoutes(router) {
    router.get("/youtube-request/state", (_req, res) => {
      return res.json({ status: "success", ...this.getPublicState() });
    });

    router.post("/youtube-request/config", (req, res) => {
      const config = this.saveConfig(req.body || {});
      return res.json({ status: "success", config, ...this.getPublicState() });
    });

    router.get("/youtube-request/auth/status", (_req, res) => {
      return res.json({ status: "success", auth: this.authSession.getStatus() });
    });

    router.post("/youtube-request/auth/login", async (_req, res) => {
      const result = await this.authSession.openLoginWindow();
      if (!result.ok) {
        return res.status(400).json({ status: "error", ...result });
      }
      return res.json({ status: "success", ...result, ...this.getPublicState() });
    });

    router.post("/youtube-request/auth/logout", async (_req, res) => {
      const auth = await this.authSession.logout();
      return res.json({ status: "success", auth, ...this.getPublicState() });
    });

    router.get("/youtube-request/search", async (req, res) => {
      const q = String(req.query?.q || "").trim();
      if (!q) return res.json({ status: "success", results: [] });
      try {
        const cookieHeader = this.authSession.getCookieHeader();
        const directId = extractYouTubeVideoId(q);
        if (directId) {
          const single = await resolveVideoById(directId, cookieHeader);
          return res.json({ status: "success", results: [single] });
        }
        const results = await searchYouTubeResults(q, cookieHeader, 8);
        return res.json({ status: "success", results });
      } catch (err) {
        return res.status(400).json({ status: "error", message: err?.message || "Pencarian gagal" });
      }
    });

    router.post("/youtube-request/add", async (req, res) => {
      const query = String(req.body?.query || req.body?.url || "").trim();
      const requestedBy = String(
        req.body?.requestedBy || this.localConfig.authSession?.tiktok_username || "Admin"
      ).trim();
      const preResolved = req.body?.videoId ? req.body : null;
      const result = await this.addRequest(query, {
        requestedBy,
        requestedById: requestedBy.toLowerCase(),
        requestedByRole: "Admin",
        bypassLimits: true,
        preResolved,
      });
      if (!result.ok) {
        return res.status(400).json({ status: "error", message: result.reason });
      }
      return res.json({ status: "success", ...result });
    });

    router.post("/youtube-request/play-now/:id", (req, res) => {
      const state = this.playNowFromQueue(req.params.id);
      if (!state) return res.status(404).json({ status: "error", message: "Track not found" });
      return res.json({ status: "success", ...state });
    });

    router.post("/youtube-request/reorder", (req, res) => {
      const state = this.reorderQueue(req.body?.fromIndex, req.body?.toIndex);
      return res.json({ status: "success", ...state });
    });

    router.post("/youtube-request/progress", (req, res) => {
      this.updateProgress(req.body?.currentTime, req.body?.duration);
      return res.json({ status: "success" });
    });

    router.post("/youtube-request/skip", (_req, res) => {
      return res.json({ status: "success", ...this.skip() });
    });

    router.post("/youtube-request/pause", (req, res) => {
      const paused = req.body?.paused !== undefined ? Boolean(req.body.paused) : null;
      return res.json({ status: "success", ...this.togglePause(paused) });
    });

    router.post("/youtube-request/ended", (req, res) => {
      return res.json({ status: "success", ...this.advanceNext(req.body?.trackId || null) });
    });

    router.delete("/youtube-request/queue/:id", (req, res) => {
      const ok = this.removeFromQueue(req.params.id);
      if (!ok) return res.status(404).json({ status: "error", message: "Track not found" });
      return res.json({ status: "success", ...this.getPublicState() });
    });

    router.post("/youtube-request/clear", (_req, res) => {
      return res.json({ status: "success", ...this.clearQueue() });
    });
  }
}
