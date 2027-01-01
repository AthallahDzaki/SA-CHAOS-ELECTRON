const DEFAULT_SIGN_SERVER = "https://signer.sa-chaos.id";

// Map<userKey, { uniqueId, signServer, connection, giftRules, donationRules, status }>
const sessionsByKey = new Map();

function sanitizeUniqueId(raw) {
  return String(raw || "")
    .trim()
    .replace(/^@+/, "")
    .replace(/[^a-zA-Z0-9._-]/g, "");
}

function sanitizeSignServer(raw) {
  const val = String(raw || DEFAULT_SIGN_SERVER).trim().replace(/\/+$/, "");
  try {
    const u = new URL(val);
    if (u.protocol !== "https:") return DEFAULT_SIGN_SERVER;
    const host = u.hostname.toLowerCase();
    if (host === "sa-chaos.id" || host.endsWith(".sa-chaos.id") || host === "sa-chaos.my.id" || host.endsWith(".sa-chaos.my.id")) {
      return `${u.origin}${u.pathname === "/" ? "" : u.pathname}`.replace(/\/+$/, "");
    }
  } catch {
    // Fallback to default signer
  }
  return DEFAULT_SIGN_SERVER;
}

function getOrCreateSession(userKey) {
  let s = sessionsByKey.get(userKey);
  if (!s) {
    s = {
      uniqueId: "",
      signServer: DEFAULT_SIGN_SERVER,
      connection: null,
      giftRules: [],
      donationRules: [],
      status: "disconnected",
    };
    sessionsByKey.set(userKey, s);
  }
  return s;
}

export function setMobileRules(userKey, payload = {}) {
  const s = getOrCreateSession(userKey);
  if (Array.isArray(payload.giftRules)) {
    s.giftRules = payload.giftRules
      .filter((r) => r && r.effectId)
      .map((r) => ({
        giftName: String(r.giftName || "").trim().toLowerCase(),
        giftId: r.giftId !== undefined && r.giftId !== "" ? Number(r.giftId) : null,
        minCoins: Number(r.minCoins || 0),
        effectId: String(r.effectId).trim(),
        model: r.model !== undefined ? Number(r.model) : undefined,
      }));
  }
  if (Array.isArray(payload.donationRules)) {
    s.donationRules = payload.donationRules
      .filter((r) => r && r.effectId)
      .map((r) => ({
        minAmount: Number(r.minAmount || 0),
        maxAmount: r.maxAmount !== undefined && r.maxAmount !== null && r.maxAmount !== "" ? Number(r.maxAmount) : Infinity,
        effectId: String(r.effectId).trim(),
        model: r.model !== undefined ? Number(r.model) : undefined,
      }))
      .sort((a, b) => b.minAmount - a.minAmount);
  }
  return { giftRulesCount: s.giftRules.length, donationRulesCount: s.donationRules.length };
}

export function matchGiftRule(userKey, giftData) {
  const s = sessionsByKey.get(userKey);
  if (!s || s.giftRules.length === 0) return null;

  const gName = String(giftData?.giftName || "").trim().toLowerCase();
  const gId = Number(giftData?.giftId || 0);
  const coins = Number(giftData?.diamondCount || giftData?.coins || 0);

  for (const r of s.giftRules) {
    if (r.giftId !== null && r.giftId === gId) return r;
    if (r.giftName && (gName === r.giftName || gName.includes(r.giftName))) return r;
  }
  for (const r of s.giftRules) {
    if (!r.giftName && r.giftId === null && coins >= r.minCoins) return r;
  }
  return null;
}

export function matchDonationRule(userKey, amount) {
  const s = sessionsByKey.get(userKey);
  if (!s || s.donationRules.length === 0) return null;
  const val = Number(amount || 0);
  for (const r of s.donationRules) {
    if (val >= r.minAmount && val <= r.maxAmount) return r;
  }
  return null;
}

export async function startMobileTikTokSession(userKey, options, sendToUser) {
  const uniqueId = sanitizeUniqueId(options?.uniqueId);
  if (!uniqueId) {
    sendToUser({ type: "tiktokStatus", status: "error", message: "Username TikTok kosong atau tidak valid." });
    return;
  }

  const signServer = sanitizeSignServer(options?.signServer);
  await stopMobileTikTokSession(userKey, sendToUser, false);

  const s = getOrCreateSession(userKey);
  s.uniqueId = uniqueId;
  s.signServer = signServer;
  s.status = "connecting";

  sendToUser({ type: "tiktokStatus", status: "connecting", uniqueId, signServer });

  let WebcastPushConnection;
  try {
    const mod = await import("tiktok-live-connector");
    WebcastPushConnection = mod.WebcastPushConnection || mod.TikTokLiveConnection || mod.default?.WebcastPushConnection;
    if (!WebcastPushConnection) throw new Error("Export WebcastPushConnection tidak ditemukan");
  } catch (err) {
    s.status = "error";
    sendToUser({
      type: "tiktokStatus",
      status: "error",
      uniqueId,
      message: `tiktok-live-connector belum terinstall di VPS: ${err.message}`,
    });
    return;
  }

  try {
    const conn = new WebcastPushConnection(uniqueId, {
      signApiUrl: signServer,
      signProviderOptions: { url: signServer },
      enableExtendedGiftInfo: true,
    });
    s.connection = conn;

    conn.on("gift", (data) => {
      // Ignore intermediate combo events; trigger when combo finishes (or non-streak gift)
      if (data?.giftType === 1 && !data?.repeatEnd) return;
      const rule = matchGiftRule(userKey, data);
      const giftEvent = {
        type: "tiktokGift",
        user: data?.uniqueId || data?.nickname || "Viewer",
        giftId: data?.giftId,
        giftName: data?.giftName || "Gift",
        repeatCount: Number(data?.repeatCount || 1),
        diamondCount: Number(data?.diamondCount || 0),
        ts: Date.now(),
      };
      sendToUser(giftEvent);

      if (rule) {
        sendToUser({
          type: "effect",
          id: rule.effectId,
          ...(rule.model ? { model: rule.model } : {}),
          source: "tiktok_gift",
          user: giftEvent.user,
          label: `${giftEvent.giftName} x${giftEvent.repeatCount}`,
          ts: Date.now(),
        });
      }
    });

    conn.on("disconnected", () => {
      s.status = "disconnected";
      sendToUser({ type: "tiktokStatus", status: "disconnected", uniqueId });
    });

    conn.on("streamEnd", () => {
      s.status = "offline";
      sendToUser({ type: "tiktokStatus", status: "offline", uniqueId, message: "LIVE berakhir." });
    });

    const state = await conn.connect();
    s.status = "connected";
    sendToUser({
      type: "tiktokStatus",
      status: "connected",
      uniqueId,
      signServer,
      roomId: state?.roomId || "",
    });
  } catch (err) {
    s.status = "error";
    s.connection = null;
    sendToUser({
      type: "tiktokStatus",
      status: "error",
      uniqueId,
      signServer,
      message: err?.message || String(err),
    });
  }
}

export async function stopMobileTikTokSession(userKey, sendToUser, emit = true) {
  const s = sessionsByKey.get(userKey);
  if (s && s.connection) {
    try {
      await s.connection.disconnect();
    } catch {
      // Ignore disconnect errors
    }
    s.connection = null;
  }
  if (s) s.status = "disconnected";
  if (emit && sendToUser) {
    sendToUser({ type: "tiktokStatus", status: "disconnected", uniqueId: s?.uniqueId || "" });
  }
}

export function getMobileSessionStatus(userKey) {
  const s = sessionsByKey.get(userKey);
  if (!s) return { status: "disconnected", uniqueId: "", signServer: DEFAULT_SIGN_SERVER };
  return {
    status: s.status,
    uniqueId: s.uniqueId,
    signServer: s.signServer,
    giftRulesCount: s.giftRules.length,
    donationRulesCount: s.donationRules.length,
  };
}
