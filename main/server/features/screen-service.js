import path from "path";
import crypto from "crypto";
import { existsSync, mkdirSync, unlinkSync } from "fs";

const MAX_MEDIA_BYTES = 50 * 1024 * 1024; // 50 MB
const VIDEO_EXTS = new Set([".mp4", ".webm", ".mov", ".m4v", ".ogv"]);
const IMAGE_EXTS = new Set([".gif", ".png", ".jpg", ".jpeg", ".webp"]);

const DEFAULT_SCREEN_CONFIG = {
  enabled: true,
  screens: [
    { id: "screen-1", name: "Screen 1" },
    { id: "screen-2", name: "Screen 2" },
  ],
  items: [],
};

function slugifyScreenId(name, fallbackIdx = 1) {
  const base = String(name || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return base || `screen-${fallbackIdx}`;
}

/**
 * Video Screen Alert Service:
 * Manages multiple OBS Browser Source screens (/overlay/screen?id=screen-1, screen-2, ...)
 * and plays configured video/GIF clips when a specific TikTok Gift or live event occurs.
 */
export class ScreenService {
  constructor({ localConfig, sseHub }) {
    this.localConfig = localConfig;
    this.sseHub = sseHub;
    this.configPath = path.resolve(localConfig.rootPath, "screen-config.json");
    this.mediaDir = path.resolve(localConfig.rootPath, "screens");
    if (!existsSync(this.mediaDir)) {
      mkdirSync(this.mediaDir, { recursive: true });
    }
    this.config = this.loadConfig();
    this.lastPlayedAt = new Map();

    this.sseHub.registerSnapshotProvider("screen", () => this.getPublicState());
  }

  loadConfig() {
    const saved = this.localConfig.readJSON(this.configPath, null);
    if (!saved || typeof saved !== "object") {
      const init = JSON.parse(JSON.stringify(DEFAULT_SCREEN_CONFIG));
      this.localConfig.writeJSON(this.configPath, init);
      return init;
    }
    const screens =
      Array.isArray(saved.screens) && saved.screens.length > 0
        ? saved.screens
        : JSON.parse(JSON.stringify(DEFAULT_SCREEN_CONFIG.screens));
    return {
      enabled: saved.enabled !== false,
      screens,
      items: Array.isArray(saved.items) ? saved.items : [],
    };
  }

  persist() {
    this.localConfig.writeJSON(this.configPath, this.config);
    this.sseHub.broadcast("screen", "config", this.getPublicState());
  }

  getPublicState() {
    return {
      enabled: this.config.enabled,
      screens: this.config.screens,
      items: this.config.items.map((item) => ({
        ...item,
        mediaUrl: `/config/screen/media/${encodeURIComponent(item.id)}`,
      })),
    };
  }

  updateSettings(partial = {}) {
    if (partial.enabled !== undefined) this.config.enabled = Boolean(partial.enabled);
    this.persist();
    return this.getPublicState();
  }

  addScreen(name) {
    const idx = this.config.screens.length + 1;
    const cleanName = String(name || `Screen ${idx}`).trim().slice(0, 60) || `Screen ${idx}`;
    const baseId = slugifyScreenId(cleanName, idx);
    let id = baseId;
    let suffix = 2;
    while (this.config.screens.some((s) => s.id === id)) {
      id = `${baseId}-${suffix++}`;
    }
    const screen = { id, name: cleanName };
    this.config.screens.push(screen);
    this.persist();
    return screen;
  }

  deleteScreen(id) {
    if (this.config.screens.length <= 1) {
      throw new Error("Minimal harus ada 1 Screen.");
    }
    const idx = this.config.screens.findIndex((s) => s.id === id);
    if (idx === -1) return false;
    this.config.screens.splice(idx, 1);
    const fallbackScreenId = this.config.screens[0].id;
    for (const item of this.config.items) {
      if (item.screenId === id) {
        item.screenId = fallbackScreenId;
      }
    }
    this.persist();
    return true;
  }

  async addItemFromUpload(file, meta = {}) {
    if (!file) throw new Error("File video/gambar wajib dipilih.");
    const origName = String(file.name || "video.mp4");
    const ext = path.extname(origName).toLowerCase();
    const isVideo = VIDEO_EXTS.has(ext);
    const isImage = IMAGE_EXTS.has(ext);
    if (!isVideo && !isImage) {
      throw new Error(`Format file tidak didukung (${ext}). Gunakan MP4, WEBM, MOV, GIF, PNG, JPG, atau WEBP.`);
    }
    if (Number(file.size || 0) > MAX_MEDIA_BYTES) {
      throw new Error("Ukuran file maksimal 50 MB.");
    }

    const id = `scr_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
    const filename = `${id}${ext}`;
    const targetPath = path.join(this.mediaDir, filename);
    await file.mv(targetPath);

    const screenId = this.config.screens.some((s) => s.id === meta.screenId)
      ? meta.screenId
      : this.config.screens[0]?.id || "screen-1";

    const item = {
      id,
      name: String(meta.name || path.basename(origName, ext) || "Video Alert").trim().slice(0, 80),
      screenId,
      filename,
      mediaType: isVideo ? "video" : "image",
      mimeType: String(file.mimetype || (isVideo ? "video/mp4" : "image/gif")),
      size: Number(file.size || 0),
      triggerType: String(meta.triggerType || "gift").trim().toLowerCase(),
      triggerGiftId: String(meta.triggerGiftId || "").trim(),
      triggerValue: String(meta.triggerValue || "").trim(),
      volume: Math.max(0, Math.min(100, Number(meta.volume ?? 85) || 0)),
      durationSeconds: Math.max(0, Math.min(300, Number(meta.durationSeconds ?? (isImage ? 5 : 0)) || 0)),
      fitMode: meta.fitMode === "cover" ? "cover" : "contain",
      showCaption: meta.showCaption !== "false" && meta.showCaption !== false,
      captionTemplate: String(meta.captionTemplate || "{user} mengirim {trigger}!").trim().slice(0, 140),
      queueMode: meta.queueMode === "interrupt" ? "interrupt" : "queue",
      cooldownMs: Math.max(0, Math.min(600000, Number(meta.cooldownMs ?? 1000) || 0)),
      createdAt: Date.now(),
    };

    this.config.items.push(item);
    this.persist();
    return {
      ...item,
      mediaUrl: `/config/screen/media/${encodeURIComponent(item.id)}`,
    };
  }

  updateItem(id, patch = {}) {
    const idx = this.config.items.findIndex((c) => c.id === id);
    if (idx === -1) return null;
    const prev = this.config.items[idx];
    const next = {
      ...prev,
      name: patch.name !== undefined ? String(patch.name).trim().slice(0, 80) || prev.name : prev.name,
      screenId:
        patch.screenId && this.config.screens.some((s) => s.id === patch.screenId) ? patch.screenId : prev.screenId,
      triggerType: patch.triggerType !== undefined ? String(patch.triggerType).trim().toLowerCase() : prev.triggerType,
      triggerGiftId: patch.triggerGiftId !== undefined ? String(patch.triggerGiftId).trim() : prev.triggerGiftId,
      triggerValue: patch.triggerValue !== undefined ? String(patch.triggerValue).trim() : prev.triggerValue,
      volume: patch.volume !== undefined ? Math.max(0, Math.min(100, Number(patch.volume) || 0)) : prev.volume,
      durationSeconds:
        patch.durationSeconds !== undefined
          ? Math.max(0, Math.min(300, Number(patch.durationSeconds) || 0))
          : prev.durationSeconds,
      fitMode: patch.fitMode === "cover" ? "cover" : patch.fitMode === "contain" ? "contain" : prev.fitMode,
      showCaption: patch.showCaption !== undefined ? Boolean(patch.showCaption) : prev.showCaption,
      captionTemplate:
        patch.captionTemplate !== undefined ? String(patch.captionTemplate).trim().slice(0, 140) : prev.captionTemplate,
      queueMode:
        patch.queueMode === "interrupt" ? "interrupt" : patch.queueMode === "queue" ? "queue" : prev.queueMode,
      cooldownMs:
        patch.cooldownMs !== undefined ? Math.max(0, Math.min(600000, Number(patch.cooldownMs) || 0)) : prev.cooldownMs,
    };
    this.config.items[idx] = next;
    this.persist();
    return {
      ...next,
      mediaUrl: `/config/screen/media/${encodeURIComponent(next.id)}`,
    };
  }

  deleteItem(id) {
    const idx = this.config.items.findIndex((c) => c.id === id);
    if (idx === -1) return false;
    const [removed] = this.config.items.splice(idx, 1);
    try {
      const filePath = path.join(this.mediaDir, removed.filename);
      if (existsSync(filePath)) unlinkSync(filePath);
    } catch {}
    this.persist();
    return true;
  }

  playItem(id, { user = "Tester", triggerLabel = "", force = false } = {}) {
    if (!this.config.enabled && !force) {
      return { ok: false, reason: "Screen Alerts disabled" };
    }
    const item = this.config.items.find((c) => c.id === id);
    if (!item) return { ok: false, reason: "Screen item not found" };

    const filePath = path.join(this.mediaDir, item.filename);
    if (!existsSync(filePath)) {
      return { ok: false, reason: "Media file missing on disk" };
    }

    const now = Date.now();
    const last = this.lastPlayedAt.get(item.id) || 0;
    if (!force && item.cooldownMs > 0 && now - last < item.cooldownMs) {
      return { ok: false, reason: "Cooldown active" };
    }
    this.lastPlayedAt.set(item.id, now);

    const resolvedTrigger = triggerLabel || item.triggerValue || item.name;
    const caption = item.showCaption
      ? String(item.captionTemplate || "{user} mengirim {trigger}!")
          .replace(/\{user\}/gi, String(user || "Viewer"))
          .replace(/\{trigger\}/gi, String(resolvedTrigger))
          .replace(/\{gift\}/gi, String(resolvedTrigger))
      : "";

    const payload = {
      playId: `splay_${now}_${Math.random().toString(36).slice(2, 7)}`,
      itemId: item.id,
      screenId: item.screenId,
      name: item.name,
      mediaType: item.mediaType,
      mediaUrl: `/config/screen/media/${encodeURIComponent(item.id)}`,
      volume: Math.max(0, Math.min(1, (item.volume ?? 85) / 100)),
      durationSeconds: item.durationSeconds || 0,
      fitMode: item.fitMode || "contain",
      queueMode: item.queueMode || "queue",
      caption,
      user: String(user || "Viewer"),
      timestamp: now,
    };

    this.sseHub.broadcast("screen", "play", payload);
    return { ok: true, payload };
  }

  stopScreen(screenId = "all") {
    this.sseHub.broadcast("screen", "stop", { screenId: String(screenId || "all"), timestamp: Date.now() });
    return { ok: true };
  }

  handleEventTrigger(eventType, { giftId = "", giftName = "", matchValue = "", user = "Viewer" } = {}) {
    if (!this.config.enabled) return;
    const normType = String(eventType || "").toLowerCase();
    const normGiftId = String(giftId || "").trim();
    const normGiftName = String(giftName || "").trim().toLowerCase();
    const normMatch = String(matchValue || "").trim().toLowerCase();

    for (const item of this.config.items) {
      if (item.triggerType !== normType) continue;
      const expectedVal = String(item.triggerValue || "").trim().toLowerCase();
      const expectedGiftId = String(item.triggerGiftId || "").trim();

      if (normType === "gift") {
        const idMatches = Boolean(expectedGiftId && normGiftId && expectedGiftId === normGiftId);
        const nameMatches = Boolean(expectedVal && normGiftName && expectedVal === normGiftName);
        const anyGift = !expectedGiftId && !expectedVal;
        if (idMatches || nameMatches || anyGift) {
          this.playItem(item.id, { user, triggerLabel: giftName || `Gift #${giftId}` });
        }
      } else if (normType === "command") {
        if (!expectedVal) continue;
        if (normMatch === expectedVal || normMatch.startsWith(`${expectedVal} `)) {
          this.playItem(item.id, { user, triggerLabel: expectedVal });
        }
      } else {
        if (!expectedVal || normMatch === expectedVal) {
          this.playItem(item.id, { user, triggerLabel: normType });
        }
      }
    }
  }

  registerRoutes(router) {
    router.get("/screen/state", (_req, res) => {
      return res.json({ status: "success", ...this.getPublicState() });
    });

    router.post("/screen/config", (req, res) => {
      return res.json({ status: "success", ...this.updateSettings(req.body || {}) });
    });

    router.post("/screen/screens", (req, res) => {
      const screen = this.addScreen(req.body?.name);
      return res.json({ status: "success", screen, ...this.getPublicState() });
    });

    router.delete("/screen/screens/:id", (req, res) => {
      try {
        const ok = this.deleteScreen(req.params.id);
        if (!ok) return res.status(404).json({ status: "error", message: "Screen not found" });
        return res.json({ status: "success", ...this.getPublicState() });
      } catch (err) {
        return res.status(400).json({ status: "error", message: err?.message || "Cannot delete screen" });
      }
    });

    router.post("/screen/upload", async (req, res) => {
      try {
        const file = req.files?.media || req.files?.video || req.files?.file;
        const item = await this.addItemFromUpload(file, req.body || {});
        return res.json({ status: "success", item, ...this.getPublicState() });
      } catch (err) {
        return res.status(400).json({ status: "error", message: err?.message || "Upload gagal" });
      }
    });

    router.put("/screen/items/:id", (req, res) => {
      const item = this.updateItem(req.params.id, req.body || {});
      if (!item) return res.status(404).json({ status: "error", message: "Item not found" });
      return res.json({ status: "success", item, ...this.getPublicState() });
    });

    router.delete("/screen/items/:id", (req, res) => {
      const ok = this.deleteItem(req.params.id);
      if (!ok) return res.status(404).json({ status: "error", message: "Item not found" });
      return res.json({ status: "success", ...this.getPublicState() });
    });

    router.post("/screen/play/:id", (req, res) => {
      const result = this.playItem(req.params.id, {
        user: String(req.body?.user || "Tester"),
        triggerLabel: String(req.body?.triggerLabel || ""),
        force: req.body?.force !== false,
      });
      if (!result.ok) return res.status(400).json({ status: "error", message: result.reason });
      return res.json({ status: "success", ...result });
    });

    router.post("/screen/stop", (req, res) => {
      this.stopScreen(req.body?.screenId || "all");
      return res.json({ status: "success" });
    });

    router.get("/screen/media/:id", (req, res) => {
      const item = this.config.items.find((c) => c.id === req.params.id);
      if (!item) return res.status(404).send("Not Found");
      const filePath = path.join(this.mediaDir, item.filename);
      if (!existsSync(filePath)) return res.status(404).send("File Missing");
      res.setHeader("Cache-Control", "public, max-age=86400");
      return res.sendFile(filePath);
    });
  }
}
