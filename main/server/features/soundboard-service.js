import path from "path";
import crypto from "crypto";
import axios from "axios";
import { existsSync, mkdirSync, unlinkSync } from "fs";

const MYINSTANTS_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36",
  "Accept-Language": "id-ID,id;q=0.9,en-US;q=0.8",
};

function decodeHtmlEntities(str) {
  return String(str || "")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

async function fetchMyInstantsSounds({ mode = "trending", q = "", region = "id", limit = 24 } = {}) {
  let targetUrl = `https://www.myinstants.com/en/index/${encodeURIComponent(region || "id")}/`;
  if (mode === "search" && q.trim()) {
    targetUrl = `https://www.myinstants.com/en/search/?name=${encodeURIComponent(q.trim())}`;
  } else if (mode === "best") {
    targetUrl = `https://www.myinstants.com/en/best_of_all_time/${encodeURIComponent(region || "id")}/`;
  }

  const res = await axios.get(targetUrl, { timeout: 9000, headers: MYINSTANTS_HEADERS });
  const html = String(res.data || "");
  const re = /onclick="play\('([^']+\.mp3)'[^)]*\)"[^>]*title="Play ([^"]+) sound"/g;
  const results = [];
  const seen = new Set();
  let m;
  while ((m = re.exec(html)) && results.length < limit) {
    const mp3 = m[1].startsWith("http") ? m[1] : `https://www.myinstants.com${m[1]}`;
    if (seen.has(mp3)) continue;
    seen.add(mp3);
    results.push({
      id: `mi_${Buffer.from(m[1]).toString("base64url").slice(0, 16)}`,
      title: decodeHtmlEntities(m[2]).trim(),
      mp3,
    });
  }
  return results;
}

const MAX_AUDIO_BYTES = 10 * 1024 * 1024; // 10 MB
const ALLOWED_EXTS = new Set([".mp3", ".wav", ".ogg", ".m4a", ".webm", ".aac"]);

const DEFAULT_SOUNDBOARD_CONFIG = {
  enabled: true,
  masterVolume: 85,
  outputTarget: "both", // "obs" | "electron" | "both"
  allowOverlap: true,
  showOverlayBadge: true,
  clips: [],
};

/**
 * Soundboard Service (#1):
 * Manages local audio clips, manual/hotkey triggers, and automatic event triggers.
 */
export class SoundboardService {
  constructor({ localConfig, sseHub }) {
    this.localConfig = localConfig;
    this.sseHub = sseHub;
    this.configPath = path.resolve(localConfig.rootPath, "soundboard-config.json");
    this.audioDir = path.resolve(localConfig.rootPath, "soundboard");
    if (!existsSync(this.audioDir)) {
      mkdirSync(this.audioDir, { recursive: true });
    }
    this.config = this.loadConfig();
    this.lastPlayedAt = new Map();

    this.sseHub.registerSnapshotProvider("soundboard", () => this.getPublicState());
  }

  loadConfig() {
    const saved = this.localConfig.readJSON(this.configPath, null);
    if (!saved || typeof saved !== "object") {
      this.localConfig.writeJSON(this.configPath, DEFAULT_SOUNDBOARD_CONFIG);
      return { ...DEFAULT_SOUNDBOARD_CONFIG, clips: [] };
    }
    return {
      ...DEFAULT_SOUNDBOARD_CONFIG,
      ...saved,
      masterVolume: Math.max(0, Math.min(100, Number(saved.masterVolume ?? 85) || 0)),
      outputTarget: ["obs", "electron", "both"].includes(saved.outputTarget) ? saved.outputTarget : "both",
      clips: Array.isArray(saved.clips) ? saved.clips : [],
    };
  }

  persist() {
    this.localConfig.writeJSON(this.configPath, this.config);
    this.sseHub.broadcast("soundboard", "config", this.getPublicState());
  }

  getPublicState() {
    return {
      enabled: this.config.enabled,
      masterVolume: this.config.masterVolume,
      outputTarget: this.config.outputTarget,
      allowOverlap: this.config.allowOverlap,
      showOverlayBadge: this.config.showOverlayBadge,
      clips: this.config.clips.map((clip) => ({
        ...clip,
        sourceType: clip.sourceType || (clip.remoteUrl ? "myinstants" : "local"),
        audioUrl: clip.remoteUrl || `/config/soundboard/audio/${encodeURIComponent(clip.id)}`,
      })),
    };
  }

  updateSettings(partial = {}) {
    if (partial.enabled !== undefined) this.config.enabled = Boolean(partial.enabled);
    if (partial.masterVolume !== undefined) {
      this.config.masterVolume = Math.max(0, Math.min(100, Number(partial.masterVolume) || 0));
    }
    if (["obs", "electron", "both"].includes(partial.outputTarget)) {
      this.config.outputTarget = partial.outputTarget;
    }
    if (partial.allowOverlap !== undefined) this.config.allowOverlap = Boolean(partial.allowOverlap);
    if (partial.showOverlayBadge !== undefined) this.config.showOverlayBadge = Boolean(partial.showOverlayBadge);
    this.persist();
    return this.getPublicState();
  }

  async addClipFromUpload(file, meta = {}) {
    if (!file) throw new Error("Audio file is required");
    const origName = String(file.name || "sound.mp3");
    const ext = path.extname(origName).toLowerCase();
    if (!ALLOWED_EXTS.has(ext)) {
      throw new Error(`Format audio tidak didukung (${ext}). Gunakan MP3, WAV, OGG, M4A, atau WEBM.`);
    }
    if (Number(file.size || 0) > MAX_AUDIO_BYTES) {
      throw new Error("Ukuran file audio maksimal 10 MB.");
    }

    const id = `sb_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
    const filename = `${id}${ext}`;
    const targetPath = path.join(this.audioDir, filename);

    await file.mv(targetPath);

    const clip = {
      id,
      name: String(meta.name || path.basename(origName, ext) || "New Sound").trim().slice(0, 80),
      sourceType: "local",
      filename,
      remoteUrl: "",
      mimeType: String(file.mimetype || "audio/mpeg"),
      size: Number(file.size || 0),
      volume: Math.max(0, Math.min(100, Number(meta.volume ?? 100) || 100)),
      hotkey: String(meta.hotkey || "").trim().slice(0, 32),
      color: String(meta.color || "#7c3aed").trim(),
      triggerType: String(meta.triggerType || "manual").trim().toLowerCase(), // manual | command | gift | follow | like | share | subscribe | donation | goal
      triggerValue: String(meta.triggerValue || "").trim(),
      cooldownMs: Math.max(0, Math.min(600000, Number(meta.cooldownMs ?? 1500) || 0)),
      createdAt: Date.now(),
    };

    this.config.clips.push(clip);
    this.persist();
    return {
      ...clip,
      audioUrl: `/config/soundboard/audio/${encodeURIComponent(clip.id)}`,
    };
  }

  addClipFromRemoteUrl(payload = {}) {
    const remoteUrl = String(payload.remoteUrl || payload.mp3 || payload.url || "").trim();
    if (!/^https?:\/\//i.test(remoteUrl)) {
      throw new Error("URL audio tidak valid.");
    }

    const id = `sb_web_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
    const clip = {
      id,
      name: String(payload.name || payload.title || "Web Sound").trim().slice(0, 80),
      sourceType: "myinstants",
      filename: "",
      remoteUrl,
      mimeType: "audio/mpeg",
      size: 0,
      volume: Math.max(0, Math.min(100, Number(payload.volume ?? 100) || 100)),
      hotkey: String(payload.hotkey || "").trim().slice(0, 32),
      color: String(payload.color || "#0ea5e9").trim(),
      triggerType: String(payload.triggerType || "manual").trim().toLowerCase(),
      triggerValue: String(payload.triggerValue || "").trim(),
      cooldownMs: Math.max(0, Math.min(600000, Number(payload.cooldownMs ?? 1500) || 0)),
      createdAt: Date.now(),
    };

    this.config.clips.push(clip);
    this.persist();
    return {
      ...clip,
      audioUrl: clip.remoteUrl,
    };
  }

  updateClip(id, patch = {}) {
    const idx = this.config.clips.findIndex((c) => c.id === id);
    if (idx === -1) return null;
    const prev = this.config.clips[idx];
    const next = {
      ...prev,
      name: patch.name !== undefined ? String(patch.name).trim().slice(0, 80) || prev.name : prev.name,
      volume: patch.volume !== undefined ? Math.max(0, Math.min(100, Number(patch.volume) || 0)) : prev.volume,
      hotkey: patch.hotkey !== undefined ? String(patch.hotkey).trim().slice(0, 32) : prev.hotkey,
      color: patch.color !== undefined ? String(patch.color).trim() : prev.color,
      triggerType: patch.triggerType !== undefined ? String(patch.triggerType).trim().toLowerCase() : prev.triggerType,
      triggerValue: patch.triggerValue !== undefined ? String(patch.triggerValue).trim() : prev.triggerValue,
      cooldownMs: patch.cooldownMs !== undefined ? Math.max(0, Math.min(600000, Number(patch.cooldownMs) || 0)) : prev.cooldownMs,
    };
    this.config.clips[idx] = next;
    this.persist();
    return {
      ...next,
      audioUrl: next.remoteUrl || `/config/soundboard/audio/${encodeURIComponent(next.id)}`,
    };
  }

  deleteClip(id) {
    const idx = this.config.clips.findIndex((c) => c.id === id);
    if (idx === -1) return false;
    const [removed] = this.config.clips.splice(idx, 1);
    if (removed.filename) {
      try {
        const filePath = path.join(this.audioDir, removed.filename);
        if (existsSync(filePath)) unlinkSync(filePath);
      } catch {}
    }
    this.persist();
    return true;
  }

  playClip(id, { triggeredBy = "manual", force = false } = {}) {
    if (!this.config.enabled && !force) {
      return { ok: false, reason: "Soundboard disabled" };
    }
    const clip = this.config.clips.find((c) => c.id === id);
    if (!clip) {
      return { ok: false, reason: "Clip not found" };
    }

    let audioUrl = "";
    if (clip.remoteUrl) {
      audioUrl = clip.remoteUrl;
    } else {
      const filePath = path.join(this.audioDir, clip.filename);
      if (!existsSync(filePath)) {
        return { ok: false, reason: "Audio file missing on disk" };
      }
      audioUrl = `/config/soundboard/audio/${encodeURIComponent(clip.id)}`;
    }

    const now = Date.now();
    const last = this.lastPlayedAt.get(clip.id) || 0;
    if (!force && clip.cooldownMs > 0 && now - last < clip.cooldownMs) {
      return { ok: false, reason: "Cooldown active" };
    }
    this.lastPlayedAt.set(clip.id, now);

    const effectiveVolume = Math.max(
      0,
      Math.min(1, ((this.config.masterVolume || 100) / 100) * ((clip.volume ?? 100) / 100))
    );

    const payload = {
      playId: `play_${now}_${Math.random().toString(36).slice(2, 7)}`,
      clipId: clip.id,
      name: clip.name,
      color: clip.color,
      audioUrl,
      volume: effectiveVolume,
      allowOverlap: this.config.allowOverlap,
      outputTarget: this.config.outputTarget,
      showOverlayBadge: this.config.showOverlayBadge,
      triggeredBy,
      timestamp: now,
    };

    this.sseHub.broadcast("soundboard", "play", payload);
    return { ok: true, payload };
  }

  stopAll() {
    this.sseHub.broadcast("soundboard", "stop", { timestamp: Date.now() });
    return { ok: true };
  }

  handleEventTrigger(eventType, matchValue = "", triggeredBy = "event") {
    if (!this.config.enabled) return;
    const normalizedType = String(eventType || "").toLowerCase();
    const normalizedVal = String(matchValue || "").trim().toLowerCase();

    for (const clip of this.config.clips) {
      if (clip.triggerType !== normalizedType) continue;
      const expected = String(clip.triggerValue || "").trim().toLowerCase();
      if (normalizedType === "command") {
        if (!expected) continue;
        if (normalizedVal === expected || normalizedVal.startsWith(`${expected} `)) {
          this.playClip(clip.id, { triggeredBy });
        }
      } else if (normalizedType === "gift") {
        if (!expected || normalizedVal === expected) {
          this.playClip(clip.id, { triggeredBy });
        }
      } else {
        // follow | like | share | subscribe | donation | goal
        if (!expected || normalizedVal === expected) {
          this.playClip(clip.id, { triggeredBy });
        }
      }
    }
  }

  registerRoutes(router) {
    router.get("/soundboard/state", (_req, res) => {
      return res.json({ status: "success", ...this.getPublicState() });
    });

    router.post("/soundboard/config", (req, res) => {
      const state = this.updateSettings(req.body || {});
      return res.json({ status: "success", ...state });
    });

    router.post("/soundboard/upload", async (req, res) => {
      try {
        const file = req.files?.audio || req.files?.file;
        const clip = await this.addClipFromUpload(file, req.body || {});
        return res.json({ status: "success", clip });
      } catch (err) {
        return res.status(400).json({ status: "error", message: err?.message || "Upload failed" });
      }
    });

    router.get("/soundboard/myinstants", async (req, res) => {
      try {
        const mode = String(req.query?.mode || (req.query?.q ? "search" : "trending")).toLowerCase();
        const q = String(req.query?.q || "").trim();
        const region = String(req.query?.region || "id").trim();
        const results = await fetchMyInstantsSounds({ mode, q, region, limit: 24 });
        return res.json({ status: "success", results });
      } catch (err) {
        return res.status(502).json({ status: "error", message: err?.message || "Gagal mengambil suara dari MyInstants" });
      }
    });

    router.post("/soundboard/add-url", (req, res) => {
      try {
        const clip = this.addClipFromRemoteUrl(req.body || {});
        return res.json({ status: "success", clip });
      } catch (err) {
        return res.status(400).json({ status: "error", message: err?.message || "Gagal menambah suara web" });
      }
    });

    router.put("/soundboard/clips/:id", (req, res) => {
      const clip = this.updateClip(req.params.id, req.body || {});
      if (!clip) return res.status(404).json({ status: "error", message: "Clip not found" });
      return res.json({ status: "success", clip });
    });

    router.delete("/soundboard/clips/:id", (req, res) => {
      const removed = this.deleteClip(req.params.id);
      if (!removed) return res.status(404).json({ status: "error", message: "Clip not found" });
      return res.json({ status: "success" });
    });

    router.post("/soundboard/delete-clip", (req, res) => {
      const removed = this.deleteClip(String(req.body?.id || ""));
      if (!removed) return res.status(404).json({ status: "error", message: "Clip not found" });
      return res.json({ status: "success", ...this.getPublicState() });
    });

    router.post("/soundboard/play/:id", (req, res) => {
      const result = this.playClip(req.params.id, {
        triggeredBy: String(req.body?.triggeredBy || "manual"),
        force: req.body?.force !== false,
      });
      if (!result.ok) {
        return res.status(400).json({ status: "error", message: result.reason });
      }
      return res.json({ status: "success", ...result });
    });

    router.post("/soundboard/stop", (_req, res) => {
      this.stopAll();
      return res.json({ status: "success" });
    });

    router.get("/soundboard/audio/:id", (req, res) => {
      const clip = this.config.clips.find((c) => c.id === req.params.id);
      if (!clip) return res.status(404).send("Not Found");
      const filePath = path.join(this.audioDir, clip.filename);
      if (!existsSync(filePath)) return res.status(404).send("File Missing");
      res.setHeader("Cache-Control", "public, max-age=86400");
      return res.sendFile(filePath);
    });
  }
}
