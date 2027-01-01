import path from "path";

const DEFAULT_CONFIG = {
  enabled: false,
  effectId: "",
  effectName: "",
  cooldownSeconds: 10,
  dedupeUser: true,
  showOverlayAlert: true,
  durationSeconds: 5,
  accentColor: "#ec4899",
};

/**
 * New Follower -> Do Effect Service.
 * Executes a configured Chaos Effect whenever a new TikTok Live follower arrives,
 * with global cooldown, per-live user deduplication, and optional OBS alert overlay.
 */
export class FollowerEffectService {
  constructor({ localConfig, sseHub, onExecuteEffect = null }) {
    this.localConfig = localConfig;
    this.sseHub = sseHub;
    this.onExecuteEffect = typeof onExecuteEffect === "function" ? onExecuteEffect : null;
    this.configPath = path.resolve(localConfig.rootPath, "follower-effect-config.json");
    this.config = this.loadConfig();

    this.lastTriggeredAt = 0;
    this.seenFollowers = new Set();
    this.recentFollowers = [];
    this.totalTriggered = 0;

    this.sseHub.registerSnapshotProvider("follower", () => this.getPublicState());
  }

  loadConfig() {
    const saved = this.localConfig.readJSON(this.configPath, null);
    if (!saved || typeof saved !== "object") {
      this.localConfig.writeJSON(this.configPath, DEFAULT_CONFIG);
      return { ...DEFAULT_CONFIG };
    }
    return this.normalizeConfig({ ...DEFAULT_CONFIG, ...saved });
  }

  normalizeConfig(raw = {}) {
    return {
      enabled: Boolean(raw.enabled),
      effectId: String(raw.effectId || "").trim(),
      effectName: String(raw.effectName || "").trim().slice(0, 80),
      cooldownSeconds: Math.max(0, Math.min(3600, Math.round(Number(raw.cooldownSeconds ?? 10) || 0))),
      dedupeUser: raw.dedupeUser !== undefined ? Boolean(raw.dedupeUser) : true,
      showOverlayAlert: raw.showOverlayAlert !== undefined ? Boolean(raw.showOverlayAlert) : true,
      durationSeconds: Math.max(2, Math.min(20, Math.round(Number(raw.durationSeconds ?? 5) || 5))),
      accentColor: String(raw.accentColor || DEFAULT_CONFIG.accentColor).trim() || DEFAULT_CONFIG.accentColor,
    };
  }

  saveConfig(partial = {}) {
    this.config = this.normalizeConfig({ ...this.config, ...partial });
    this.localConfig.writeJSON(this.configPath, this.config);
    this.sseHub.broadcast("follower", "update", this.getPublicState());
    return this.getPublicState();
  }

  resetSession() {
    this.seenFollowers.clear();
    this.recentFollowers = [];
    this.totalTriggered = 0;
    this.sseHub.broadcast("follower", "update", this.getPublicState());
  }

  handleNewFollower({ uniqueId = "", nickname = "", avatarUrl = "", force = false } = {}) {
    if (!force && !this.config.enabled) {
      return { ok: false, reason: "Follower effect disabled" };
    }

    const userKey = String(uniqueId || nickname || "").trim().toLowerCase();
    const displayName = String(nickname || uniqueId || "Follower Baru").trim().slice(0, 48);

    if (!force && this.config.dedupeUser && userKey) {
      if (this.seenFollowers.has(userKey)) {
        return { ok: false, reason: "Duplicate follower in current live" };
      }
      this.seenFollowers.add(userKey);
    }

    const now = Date.now();
    const cooldownMs = (this.config.cooldownSeconds || 0) * 1000;
    if (!force && cooldownMs > 0 && now - this.lastTriggeredAt < cooldownMs) {
      return { ok: false, reason: "Cooldown active" };
    }
    this.lastTriggeredAt = now;

    const effectId = this.config.effectId;
    const effectName = this.config.effectName || (effectId === "random" ? "Random Chaos Effect" : effectId);

    if (effectId && this.onExecuteEffect) {
      try {
        this.onExecuteEffect(
          { id: effectId, name: effectName },
          { sender: displayName, uniqueId, source: "follow" }
        );
      } catch (err) {
        console.warn("[FollowerEffect] Failed to execute effect:", err?.message || err);
      }
    }

    const entry = {
      id: `fol_${now}_${Math.random().toString(36).slice(2, 6)}`,
      uniqueId: String(uniqueId || userKey || "follower"),
      nickname: displayName,
      avatarUrl: String(avatarUrl || ""),
      effectId,
      effectName,
      durationSeconds: this.config.durationSeconds,
      accentColor: this.config.accentColor,
      timestamp: now,
    };

    this.totalTriggered += 1;
    this.recentFollowers.unshift(entry);
    if (this.recentFollowers.length > 20) this.recentFollowers.length = 20;

    if (this.config.showOverlayAlert || force) {
      this.sseHub.broadcast("follower", "alert", entry);
    }
    this.sseHub.broadcast("follower", "update", this.getPublicState());

    return { ok: true, entry };
  }

  getPublicState() {
    return {
      config: { ...this.config },
      totalTriggered: this.totalTriggered,
      recentFollowers: this.recentFollowers.slice(0, 10),
    };
  }

  registerRoutes(router) {
    router.get("/follower-effect/state", (_req, res) => {
      return res.json({ status: "success", ...this.getPublicState() });
    });

    router.post("/follower-effect/config", (req, res) => {
      return res.json({ status: "success", ...this.saveConfig(req.body || {}) });
    });

    router.post("/follower-effect/test", (req, res) => {
      const result = this.handleNewFollower({
        uniqueId: String(req.body?.uniqueId || "follower_test"),
        nickname: String(req.body?.nickname || "Follower Baru"),
        force: true,
      });
      return res.json({ status: "success", ...result, ...this.getPublicState() });
    });
  }
}
