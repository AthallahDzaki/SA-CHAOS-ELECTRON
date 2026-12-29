import path from "path";
import crypto from "crypto";

export const GOAL_METRICS = ["like", "follow", "repost", "coins", "subscriber"];

const DEFAULT_GOALS = [
  {
    id: "goal_like",
    title: "Like Goal",
    metric: "like",
    current: 0,
    target: 5000,
    enabled: true,
    autoReset: "reset", // "none" | "reset" | "increment"
    incrementStep: 5000,
    accentColor: "#ec4899",
    actionType: "none", // "none" | "effect" | "soundboard" | "tts"
    actionValue: "",
    completedCount: 0,
    lastCompletedAt: null,
  },
  {
    id: "goal_follow",
    title: "Follow Goal",
    metric: "follow",
    current: 0,
    target: 50,
    enabled: true,
    autoReset: "reset",
    incrementStep: 50,
    accentColor: "#3b82f6",
    actionType: "none",
    actionValue: "",
    completedCount: 0,
    lastCompletedAt: null,
  },
  {
    id: "goal_repost",
    title: "Repost / Share Goal",
    metric: "repost",
    current: 0,
    target: 30,
    enabled: true,
    autoReset: "reset",
    incrementStep: 30,
    accentColor: "#10b981",
    actionType: "none",
    actionValue: "",
    completedCount: 0,
    lastCompletedAt: null,
  },
  {
    id: "goal_coins",
    title: "Coins Goal",
    metric: "coins",
    current: 0,
    target: 1000,
    enabled: true,
    autoReset: "reset",
    incrementStep: 1000,
    accentColor: "#f59e0b",
    actionType: "none",
    actionValue: "",
    completedCount: 0,
    lastCompletedAt: null,
  },
  {
    id: "goal_subscriber",
    title: "New Subscriber Goal",
    metric: "subscriber",
    current: 0,
    target: 10,
    enabled: true,
    autoReset: "reset",
    incrementStep: 10,
    accentColor: "#8b5cf6",
    actionType: "none",
    actionValue: "",
    completedCount: 0,
    lastCompletedAt: null,
  },
];

/**
 * Native Goal System Service (#3):
 * Tracks Like, Follow, Repost (Share), Coins, and New Subscriber goals in real time,
 * broadcasts live progress to /overlay/goal, and triggers game effect / soundboard / TTS on completion.
 */
export class GoalService {
  constructor({ localConfig, sseHub, onTriggerAction = null, onEdited = null }) {
    this.localConfig = localConfig;
    this.sseHub = sseHub;
    this.onTriggerAction = typeof onTriggerAction === "function" ? onTriggerAction : null;
    /** Dipanggil saat daftar goal diubah, bukan saat angkanya naik. */
    this.onEdited = typeof onEdited === "function" ? onEdited : () => {};
    this.storagePath = path.resolve(localConfig.rootPath, "goal-tracker.json");
    this.state = this.loadState();
    this.persistTimer = null;

    this.sseHub.registerSnapshotProvider("goal", () => this.getPublicState());
  }

  loadState() {
    const saved = this.localConfig.readJSON(this.storagePath, null);
    if (!saved || typeof saved !== "object" || !Array.isArray(saved.goals)) {
      const initial = {
        overlayTheme: "modern", // "modern" | "compact" | "neon"
        goals: DEFAULT_GOALS.map((g) => ({ ...g })),
      };
      this.localConfig.writeJSON(this.storagePath, initial);
      return initial;
    }
    return {
      overlayTheme: ["modern", "compact", "neon"].includes(saved.overlayTheme) ? saved.overlayTheme : "modern",
      goals: saved.goals.map((g) => this.normalizeGoal(g)).filter(Boolean),
    };
  }

  normalizeGoal(raw) {
    if (!raw || typeof raw !== "object") return null;
    const metric = GOAL_METRICS.includes(String(raw.metric || "").toLowerCase())
      ? String(raw.metric).toLowerCase()
      : "like";
    const target = Math.max(1, Number(raw.target) || 100);
    return {
      id: String(raw.id || `goal_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`),
      title: String(raw.title || `${metric.toUpperCase()} Goal`).trim().slice(0, 80),
      metric,
      current: Math.max(0, Number(raw.current) || 0),
      target,
      enabled: raw.enabled !== false,
      autoReset: ["none", "reset", "increment"].includes(raw.autoReset) ? raw.autoReset : "reset",
      incrementStep: Math.max(1, Number(raw.incrementStep) || target),
      accentColor: String(raw.accentColor || "#7c3aed").trim(),
      actionType: ["none", "effect", "soundboard", "tts"].includes(raw.actionType) ? raw.actionType : "none",
      actionValue: String(raw.actionValue || "").trim(),
      completedCount: Math.max(0, Number(raw.completedCount) || 0),
      lastCompletedAt: raw.lastCompletedAt || null,
    };
  }

  schedulePersist() {
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.localConfig.writeJSON(this.storagePath, this.state);
    }, 600);
  }

  persistNow() {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    this.localConfig.writeJSON(this.storagePath, this.state);
  }

  getPublicState() {
    return {
      overlayTheme: this.state.overlayTheme,
      metrics: GOAL_METRICS,
      goals: this.state.goals.map((g) => ({
        ...g,
        percentage: Math.min(100, Math.round((g.current / Math.max(1, g.target)) * 100)),
      })),
    };
  }

  recordMetric(metric, delta = 1, meta = {}) {
    const normalizedMetric = String(metric || "").toLowerCase();
    const amount = Number(delta) || 0;
    if (!GOAL_METRICS.includes(normalizedMetric) || amount <= 0) return;

    let changed = false;
    const completedGoals = [];

    for (const goal of this.state.goals) {
      if (!goal.enabled || goal.metric !== normalizedMetric) continue;
      goal.current += amount;
      changed = true;

      let safetyLoop = 0;
      while (goal.current >= goal.target && safetyLoop < 10) {
        safetyLoop++;
        goal.completedCount += 1;
        goal.lastCompletedAt = Date.now();
        completedGoals.push({ ...goal });

        if (this.onTriggerAction && goal.actionType !== "none") {
          try {
            this.onTriggerAction(goal, meta);
          } catch (err) {
            console.warn(`[GoalService] Action error for ${goal.title}:`, err?.message || err);
          }
        }

        if (goal.autoReset === "reset") {
          goal.current = Math.max(0, goal.current - goal.target);
        } else if (goal.autoReset === "increment") {
          goal.target += Math.max(1, Number(goal.incrementStep) || goal.target);
        } else {
          // "none": cap at target and stop looping
          goal.current = goal.target;
          break;
        }
      }
    }

    if (changed) {
      this.schedulePersist();
      this.sseHub.broadcast("goal", "update", this.getPublicState());
      for (const completed of completedGoals) {
        this.sseHub.broadcast("goal", "completed", {
          goal: completed,
          meta,
          timestamp: Date.now(),
        });
      }
    }
  }

  createGoal(payload = {}) {
    const goal = this.normalizeGoal({
      ...payload,
      id: `goal_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`,
    });
    this.state.goals.push(goal);
    this.persistNow();
    this.sseHub.broadcast("goal", "update", this.getPublicState());
    this.onEdited();
    return goal;
  }

  updateGoal(id, patch = {}) {
    const idx = this.state.goals.findIndex((g) => g.id === id);
    if (idx === -1) return null;
    const merged = this.normalizeGoal({ ...this.state.goals[idx], ...patch, id });
    this.state.goals[idx] = merged;
    this.persistNow();
    this.sseHub.broadcast("goal", "update", this.getPublicState());
    this.onEdited();
    return merged;
  }

  deleteGoal(id) {
    const idx = this.state.goals.findIndex((g) => g.id === id);
    if (idx === -1) return false;
    this.state.goals.splice(idx, 1);
    this.persistNow();
    this.sseHub.broadcast("goal", "update", this.getPublicState());
    this.onEdited();
    return true;
  }

  resetGoal(id) {
    if (id === "all") {
      for (const g of this.state.goals) {
        g.current = 0;
      }
    } else {
      const g = this.state.goals.find((item) => item.id === id);
      if (!g) return false;
      g.current = 0;
    }
    this.persistNow();
    this.sseHub.broadcast("goal", "update", this.getPublicState());
    return true;
  }

  registerRoutes(router) {
    router.get("/goals-live/state", (_req, res) => {
      return res.json({ status: "success", ...this.getPublicState() });
    });

    router.post("/goals-live/settings", (req, res) => {
      if (["modern", "compact", "neon"].includes(req.body?.overlayTheme)) {
        this.state.overlayTheme = req.body.overlayTheme;
        this.persistNow();
        this.sseHub.broadcast("goal", "update", this.getPublicState());
      }
      return res.json({ status: "success", ...this.getPublicState() });
    });

    router.post("/goals-live/items", (req, res) => {
      const goal = this.createGoal(req.body || {});
      return res.json({ status: "success", goal, ...this.getPublicState() });
    });

    router.put("/goals-live/items/:id", (req, res) => {
      const goal = this.updateGoal(req.params.id, req.body || {});
      if (!goal) return res.status(404).json({ status: "error", message: "Goal not found" });
      return res.json({ status: "success", goal, ...this.getPublicState() });
    });

    router.delete("/goals-live/items/:id", (req, res) => {
      const ok = this.deleteGoal(req.params.id);
      if (!ok) return res.status(404).json({ status: "error", message: "Goal not found" });
      return res.json({ status: "success", ...this.getPublicState() });
    });

    router.post("/goals-live/items/:id/reset", (req, res) => {
      const ok = this.resetGoal(req.params.id);
      if (!ok) return res.status(404).json({ status: "error", message: "Goal not found" });
      return res.json({ status: "success", ...this.getPublicState() });
    });

    router.post("/goals-live/simulate", (req, res) => {
      const metric = String(req.body?.metric || "like").toLowerCase();
      const amount = Math.max(1, Number(req.body?.amount) || 1);
      this.recordMetric(metric, amount, { simulated: true, user: "Tester" });
      return res.json({ status: "success", ...this.getPublicState() });
    });
  }

  destroy() {
    this.persistNow();
  }
}
