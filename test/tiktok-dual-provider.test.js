import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const testStoragePath = path.join(__dirname, "test-auth-session.json");

import {
  TIKTOK_PROVIDERS,
  DEFAULT_PROVIDER,
  FALLBACK_PROVIDER,
  ROOM_STATUS,
  CONNECTION_STATUS,
  ERROR_CODES,
  TIKTOK_AUTH_STATE,
  TikTokConnectorError,
} from "../main/server/tiktok-constants.js";

import {
  SignerTokenManager,
  decodeJwtClaims,
} from "../main/server/signer-token-manager.js";

import {
  TikTokAuthSessionManager,
  REQUIRED_COOKIES,
} from "../main/server/tiktok-auth-session.js";

import { TikTokLiveMonitor } from "../main/server/tiktok-live-monitor.js";
import { GeneralConfig } from "../main/server/shared.js";
import {
  CustomTikTokConnector,
  createCustomSignerApiClient,
  normalizeTikTokEvent,
} from "../main/server/custom-tiktok-connector.js";
import { TikTokProviderManager } from "../main/server/tiktok-provider-manager.js";
import { TikTok } from "../main/server/tiktok.js";
import { LocalConfigHandler } from "../main/server/local-config.js";
import {
  isAllowedSignerUrl,
  refreshSigningServers,
  resetSigningServersRegistry,
  getSigningServersList,
} from "../main/server/signing-servers-registry.js";

// Helper to create mock JWT string with arbitrary payload
function createMockJwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: "EdDSA", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = "mock-sig";
  return `${header}.${body}.${signature}`;
}

const allowAllTickets = async ({ target }) => ({ allowed: true, code: "OK", target });

// ─────────────────────────────────────────────────────────────────────────────
// Test Suite A: Default IndoFinity Provider Invariant (V1-safe fallback)
// ─────────────────────────────────────────────────────────────────────────────
test("A. Default Provider Invariant: IndoFinity is default and switching to Custom Beta cleans up safely", async (t) => {
  if (GeneralConfig?.Tiktok) delete GeneralConfig.Tiktok.Provider;
  if (GeneralConfig?.General) delete GeneralConfig.General.TiktokProvider;

  assert.equal(DEFAULT_PROVIDER, "indofinity", "Default provider must be indofinity (V1-safe fallback)");
  assert.equal(FALLBACK_PROVIDER, "indofinity", "Fallback provider must be indofinity");

  const manager = new TikTokProviderManager({ connectTicketEnforcer: allowAllTickets });
  await manager.initialize();

  assert.equal(manager.getProvider(), "indofinity", "Default initialized provider must be IndoFinity");

  const status = manager.getStatus();
  assert.equal(status.selectedProvider, "indofinity");
  assert.equal(status.isCustomBeta, false);
  assert.equal(status.autoFallbackEnabled, true);
  assert.equal(status.fallbackActive, false);

  // Switching to IndoFinity fallback must keep signer JWT & timers clean
  await manager.setProvider(TIKTOK_PROVIDERS.INDOFINITY, { saveConfig: false });
  assert.equal(manager.getProvider(), "indofinity");
  assert.equal(manager.signerTokenManager.cachedJwt, null);
  assert.equal(manager.signerTokenManager._refreshTimer, null);

  manager.dispose();
});

// ─────────────────────────────────────────────────────────────────────────────
// Test Suite B: JWT Token Manager (Issuance, Caching, Expiry & Backoff)
// ─────────────────────────────────────────────────────────────────────────────
test("B. JWT Token Manager: token acquisition, deduplication, caching, and rejection", async (t) => {
  let fetchCount = 0;
  const mockJwt = createMockJwt({
    sub: "streamer_alpha",
    owner: "streamer_alpha",
    scope: ["sign:live"],
    exp: Math.floor(Date.now() / 1000) + 300,
  });

  const mockFetch = async (url, opts) => {
    fetchCount++;
    const auth = opts.headers["Authorization"];
    if (auth === "Bearer valid-license-123") {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          access_token: mockJwt,
          token_type: "Bearer",
          expires_in: 300,
        }),
      };
    } else if (auth === "Bearer invalid-license") {
      return {
        ok: false,
        status: 401,
        text: async () => "Invalid license key",
      };
    } else {
      return {
        ok: false,
        status: 500,
        text: async () => "Internal server error",
      };
    }
  };

  // 1. Successful JWT issuance with caching
  const tokenManager = new SignerTokenManager({
    licenseToken: "valid-license-123",
    fetchFn: mockFetch,
  });

  const jwt1 = await tokenManager.getValidToken();
  assert.equal(jwt1, mockJwt);
  assert.equal(fetchCount, 1);

  // 2. Cached token reuse (no second network request)
  const jwt2 = await tokenManager.getValidToken();
  assert.equal(jwt2, mockJwt);
  assert.equal(fetchCount, 1, "Cached token should not trigger another fetch");

  // 3. Concurrent refresh deduplication
  tokenManager.invalidate();
  const [resA, resB] = await Promise.all([
    tokenManager.getValidToken(),
    tokenManager.getValidToken(),
  ]);
  assert.equal(resA, mockJwt);
  assert.equal(resB, mockJwt);
  assert.equal(fetchCount, 2, "Concurrent requests must be deduplicated into a single network call");

  // 4. Definitive rejection on invalid license (HTTP 401)
  const badTokenManager = new SignerTokenManager({
    licenseToken: "invalid-license",
    fetchFn: mockFetch,
  });

  await assert.rejects(
    async () => badTokenManager.getValidToken(),
    (err) => err.code === ERROR_CODES.LICENSE_INVALID
  );
  assert.equal(badTokenManager._refreshTimer, null, "Definitive rejection must not schedule retry timer");

  tokenManager.dispose();
  badTokenManager.dispose();
});

// ─────────────────────────────────────────────────────────────────────────────
// Test Suite C: TikTok Session Auth & Cookie Validation & Disk Persistence
// ─────────────────────────────────────────────────────────────────────────────
test("C. TikTok Auth Session: cookie completeness check and identity verification", async (t) => {
  try {
    if (fs.existsSync(testStoragePath)) fs.unlinkSync(testStoragePath);
  } catch {}
  const auth = new TikTokAuthSessionManager({ storagePath: testStoragePath });

  assert.equal(auth.isAuthenticated(), false);
  assert.equal(auth.getConnectedAs(), null);

  // Partial cookies should not count as authenticated
  auth.setSessionFromCookies({
    sessionid: "test-session-id",
    ttwid: "test-ttwid",
  });
  assert.equal(auth.isAuthenticated(), false, "Missing cookies must keep state unauthenticated");

  // Full required cookies set
  auth.setSessionFromCookies(
    {
      sessionid: "sess_12345",
      sessionid_ss: "sess_12345",
      sid_tt: "sid_999",
      ttwid: "ttwid_abc",
      "tt-target-idc": "maliva",
    },
    "@account_streamer_b"
  );

  assert.equal(auth.isAuthenticated(), true);
  assert.equal(auth.getConnectedAs(), "@account_streamer_b");

  // Verify Rust QuickJS signing header format
  const signerHeader = auth.getSignerCookieHeader();
  assert.ok(signerHeader.includes("sessionid=sess_12345"));
  assert.ok(signerHeader.includes("ttwid=ttwid_abc"));
  assert.ok(signerHeader.includes("sid_tt=sid_999"));

  // Verify connector session bundle format
  const bundle = auth.getConnectorSessionBundle();
  assert.deepEqual(bundle, {
    type: "cookie",
    value: {
      sessionId: "sess_12345",
      ttTargetIdc: "maliva",
    },
  });

  // Verify disk persistence across restarts: instantiate a new manager with the same storagePath
  const restartedAuth = new TikTokAuthSessionManager({ storagePath: testStoragePath });
  assert.equal(restartedAuth.isAuthenticated(), true, "Saved session must be automatically restored on app restart");
  assert.equal(restartedAuth.getConnectedAs(), "@account_streamer_b");
  assert.equal(restartedAuth.getCookies()["sessionid"], "sess_12345");

  // Verify that the file on disk is ENCRYPTED with AES-256 (not plaintext JSON)
  const rawDiskContent = fs.readFileSync(testStoragePath, "utf8");
  assert.throws(
    () => JSON.parse(rawDiskContent),
    "Disk file must be encrypted AES-256 ciphertext and NOT valid plaintext JSON"
  );
  assert.ok(
    !rawDiskContent.includes("sess_12345"),
    "Sensitive cookies must not appear in plaintext in the file"
  );

  // Verify clearing session removes storage file and clears memory
  await restartedAuth.clearSession();
  assert.equal(restartedAuth.isAuthenticated(), false);
  assert.equal(restartedAuth.getConnectedAs(), null);
  assert.equal(restartedAuth.getSignerCookieHeader(), "");
  assert.equal(fs.existsSync(testStoragePath), false, "Storage file must be removed on clearSession()");
});

// ─────────────────────────────────────────────────────────────────────────────
// Test Suite D: LIVE / OFFLINE Detection & Monitoring Invariant
// ─────────────────────────────────────────────────────────────────────────────
test("D. LIVE / OFFLINE Detection: preflight check, distinguishing network errors from offline", async (t) => {
  let mockLiveStatus = true;
  let shouldThrowNetworkError = false;

  const mockFactory = (username, opts) => {
    return {
      fetchIsLive: async () => {
        if (shouldThrowNetworkError) {
          throw new Error("ETIMEDOUT: Connection timed out to TikTok gateway");
        }
        return mockLiveStatus;
      },
      fetchRoomId: async () => "7435123456789012345",
      disconnect: () => {},
    };
  };

  const monitor = new TikTokLiveMonitor({
    targetUsername: "streamer_alpha",
    connectionFactory: mockFactory,
    pollIntervalSeconds: 0.05,
    jitterMaxSeconds: 0.01,
  });

  // 1. Streamer LIVE -> status LIVE
  const resLive = await monitor.checkLiveStatus();
  assert.equal(resLive.isLive, true);
  assert.equal(resLive.status, ROOM_STATUS.LIVE);
  assert.equal(monitor.roomStatus, ROOM_STATUS.LIVE);

  // 2. Streamer OFFLINE -> status OFFLINE
  mockLiveStatus = false;
  const resOffline = await monitor.checkLiveStatus();
  assert.equal(resOffline.isLive, false);
  assert.equal(resOffline.status, ROOM_STATUS.OFFLINE);
  assert.equal(monitor.roomStatus, ROOM_STATUS.OFFLINE);

  // 3. Network error -> status UNKNOWN (NEVER declare OFFLINE on network error!)
  shouldThrowNetworkError = true;
  const resError = await monitor.checkLiveStatus();
  assert.equal(resError.status, ROOM_STATUS.UNKNOWN, "Network error must report UNKNOWN, not OFFLINE");
  assert.equal(monitor.roomStatus, ROOM_STATUS.UNKNOWN);

  // 4. Offline monitoring detects transition to LIVE
  shouldThrowNetworkError = false;
  mockLiveStatus = false;
  await monitor.checkLiveStatus();

  let liveTriggered = false;
  monitor.onLiveStarted = ({ roomId, username }) => {
    liveTriggered = true;
    assert.equal(username, "streamer_alpha");
  };

  monitor.startMonitoring(null, 10);
  assert.equal(monitor._isPolling, false);

  // Switch to LIVE
  mockLiveStatus = true;

  // Wait for monitor poll cycle
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(liveTriggered, true, "Monitor must trigger onLiveStarted when streamer starts broadcasting");

  monitor.dispose();
});

// ─────────────────────────────────────────────────────────────────────────────
// Test Suite E: Provider Switching & Isolation Safety
// ─────────────────────────────────────────────────────────────────────────────
test("E. Provider Switching: IndoFinity <-> Custom Beta with safe resource cleanup", async (t) => {
  const auth = new TikTokAuthSessionManager({ storagePath: testStoragePath });
  auth.setSessionFromCookies(
    {
      sessionid: "sess_beta",
      sessionid_ss: "sess_beta",
      sid_tt: "sid_beta",
      ttwid: "ttwid_beta",
      "tt-target-idc": "maliva",
    },
    "@account_beta"
  );

  let mockWsOpen = false;
  const mockFactory = (username, opts) => {
    const emitter = new EventEmitter();
    emitter.connect = async () => {
      mockWsOpen = true;
      return { roomId: "7123456789", roomInfo: { owner: { display_id: username } } };
    };
    emitter.disconnect = () => {
      mockWsOpen = false;
    };
    return emitter;
  };

  const manager = new TikTokProviderManager({
    authSessionManager: auth,
    initialProvider: TIKTOK_PROVIDERS.INDOFINITY,
    connectTicketEnforcer: allowAllTickets,
  });

  manager.customConnector.connectionFactory = mockFactory;
  manager.liveMonitor.connectionFactory = (user, opts) => ({
    fetchIsLive: async () => true,
    fetchRoomId: async () => "7123456789",
    disconnect: () => {},
  });

  // Start in IndoFinity fallback
  assert.equal(manager.getProvider(), TIKTOK_PROVIDERS.INDOFINITY);

  // Switch IndoFinity -> Custom Beta
  global.tokenOwner = "streamer_licensed";
  await manager.setProvider(TIKTOK_PROVIDERS.CUSTOM_BETA, { saveConfig: false });

  assert.equal(manager.getProvider(), TIKTOK_PROVIDERS.CUSTOM_BETA);
  const statusBeta = manager.getStatus();
  assert.equal(statusBeta.selectedProvider, TIKTOK_PROVIDERS.CUSTOM_BETA);
  assert.equal(statusBeta.isCustomBeta, true);
  assert.equal(statusBeta.licenseOwner, "@streamer_licensed");
  assert.equal(statusBeta.connectedAs, "@account_beta");
  assert.equal(statusBeta.watchingLive, "@streamer_licensed");

  // Switch Custom Beta -> IndoFinity
  await manager.setProvider(TIKTOK_PROVIDERS.INDOFINITY, { saveConfig: false });
  assert.equal(manager.getProvider(), TIKTOK_PROVIDERS.INDOFINITY);

  // Ensure Custom Beta resources are cleaned up
  assert.equal(manager.customConnector.isConnected(), false);
  assert.equal(manager.liveMonitor._pollTimer, null);

  manager.dispose();
});

// ─────────────────────────────────────────────────────────────────────────────
// Test Suite F: Event Compatibility & No Duplicate Delivery
// ─────────────────────────────────────────────────────────────────────────────
test("F. Event Compatibility: chat and gift normalization without duplication", async (t) => {
  const dispatchedEvents = [];
  const mockHandler = {
    onMessage: (data) => dispatchedEvents.push({ type: "chat", text: data.comment }),
    onGift: (data) => dispatchedEvents.push({ type: "gift", giftId: data.giftId, count: data.count }),
  };

  const auth = new TikTokAuthSessionManager({ storagePath: testStoragePath });
  auth.setSessionFromCookies(
    {
      sessionid: "sess_ok",
      ttwid: "ttwid_ok",
      "tt-target-idc": "maliva",
      sid_tt: "sid_ok",
      sessionid_ss: "sess_ok",
    },
    "@user_tester"
  );

  let capturedEmitter = null;
  const mockFactory = (username, opts) => {
    const emitter = new EventEmitter();
    capturedEmitter = emitter;
    emitter.connect = async () => ({ roomId: "888888" });
    emitter.disconnect = () => {};
    return emitter;
  };

  const manager = new TikTokProviderManager({
    authSessionManager: auth,
    handler: mockHandler,
    initialProvider: TIKTOK_PROVIDERS.INDOFINITY,
    connectTicketEnforcer: allowAllTickets,
  });

  manager.customConnector.connectionFactory = mockFactory;
  manager.liveMonitor.connectionFactory = () => ({
    fetchIsLive: async () => true,
    fetchRoomId: async () => "888888",
    disconnect: () => {},
  });

  global.tokenOwner = "licensed_creator";
  await manager.setProvider(TIKTOK_PROVIDERS.CUSTOM_BETA, { saveConfig: false });

  assert.ok(capturedEmitter !== null, "Connection instance must be created");

  // Simulate chat and gift events
  capturedEmitter.emit("chat", { comment: "Hello Chaos Mod!" });
  capturedEmitter.emit("gift", { giftId: 5655, count: 1 });
  capturedEmitter.emit("gift", { giftId: 5655, count: 5 });

  assert.equal(dispatchedEvents.length, 3);
  assert.deepEqual(dispatchedEvents[0], { type: "chat", text: "Hello Chaos Mod!" });
  assert.deepEqual(dispatchedEvents[1], { type: "gift", giftId: 5655, count: 1 });
  assert.deepEqual(dispatchedEvents[2], { type: "gift", giftId: 5655, count: 5 });

  // Switch back to IndoFinity: events from disconnected emitter must be ignored
  await manager.setProvider(TIKTOK_PROVIDERS.INDOFINITY, { saveConfig: false });
  capturedEmitter.emit("chat", { comment: "Stale event after disconnect" });

  assert.equal(dispatchedEvents.length, 3, "Stale events after provider switch must not be dispatched");

  manager.dispose();
});

// ─────────────────────────────────────────────────────────────────────────────
// Test Suite G: License Owner Deduplication & Periodic Poll Protection
// ─────────────────────────────────────────────────────────────────────────────
test("G. License Owner deduplication: repeated updateLicenseOwner calls do not re-connect or re-activate when already connected", async (t) => {
  const auth = new TikTokAuthSessionManager({ storagePath: testStoragePath });
  auth.setSessionFromCookies({
    sessionid: "sess_123",
    "tt-target-idc": "alisg",
    sessionid_ss: "sess_ss_123",
    sid_tt: "sid_123",
    ttwid: "ttwid_123",
  }, "@connected_user");

  let connectionAttempts = 0;
  const mockFactory = (username, opts) => {
    connectionAttempts++;
    const emitter = new EventEmitter();
    emitter.connect = async () => ({ roomId: "999999" });
    emitter.disconnect = () => {};
    return emitter;
  };

  const manager = new TikTokProviderManager({
    authSessionManager: auth,
    initialProvider: TIKTOK_PROVIDERS.INDOFINITY,
    connectTicketEnforcer: allowAllTickets,
  });

  manager.customConnector.connectionFactory = mockFactory;
  manager.liveMonitor.connectionFactory = () => ({
    fetchIsLive: async () => true,
    fetchRoomId: async () => "999999",
    disconnect: () => {},
  });

  global.tokenOwner = "streamer_unique";
  await manager.setProvider(TIKTOK_PROVIDERS.CUSTOM_BETA, { saveConfig: false });

  assert.equal(connectionAttempts, 1, "Should connect once upon provider activation");
  assert.equal(manager.customConnector.isConnected(), true, "Should be connected");

  // Simulate periodic CLEO /credentials poll with same owner
  manager.updateLicenseOwner("streamer_unique");
  manager.updateLicenseOwner("@streamer_unique");
  manager.updateLicenseOwner("streamer_unique");

  assert.equal(connectionAttempts, 1, "Repeated polls with same owner must NOT trigger re-connection");

  manager.dispose();
  try {
    if (fs.existsSync(testStoragePath)) fs.unlinkSync(testStoragePath);
  } catch {}
});

// ─────────────────────────────────────────────────────────────────────────────
// Test Suite H: Protobuf v2.5+ Event Normalization (Gift & Chat)
// ─────────────────────────────────────────────────────────────────────────────
test("H. Event Normalization: tiktok-live-connector v2.5+ gift and chat payloads map cleanly to SA-CHAOS schema", () => {
  const rawGift = {
    common: { msgId: "7450000111222333" },
    giftId: "10716",
    repeatCount: 3,
    repeatEnd: 1,
    groupId: "99887766",
    user: {
      idStr: "123456789",
      displayId: "donatur_keren",
      nickname: "Donatur Keren",
      avatarThumb: { urlList: ["https://cdn.example/avatar.png"] },
    },
    gift: {
      id: "10716",
      name: "Blow a kiss",
      describe: "Sent Blow a kiss",
      diamondCount: 5,
      type: 1,
      icon: { urlList: ["https://cdn.example/gift.png"] },
    },
  };

  const gift = normalizeTikTokEvent("gift", rawGift);
  assert.equal(gift.uniqueId, "donatur_keren");
  assert.equal(gift.user.uniqueId, "donatur_keren");
  assert.equal(gift.nickname, "Donatur Keren");
  assert.equal(gift.userId, "123456789");
  assert.equal(gift.msgId, "7450000111222333");
  assert.equal(gift.giftId, "10716");
  assert.equal(gift.giftName, "Blow a kiss");
  assert.equal(gift.describe, "Sent Blow a kiss");
  assert.equal(gift.diamondCount, 5);
  assert.equal(gift.giftType, 1);
  assert.equal(gift.repeatCount, 3);
  assert.equal(gift.repeatEnd, true);
  assert.equal(gift.groupId, "99887766");
  assert.equal(gift.giftPictureUrl, "https://cdn.example/gift.png");
  assert.equal(gift.profilePictureUrl, "https://cdn.example/avatar.png");

  const rawChat = {
    common: { msgId: "7450000999888777" },
    content: "putar dQw4w9WgXcQ",
    user: {
      idStr: "555666777",
      displayId: "penonton_aktif",
      nickname: "Penonton Aktif",
    },
  };

  const chat = normalizeTikTokEvent("chat", rawChat);
  assert.equal(chat.uniqueId, "penonton_aktif");
  assert.equal(chat.user.uniqueId, "penonton_aktif");
  assert.equal(chat.nickname, "Penonton Aktif");
  assert.equal(chat.msgId, "7450000999888777");
  assert.equal(chat.comment, "putar dQw4w9WgXcQ");
  assert.equal(chat.message, "putar dQw4w9WgXcQ");
  assert.equal(chat.content, "putar dQw4w9WgXcQ");
});

// ─────────────────────────────────────────────────────────────────────────────
// Test Suite I: Auto-Fallback to IndoFinity on Signer Failure & Primary Recovery
// ─────────────────────────────────────────────────────────────────────────────
test("I. Auto-Fallback: SA-CHAOS Signer failure falls back to IndoFinity, bind violation blocks both, retry restores Signer", async () => {
  const auth = new TikTokAuthSessionManager({ storagePath: testStoragePath });
  auth.setSessionFromCookies(
    {
      sessionid: "sess_fb",
      sessionid_ss: "sess_fb",
      sid_tt: "sid_fb",
      ttwid: "ttwid_fb",
      "tt-target-idc": "maliva",
    },
    "@fallback_streamer"
  );

  let indofinitySetupCalled = 0;
  const mockHandler = {
    SetupTiktok: () => {
      indofinitySetupCalled++;
    },
  };

  let signerShouldFail = true;
  const mockFactory = () => {
    const emitter = new EventEmitter();
    emitter.connect = async () => {
      if (signerShouldFail) {
        throw new TikTokConnectorError(ERROR_CODES.SIGNER_UNAVAILABLE, "Signer 503 Service Unavailable");
      }
      return { roomId: "555111" };
    };
    emitter.disconnect = () => {};
    return emitter;
  };

  const manager = new TikTokProviderManager({
    authSessionManager: auth,
    handler: mockHandler,
    autoFallbackEnabled: true,
    connectTicketEnforcer: allowAllTickets,
  });

  manager.customConnector.connectionFactory = mockFactory;
  manager.liveMonitor.connectionFactory = () => ({
    fetchIsLive: async () => true,
    fetchRoomId: async () => "555111",
    disconnect: () => {},
  });

  const prevProvider = GeneralConfig.Tiktok?.Provider;
  if (GeneralConfig.Tiktok) GeneralConfig.Tiktok.Provider = TIKTOK_PROVIDERS.CUSTOM_BETA;

  global.tokenOwner = "fallback_streamer";
  await manager.initialize();

  await new Promise((r) => setTimeout(r, 30));

  assert.equal(manager.getProvider(), TIKTOK_PROVIDERS.INDOFINITY, "Must auto-fallback to IndoFinity when Signer fails");
  const fbStatus = manager.getStatus();
  assert.equal(fbStatus.fallbackActive, true);
  assert.equal(fbStatus.providerRole, "auto_fallback");
  assert.match(fbStatus.fallbackReason, /503 Service Unavailable/);
  assert.ok(indofinitySetupCalled >= 1, "IndoFinity SetupTiktok must be invoked on fallback");

  // Retry primary signer after signer recovers
  signerShouldFail = false;
  const recovered = await manager.retryPrimarySigner();
  assert.equal(manager.getProvider(), TIKTOK_PROVIDERS.CUSTOM_BETA);
  assert.equal(recovered.fallbackActive, false);
  assert.equal(recovered.providerRole, "primary");
  assert.equal(manager.customConnector.isConnected(), true);

  manager.dispose();

  // Security check: Bind/Connect-Ticket violation MUST NOT bypass via fallback (V2 session active)
  global.saChaosAuthSession = {
    user: { id: 99, username: "v2_bound_user" },
    accessToken: "v2-jwt-token",
    tiktok_username: "different_bound_account",
  };
  let fallbackCalledOnBindBlock = 0;
  const blockedManager = new TikTokProviderManager({
    authSessionManager: auth,
    handler: { SetupTiktok: () => { fallbackCalledOnBindBlock++; } },
    autoFallbackEnabled: true,
    connectTicketEnforcer: async () => ({
      allowed: false,
      code: "TIKTOK_MISMATCH",
      message: "Target does not match bound TikTok account.",
    }),
  });
  blockedManager.customConnector.connectionFactory = mockFactory;
  blockedManager.liveMonitor.connectionFactory = () => ({
    fetchIsLive: async () => true,
    fetchRoomId: async () => "555111",
    disconnect: () => {},
  });

  await blockedManager.initialize();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(blockedManager.getProvider(), TIKTOK_PROVIDERS.CUSTOM_BETA, "Bind block must stay blocked without bypassing to fallback");
  assert.equal(blockedManager.fallbackActive, false);
  assert.equal(fallbackCalledOnBindBlock, 0);
  assert.equal(blockedManager.lastConnectBlockError?.code, "TIKTOK_MISMATCH");

  if (GeneralConfig.Tiktok) {
    if (prevProvider === undefined) delete GeneralConfig.Tiktok.Provider;
    else GeneralConfig.Tiktok.Provider = prevProvider;
  }
  delete global.saChaosAuthSession;
  delete global.tokenOwner;
  blockedManager.dispose();
  try {
    if (fs.existsSync(testStoragePath)) fs.unlinkSync(testStoragePath);
  } catch {}
});

// ─────────────────────────────────────────────────────────────────────────────
// Test Suite J: Legacy V1 Token Mode vs V2 Connect-Ticket Enforcement
// ─────────────────────────────────────────────────────────────────────────────
test("J. Legacy V1 Mode (Pre-V2): V1 allowed before & after token validation while preserving owner check, V2 session always enforces connect-ticket", async () => {
  let v2TicketCalls = 0;
  const manager = new TikTokProviderManager({
    connectTicketEnforcer: async () => {
      v2TicketCalls++;
      return { allowed: false, code: "TIKTOK_NOT_BOUND", message: "V2 ticket required" };
    },
  });

  // 0. Startup / pre-validation V1 mode (no V2 session, no legacyV1TokenSession yet) -> allowed without breaking V1
  global.saChaosAuthSession = { user: null, accessToken: null, tiktok_username: null };
  delete global.legacyV1TokenSession;
  delete global.tokenOwner;
  const okV1Startup = await manager.enforceConnectTicket("@v1_streamer", "indofinity");
  assert.equal(okV1Startup.allowed, true);
  assert.equal(okV1Startup.code, "OK_LEGACY_V1");
  assert.equal(v2TicketCalls, 0);

  // 1. Legacy V1 token validated, no V2 auth session -> matching owner allowed
  global.legacyV1TokenSession = { validated: true, owner: "v1_streamer" };
  const okV1 = await manager.enforceConnectTicket("@v1_streamer", "indofinity");
  assert.equal(okV1.allowed, true);
  assert.equal(okV1.code, "OK_LEGACY_V1");
  assert.equal(v2TicketCalls, 0);

  // 2. Legacy V1 token validated -> mismatched owner blocked
  const mismatchV1 = await manager.enforceConnectTicket("@other_user", "indofinity");
  assert.equal(mismatchV1.allowed, false);
  assert.equal(mismatchV1.code, "TIKTOK_MISMATCH");

  // 3. When V2 auth session is active -> V2 connect-ticket MUST be enforced even if legacyV1TokenSession existed
  global.saChaosAuthSession = { user: { id: 1, username: "v2_user" }, accessToken: "jwt-abc", tiktok_username: null };
  const v2Blocked = await manager.enforceConnectTicket("@v1_streamer", "custom_beta");
  assert.equal(v2Blocked.allowed, false);
  assert.equal(v2Blocked.code, "TIKTOK_NOT_BOUND");
  assert.equal(v2TicketCalls, 1);

  // 4. When SA_CHAOS_REQUIRE_V2_CONNECT_TICKET=true -> V2 connect-ticket is enforced even without V2 session
  global.saChaosAuthSession = { user: null, accessToken: null, tiktok_username: null };
  process.env.SA_CHAOS_REQUIRE_V2_CONNECT_TICKET = "true";
  try {
    const strictBlocked = await manager.enforceConnectTicket("@v1_streamer", "indofinity");
    assert.equal(strictBlocked.allowed, false);
    assert.equal(v2TicketCalls, 2);
  } finally {
    delete process.env.SA_CHAOS_REQUIRE_V2_CONNECT_TICKET;
  }

  // Cleanup globals
  delete global.legacyV1TokenSession;
  delete global.saChaosAuthSession;
  delete global.tokenOwner;
  manager.dispose();
});

// ─────────────────────────────────────────────────────────────────────────────
// Test Suite K: Dynamic Remote Signing Server Registry (api.sa-chaos.id)
// ─────────────────────────────────────────────────────────────────────────────
test("K. Remote Signing Servers: fetches from api.sa-chaos.id, enforces domain allowlist, supports switching & offline fallback", async () => {
  resetSigningServersRegistry();

  assert.equal(isAllowedSignerUrl("https://signer3.sa-chaos.id"), true);
  assert.equal(isAllowedSignerUrl("https://signer.sa-chaos.my.id"), true);
  assert.equal(isAllowedSignerUrl("http://signer.sa-chaos.id"), false, "Must enforce HTTPS");
  assert.equal(isAllowedSignerUrl("https://evil.example.com"), false, "Must reject foreign domains");
  assert.equal(isAllowedSignerUrl("https://sa-chaos.id.evil.com"), false, "Must reject spoofed suffixes");

  const mockFetch = async (url) => {
    assert.equal(url, "https://api.sa-chaos.id/api/live/signing-servers");
    return {
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        data: {
          default_server: "los_santos",
          servers: [
            { id: "los_santos", name: "Los Santos Server", url: "https://signer.sa-chaos.id", status: "active" },
            { id: "las_venturas", name: "Las Venturas Server", url: "https://signer3.sa-chaos.id/", status: "active" },
            { id: "rogue_node", name: "Rogue", url: "https://rogue.evil.net", status: "active" },
            { id: "maint_node", name: "Maintenance Node", url: "https://signer4.sa-chaos.id", status: "maintenance" },
          ],
        },
      }),
    };
  };

  const res = await refreshSigningServers({
    apiBaseUrl: "https://api.sa-chaos.id",
    force: true,
    fetchFn: mockFetch,
    persist: false,
  });

  assert.equal(res.ok, true);
  const ids = getSigningServersList().map((s) => s.id);
  assert.deepEqual(ids, ["los_santos", "las_venturas", "maint_node"], "Rogue domain must be filtered out");

  const manager = new TikTokProviderManager({
    connectTicketEnforcer: allowAllTickets,
    autoRefreshSigningServers: false,
  });

  // Switch to newly fetched active server
  const switchOk = manager.setSigningServer("las_venturas", { saveConfig: false });
  assert.equal(switchOk.ok, true);
  assert.equal(switchOk.signingServerUrl, "https://signer3.sa-chaos.id");
  assert.equal(manager.customConnector.signerBaseUrl, "https://signer3.sa-chaos.id");
  assert.equal(manager.getStatus().signingServerId, "las_venturas");

  // Reject maintenance server
  const switchMaint = manager.setSigningServer("maint_node", { saveConfig: false });
  assert.equal(switchMaint.ok, false);

  // Offline fetch fails gracefully while keeping existing servers
  const failRes = await refreshSigningServers({
    apiBaseUrl: "https://api.sa-chaos.id",
    force: true,
    fetchFn: async () => {
      throw new Error("Network down");
    },
    persist: false,
  });
  assert.equal(failRes.ok, false);
  assert.equal(getSigningServersList().length, 3, "Existing registry preserved on offline error");

  manager.dispose();
  resetSigningServersRegistry();
});

// ─────────────────────────────────────────────────────────────────────────────
// Test Suite L: TikTokHandler.SetupTiktok() & LocalConfig V1 Pre-V2 Compatibility
// ─────────────────────────────────────────────────────────────────────────────
test("L. TikTokHandler.SetupTiktok() & LocalConfig allow V1 IndoFinity before V2 release without breaking changes", async () => {
  const savedTiktok = { ...GeneralConfig.Tiktok };
  const savedGeneral = { ...GeneralConfig.General };

  try {
    // 1. SetupTiktok() in V1 mode (no V2 auth session) MUST allow connectTikfinity()
    GeneralConfig.Tiktok.TiktokEnable = true;
    GeneralConfig.Tiktok.Provider = TIKTOK_PROVIDERS.INDOFINITY;
    GeneralConfig.Tiktok.TiktokUseIndofinity = true;
    GeneralConfig.Tiktok.TikfinityEnable = true;
    GeneralConfig.Tiktok.TiktokUsername = "v1_indofinity_user";

    global.saChaosAuthSession = { user: null, accessToken: null, tiktok_username: null };
    delete global.legacyV1TokenSession;
    delete global.tokenOwner;

    let connectTikfinityCalls = 0;
    const origConnect = TikTok.prototype.connectTikfinity;
    const origPoll = TikTok.prototype.startIndofinityPolling;
    TikTok.prototype.connectTikfinity = function () {
      connectTikfinityCalls++;
    };
    TikTok.prototype.startIndofinityPolling = function () {};

    try {
      const handler = new TikTok(null, "{}");
      assert.equal(connectTikfinityCalls, 1, "V1 IndoFinity SetupTiktok() must allow connectTikfinity without V2 login");
      assert.equal(handler.providerManager.getProvider(), TIKTOK_PROVIDERS.INDOFINITY, "ProviderManager must stay synced to IndoFinity on V1 startup");

      // 2. V1 owner mismatch MUST still block SetupTiktok()
      global.legacyV1TokenSession = { validated: true, owner: "real_v1_owner" };
      handler.SetupTiktok();
      assert.equal(connectTikfinityCalls, 1, "V1 mismatched owner must block connectTikfinity");
      assert.equal(handler.ownerMismatched, true);

      // 3. Matching V1 owner clears mismatch and allows connectTikfinity()
      global.legacyV1TokenSession = { validated: true, owner: "v1_indofinity_user" };
      handler.SetupTiktok();
      assert.equal(connectTikfinityCalls, 2, "Matching V1 owner must allow connectTikfinity");
      assert.equal(handler.ownerMismatched, false);

      // 4. Active V2 session without bound TikTok MUST block SetupTiktok()
      global.saChaosAuthSession = { user: { id: 7, username: "v2_only" }, accessToken: "v2-jwt", tiktok_username: "" };
      handler.SetupTiktok();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(connectTikfinityCalls, 2, "Active V2 session without bound TikTok must block IndoFinity connect");
    } finally {
      TikTok.prototype.connectTikfinity = origConnect;
      TikTok.prototype.startIndofinityPolling = origPoll;
    }

    // 5. ensureConfigShape preserves existing V1 IndoFinity config (TiktokUseIndofinity=true, Provider=undefined)
    const legacyCfg = {
      General: {},
      Tiktok: { TiktokUseIndofinity: true },
    };
    LocalConfigHandler.prototype.ensureConfigShape.call({}, legacyCfg);
    assert.equal(legacyCfg.Tiktok.Provider, TIKTOK_PROVIDERS.INDOFINITY, "Existing V1 IndoFinity config must not be silently switched to custom_beta");

    // 6. verifyLiveConnect allows V1 when no V2 session is active
    global.saChaosAuthSession = { user: null, accessToken: null, tiktok_username: null };
    global.legacyV1TokenSession = { validated: true, owner: "v1_indofinity_user" };
    const fakeLocalCfg = { authSession: global.saChaosAuthSession };
    const v1Verify = await LocalConfigHandler.prototype.verifyLiveConnect.call(fakeLocalCfg, {
      target: "@v1_indofinity_user",
      connector: "indofinity",
    });
    assert.equal(v1Verify.allowed, true);
    assert.equal(v1Verify.code, "OK_LEGACY_V1");
  } finally {
    Object.assign(GeneralConfig.Tiktok, savedTiktok);
    Object.assign(GeneralConfig.General, savedGeneral);
    delete global.legacyV1TokenSession;
    delete global.saChaosAuthSession;
    delete global.tokenOwner;
  }
});
