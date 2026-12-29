import axios from "axios";
import path from "path";
import { readdirSync } from "fs";
import { OFFICIAL_USER_AGENT } from "../shared.js";

const DEFAULT_GIFT_UPDATER_CONFIG = {
  autoSyncOnStartup: true,
  autoSyncOnLiveConnect: true,
  autoSyncIntervalMinutes: 60,
  customEndpointUrl: "",
  preserveUnlistedGifts: true,
};

/**
 * Gift Updater Service (#7):
 * Fetches and merges new TikTok gifts from SA-CHAOS Cloud Endpoint (/api/gifts)
 * into local encrypted gifts.json + gift-img.json without losing user effect mappings.
 */
export class GiftUpdaterService {
  constructor({ localConfig, sseHub }) {
    this.localConfig = localConfig;
    this.sseHub = sseHub;
    this.configPath = path.resolve(localConfig.rootPath, "gift-updater-config.json");
    this.config = this.loadConfig();
    this.syncing = false;
    this.status = {
      syncing: false,
      lastSyncedAt: null,
      lastSuccessAt: null,
      lastError: "",
      lastSource: "",
      lastScope: "",
      lastUsername: "",
      totalGifts: 0,
      addedCount: 0,
      updatedCount: 0,
      addedGifts: [],
      nextAutoSyncAt: null,
    };
    this.intervalTimer = null;

    try {
      const existing = this.localConfig.readJSON(this.localConfig.giftsPath, []);
      if (Array.isArray(existing)) {
        this.status.totalGifts = existing.length;
      }
    } catch {}

    this.sseHub.registerSnapshotProvider("gift_updater", () => this.getStatus());
    this.scheduleAutoSync();

    if (this.config.autoSyncOnStartup) {
      this.startupTimer = setTimeout(() => {
        this.syncGifts({ reason: "startup", forceRefresh: false }).catch(() => {});
      }, 6000);
      if (this.startupTimer.unref) {
        this.startupTimer.unref();
      }
    }
  }

  loadConfig() {
    const saved = this.localConfig.readJSON(this.configPath, null);
    if (!saved || typeof saved !== "object") {
      this.localConfig.writeJSON(this.configPath, DEFAULT_GIFT_UPDATER_CONFIG);
      return { ...DEFAULT_GIFT_UPDATER_CONFIG };
    }
    return {
      ...DEFAULT_GIFT_UPDATER_CONFIG,
      ...saved,
      autoSyncIntervalMinutes: Math.max(0, Math.min(1440, Number(saved.autoSyncIntervalMinutes ?? 60) || 0)),
    };
  }

  saveConfig(partial = {}) {
    const next = {
      ...this.config,
      autoSyncOnStartup:
        partial.autoSyncOnStartup !== undefined
          ? Boolean(partial.autoSyncOnStartup)
          : this.config.autoSyncOnStartup,
      autoSyncOnLiveConnect:
        partial.autoSyncOnLiveConnect !== undefined
          ? Boolean(partial.autoSyncOnLiveConnect)
          : this.config.autoSyncOnLiveConnect,
      autoSyncIntervalMinutes:
        partial.autoSyncIntervalMinutes !== undefined
          ? Math.max(0, Math.min(1440, Number(partial.autoSyncIntervalMinutes) || 0))
          : this.config.autoSyncIntervalMinutes,
      customEndpointUrl:
        partial.customEndpointUrl !== undefined
          ? String(partial.customEndpointUrl || "").trim()
          : this.config.customEndpointUrl,
      preserveUnlistedGifts:
        partial.preserveUnlistedGifts !== undefined
          ? Boolean(partial.preserveUnlistedGifts)
          : this.config.preserveUnlistedGifts,
    };
    this.config = next;
    this.localConfig.writeJSON(this.configPath, next);
    this.scheduleAutoSync();
    this.sseHub.broadcast("gift_updater", "status", this.getStatus());
    return next;
  }

  scheduleAutoSync() {
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
    const mins = Number(this.config.autoSyncIntervalMinutes || 0);
    if (mins > 0) {
      const ms = mins * 60 * 1000;
      this.status.nextAutoSyncAt = Date.now() + ms;
      this.intervalTimer = setInterval(() => {
        this.status.nextAutoSyncAt = Date.now() + ms;
        this.syncGifts({ reason: "scheduled", forceRefresh: true }).catch(() => {});
      }, ms);
      if (this.intervalTimer.unref) {
        this.intervalTimer.unref();
      }
    } else {
      this.status.nextAutoSyncAt = null;
    }
  }

  onTikTokLiveConnected(username) {
    if (!this.config.autoSyncOnLiveConnect) return;
    this.syncGifts({ username, reason: "live_connect", forceRefresh: false }).catch(() => {});
  }

  resolveEndpointUrl(username = "", forceRefresh = true) {
    const custom = String(this.config.customEndpointUrl || "").trim();
    const apiBaseUrl = String(
      this.localConfig.authSession?.apiBaseUrl || process.env.SA_CHAOS_API_URL || "https://api.sa-chaos.id"
    ).replace(/\/+$/, "");

    const base = custom || `${apiBaseUrl}/api/gifts`;
    try {
      const url = new URL(base);
      if (forceRefresh) url.searchParams.set("refresh", "true");
      if (username) url.searchParams.set("username", username);
      return url.toString();
    } catch {
      const qs = new URLSearchParams();
      if (forceRefresh) qs.set("refresh", "true");
      if (username) qs.set("username", username);
      return `${apiBaseUrl}/api/gifts?${qs.toString()}`;
    }
  }

  normalizeApiGiftList(rawPayload) {
    const data = rawPayload?.data || rawPayload || {};
    const list = Array.isArray(data.gifts)
      ? data.gifts
      : Array.isArray(data)
        ? data
        : [];
    return {
      list: list
        .map((item) => ({
          gift_id: Number(item.gift_id ?? item.id ?? 0),
          name: String(item.name || "").trim(),
          diamond_count: Number(item.diamond_count ?? item.coins ?? 0) || 0,
          image: String(item.image || item.images?.image || item.icon || "").trim(),
        }))
        .filter((item) => item.gift_id > 0 && item.name),
      scope: data.scope || "global",
      source: data.source || "sa-chaos-api",
      username: data.username || "",
    };
  }

  async syncGifts({ username = "", forceRefresh = true, reason = "manual" } = {}) {
    if (this.syncing) {
      return { ok: false, skipped: true, message: "Gift sync already in progress", status: this.getStatus() };
    }

    this.syncing = true;
    this.status.syncing = true;
    this.status.lastError = "";
    this.sseHub.broadcast("gift_updater", "status", this.getStatus());

    try {
      const resolvedUser = String(
        username ||
          this.localConfig.authSession?.tiktok_username ||
          (typeof global !== "undefined" ? global.currentLiveUser || global.tokenOwner : "") ||
          ""
      )
        .trim()
        .replace(/^@+/, "")
        .toLowerCase();

      const endpointUrl = this.resolveEndpointUrl(resolvedUser, forceRefresh);
      const headers = { "User-Agent": OFFICIAL_USER_AGENT };
      if (this.localConfig.authSession?.accessToken) {
        headers.Authorization = `Bearer ${this.localConfig.authSession.accessToken}`;
      }

      const response = await axios.get(endpointUrl, { timeout: 15000, headers });
      const normalized = this.normalizeApiGiftList(response.data);
      if (normalized.list.length === 0) {
        throw new Error("Endpoint returned empty gift catalog");
      }

      const mergeResult = this.mergeIntoLocalFiles(normalized.list);

      const now = Date.now();
      this.status = {
        ...this.status,
        syncing: false,
        lastSyncedAt: now,
        lastSuccessAt: now,
        lastError: "",
        lastSource: normalized.source,
        lastScope: normalized.scope,
        lastUsername: normalized.username || resolvedUser,
        totalGifts: mergeResult.totalGifts,
        addedCount: mergeResult.addedGifts.length,
        updatedCount: mergeResult.updatedCount,
        addedGifts: mergeResult.addedGifts.slice(0, 50),
      };

      console.log(
        `[GiftUpdater] Sync (${reason}) OK: ${mergeResult.totalGifts} total, +${mergeResult.addedGifts.length} new (${normalized.source}/${normalized.scope})`
      );

      this.sseHub.broadcast("gift_updater", "synced", this.getStatus());
      return { ok: true, ...mergeResult, status: this.getStatus() };
    } catch (err) {
      const msg = err?.response?.data?.message || err?.message || "Failed to sync gifts";
      this.status.syncing = false;
      this.status.lastSyncedAt = Date.now();
      this.status.lastError = msg;
      console.warn(`[GiftUpdater] Sync (${reason}) failed: ${msg}`);
      this.sseHub.broadcast("gift_updater", "error", this.getStatus());
      return { ok: false, message: msg, status: this.getStatus() };
    } finally {
      this.syncing = false;
      this.status.syncing = false;
    }
  }

  mergeIntoLocalFiles(apiGifts) {
    let currentGifts = this.localConfig.readJSON(this.localConfig.giftsPath, []);
    let currentImages = this.localConfig.readJSON(this.localConfig.giftImgPath, []);
    if (!Array.isArray(currentGifts)) currentGifts = [];
    if (!Array.isArray(currentImages)) currentImages = [];

    const giftMap = new Map(currentGifts.map((g) => [String(g.id), g]));
    const imageMap = new Map(currentImages.map((img) => [String(img.id), img]));
    const seenIds = new Set();

    const addedGifts = [];
    let updatedCount = 0;

    const nextGifts = [];
    const nextImages = [];

    for (const item of apiGifts) {
      const idStr = String(item.gift_id);
      if (seenIds.has(idStr)) continue;
      seenIds.add(idStr);

      const existing = giftMap.get(idStr);
      if (!existing) {
        addedGifts.push({
          id: item.gift_id,
          name: item.name,
          diamond_count: item.diamond_count,
          image: item.image,
        });
      } else if (
        existing.name !== item.name ||
        Number(existing.diamond_count || 0) !== Number(item.diamond_count || 0)
      ) {
        updatedCount++;
      }

      const base = existing || {};
      nextGifts.push({
        id: item.gift_id,
        name: item.name,
        diamond_count: item.diamond_count,
        run_effect: String(base.run_effect || ""),
        run_combo:
          typeof this.localConfig.normalizeComboList === "function"
            ? this.localConfig.normalizeComboList(base.run_combo)
            : Array.isArray(base.run_combo)
              ? base.run_combo
              : [],
        custom_label: String(base.custom_label || ""),
        duration: Number(base.duration || 0),
        repeat_count: Math.max(1, Number(base.repeat_count || base.run_count || 1)),
        run_count: Math.max(1, Number(base.repeat_count || base.run_count || 1)),
      });

      const existingImg = imageMap.get(idStr) || {};
      nextImages.push({
        id: item.gift_id,
        name: item.name,
        image: item.image || existingImg.image || "",
      });
    }

    if (this.config.preserveUnlistedGifts) {
      for (const oldGift of currentGifts) {
        const idStr = String(oldGift.id);
        if (!seenIds.has(idStr)) {
          nextGifts.push(oldGift);
          const oldImg = imageMap.get(idStr);
          if (oldImg) nextImages.push(oldImg);
        }
      }
    }

    nextGifts.sort((a, b) => Number(a.diamond_count || 0) - Number(b.diamond_count || 0));

    this.localConfig.saveGifts(nextGifts);
    this.localConfig.writeJSON(this.localConfig.giftImgPath, nextImages);

    // Also merge into other product-specific gift files (gifts_*.json) without overwriting user mappings
    try {
      const productFiles = readdirSync(this.localConfig.rootPath).filter(
        (f) => f.startsWith("gifts_") && f.endsWith(".json")
      );
      const activePath =
        typeof this.localConfig.getProductGiftsPath === "function"
          ? this.localConfig.getProductGiftsPath(this.localConfig.getProductCode())
          : "";
      for (const file of productFiles) {
        const fullPath = path.resolve(this.localConfig.rootPath, file);
        if (fullPath === activePath) continue;
        const prodGifts = this.localConfig.readJSON(fullPath, []);
        if (!Array.isArray(prodGifts)) continue;
        const prodMap = new Map(prodGifts.map((g) => [String(g.id), g]));
        const merged = nextGifts.map((g) => {
          const prev = prodMap.get(String(g.id));
          if (!prev) return { ...g, run_effect: "", run_combo: [], custom_label: "" };
          return {
            ...g,
            run_effect: String(prev.run_effect || ""),
            run_combo: Array.isArray(prev.run_combo) ? prev.run_combo : [],
            custom_label: String(prev.custom_label || ""),
            duration: Number(prev.duration || 0),
            repeat_count: Math.max(1, Number(prev.repeat_count || prev.run_count || 1)),
            run_count: Math.max(1, Number(prev.repeat_count || prev.run_count || 1)),
          };
        });
        this.localConfig.writeJSON(fullPath, merged);
      }
    } catch {}

    return {
      totalGifts: nextGifts.length,
      addedGifts,
      updatedCount,
    };
  }

  getStatus() {
    return {
      config: this.config,
      status: this.status,
    };
  }

  registerRoutes(router) {
    router.get("/gift-updater/status", (_req, res) => {
      return res.json({ status: "success", ...this.getStatus() });
    });

    router.post("/gift-updater/config", (req, res) => {
      const config = this.saveConfig(req.body || {});
      return res.json({ status: "success", config, ...this.getStatus() });
    });

    router.post("/gift-updater/sync", async (req, res) => {
      const username = String(req.body?.username || "").trim();
      const forceRefresh = req.body?.forceRefresh !== false;
      const result = await this.syncGifts({ username, forceRefresh, reason: "manual" });
      if (!result.ok && !result.skipped) {
        return res.status(502).json({ status: "error", ...result });
      }
      return res.json({ status: "success", ...result });
    });
  }

  destroy() {
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
  }
}
