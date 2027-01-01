import path from "path";
import crypto from "crypto";
import { extractYoutubeInfo } from "../saweria-mediashare-client.js";

const DEFAULT_DONATION_OVERLAY_CONFIG = {
  enabled: true,
  minAmount: 0,
  displayDurationSeconds: 7,
  theme: "saweria", // "saweria" | "neon" | "minimal" | "cyber"
  accentColor: "#f59e0b",
  showPlatformBadge: true,
  playSound: true,
  soundClipId: "",
  enableTts: true,
  ttsTemplate: "{donor} baru saja donasi {amount}. {message}",
  currencyPrefix: "Rp",
  blacklistedWords: [],
  // YouTube MediaShare in HTTP Donation Overlay
  enableYoutubeMedia: true,
  youtubeMaxDurationSeconds: 60,
  youtubeVolume: 80,
};

function formatRupiah(amount, prefix = "Rp") {
  const num = Math.round(Number(amount) || 0);
  return `${prefix}${num.toLocaleString("id-ID")}`;
}

// Accepts plain seconds ("65", "65s") and YouTube's h/m/s form ("1h2m3s", "1m5s").
export function extractYoutubeStartFromUrl(rawUrl) {
  const m = String(rawUrl || "").match(/[?&#](?:t|start)=([0-9hms]+)/i);
  if (!m) return 0;
  const value = m[1].toLowerCase();
  if (/^\d+$/.test(value)) return Number(value);
  const parts = value.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/);
  if (!parts) return 0;
  return Number(parts[1] || 0) * 3600 + Number(parts[2] || 0) * 60 + Number(parts[3] || 0);
}

function stripYoutubeUrls(text) {
  return String(text || "")
    .replace(/https?:\/\/(?:www\.|m\.|music\.)?(?:youtube\.com|youtu\.be)\/\S+/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Donation Overlay Service (#2):
 * Queues and broadcasts real-time donation alerts (Saweria, SociaBuzz, Trakteer, Tako, Bagibagi, Custom)
 * with optional YouTube MediaShare playback to local HTTP OBS Browser Source (/overlay/donation).
 */
export class DonationOverlayService {
  constructor({ localConfig, sseHub, ttsService = null, soundboardService = null }) {
    this.localConfig = localConfig;
    this.sseHub = sseHub;
    this.ttsService = ttsService;
    this.soundboardService = soundboardService;

    this.configPath = path.resolve(localConfig.rootPath, "donation-overlay-config.json");
    this.config = this.loadConfig();

    this.queue = [];
    this.activeAlert = null;
    this.recentDonations = [];
    this.alertTimer = null;

    this.sseHub.registerSnapshotProvider("donation", () => this.getPublicState());
  }

  loadConfig() {
    const saved = this.localConfig.readJSON(this.configPath, null);
    if (!saved || typeof saved !== "object") {
      this.localConfig.writeJSON(this.configPath, DEFAULT_DONATION_OVERLAY_CONFIG);
      return { ...DEFAULT_DONATION_OVERLAY_CONFIG };
    }
    return {
      ...DEFAULT_DONATION_OVERLAY_CONFIG,
      ...saved,
      blacklistedWords: Array.isArray(saved.blacklistedWords) ? saved.blacklistedWords : [],
    };
  }

  saveConfig(partial = {}) {
    const parseWords = (val, fallback) => {
      if (Array.isArray(val)) return val.map((w) => String(w).trim().toLowerCase()).filter(Boolean);
      if (typeof val === "string") {
        return val
          .split(/[,\n]/)
          .map((w) => w.trim().toLowerCase())
          .filter(Boolean);
      }
      return fallback;
    };

    const next = {
      ...this.config,
      enabled: partial.enabled !== undefined ? Boolean(partial.enabled) : this.config.enabled,
      minAmount: partial.minAmount !== undefined ? Math.max(0, Number(partial.minAmount) || 0) : this.config.minAmount,
      displayDurationSeconds:
        partial.displayDurationSeconds !== undefined
          ? Math.max(2, Math.min(30, Number(partial.displayDurationSeconds) || 7))
          : this.config.displayDurationSeconds,
      theme: ["saweria", "neon", "minimal", "cyber"].includes(partial.theme) ? partial.theme : this.config.theme,
      accentColor: partial.accentColor ? String(partial.accentColor).trim() : this.config.accentColor,
      showPlatformBadge:
        partial.showPlatformBadge !== undefined ? Boolean(partial.showPlatformBadge) : this.config.showPlatformBadge,
      playSound: partial.playSound !== undefined ? Boolean(partial.playSound) : this.config.playSound,
      soundClipId: partial.soundClipId !== undefined ? String(partial.soundClipId || "").trim() : this.config.soundClipId,
      enableTts: partial.enableTts !== undefined ? Boolean(partial.enableTts) : this.config.enableTts,
      ttsTemplate: partial.ttsTemplate !== undefined ? String(partial.ttsTemplate || "") : this.config.ttsTemplate,
      currencyPrefix: partial.currencyPrefix !== undefined ? String(partial.currencyPrefix || "Rp") : this.config.currencyPrefix,
      blacklistedWords: parseWords(partial.blacklistedWords, this.config.blacklistedWords),
      enableYoutubeMedia:
        partial.enableYoutubeMedia !== undefined ? Boolean(partial.enableYoutubeMedia) : this.config.enableYoutubeMedia,
      youtubeMaxDurationSeconds:
        partial.youtubeMaxDurationSeconds !== undefined
          ? Math.max(5, Math.min(300, Number(partial.youtubeMaxDurationSeconds) || 60))
          : this.config.youtubeMaxDurationSeconds,
      youtubeVolume:
        partial.youtubeVolume !== undefined
          ? Math.max(0, Math.min(100, Number(partial.youtubeVolume) || 0))
          : this.config.youtubeVolume,
    };

    this.config = next;
    this.localConfig.writeJSON(this.configPath, next);
    this.sseHub.broadcast("donation", "config", this.getPublicState());
    return next;
  }

  sanitizeMessage(message) {
    let text = String(message || "").trim();
    for (const word of this.config.blacklistedWords) {
      if (!word) continue;
      const re = new RegExp(word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
      text = text.replace(re, "***");
    }
    return text.slice(0, 300);
  }

  resolveYoutubeAttachment(rawDonation) {
    if (!this.config.enableYoutubeMedia) return null;

    const mediaObj = rawDonation.media || rawDonation.etc?.media || null;
    const candidateText = [
      rawDonation.youtubeUrl,
      rawDonation.mediaUrl,
      rawDonation.youtubeId,
      rawDonation.message,
    ]
      .filter(Boolean)
      .join(" ");

    const yt = extractYoutubeInfo(mediaObj, candidateText);
    const videoId = String(rawDonation.youtubeId || yt.videoId || "").trim();
    if (!videoId || !/^[a-zA-Z0-9_-]{11}$/.test(videoId)) return null;

    const urlStart = extractYoutubeStartFromUrl(rawDonation.youtubeUrl || yt.rawSrc || rawDonation.message);
    const start = Math.max(0, Number(rawDonation.start || yt.start || urlStart || 0) || 0);
    const rawEnd = Math.max(0, Number(rawDonation.end || yt.end || 0) || 0);
    const maxDur = Math.max(5, Number(this.config.youtubeMaxDurationSeconds) || 60);

    let clipSeconds = maxDur;
    let end = 0;
    if (rawEnd > start) {
      clipSeconds = Math.min(rawEnd - start, maxDur);
      end = start + clipSeconds;
    } else {
      end = start > 0 ? start + maxDur : maxDur;
    }

    return {
      videoId,
      url: `https://www.youtube.com/watch?v=${videoId}`,
      start,
      end,
      durationSeconds: clipSeconds,
      volume: Math.max(0, Math.min(100, Number(this.config.youtubeVolume ?? 80))),
    };
  }

  enqueueDonation(rawDonation, { isTest = false } = {}) {
    if (!this.config.enabled && !isTest) return { accepted: false, reason: "disabled" };
    if (!rawDonation) return { accepted: false, reason: "invalid" };

    const amount = Number(rawDonation.amount ?? rawDonation.amount_raw ?? 0) || 0;
    if (!isTest && amount < this.config.minAmount) {
      return { accepted: false, reason: "below_min_amount" };
    }

    const platform = String(rawDonation.platform || rawDonation.source || "saweria")
      .trim()
      .toLowerCase();
    const donor = String(
      rawDonation.donator_name ||
        rawDonation.nickname ||
        rawDonation.name ||
        rawDonation.sender ||
        rawDonation.uniqueId ||
        "Anonim"
    ).trim();

    const youtube = this.resolveYoutubeAttachment(rawDonation);
    const rawMessage = this.sanitizeMessage(rawDonation.message || "");
    const cleanMessage = youtube ? stripYoutubeUrls(rawMessage) : rawMessage;

    const baseDurationMs = this.config.displayDurationSeconds * 1000;
    const durationMs = youtube
      ? Math.max(baseDurationMs, youtube.durationSeconds * 1000)
      : baseDurationMs;

    const alertItem = {
      id: `don_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`,
      platform,
      donor,
      amount,
      amountFormatted: formatRupiah(amount, this.config.currencyPrefix),
      message: cleanMessage,
      youtube,
      durationMs,
      theme: this.config.theme,
      accentColor: this.config.accentColor,
      showPlatformBadge: this.config.showPlatformBadge,
      playSound: this.config.playSound && !youtube,
      isTest,
      timestamp: Date.now(),
    };

    this.recentDonations.unshift(alertItem);
    if (this.recentDonations.length > 25) {
      this.recentDonations.length = 25;
    }

    this.queue.push(alertItem);
    this.sseHub.broadcast("donation", "history", this.getPublicState());
    this.processNext();
    return { accepted: true, alert: alertItem };
  }

  processNext() {
    if (this.activeAlert || this.queue.length === 0) return;

    const nextAlert = this.queue.shift();
    this.activeAlert = nextAlert;

    this.sseHub.broadcast("donation", "alert", nextAlert);

    if (this.config.playSound && this.config.soundClipId && this.soundboardService && !nextAlert.youtube) {
      this.soundboardService.playClip(this.config.soundClipId, {
        triggeredBy: `donation:${nextAlert.donor}`,
        force: true,
      });
    }

    if (this.config.enableTts && this.ttsService) {
      const spokenText = String(this.config.ttsTemplate || "{donor} baru saja donasi {amount}. {message}")
        .replace(/\{donor\}/gi, nextAlert.donor)
        .replace(/\{amount\}/gi, nextAlert.amountFormatted)
        .replace(/\{message\}/gi, nextAlert.message || "")
        .replace(/\{platform\}/gi, nextAlert.platform)
        .trim();
      if (spokenText) {
        this.ttsService.enqueue({
          username: nextAlert.donor,
          displayText: `${nextAlert.donor} (${nextAlert.amountFormatted}): ${nextAlert.message}`,
          spokenText,
          source: "donation",
          force: true,
        });
      }
    }

    clearTimeout(this.alertTimer);
    this.alertTimer = setTimeout(() => {
      if (this.activeAlert && this.activeAlert.id === nextAlert.id) {
        this.activeAlert = null;
        this.sseHub.broadcast("donation", "idle", { timestamp: Date.now() });
        this.processNext();
      }
    }, nextAlert.durationMs + 1500);
  }

  ackFinished(alertId = null) {
    if (!this.activeAlert) return;
    if (alertId && this.activeAlert.id !== alertId) return;
    clearTimeout(this.alertTimer);
    this.activeAlert = null;
    this.sseHub.broadcast("donation", "idle", { timestamp: Date.now() });
    this.processNext();
  }

  skipCurrent() {
    clearTimeout(this.alertTimer);
    this.activeAlert = null;
    this.sseHub.broadcast("donation", "idle", { timestamp: Date.now() });
    this.processNext();
  }

  clearQueue() {
    this.queue = [];
    this.skipCurrent();
  }

  getPublicState() {
    return {
      config: this.config,
      activeAlert: this.activeAlert,
      queueLength: this.queue.length,
      recentDonations: this.recentDonations.slice(0, 15),
    };
  }

  registerRoutes(router) {
    router.get("/donation-overlay/state", (_req, res) => {
      return res.json({ status: "success", ...this.getPublicState() });
    });

    router.post("/donation-overlay/config", (req, res) => {
      const config = this.saveConfig(req.body || {});
      return res.json({ status: "success", config, ...this.getPublicState() });
    });

    router.post("/donation-overlay/test", (req, res) => {
      const result = this.enqueueDonation(
        {
          platform: req.body?.platform || "saweria",
          donator_name: req.body?.donor || "Sultan SA-CHAOS",
          amount: Number(req.body?.amount ?? 25000) || 25000,
          message: req.body?.message || "Semangat live-nya bang! Tes Overlay Donasi HTTP!",
          youtubeUrl: req.body?.youtubeUrl || "",
          start: Number(req.body?.start || 0) || 0,
          end: Number(req.body?.end || 0) || 0,
        },
        { isTest: true }
      );
      return res.json({ status: "success", ...result });
    });

    router.post("/donation-overlay/ack", (req, res) => {
      this.ackFinished(req.body?.id || null);
      return res.json({ status: "success" });
    });

    router.post("/donation-overlay/skip", (_req, res) => {
      this.skipCurrent();
      return res.json({ status: "success" });
    });

    router.post("/donation-overlay/clear", (_req, res) => {
      this.clearQueue();
      return res.json({ status: "success" });
    });
  }

  destroy() {
    clearTimeout(this.alertTimer);
  }
}
