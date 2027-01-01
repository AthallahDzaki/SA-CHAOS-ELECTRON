import express from "express";
import { OverlaySseHub } from "./overlay-sse-hub.js";
import { SoundboardService } from "./soundboard-service.js";
import { TtsService } from "./tts-service.js";
import { DonationOverlayService } from "./donation-overlay-service.js";
import { GoalService } from "./goal-service.js";
import { SubathonService } from "./subathon-service.js";
import { YouTubeRequestService } from "./youtube-request-service.js";
import { GiftUpdaterService } from "./gift-updater-service.js";
import { ScreenService } from "./screen-service.js";
import { TopGifterService } from "./top-gifter-service.js";
import { FollowerEffectService } from "./follower-effect-service.js";
import { ANGKRINGAN_KEY, buildAngkringanBoard, toAngkringanEvent } from "../../games/angkringan.js";
import { globalTikTokObsStreamService } from "../tiktok-obs-stream.js";
import { globalTikTokAuthManager } from "../tiktok-auth-session.js";

/**
 * Central FeatureHub coordinating all 7 interactive streaming services
 * and exposing their REST + SSE endpoints under /config/*.
 */
export class FeatureHub {
  constructor({ localConfig, onExecuteEffect = null }) {
    this.localConfig = localConfig;
    this.onExecuteEffect = typeof onExecuteEffect === "function" ? onExecuteEffect : null;

    this.sseHub = new OverlaySseHub();
    this.sseHub.registerSnapshotProvider("tiktok", () => this.tiktokStatus());
    this.sseHub.registerSnapshotProvider("angkringan", () => this.angkringanState());
    this.soundboard = new SoundboardService({ localConfig, sseHub: this.sseHub });
    this.tts = new TtsService({ localConfig, sseHub: this.sseHub });
    this.donationOverlay = new DonationOverlayService({
      localConfig,
      sseHub: this.sseHub,
      ttsService: this.tts,
      soundboardService: this.soundboard,
    });
    this.goal = new GoalService({
      localConfig,
      sseHub: this.sseHub,
      onTriggerAction: (goal, meta) => this.handleGoalCompleted(goal, meta),
      onEdited: () => this.refreshAngkringan(),
    });
    this.subathon = new SubathonService({ localConfig, sseHub: this.sseHub });
    this.youtube = new YouTubeRequestService({ localConfig, sseHub: this.sseHub });
    this.giftUpdater = new GiftUpdaterService({ localConfig, sseHub: this.sseHub });
    this.screen = new ScreenService({ localConfig, sseHub: this.sseHub });
    this.topGifter = new TopGifterService({ localConfig, sseHub: this.sseHub });
    this.followerEffect = new FollowerEffectService({
      localConfig,
      sseHub: this.sseHub,
      onExecuteEffect: this.onExecuteEffect,
    });

    this._lastSubathonRemotePush = 0;
    this.sseHub.addBroadcastListener((channel, eventType) => {
      if (channel === "tiktok" || channel === "angkringan") return;
      if (channel === "youtube" && eventType === "progress") return;
      if (channel === "subathon" && eventType === "tick") {
        const now = Date.now();
        if (now - this._lastSubathonRemotePush < 5000) return;
        this._lastSubathonRemotePush = now;
      }
      this.localConfig?.scheduleRemoteStatePush?.(250);
    });
  }

  /**
   * Live runtime snapshot pushed to Cloud API for real-time Web <-> App Remote Control.
   */
  exportRemoteLiveState() {
    return {
      youtube: this.youtube.getPublicState(),
      subathon: this.subathon.getPublicState(),
      soundboard: this.soundboard.getPublicState(),
      tts: this.tts.getPublicState(),
      donationOverlay: this.donationOverlay.getPublicState(),
      goal: this.goal.getPublicState(),
      screen: this.screen.getPublicState(),
      topGifter: this.topGifter.getPublicState(),
      followerEffect: this.followerEffect.getPublicState(),
      tiktokProvider: global.TikTokProviderManager?.getStatus?.() || null,
      obsStream: globalTikTokObsStreamService?.getStatus?.() || null,
    };
  }

  /**
   * Executes a real-time remote control command sent from the Web Dashboard.
   */
  async handleRemoteCommand({ feature, action, payload = {} } = {}) {
    const f = String(feature || "").toLowerCase();
    const a = String(action || "").toLowerCase();
    const p = payload && typeof payload === "object" ? payload : {};

    try {
      if (f === "youtube") {
        if (a === "add") {
          const query = String(p.query || p.url || "").trim();
          const requestedBy = String(p.requestedBy || this.localConfig?.authSession?.tiktok_username || "Admin (Web)").trim();
          const preResolved = p.videoId ? p : null;
          await this.youtube.addRequest(query, {
            requestedBy,
            requestedById: requestedBy.toLowerCase(),
            requestedByRole: "Admin",
            bypassLimits: true,
            preResolved,
          });
        } else if (a === "pause") {
          this.youtube.togglePause(p.paused !== undefined ? Boolean(p.paused) : null);
        } else if (a === "resume") {
          this.youtube.togglePause(false);
        } else if (a === "skip") {
          this.youtube.skip();
        } else if (a === "clear") {
          this.youtube.clearQueue();
        } else if (a === "remove" && p.id) {
          this.youtube.removeFromQueue(p.id);
        } else if (a === "play-now" && p.id) {
          this.youtube.playNowFromQueue(p.id);
        } else if (a === "volume" && p.volume !== undefined) {
          this.youtube.saveConfig({ volume: Number(p.volume) });
        }
      } else if (f === "subathon") {
        if (a === "start") this.subathon.start();
        else if (a === "pause") this.subathon.pause();
        else if (a === "reset") this.subathon.reset(p.initialSeconds ?? null);
        else if (a === "add-time") {
          this.subathon.addTime(Number(p.seconds) || 0, {
            reason: String(p.reason || "remote-web"),
            user: String(p.user || "Host (Web)"),
          });
        }
      } else if (f === "soundboard") {
        if (a === "play" && p.id) {
          this.soundboard.playClip(p.id, { triggeredBy: "remote-web", force: true });
        } else if (a === "stop") {
          this.soundboard.stopAll();
        }
      } else if (f === "tts") {
        if (a === "test") {
          const text = String(p.text || "Tes suara TTS SA-CHAOS!");
          this.tts.enqueue({
            username: String(p.username || "Tester"),
            displayText: text,
            spokenText: text,
            source: "remote-web",
            force: true,
          });
        } else if (a === "skip") {
          this.tts.skipCurrent();
        } else if (a === "clear") {
          this.tts.clearQueue();
        }
      } else if (f === "donation") {
        if (a === "test") {
          this.donationOverlay.enqueueDonation(p, { isTest: true });
        } else if (a === "skip") {
          this.donationOverlay.skipCurrent();
        } else if (a === "clear") {
          this.donationOverlay.clearQueue();
        }
      } else if (f === "goal") {
        if (a === "simulate") {
          this.goal.recordMetric(String(p.metric || "like").toLowerCase(), Math.max(1, Number(p.amount) || 1), {
            simulated: true,
            user: "Remote Web",
          });
        } else if (a === "reset" && p.id) {
          this.goal.resetGoal(p.id);
        }
      } else if (f === "screen") {
        if (a === "play" && p.id) {
          this.screen.playItem(p.id, { user: String(p.user || "Remote Web"), force: true });
        } else if (a === "stop") {
          this.screen.stopScreen(p.screenId || "all");
        }
      } else if (f === "top_gifter") {
        if (a === "reset") {
          this.topGifter.resetSession();
        } else if (a === "simulate") {
          this.topGifter.recordGift({
            uniqueId: String(p.uniqueId || "sultan_web"),
            nickname: String(p.nickname || "SultanWeb"),
            giftName: String(p.giftName || "Galaxy"),
            coins: Math.max(1, Number(p.coins) || 100),
            repeatCount: 1,
          });
        }
      } else if (f === "follower_effect") {
        if (a === "test") {
          this.followerEffect.handleNewFollower({
            uniqueId: String(p.uniqueId || "follower_web"),
            nickname: String(p.nickname || "Follower Baru"),
            force: true,
          });
        }
      } else if (f === "tiktok") {
        if (a === "set-signing-server" && p.signingServer) {
          global.TikTokProviderManager?.setSigningServer?.(String(p.signingServer));
        } else if (a === "retry-signer") {
          await global.TikTokProviderManager?.retryPrimarySigner?.();
        } else if (a === "reload-config") {
          if (p.signingServer) {
            global.TikTokProviderManager?.setSigningServer?.(String(p.signingServer));
          }
          global.TiktokHandler?.reloadConfigFromGeneral?.();
        } else if (a === "login") {
          await globalTikTokAuthManager?.openLoginWindow?.(global.mainWindowInstance);
        } else if (a === "logout") {
          await globalTikTokAuthManager?.clearSession?.();
          global.TikTokProviderManager?.customConnector?.disconnect?.();
        }
      } else if (f === "obs_stream") {
        if (a === "login") {
          await globalTikTokObsStreamService?.loginBroadcastAccount?.(global.mainWindowInstance);
        } else if (a === "logout") {
          await globalTikTokObsStreamService?.logoutBroadcastAccount?.();
        } else if (a === "catalog") {
          await globalTikTokObsStreamService?.fetchCatalog?.();
        } else if (a === "create") {
          await globalTikTokObsStreamService?.createRoom?.({
            title: p.title || "Live",
            hashtagId: p.hashtagId || p.hashtag_id || null,
            gameTagId: p.gameTagId || p.game_tag_id || null,
          });
        } else if (a === "end") {
          await globalTikTokObsStreamService?.endRoom?.();
        }
      }
      this.localConfig?.scheduleRemoteStatePush?.(80);
    } catch (err) {
      console.warn(`[FeatureHub] Remote command ${f}:${a} failed:`, err?.message || err);
    }
  }

  /**
   * Exports all cloud-safe stream feature configs to sync into PostgreSQL (cloud_configs).
   * Local uploaded audio/video files and private YouTube auth cookies stay strictly local.
   */
  exportCloudSnapshot() {
    const webSoundboardClips = (this.soundboard.config.clips || []).filter(
      (c) => c && (c.sourceType === "myinstants" || Boolean(c.remoteUrl))
    );
    return {
      tts: { ...this.tts.config },
      donationOverlay: { ...this.donationOverlay.config },
      goal: {
        overlayTheme: this.goal.state.overlayTheme,
        goals: this.goal.state.goals,
      },
      subathon: {
        title: this.subathon.state.title,
        initialSeconds: this.subathon.state.initialSeconds,
        maxCapSeconds: this.subathon.state.maxCapSeconds,
        theme: this.subathon.state.theme,
        accentColor: this.subathon.state.accentColor,
        rules: this.subathon.state.rules,
      },
      youtube: { ...this.youtube.config },
      giftUpdater: { ...this.giftUpdater.config },
      soundboard: {
        enabled: this.soundboard.config.enabled,
        masterVolume: this.soundboard.config.masterVolume,
        outputTarget: this.soundboard.config.outputTarget,
        allowOverlap: this.soundboard.config.allowOverlap,
        showOverlayBadge: this.soundboard.config.showOverlayBadge,
        webClips: webSoundboardClips,
      },
      screen: {
        enabled: this.screen.config.enabled,
        screens: this.screen.config.screens,
      },
      topGifter: { ...this.topGifter.config },
      followerEffect: { ...this.followerEffect.config },
    };
  }

  /**
   * Hydrates cloud-synced stream feature configs into local services without wiping local files.
   */
  applyCloudSnapshot(sf) {
    if (!sf || typeof sf !== "object") return;
    try {
      if (sf.tts && typeof sf.tts === "object") {
        this.tts.saveConfig(sf.tts);
      }
      if (sf.donationOverlay && typeof sf.donationOverlay === "object") {
        this.donationOverlay.saveConfig(sf.donationOverlay);
      }
      if (sf.goal && typeof sf.goal === "object") {
        if (["modern", "compact", "neon"].includes(sf.goal.overlayTheme)) {
          this.goal.state.overlayTheme = sf.goal.overlayTheme;
        }
        if (Array.isArray(sf.goal.goals) && sf.goal.goals.length > 0) {
          this.goal.state.goals = sf.goal.goals.map((g) => this.goal.normalizeGoal(g)).filter(Boolean);
        }
        this.goal.persistNow();
        this.sseHub.broadcast("goal", "update", this.goal.getPublicState());
      }
      if (sf.subathon && typeof sf.subathon === "object") {
        this.subathon.updateConfig(sf.subathon);
      }
      if (sf.youtube && typeof sf.youtube === "object") {
        this.youtube.saveConfig(sf.youtube);
      }
      if (sf.giftUpdater && typeof sf.giftUpdater === "object") {
        this.giftUpdater.saveConfig(sf.giftUpdater);
      }
      if (sf.soundboard && typeof sf.soundboard === "object") {
        this.soundboard.updateSettings(sf.soundboard);
        if (Array.isArray(sf.soundboard.webClips)) {
          // Keep existing local uploaded clips and merge cloud-synced MyInstants web clips
          const localClips = (this.soundboard.config.clips || []).filter(
            (c) => c && c.sourceType !== "myinstants" && !c.remoteUrl
          );
          const merged = [...localClips, ...sf.soundboard.webClips];
          this.soundboard.config.clips = merged;
          this.soundboard.persist();
        }
      }
      if (sf.screen && typeof sf.screen === "object") {
        if (sf.screen.enabled !== undefined) this.screen.config.enabled = Boolean(sf.screen.enabled);
        if (Array.isArray(sf.screen.screens) && sf.screen.screens.length > 0) {
          this.screen.config.screens = sf.screen.screens;
        }
        this.screen.persist();
      }
      if (sf.topGifter && typeof sf.topGifter === "object") {
        this.topGifter.saveConfig(sf.topGifter);
      }
      if (sf.followerEffect && typeof sf.followerEffect === "object") {
        this.followerEffect.saveConfig(sf.followerEffect);
      }
    } catch (err) {
      console.warn("[FeatureHub] applyCloudSnapshot error:", err?.message || err);
    }
  }

  /** Sent as tiktok:snapshot on connect, so games can tell this channel exists. */
  tiktokStatus() {
    return {
      live: Boolean(global.isLive !== undefined ? global.isLive : global.TiktokHandler?.isLive),
      username: String(global.currentLiveUser || ""),
    };
  }

  angkringanActive() {
    return this.localConfig.getProductCode() === ANGKRINGAN_KEY;
  }

  /** Papan Pahlawan dan Penjahat yang diatur di Gift Config dan Goal. */
  angkringanState() {
    const active = this.angkringanActive();
    return {
      active,
      board: active ? buildAngkringanBoard(this.localConfig.getGiftList(true), this.goal.state.goals) : [],
    };
  }

  /** Mengirim papan ke game hanya jika isinya berubah. */
  refreshAngkringan() {
    const state = this.angkringanState();
    const text = JSON.stringify(state);
    if (text === this.lastAngkringanState) return;
    this.lastAngkringanState = text;
    this.sseHub.broadcast("angkringan", "snapshot", state);
  }

  sendAngkringanEffect(effect) {
    if (!this.angkringanActive()) return;
    const event = toAngkringanEvent(effect);
    if (!event) return;
    if (effect.sourceGift) {
      const gift = this.localConfig.getGiftList(true).find((g) => String(g.id) === String(effect.sourceGift.id));
      event.image = String(gift?.images?.image || "");
    }
    this.sseHub.broadcast("angkringan", "effect", event);
  }

  sendAngkringanImmune(durationMs, name) {
    if (!this.angkringanActive()) return;
    this.sseHub.broadcast("angkringan", "effect", {
      effect: "immune",
      side: "help",
      label: "Kebal",
      seconds: Math.max(1, Math.round(durationMs / 1000)),
      name: String(name || "Penonton"),
      gift: "",
      image: "",
    });
  }

  handleGoalCompleted(goal, meta = {}) {
    console.log(`[GoalService] Goal tercapai: ${goal.title} (${goal.metric} ${goal.target})`);
    if (goal.actionType === "soundboard" && goal.actionValue) {
      this.soundboard.playClip(goal.actionValue, { triggeredBy: `goal:${goal.title}`, force: true });
    } else if (goal.actionType === "tts" && goal.actionValue) {
      const text = String(goal.actionValue)
        .replace(/\{title\}/gi, goal.title)
        .replace(/\{target\}/gi, String(goal.target))
        .replace(/\{metric\}/gi, goal.metric);
      this.tts.enqueue({
        username: "Goal",
        displayText: text,
        spokenText: text,
        source: "goal",
        force: true,
      });
    } else if (goal.actionType === "effect" && goal.actionValue && this.onExecuteEffect) {
      this.onExecuteEffect(
        { id: goal.actionValue, name: goal.title },
        { sender: meta.user || "Goal Completed", source: "goal" }
      );
    }

    // Also allow soundboard clips bound to triggerType="goal"
    this.soundboard.handleEventTrigger("goal", goal.id, `goal:${goal.title}`);
  }

  /**
   * Called when a TikTok Live chat message arrives.
   */
  onTikTokChat(rawData) {
    if (!rawData) return;
    const user = rawData.user || {};
    const chatMeta = {
      uniqueId: rawData.uniqueId || user.uniqueId || rawData.username || "",
      nickname: rawData.nickname || user.nickname || rawData.uniqueId || "Penonton",
      comment: String(rawData.comment || rawData.message || "").trim(),
      isModerator: Boolean(
        rawData.isModerator ||
          user.isModerator ||
          rawData.userDetails?.isModerator ||
          (Array.isArray(rawData.userBadges) && rawData.userBadges.some((b) => String(b?.type || "").toLowerCase().includes("mod")))
      ),
      isSubscriber: Boolean(
        rawData.isSubscriber ||
          user.isSubscriber ||
          rawData.isSuperFan ||
          rawData.subMonth > 0
      ),
      isFollower: Boolean(
        rawData.followRole >= 1 ||
          rawData.isFollower ||
          user.followInfo?.followStatus >= 1
      ),
      isGifter: Boolean(rawData.gifterLevel > 0 || rawData.topGifterRank > 0),
    };

    if (!chatMeta.comment) return;
    this.sseHub.broadcast("tiktok", "chat", {
      uniqueId: String(chatMeta.uniqueId),
      nickname: String(chatMeta.nickname),
      comment: chatMeta.comment,
    });

    // 1. Check YouTube !play / mod commands first
    this.youtube.handleTikTokChat(chatMeta).catch((err) => {
      console.warn("[FeatureHub] YouTube chat handler error:", err?.message || err);
    });

    // 2. Check Soundboard & Screen command triggers
    this.soundboard.handleEventTrigger("command", chatMeta.comment, `chat:${chatMeta.nickname}`);
    this.screen.handleEventTrigger("command", { matchValue: chatMeta.comment, user: chatMeta.nickname });

    // Check if chat payload carries emotes/stickers
    if (Array.isArray(rawData.emotes) && rawData.emotes.length > 0) {
      this.onTikTokSticker(rawData);
    }

    // 3. Feed TTS comment reader
    this.tts.handleTikTokComment(chatMeta);
  }

  /**
   * Called when a TikTok gift is finalized/counted (with delta repeatCount).
   */
  onTikTokGift({ uniqueId = "", nickname = "", avatarUrl = "", giftName = "", giftId = "", diamondCount = 0, repeatCount = 1 } = {}) {
    const totalCoins = Math.max(0, (Number(diamondCount) || 0) * Math.max(1, Number(repeatCount) || 1));
    const user = nickname || uniqueId || "Gifter";

    if (uniqueId || nickname) {
      this.tts.markGifter(uniqueId || nickname);
      if (totalCoins > 0) {
        this.youtube.recordUserGiftCoins(uniqueId || nickname, totalCoins);
      }
    }

    if (totalCoins > 0) {
      this.goal.recordMetric("coins", totalCoins, { user, giftName });
      this.subathon.handleEvent("coins", totalCoins, user);
      this.topGifter.recordGift({
        uniqueId: uniqueId || user,
        nickname: user,
        avatarUrl,
        giftName: giftName || (giftId ? `Gift #${giftId}` : "Gift"),
        coins: totalCoins,
        repeatCount,
      });
    }

    this.soundboard.handleEventTrigger("gift", String(giftName || giftId || ""), `gift:${user}`);
    this.screen.handleEventTrigger("gift", { giftId, giftName, user });
  }

  onTikTokLike(rawData) {
    const count = Math.max(1, Number(rawData?.likeCount ?? rawData?.count ?? 1) || 1);
    const user = rawData?.nickname || rawData?.uniqueId || "Viewer";
    this.goal.recordMetric("like", count, { user });
    this.subathon.handleEvent("like", count, user);
    this.soundboard.handleEventTrigger("like", "", `like:${user}`);
    this.screen.handleEventTrigger("like", { user });
  }

  onTikTokFollow(rawData) {
    const uniqueId = rawData?.uniqueId || rawData?.user?.uniqueId || "";
    const user = rawData?.nickname || rawData?.user?.nickname || uniqueId || "Follower";
    const avatarUrl = rawData?.profilePictureUrl || rawData?.user?.profilePictureUrl || "";
    this.goal.recordMetric("follow", 1, { user });
    this.subathon.handleEvent("follow", 1, user);
    this.soundboard.handleEventTrigger("follow", "", `follow:${user}`);
    this.screen.handleEventTrigger("follow", { user });
    this.followerEffect.handleNewFollower({ uniqueId, nickname: user, avatarUrl });
  }

  onTikTokSticker(rawData) {
    if (!rawData) return;
    const uniqueId = rawData?.uniqueId || rawData?.user?.uniqueId || "";
    const user = rawData?.nickname || rawData?.user?.nickname || uniqueId || "Viewer";
    const emotes = Array.isArray(rawData.emotes)
      ? rawData.emotes
      : rawData.emote
        ? [rawData.emote]
        : [];
    if (emotes.length > 0) {
      for (const em of emotes) {
        const stickerKey = String(
          em?.emoteId || em?.emote?.emoteId || em?.id || em?.name || em?.emoteName || ""
        ).trim();
        this.soundboard.handleEventTrigger("sticker", stickerKey, `sticker:${user}`);
      }
    } else {
      const stickerKey = String(
        rawData?.emoteId || rawData?.stickerId || rawData?.stickerName || rawData?.name || ""
      ).trim();
      this.soundboard.handleEventTrigger("sticker", stickerKey, `sticker:${user}`);
    }
  }

  onTikTokRepost(rawData) {
    const user = rawData?.nickname || rawData?.uniqueId || "Sharer";
    this.goal.recordMetric("repost", 1, { user });
    this.subathon.handleEvent("repost", 1, user);
    this.soundboard.handleEventTrigger("share", "", `share:${user}`);
    this.screen.handleEventTrigger("repost", { user });
  }

  onTikTokSubscribe(rawData) {
    const user = rawData?.nickname || rawData?.uniqueId || "Subscriber";
    this.goal.recordMetric("subscriber", 1, { user });
    this.subathon.handleEvent("subscriber", 1, user);
    this.soundboard.handleEventTrigger("subscribe", "", `sub:${user}`);
    this.screen.handleEventTrigger("subscriber", { user });
  }

  onTikTokLiveConnected(username) {
    if (username) {
      this.giftUpdater.onTikTokLiveConnected(username);
      this.topGifter.onLiveConnected(username);
      this.followerEffect.resetSession();
    }
  }

  onDonation(donation) {
    if (!donation) return;
    const amount = Number(donation.amount ?? donation.amount_raw ?? 0) || 0;
    const donor =
      donation.donator_name || donation.nickname || donation.name || donation.sender || "Donatur";

    this.donationOverlay.enqueueDonation(donation);
    if (amount > 0) {
      this.subathon.handleEvent("donation", amount, donor);
    }
    this.soundboard.handleEventTrigger("donation", String(donation.platform || ""), `donation:${donor}`);
    this.screen.handleEventTrigger("donation", { matchValue: String(donation.platform || ""), user: donor });
  }

  createRouter() {
    const router = express.Router();

    // Auto-schedule Cloud DB push whenever any stream feature config/item is mutated
    router.use((req, res, next) => {
      const isMutation = req.method === "POST" || req.method === "PUT" || req.method === "DELETE";
      const isTransient =
        /\/(progress|ack|play|play-now|stop|skip|pause|ended|test|preview|simulate|auth|sync|start|reset|add-time|add|reorder|clear)(\/|$)/i.test(
          req.path
        );
      if (isMutation && !isTransient) {
        res.on("finish", () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            this.localConfig?.scheduleCloudPush?.("stream-features", 400);
          }
        });
      }
      next();
    });

    // Unified SSE stream for all overlays & dashboard
    router.get("/overlay/stream", (req, res) => {
      this.sseHub.handleSseRequest(req, res);
    });

    router.get("/features/health", (_req, res) => {
      return res.json({
        status: "success",
        sse: this.sseHub.getStats(),
        features: [
          "soundboard",
          "donation-overlay",
          "goals-live",
          "subathon",
          "tts",
          "youtube-request",
          "gift-updater",
          "screen",
          "top-gifter",
          "follower-effect",
        ],
      });
    });

    this.soundboard.registerRoutes(router);
    this.tts.registerRoutes(router);
    this.donationOverlay.registerRoutes(router);
    this.goal.registerRoutes(router);
    this.subathon.registerRoutes(router);
    this.youtube.registerRoutes(router);
    this.giftUpdater.registerRoutes(router);
    this.screen.registerRoutes(router);
    this.topGifter.registerRoutes(router);
    this.followerEffect.registerRoutes(router);

    return router;
  }

  destroy() {
    this.sseHub.destroy();
    this.tts.destroy();
    this.donationOverlay.destroy();
    this.goal.destroy();
    this.subathon.destroy();
    this.giftUpdater.destroy();
  }
}
