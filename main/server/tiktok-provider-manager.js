import {
  TIKTOK_PROVIDERS,
  DEFAULT_PROVIDER,
  FALLBACK_PROVIDER,
  AUTO_FALLBACK_ENABLED_DEFAULT,
  SIGNING_SERVERS,
  DEFAULT_SIGNING_SERVER,
  ROOM_STATUS,
  CONNECTION_STATUS,
  ERROR_CODES,
  TikTokConnectorError,
} from "./tiktok-constants.js";

export {
  TIKTOK_PROVIDERS,
  DEFAULT_PROVIDER,
  FALLBACK_PROVIDER,
  AUTO_FALLBACK_ENABLED_DEFAULT,
  SIGNING_SERVERS,
  DEFAULT_SIGNING_SERVER,
  ROOM_STATUS,
  CONNECTION_STATUS,
  ERROR_CODES,
  TikTokConnectorError,
};
import { SignerTokenManager } from "./signer-token-manager.js";
import { globalTikTokAuthManager } from "./tiktok-auth-session.js";
import { TikTokLiveMonitor } from "./tiktok-live-monitor.js";
import { CustomTikTokConnector } from "./custom-tiktok-connector.js";
import { GeneralConfig, writeJson, APP_DATA_ROOT } from "./shared.js";
import { liveEventRelay } from "./live-event-relay.js";
import { requestAndVerifyConnectTicket, evaluateLegacyV1LiveAccess } from "./connect-ticket-verifier.js";
import {
  getSigningServersMap,
  getSigningServersList,
  getDefaultSigningServerId,
  resolveSigningServer,
  refreshSigningServers,
} from "./signing-servers-registry.js";
import path from "path";

const NON_FALLBACK_ERROR_CODES = new Set([
  "TIKTOK_NOT_BOUND",
  "TIKTOK_MISMATCH",
  "UNAUTHORIZED",
  ERROR_CODES.TIKTOK_COOKIES_INCOMPLETE,
  ERROR_CODES.LICENSE_OWNER_MISMATCH,
]);

/**
 * Centralized Provider Manager for SA-CHAOS TikTok LIVE Dual Provider System.
 * - Primary / Default Provider: SA-CHAOS Live Signer (custom_beta -> https://signer.sa-chaos.id)
 * - Fallback / Backup Provider: IndoFinity Desktop Connector (indofinity -> localhost:62030)
 * Ensures only ONE provider is authoritative at any given time.
 * Automatically fails over to IndoFinity if the primary Signer fails (when autoFallbackEnabled is true),
 * while strictly enforcing EdDSA server-signed connect tickets on BOTH providers.
 */
export class TikTokProviderManager {
  constructor(options = {}) {
    this.handler = options.handler || null; // Reference to TikTokHandler (tiktok.js)
    this.activeProvider = options.initialProvider || DEFAULT_PROVIDER;
    this.connectTicketEnforcer = options.connectTicketEnforcer || requestAndVerifyConnectTicket;
    this.apiBaseUrl = options.apiBaseUrl || "";
    this.autoRefreshSigningServers = options.autoRefreshSigningServers !== false;

    this.autoFallbackEnabled =
      options.autoFallbackEnabled !== undefined
        ? Boolean(options.autoFallbackEnabled)
        : GeneralConfig?.Tiktok?.AutoFallbackIndofinity !== undefined
          ? Boolean(GeneralConfig.Tiktok.AutoFallbackIndofinity)
          : AUTO_FALLBACK_ENABLED_DEFAULT;

    this.fallbackActive = false;
    this.fallbackReason = null;
    this.fallbackSince = null;
    this._pendingFallbackReason = null;

    this.signerTokenManager = new SignerTokenManager({
      gtaPath: GeneralConfig?.General?.GTA_PATH || "",
    });

    this.authSessionManager = options.authSessionManager || globalTikTokAuthManager;

    this.liveMonitor = new TikTokLiveMonitor({
      onLiveStarted: ({ roomId, username }) => this._handleStreamerBecameLive(roomId, username),
      onLiveEnded: () => this._handleStreamerEndedLive(),
      onStatusChanged: () => this._emitStatusUpdate(),
    });

    const savedServer = GeneralConfig?.Tiktok?.SigningServer || getDefaultSigningServerId();
    const resolvedInitial = resolveSigningServer(savedServer);
    this.customConnector = new CustomTikTokConnector({
      signerTokenManager: this.signerTokenManager,
      authSessionManager: this.authSessionManager,
      signerServer: resolvedInitial.id,
      onEvent: (event) => this._handleCustomLiveEvent(event),
      onStreamEnd: () => {
        this.liveMonitor.handleLiveEnded();
        this._startOfflineMonitoringIfNeeded();
      },
      onStatusChanged: (status, extra = {}) => {
        if (this.activeProvider === TIKTOK_PROVIDERS.CUSTOM_BETA) {
          if (status === CONNECTION_STATUS.CONNECTED) liveEventRelay.live(this.customConnector.targetUsername);
          else liveEventRelay.ended();
        }
        if (this.activeProvider === TIKTOK_PROVIDERS.CUSTOM_BETA && this.handler) {
          const connected = status === CONNECTION_STATUS.CONNECTED;
          if (connected) {
            this.handler.isLive = true;
            global.isLive = true;
            if (typeof this.handler.setOwnerMismatch === "function") {
              this.handler.setOwnerMismatch(false, "");
            }
          } else if (status === CONNECTION_STATUS.WAITING_FOR_LIVE || status === CONNECTION_STATUS.DISCONNECTED) {
            this.handler.isLive = false;
            global.isLive = false;
          }
        }
        this._emitStatusUpdate();

        // Trigger automatic fallback to IndoFinity when primary Signer fails or exhausts reconnects
        if (
          this.activeProvider === TIKTOK_PROVIDERS.CUSTOM_BETA &&
          this.autoFallbackEnabled &&
          !this._disposed &&
          (status === CONNECTION_STATUS.ERROR || extra?.reconnectExhausted)
        ) {
          const code = extra?.errorCode || this.customConnector.lastError?.code || "";
          if (!NON_FALLBACK_ERROR_CODES.has(code)) {
            const reason =
              extra?.error ||
              this.customConnector.lastError?.message ||
              "SA-CHAOS Signer gagal terhubung";
            if (this._isSwitching) {
              // Defer until setProvider finishes releasing _isSwitching
              this._pendingFallbackReason = reason;
            } else {
              this.triggerFallbackToIndofinity(reason).catch((err) => {
                console.error("[TikTokProviderManager] Auto-fallback ke IndoFinity gagal:", err?.message || err);
              });
            }
          }
        }
      },
    });

    this._initialized = false;
    this._isSwitching = false;
    this._disposed = false;
    this.lastConnectBlockError = null;
  }

  async enforceConnectTicket(targetUsername, connector = "custom_beta") {
    const auth = global.saChaosAuthSession || {};
    const legacyV1 = global.legacyV1TokenSession || null;

    // Pre-V2 release compatibility: allow V1 connections without V2 JWT when not signed into V2 Auth,
    // while still enforcing V1 token owner match when an owner is known.
    const legacyGate = evaluateLegacyV1LiveAccess({
      target: targetUsername,
      authSession: auth,
      legacyV1Session: legacyV1,
      fallbackOwner: global.tokenOwner || global.gameClientOwner || "",
    });
    if (legacyGate) {
      if (!legacyGate.allowed) {
        this.lastConnectBlockError = {
          ...legacyGate,
          target: targetUsername,
          connector,
          at: new Date().toISOString(),
        };
        this._emitStatusUpdate();
        return legacyGate;
      }
      this.lastConnectBlockError = null;
      if (global.saChaosAuthSession) {
        global.saChaosAuthSession.lastConnectBlockError = null;
      }
      return legacyGate;
    }

    const result = await this.connectTicketEnforcer({
      target: targetUsername,
      connector,
      accessToken: auth.accessToken || null,
      boundTikTok: auth.tiktok_username || "",
      apiBaseUrl: auth.apiBaseUrl || process.env.SA_CHAOS_API_URL || "https://api.sa-chaos.id",
    });

    if (!result.allowed) {
      this.lastConnectBlockError = {
        code: result.code,
        message: result.message,
        target: targetUsername,
        connector,
        at: new Date().toISOString(),
      };
      if (global.saChaosAuthSession) {
        global.saChaosAuthSession.lastConnectBlockError = this.lastConnectBlockError;
      }
      if (global.mainWindowInstance && !global.mainWindowInstance.isDestroyed()) {
        try {
          global.mainWindowInstance.webContents.send("tiktok:live-connect-blocked", this.lastConnectBlockError);
        } catch {}
      }
      this._emitStatusUpdate();
      return result;
    }

    this.lastConnectBlockError = null;
    if (global.saChaosAuthSession) {
      global.saChaosAuthSession.lastConnectBlockError = null;
    }
    return result;
  }

  setHandler(handler) {
    this.handler = handler;
  }

  /**
   * Initializes provider based on current GeneralConfig (defaults to SA-CHAOS Live Signer).
   */
  async initialize() {
    if (this._initialized) return;
    this._initialized = true;

    // Check if auth session needs restoring from disk or Chromium partition
    if (!this.authSessionManager.isAuthenticated() && typeof this.authSessionManager.restoreSession === "function") {
      await this.authSessionManager.restoreSession();
    }

    if (GeneralConfig?.Tiktok?.SigningServer) {
      const resolved = resolveSigningServer(GeneralConfig.Tiktok.SigningServer);
      this.customConnector.setSignerServer(resolved.id);
    }

    // Refresh remote signing server list in the background (non-blocking)
    if (this.autoRefreshSigningServers) {
      this.refreshSigningServers({ force: false }).catch(() => {});
    }

    if (GeneralConfig?.Tiktok?.AutoFallbackIndofinity !== undefined) {
      this.autoFallbackEnabled = Boolean(GeneralConfig.Tiktok.AutoFallbackIndofinity);
    }

    const savedProvider =
      GeneralConfig?.Tiktok?.Provider ||
      GeneralConfig?.General?.TiktokProvider ||
      DEFAULT_PROVIDER;

    const targetProvider =
      savedProvider === TIKTOK_PROVIDERS.INDOFINITY
        ? TIKTOK_PROVIDERS.INDOFINITY
        : TIKTOK_PROVIDERS.CUSTOM_BETA;

    console.log(`[TikTokProviderManager] Menginisialisasi provider TikTok: ${targetProvider}`);
    await this.setProvider(targetProvider, { saveConfig: false });
  }

  getProvider() {
    return this.activeProvider;
  }

  /**
   * Resolves the fixed target streamer from bound SA-CHAOS auth session or license validation.
   */
  getLicenseOwner() {
    return (
      global.saChaosAuthSession?.tiktok_username ||
      global.tokenOwner ||
      global.gameClientOwner ||
      GeneralConfig?.Tiktok?.owner ||
      this.handler?.tokenOwner ||
      ""
    ).replace(/^@+/, "").trim();
  }

  async refreshSigningServers(options = {}) {
    const apiBaseUrl =
      options.apiBaseUrl ||
      this.apiBaseUrl ||
      global.saChaosAuthSession?.apiBaseUrl ||
      process.env.SA_CHAOS_API_URL ||
      "https://api.sa-chaos.id";

    const result = await refreshSigningServers({
      apiBaseUrl,
      force: Boolean(options.force),
      timeoutMs: options.timeoutMs || 3000,
      fetchFn: options.fetchFn,
      persist: options.persist !== false,
    });

    const preferredId = GeneralConfig?.Tiktok?.SigningServer || this.customConnector.signerServer;
    const resolved = resolveSigningServer(preferredId);
    const changed =
      this.customConnector.signerServer !== resolved.id ||
      this.customConnector.signerBaseUrl !== resolved.url ||
      this.customConnector.signerServerName !== resolved.name;

    if (changed) {
      this.customConnector.setSignerServer(resolved.id);
    }
    if (!result.cached || changed) {
      this._emitStatusUpdate();
    }
    return result;
  }

  setSigningServer(serverId, { saveConfig = true } = {}) {
    const clean = String(serverId || "").trim().toLowerCase();
    const target = getSigningServersMap()[clean];
    if (!target || target.status !== "active") {
      return { ok: false, message: `Signing server "${clean}" tidak tersedia atau belum aktif.` };
    }
    this.customConnector.setSignerServer(clean);

    if (saveConfig) {
      if (!GeneralConfig.Tiktok) GeneralConfig.Tiktok = {};
      GeneralConfig.Tiktok.SigningServer = clean;
      try {
        writeJson(path.join(APP_DATA_ROOT, "config.json"), GeneralConfig);
      } catch (err) {
        console.error("[TikTokProviderManager] Gagal menyimpan SigningServer ke config.json:", err);
      }
    }

    if (this.activeProvider === TIKTOK_PROVIDERS.CUSTOM_BETA && this.customConnector.isConnected()) {
      this.customConnector.disconnect();
      this._activateProvider(TIKTOK_PROVIDERS.CUSTOM_BETA).catch(() => {});
    }

    this._emitStatusUpdate();
    return { ok: true, signingServerId: clean, signingServer: target.name, signingServerUrl: target.url };
  }

  setAutoFallback(enabled, { saveConfig = true } = {}) {
    this.autoFallbackEnabled = Boolean(enabled);
    if (saveConfig) {
      if (!GeneralConfig.Tiktok) GeneralConfig.Tiktok = {};
      GeneralConfig.Tiktok.AutoFallbackIndofinity = this.autoFallbackEnabled;
      try {
        writeJson(path.join(APP_DATA_ROOT, "config.json"), GeneralConfig);
      } catch (err) {
        console.error("[TikTokProviderManager] Gagal menyimpan AutoFallbackIndofinity:", err);
      }
    }
    this._emitStatusUpdate();
    return { ok: true, autoFallbackEnabled: this.autoFallbackEnabled };
  }

  /**
   * Automatically fails over to IndoFinity when the primary SA-CHAOS Signer fails.
   * Does not overwrite the user's preferred primary provider on disk so next restart or retry uses Signer.
   */
  async triggerFallbackToIndofinity(reason = "SA-CHAOS Signer tidak terjangkau") {
    if (this._disposed || this.activeProvider === FALLBACK_PROVIDER) {
      return { switched: false };
    }

    console.warn(`[TikTokProviderManager] Auto-Fallback aktif -> beralih ke IndoFinity. Alasan: ${reason}`);
    this.fallbackActive = true;
    this.fallbackReason = String(reason || "SA-CHAOS Signer gagal terhubung");
    this.fallbackSince = new Date().toISOString();

    await this.setProvider(FALLBACK_PROVIDER, { saveConfig: false, isAutoFallback: true });
    return {
      switched: true,
      provider: this.activeProvider,
      fallbackActive: this.fallbackActive,
      fallbackReason: this.fallbackReason,
    };
  }

  /**
   * Recovers from IndoFinity fallback back to the primary SA-CHAOS Live Signer.
   */
  async retryPrimarySigner() {
    this.fallbackActive = false;
    this.fallbackReason = null;
    this.fallbackSince = null;
    this._pendingFallbackReason = null;
    this.customConnector.lastError = null;
    await this.setProvider(TIKTOK_PROVIDERS.CUSTOM_BETA, { saveConfig: true });
    return this.getStatus();
  }

  /**
   * Returns unified provider and connection status for API & UI.
   */
  getStatus() {
    const licenseOwner = this.getLicenseOwner();
    const connectedAs = this.authSessionManager.getConnectedAs();
    const isCustom = this.activeProvider === TIKTOK_PROVIDERS.CUSTOM_BETA;
    const serverId = this.customConnector.signerServer || getDefaultSigningServerId();
    const serverObj = resolveSigningServer(serverId);

    const sharedSignerMeta = {
      defaultProvider: DEFAULT_PROVIDER,
      fallbackProvider: FALLBACK_PROVIDER,
      signingServer: serverObj.name,
      signingServerId: serverObj.id,
      signingServerUrl: serverObj.url,
      availableSigningServers: getSigningServersList(),
      autoFallbackEnabled: this.autoFallbackEnabled,
      fallbackActive: this.fallbackActive,
      fallbackReason: this.fallbackReason,
      fallbackSince: this.fallbackSince,
      jwtReady: Boolean(this.signerTokenManager?.cachedJwt && this.signerTokenManager.expiresAtMs > Date.now()),
    };

    if (!isCustom) {
      // IndoFinity status (Fallback or Manual Backup)
      const indoStatus = this.handler?.indofinityStatus || {};
      const isLive = Boolean(indoStatus.live || this.handler?.isLive || global.isLive);
      const isConnected = Boolean(indoStatus.connected || global.TikTokGatewayStatus === "Connected");

      return {
        ...sharedSignerMeta,
        selectedProvider: TIKTOK_PROVIDERS.INDOFINITY,
        providerRole: this.fallbackActive ? "auto_fallback" : "manual_fallback",
        channel: this.fallbackActive ? "IndoFinity (Auto Fallback)" : "IndoFinity (Fallback)",
        isCustomBeta: false,
        licenseOwner: licenseOwner ? `@${licenseOwner}` : "",
        connectedAs: indoStatus.uniqueId ? `@${indoStatus.uniqueId}` : (licenseOwner ? `@${licenseOwner}` : ""),
        watchingLive: licenseOwner ? `@${licenseOwner}` : (indoStatus.uniqueId ? `@${indoStatus.uniqueId}` : ""),
        roomStatus: isLive ? ROOM_STATUS.LIVE : (indoStatus.ok ? ROOM_STATUS.OFFLINE : ROOM_STATUS.UNKNOWN),
        connectionStatus: isConnected ? CONNECTION_STATUS.CONNECTED : CONNECTION_STATUS.DISCONNECTED,
        indofinityOnline: isConnected,
        isAuthenticated: this.authSessionManager.isAuthenticated(),
        signerAuthenticated: this.authSessionManager.isAuthenticated(),
        connectBlockError: this.lastConnectBlockError,
        error: this.lastConnectBlockError?.message || this.fallbackReason || null,
      };
    }

    // SA-CHAOS Live Signer (Primary / Default) status
    return {
      ...sharedSignerMeta,
      selectedProvider: TIKTOK_PROVIDERS.CUSTOM_BETA,
      providerRole: "primary",
      channel: "SA-CHAOS Signer (Default)",
      isCustomBeta: true,
      licenseOwner: licenseOwner ? `@${licenseOwner}` : "",
      connectedAs: connectedAs || "",
      watchingLive: licenseOwner ? `@${licenseOwner}` : "",
      roomStatus: this.liveMonitor.roomStatus,
      connectionStatus: this.customConnector.connectionStatus,
      roomId: this.customConnector.roomId || this.liveMonitor.currentRoomId,
      isAuthenticated: this.authSessionManager.isAuthenticated(),
      signerAuthenticated: this.authSessionManager.isAuthenticated(),
      connectBlockError: this.lastConnectBlockError,
      error:
        this.lastConnectBlockError?.message ||
        this.customConnector.lastError?.message ||
        this.liveMonitor.lastError?.message ||
        null,
    };
  }

  _emitStatusUpdate() {
    const status = this.getStatus();
    if (global.mainWindowInstance && !global.mainWindowInstance.isDestroyed()) {
      try {
        global.mainWindowInstance.webContents.send("tiktok:provider-status-changed", status);
      } catch {}
    }
    try {
      global.localConfigHandler?.scheduleRemoteStatePush?.(250);
    } catch {}
  }

  /**
   * Switches the active TikTok provider with guaranteed isolation & cleanup.
   */
  async setProvider(newProvider, options = { saveConfig: true, isAutoFallback: false }) {
    if (this._disposed) return;

    const normalized =
      newProvider === TIKTOK_PROVIDERS.INDOFINITY
        ? TIKTOK_PROVIDERS.INDOFINITY
        : TIKTOK_PROVIDERS.CUSTOM_BETA;

    // Guard: Prevent concurrent or recursive switching loops
    if (this._isSwitching) {
      return;
    }

    // Manual switch clears auto-fallback banner state
    if (!options?.isAutoFallback) {
      this.fallbackActive = false;
      this.fallbackReason = null;
      this.fallbackSince = null;
    }

    // Guard: No-op if target provider is already active and initialized
    if (this.activeProvider === normalized && this._initialized) {
      if (
        normalized === TIKTOK_PROVIDERS.CUSTOM_BETA &&
        !this.customConnector.isConnected() &&
        !this.customConnector._isConnecting
      ) {
        this._isSwitching = true;
        this._pendingFallbackReason = null;
        try {
          await this._activateProvider(normalized);
          this._emitStatusUpdate();
        } finally {
          this._isSwitching = false;
        }
        if (this._pendingFallbackReason && this.activeProvider === TIKTOK_PROVIDERS.CUSTOM_BETA && this.autoFallbackEnabled) {
          const pending = this._pendingFallbackReason;
          this._pendingFallbackReason = null;
          await this.triggerFallbackToIndofinity(pending);
        }
      }
      return;
    }

    this._isSwitching = true;
    this._pendingFallbackReason = null;
    try {
      const prevProvider = this.activeProvider;
      this.activeProvider = normalized;
      this._initialized = true;

      // 1. Safely stop the previous provider if switching
      if (prevProvider !== normalized) {
        liveEventRelay.ended();
        await this._deactivateProvider(prevProvider);
      }

      // 2. Persist configuration
      if (options?.saveConfig) {
        if (!GeneralConfig.Tiktok) GeneralConfig.Tiktok = {};
        if (!GeneralConfig.General) GeneralConfig.General = {};

        GeneralConfig.Tiktok.Provider = normalized;
        GeneralConfig.General.TiktokProvider = normalized;
        GeneralConfig.Tiktok.TiktokUseIndofinity = normalized === TIKTOK_PROVIDERS.INDOFINITY;

        try {
          writeJson(path.join(APP_DATA_ROOT, "config.json"), GeneralConfig);
        } catch (err) {
          console.error("[TikTokProviderManager] Gagal menyimpan config.json:", err);
        }
      }

      // 3. Activate the new provider
      await this._activateProvider(normalized);

      this._emitStatusUpdate();
      console.info(`[TikTokProviderManager] Provider aktif: ${normalized.toUpperCase()}`);
    } finally {
      this._isSwitching = false;
    }

    if (this._pendingFallbackReason && this.activeProvider === TIKTOK_PROVIDERS.CUSTOM_BETA && this.autoFallbackEnabled) {
      const pending = this._pendingFallbackReason;
      this._pendingFallbackReason = null;
      await this.triggerFallbackToIndofinity(pending);
    }
  }

  async _deactivateProvider(provider) {
    if (provider === TIKTOK_PROVIDERS.CUSTOM_BETA) {
      console.log("[TikTokProviderManager] Menghentikan SA-CHAOS Signer Connector & Room Monitoring...");
      this.liveMonitor.stopMonitoring();
      this.customConnector.disconnect();
      this.signerTokenManager.invalidate();
    } else {
      console.log("[TikTokProviderManager] Menghentikan IndoFinity connection...");
      if (this.handler && this.handler._tikfinityReconnectTimer) {
        clearTimeout(this.handler._tikfinityReconnectTimer);
        this.handler._tikfinityReconnectTimer = null;
      }
      if (this.handler && this.handler.tiktokConnection) {
        try {
          this.handler.tiktokConnection.removeAllListeners();
          this.handler.tiktokConnection.close();
        } catch {}
        this.handler.tiktokConnection = null;
      }
      if (this.handler && this.handler.tiktokLiveConn) {
        try { this.handler.tiktokLiveConn.disconnect(); } catch {}
        this.handler.tiktokLiveConn = null;
      }
    }
  }

  async _activateProvider(provider) {
    const licenseOwner = this.getLicenseOwner();

    if (provider === TIKTOK_PROVIDERS.INDOFINITY) {
      const target = licenseOwner || GeneralConfig?.Tiktok?.TiktokUsername || "";
      const gate = await this.enforceConnectTicket(target, "indofinity");
      if (!gate.allowed) {
        console.warn(`[TikTokProviderManager] Koneksi IndoFinity ditolak (${gate.code}): ${gate.message}`);
        return;
      }
      if (this.handler && typeof this.handler.SetupTiktok === "function") {
        this.handler.SetupTiktok();
      }
      return;
    }

    // SA-CHAOS Live Signer (Primary / Default): Guard if already connected or actively connecting
    if (
      (this.customConnector.isConnected() || this.customConnector._isConnecting) &&
      this.customConnector.targetUsername &&
      this.customConnector.targetUsername.toLowerCase() === licenseOwner.toLowerCase()
    ) {
      return;
    }

    console.info(`[TikTokProviderManager] Mengaktifkan SA-CHAOS Live Signer untuk @${licenseOwner || "unknown"}`);
    this.signerTokenManager.setGtaPath(GeneralConfig?.General?.GTA_PATH || "");
    this.liveMonitor.setTargetUsername(licenseOwner);
    this.customConnector.setTargetUsername(licenseOwner);

    if (!licenseOwner) {
      console.warn("[TikTokProviderManager] Target TikTok belum terdeteksi. Menunggu bind akun atau validasi lisensi...");
      return;
    }

    // Restore TikTok browser session if needed
    if (!this.authSessionManager.isAuthenticated() && typeof this.authSessionManager.restoreSession === "function") {
      await this.authSessionManager.restoreSession();
    }

    if (!this.authSessionManager.isAuthenticated()) {
      console.info("[TikTokProviderManager] Sesi login TikTok belum tersedia. Login di TikTok Live Hub untuk mengaktifkan SA-CHAOS Signer.");
      return;
    }

    // Enforce server-signed EdDSA connect-ticket before connecting to TikTok LIVE
    const gate = await this.enforceConnectTicket(licenseOwner, "custom_beta");
    if (!gate.allowed) {
      console.warn(`[TikTokProviderManager] Koneksi SA-CHAOS Signer ditolak (${gate.code}): ${gate.message}`);
      return;
    }

    // Preflight room status check
    const statusResult = await this.liveMonitor.checkLiveStatus(licenseOwner);
    if (statusResult.isLive && statusResult.status === ROOM_STATUS.LIVE) {
      console.info(`[TikTokProviderManager] Streamer @${licenseOwner} terdeteksi LIVE! Memulai koneksi SA-CHAOS Signer...`);
      await this.customConnector.connect().catch((err) => {
        console.error("[TikTokProviderManager] Error initial connect via Signer:", err.message);
      });
    } else {
      console.info(`[TikTokProviderManager] Streamer @${licenseOwner} saat ini OFFLINE. Memulai monitoring offline...`);
      this._startOfflineMonitoringIfNeeded();
    }
  }

  _startOfflineMonitoringIfNeeded() {
    if (this.activeProvider !== TIKTOK_PROVIDERS.CUSTOM_BETA) return;
    const licenseOwner = this.getLicenseOwner();
    if (!licenseOwner) return;

    this.liveMonitor.startMonitoring(licenseOwner);
  }

  async _handleStreamerBecameLive(roomId, username) {
    if (this.activeProvider !== TIKTOK_PROVIDERS.CUSTOM_BETA) return;
    const gate = await this.enforceConnectTicket(username, "custom_beta");
    if (!gate.allowed) {
      console.warn(`[TikTokProviderManager] Koneksi ke LIVE @${username} ditolak (${gate.code}): ${gate.message}`);
      return;
    }
    console.info(`[TikTokProviderManager] Menghubungkan ke LIVE @${username} via SA-CHAOS Signer (Room ID: ${roomId})...`);
    try {
      await this.customConnector.connect();
    } catch (err) {
      console.error("[TikTokProviderManager] Gagal menghubungkan ke room yang baru LIVE:", err.message);
    }
  }

  _handleStreamerEndedLive() {
    if (this.activeProvider !== TIKTOK_PROVIDERS.CUSTOM_BETA) return;
    console.info("[TikTokProviderManager] Streamer mengakhiri LIVE. Menutup koneksi dan beralih ke offline monitoring...");
    this.customConnector.disconnect();
    this._startOfflineMonitoringIfNeeded();
  }

  /**
   * Forwards normalized events from SA-CHAOS Signer into the existing SA-CHAOS pipeline.
   */
  _handleCustomLiveEvent(event) {
    if (!this.handler || this.activeProvider !== TIKTOK_PROVIDERS.CUSTOM_BETA) {
      return;
    }

    const { type, data } = event;
    liveEventRelay.publish(type, data);
    if (type === "chat" && typeof this.handler.onMessage === "function") {
      this.handler.onMessage(data);
    } else if (type === "gift" && typeof this.handler.onGift === "function") {
      this.handler.onGift(data);
    }
  }

  /**
   * Refreshes target owner when account binding or license is updated.
   */
  updateLicenseOwner(newOwner) {
    const clean = (newOwner || "").replace(/^@+/, "").trim();
    if (!clean) return;

    const currentOwner = (this.customConnector.targetUsername || "").replace(/^@+/, "").trim();
    const isSameOwner = currentOwner.toLowerCase() === clean.toLowerCase();

    this.liveMonitor.setTargetUsername(clean);
    this.customConnector.setTargetUsername(clean);

    if (this.activeProvider === TIKTOK_PROVIDERS.CUSTOM_BETA) {
      if (isSameOwner && (this.customConnector.isConnected() || this.customConnector._isConnecting)) {
        return;
      }
      this._activateProvider(TIKTOK_PROVIDERS.CUSTOM_BETA);
    }
  }

  dispose() {
    this._disposed = true;
    this.liveMonitor.dispose();
    this.customConnector.dispose();
    this.signerTokenManager.dispose();
  }
}

// Global singleton instance
export let globalTikTokProviderManager = null;

export function initializeGlobalTikTokProviderManager(handler = null) {
  if (!globalTikTokProviderManager) {
    globalTikTokProviderManager = new TikTokProviderManager({ handler });
    global.TikTokProviderManager = globalTikTokProviderManager;
  } else if (handler) {
    globalTikTokProviderManager.setHandler(handler);
  }
  return globalTikTokProviderManager;
}
