import path from "path";

const DEFAULT_CONFIG = {
  enabled: true,
  title: "Top Give Coin",
  maxDisplay: 5,
  theme: "modern", // "modern" | "neon" | "compact" | "gold"
  accentColor: "#f59e0b",
  showAvatars: true,
  showGiftCount: true,
  autoResetOnNewLive: true,
};

/**
 * Top Gifter (Top Give Coin) Service for Current Live Session.
 * Tracks cumulative coins gifted per viewer in the current live and broadcasts to OBS overlay.
 */
export class TopGifterService {
  constructor({ localConfig, sseHub }) {
    this.localConfig = localConfig;
    this.sseHub = sseHub;
    this.configPath = path.resolve(localConfig.rootPath, "top-gifter-config.json");
    this.config = this.loadConfig();

    // In-memory current live session leaderboard
    this.gifters = new Map();
    this.sessionStartedAt = Date.now();
    this.liveUsername = "";
    this.totalLiveCoins = 0;

    this.sseHub.registerSnapshotProvider("top_gifter", () => this.getPublicState());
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
      enabled: raw.enabled !== undefined ? Boolean(raw.enabled) : true,
      title: String(raw.title || DEFAULT_CONFIG.title).trim().slice(0, 60) || DEFAULT_CONFIG.title,
      maxDisplay: Math.max(1, Math.min(20, Math.round(Number(raw.maxDisplay) || 5))),
      theme: ["modern", "neon", "compact", "gold"].includes(raw.theme) ? raw.theme : "modern",
      accentColor: String(raw.accentColor || DEFAULT_CONFIG.accentColor).trim() || DEFAULT_CONFIG.accentColor,
      showAvatars: raw.showAvatars !== undefined ? Boolean(raw.showAvatars) : true,
      showGiftCount: raw.showGiftCount !== undefined ? Boolean(raw.showGiftCount) : true,
      autoResetOnNewLive: raw.autoResetOnNewLive !== undefined ? Boolean(raw.autoResetOnNewLive) : true,
    };
  }

  saveConfig(partial = {}) {
    this.config = this.normalizeConfig({ ...this.config, ...partial });
    this.localConfig.writeJSON(this.configPath, this.config);
    this.broadcastUpdate();
    return this.getPublicState();
  }

  onLiveConnected(username = "") {
    const clean = String(username || "").trim().toLowerCase();
    if (this.config.autoResetOnNewLive && (!this.liveUsername || this.liveUsername !== clean || this.gifters.size > 0)) {
      this.resetSession({ liveUsername: clean });
    } else if (clean) {
      this.liveUsername = clean;
    }
  }

  recordGift({ uniqueId = "", nickname = "", avatarUrl = "", giftName = "", coins = 0, repeatCount = 1 } = {}) {
    const totalCoins = Math.max(0, Math.round(Number(coins) || 0));
    if (totalCoins <= 0) return null;

    const key = String(uniqueId || nickname || "anonymous").trim().toLowerCase();
    const displayName = String(nickname || uniqueId || "Gifter").trim().slice(0, 48);
    const prev = this.gifters.get(key) || {
      uniqueId: String(uniqueId || key),
      nickname: displayName,
      avatarUrl: String(avatarUrl || ""),
      totalCoins: 0,
      giftCount: 0,
      lastGiftName: "",
      lastGiftAt: 0,
    };

    const next = {
      ...prev,
      nickname: displayName || prev.nickname,
      avatarUrl: String(avatarUrl || prev.avatarUrl || ""),
      totalCoins: prev.totalCoins + totalCoins,
      giftCount: prev.giftCount + Math.max(1, Number(repeatCount) || 1),
      lastGiftName: String(giftName || prev.lastGiftName || "Gift"),
      lastGiftAt: Date.now(),
    };

    this.gifters.set(key, next);
    this.totalLiveCoins += totalCoins;
    this.broadcastUpdate({ latestGift: { ...next, addedCoins: totalCoins } });
    return next;
  }

  resetSession({ liveUsername = undefined } = {}) {
    this.gifters.clear();
    this.totalLiveCoins = 0;
    this.sessionStartedAt = Date.now();
    if (liveUsername !== undefined) {
      this.liveUsername = String(liveUsername || "").trim().toLowerCase();
    }
    this.broadcastUpdate({ reset: true });
    return this.getPublicState();
  }

  getTopList(limit = null) {
    const max = Math.max(1, Math.min(50, Number(limit || this.config.maxDisplay) || 5));
    return Array.from(this.gifters.values())
      .sort((a, b) => b.totalCoins - a.totalCoins || b.lastGiftAt - a.lastGiftAt)
      .slice(0, max)
      .map((item, index) => ({
        rank: index + 1,
        ...item,
      }));
  }

  getPublicState() {
    return {
      config: { ...this.config },
      totalLiveCoins: this.totalLiveCoins,
      totalGifters: this.gifters.size,
      sessionStartedAt: this.sessionStartedAt,
      liveUsername: this.liveUsername,
      leaders: this.getTopList(this.config.maxDisplay),
    };
  }

  broadcastUpdate(extra = {}) {
    this.sseHub.broadcast("top_gifter", "update", {
      ...this.getPublicState(),
      ...extra,
    });
  }

  registerRoutes(router) {
    router.get("/top-gifter/state", (_req, res) => {
      return res.json({ status: "success", ...this.getPublicState() });
    });

    router.post("/top-gifter/config", (req, res) => {
      return res.json({ status: "success", ...this.saveConfig(req.body || {}) });
    });

    router.post("/top-gifter/reset", (_req, res) => {
      return res.json({ status: "success", ...this.resetSession() });
    });

    router.post("/top-gifter/simulate", (req, res) => {
      const sampleNames = ["SultanBudi", "RajaKoin", "MbaSiti", "BangAlex", "NengLina"];
      const picked = String(req.body?.nickname || sampleNames[Math.floor(Math.random() * sampleNames.length)]);
      const coins = Math.max(1, Number(req.body?.coins) || [10, 50, 100, 299, 500][Math.floor(Math.random() * 5)]);
      this.recordGift({
        uniqueId: String(req.body?.uniqueId || picked.toLowerCase()),
        nickname: picked,
        giftName: String(req.body?.giftName || "Galaxy"),
        coins,
        repeatCount: 1,
      });
      return res.json({ status: "success", ...this.getPublicState() });
    });
  }
}
