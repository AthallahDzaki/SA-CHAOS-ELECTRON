import path from "path";

const DEFAULT_SUBATHON_STATE = {
  title: "SA-CHAOS SUBATHON",
  status: "idle", // "idle" | "running" | "paused" | "ended"
  remainingSeconds: 3600,
  totalAddedSeconds: 0,
  elapsedSeconds: 0,
  initialSeconds: 3600,
  maxCapSeconds: 0, // 0 = unlimited
  theme: "neon", // "neon" | "minimal" | "fire"
  accentColor: "#f43f5e",
  rules: {
    enabled: true,
    coinsPerStep: 10,
    secondsPerCoinsStep: 30,
    secondsPerFollow: 15,
    likesPerStep: 100,
    secondsPerLikesStep: 10,
    secondsPerRepost: 20,
    secondsPerSubscriber: 300,
    donationAmountPerStep: 10000,
    secondsPerDonationStep: 60,
  },
  buffers: {
    coins: 0,
    likes: 0,
    donationAmount: 0,
  },
  recentEvents: [],
};

/**
 * Subathon Timer Service (#4):
 * Countdown timer that automatically adds time from TikTok Live events & Donations.
 */
export class SubathonService {
  constructor({ localConfig, sseHub }) {
    this.localConfig = localConfig;
    this.sseHub = sseHub;
    this.storagePath = path.resolve(localConfig.rootPath, "subathon-state.json");
    this.state = this.loadState();
    this.tickCounter = 0;

    // Never auto-run on cold boot if app crashed mid-run; resume in paused state so streamer stays in control
    if (this.state.status === "running") {
      this.state.status = "paused";
      this.persist();
    }

    this.sseHub.registerSnapshotProvider("subathon", () => this.getPublicState());

    this.tickTimer = setInterval(() => {
      this.onTick();
    }, 1000);
    if (this.tickTimer.unref) {
      this.tickTimer.unref();
    }
  }

  loadState() {
    const saved = this.localConfig.readJSON(this.storagePath, null);
    if (!saved || typeof saved !== "object") {
      const init = JSON.parse(JSON.stringify(DEFAULT_SUBATHON_STATE));
      this.localConfig.writeJSON(this.storagePath, init);
      return init;
    }
    return {
      ...DEFAULT_SUBATHON_STATE,
      ...saved,
      rules: {
        ...DEFAULT_SUBATHON_STATE.rules,
        ...(saved.rules || {}),
      },
      buffers: {
        ...DEFAULT_SUBATHON_STATE.buffers,
        ...(saved.buffers || {}),
      },
      recentEvents: Array.isArray(saved.recentEvents) ? saved.recentEvents.slice(0, 20) : [],
    };
  }

  persist() {
    this.localConfig.writeJSON(this.storagePath, this.state);
  }

  getPublicState() {
    return {
      title: this.state.title,
      status: this.state.status,
      remainingSeconds: Math.max(0, Math.floor(this.state.remainingSeconds)),
      totalAddedSeconds: Math.max(0, Math.floor(this.state.totalAddedSeconds)),
      elapsedSeconds: Math.max(0, Math.floor(this.state.elapsedSeconds)),
      initialSeconds: this.state.initialSeconds,
      maxCapSeconds: this.state.maxCapSeconds,
      theme: this.state.theme,
      accentColor: this.state.accentColor,
      rules: this.state.rules,
      recentEvents: this.state.recentEvents.slice(0, 12),
      serverTime: Date.now(),
    };
  }

  onTick() {
    if (this.state.status !== "running") return;

    if (this.state.remainingSeconds <= 1) {
      this.state.remainingSeconds = 0;
      this.state.elapsedSeconds += 1;
      this.state.status = "ended";
      this.persist();
      this.sseHub.broadcast("subathon", "ended", this.getPublicState());
      return;
    }

    this.state.remainingSeconds -= 1;
    this.state.elapsedSeconds += 1;
    this.tickCounter++;

    if (this.tickCounter % 5 === 0) {
      this.persist();
    }

    this.sseHub.broadcast("subathon", "tick", this.getPublicState());
  }

  updateConfig(partial = {}) {
    if (partial.title !== undefined) this.state.title = String(partial.title || "SUBATHON").trim().slice(0, 80);
    if (partial.initialSeconds !== undefined) {
      this.state.initialSeconds = Math.max(60, Math.min(864000, Number(partial.initialSeconds) || 3600));
    }
    if (partial.maxCapSeconds !== undefined) {
      this.state.maxCapSeconds = Math.max(0, Math.min(8640000, Number(partial.maxCapSeconds) || 0));
    }
    if (["neon", "minimal", "fire"].includes(partial.theme)) {
      this.state.theme = partial.theme;
    }
    if (partial.accentColor) {
      this.state.accentColor = String(partial.accentColor).trim();
    }
    if (partial.rules && typeof partial.rules === "object") {
      const r = partial.rules;
      this.state.rules = {
        ...this.state.rules,
        enabled: r.enabled !== undefined ? Boolean(r.enabled) : this.state.rules.enabled,
        coinsPerStep: Math.max(1, Number(r.coinsPerStep ?? this.state.rules.coinsPerStep) || 10),
        secondsPerCoinsStep: Math.max(0, Number(r.secondsPerCoinsStep ?? this.state.rules.secondsPerCoinsStep) || 0),
        secondsPerFollow: Math.max(0, Number(r.secondsPerFollow ?? this.state.rules.secondsPerFollow) || 0),
        likesPerStep: Math.max(1, Number(r.likesPerStep ?? this.state.rules.likesPerStep) || 100),
        secondsPerLikesStep: Math.max(0, Number(r.secondsPerLikesStep ?? this.state.rules.secondsPerLikesStep) || 0),
        secondsPerRepost: Math.max(0, Number(r.secondsPerRepost ?? this.state.rules.secondsPerRepost) || 0),
        secondsPerSubscriber: Math.max(0, Number(r.secondsPerSubscriber ?? this.state.rules.secondsPerSubscriber) || 0),
        donationAmountPerStep: Math.max(
          100,
          Number(r.donationAmountPerStep ?? this.state.rules.donationAmountPerStep) || 10000
        ),
        secondsPerDonationStep: Math.max(
          0,
          Number(r.secondsPerDonationStep ?? this.state.rules.secondsPerDonationStep) || 0
        ),
      };
    }

    this.persist();
    this.sseHub.broadcast("subathon", "update", this.getPublicState());
    return this.getPublicState();
  }

  start() {
    if (this.state.remainingSeconds <= 0) {
      this.state.remainingSeconds = this.state.initialSeconds;
    }
    this.state.status = "running";
    this.persist();
    this.sseHub.broadcast("subathon", "update", this.getPublicState());
    return this.getPublicState();
  }

  pause() {
    if (this.state.status === "running") {
      this.state.status = "paused";
      this.persist();
      this.sseHub.broadcast("subathon", "update", this.getPublicState());
    }
    return this.getPublicState();
  }

  reset(customInitialSeconds = null) {
    if (customInitialSeconds !== null && customInitialSeconds !== undefined) {
      this.state.initialSeconds = Math.max(60, Number(customInitialSeconds) || this.state.initialSeconds);
    }
    this.state.status = "idle";
    this.state.remainingSeconds = this.state.initialSeconds;
    this.state.totalAddedSeconds = 0;
    this.state.elapsedSeconds = 0;
    this.state.buffers = { coins: 0, likes: 0, donationAmount: 0 };
    this.state.recentEvents = [];
    this.persist();
    this.sseHub.broadcast("subathon", "update", this.getPublicState());
    return this.getPublicState();
  }

  addTime(seconds, { reason = "manual", user = "Host" } = {}) {
    const delta = Math.round(Number(seconds) || 0);
    if (delta === 0) return this.getPublicState();

    let nextRemaining = Math.max(0, this.state.remainingSeconds + delta);
    if (delta > 0 && this.state.maxCapSeconds > 0) {
      nextRemaining = Math.min(this.state.maxCapSeconds, nextRemaining);
    }
    const actualDelta = nextRemaining - this.state.remainingSeconds;
    this.state.remainingSeconds = nextRemaining;

    if (actualDelta > 0) {
      this.state.totalAddedSeconds += actualDelta;
      if (this.state.status === "ended") {
        this.state.status = "running";
      }
    }

    const evt = {
      id: `sub_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      secondsAdded: actualDelta,
      reason,
      user: String(user || "Viewer"),
      timestamp: Date.now(),
    };
    this.state.recentEvents.unshift(evt);
    if (this.state.recentEvents.length > 20) {
      this.state.recentEvents.length = 20;
    }

    this.persist();
    this.sseHub.broadcast("subathon", "added", {
      event: evt,
      state: this.getPublicState(),
    });
    return this.getPublicState();
  }

  handleEvent(eventType, amount = 1, user = "Viewer") {
    if (!this.state.rules?.enabled) return;
    if (this.state.status !== "running") return;

    const r = this.state.rules;
    const type = String(eventType || "").toLowerCase();
    const qty = Number(amount) || 0;
    if (qty <= 0) return;

    if (type === "coins" && r.secondsPerCoinsStep > 0) {
      this.state.buffers.coins += qty;
      const steps = Math.floor(this.state.buffers.coins / r.coinsPerStep);
      if (steps > 0) {
        this.state.buffers.coins -= steps * r.coinsPerStep;
        this.addTime(steps * r.secondsPerCoinsStep, { reason: `${qty} Coins`, user });
      }
    } else if (type === "like" && r.secondsPerLikesStep > 0) {
      this.state.buffers.likes += qty;
      const steps = Math.floor(this.state.buffers.likes / r.likesPerStep);
      if (steps > 0) {
        this.state.buffers.likes -= steps * r.likesPerStep;
        this.addTime(steps * r.secondsPerLikesStep, { reason: `${steps * r.likesPerStep} Likes`, user });
      }
    } else if (type === "follow" && r.secondsPerFollow > 0) {
      this.addTime(r.secondsPerFollow * qty, { reason: "New Follow", user });
    } else if (type === "repost" && r.secondsPerRepost > 0) {
      this.addTime(r.secondsPerRepost * qty, { reason: "Repost/Share", user });
    } else if (type === "subscriber" && r.secondsPerSubscriber > 0) {
      this.addTime(r.secondsPerSubscriber * qty, { reason: "New Subscriber", user });
    } else if (type === "donation" && r.secondsPerDonationStep > 0) {
      this.state.buffers.donationAmount += qty;
      const steps = Math.floor(this.state.buffers.donationAmount / r.donationAmountPerStep);
      if (steps > 0) {
        this.state.buffers.donationAmount -= steps * r.donationAmountPerStep;
        this.addTime(steps * r.secondsPerDonationStep, {
          reason: `Donasi Rp${Math.round(qty).toLocaleString("id-ID")}`,
          user,
        });
      }
    }
  }

  registerRoutes(router) {
    router.get("/subathon/state", (_req, res) => {
      return res.json({ status: "success", ...this.getPublicState() });
    });

    router.post("/subathon/config", (req, res) => {
      const state = this.updateConfig(req.body || {});
      return res.json({ status: "success", ...state });
    });

    router.post("/subathon/start", (_req, res) => {
      return res.json({ status: "success", ...this.start() });
    });

    router.post("/subathon/pause", (_req, res) => {
      return res.json({ status: "success", ...this.pause() });
    });

    router.post("/subathon/reset", (req, res) => {
      return res.json({ status: "success", ...this.reset(req.body?.initialSeconds) });
    });

    router.post("/subathon/add-time", (req, res) => {
      const seconds = Number(req.body?.seconds || 0);
      const reason = String(req.body?.reason || "Manual Adjustment");
      const user = String(req.body?.user || "Host");
      return res.json({ status: "success", ...this.addTime(seconds, { reason, user }) });
    });
  }

  destroy() {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    this.persist();
  }
}
