import crypto from "crypto";

// Bundled Ed25519 public key for verifying connect-tickets issued by SA-CHAOS Server API (https://api.sa-chaos.id).
// Override via CONNECT_TICKET_PUBLIC_KEY_PEM if deploying to a custom API server.
const DEFAULT_BUNDLED_PUBLIC_KEY_PEM =
  "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAxTxB6s0buVai22vXWOylEBoUbib5PIQ39GdFRXsVycs=\n-----END PUBLIC KEY-----";
let bundledPublicKeyPem = String(
  process.env.CONNECT_TICKET_PUBLIC_KEY_PEM || DEFAULT_BUNDLED_PUBLIC_KEY_PEM
).replace(/\\n/g, "\n").trim();

export function setConnectTicketPublicKey(pem) {
  bundledPublicKeyPem = String(pem || "").replace(/\\n/g, "\n").trim();
}

export function getConnectTicketPublicKey() {
  return bundledPublicKeyPem;
}

const INVISIBLE_HANDLE_CHARS_REGEX = /[\u200B-\u200D\uFEFF\u200E\u200F\u00A0]/g;
const IGNORED_V1_OWNERS = new Set(["unknown", "none", "null", "undefined", "-"]);

export function normalizeTikTokTarget(raw) {
  return String(raw || "")
    .replace(INVISIBLE_HANDLE_CHARS_REGEX, "")
    .trim()
    .toLowerCase()
    .replace(/^@+/, "")
    .trim();
}

/**
 * Pre-V2 release compatibility gate for Live TikTok Handler:
 * - When a V2 auth session is active (or SA_CHAOS_REQUIRE_V2_CONNECT_TICKET=true),
 *   returns `null` so callers MUST enforce EdDSA server-signed connect-tickets.
 * - Otherwise (V1 legacy mode before V2 release), allows Live TikTok connections
 *   without requiring V2 login, while still enforcing V1 token owner matching
 *   whenever a V1 owner and explicit target are both present.
 */
export function evaluateLegacyV1LiveAccess({
  target = "",
  authSession = global.saChaosAuthSession || null,
  legacyV1Session = global.legacyV1TokenSession || null,
  fallbackOwner = "",
  requireV2ConnectTicket = false,
} = {}) {
  const auth = authSession || {};
  const isV2Session = Boolean(auth.accessToken || auth.user);
  const strictV2Only =
    requireV2ConnectTicket === true ||
    String(process.env.SA_CHAOS_REQUIRE_V2_CONNECT_TICKET || "").toLowerCase() === "true";

  if (isV2Session || strictV2Only) {
    return null;
  }

  const rawOwner = normalizeTikTokTarget(legacyV1Session?.owner || fallbackOwner || "");
  const cleanOwner = IGNORED_V1_OWNERS.has(rawOwner) ? "" : rawOwner;
  const cleanTarget = normalizeTikTokTarget(target || "");

  if (cleanOwner && cleanTarget && cleanOwner !== cleanTarget) {
    return {
      allowed: false,
      code: "TIKTOK_MISMATCH",
      message: `Target @${cleanTarget} tidak sesuai dengan pemilik token V1 (@${cleanOwner}).`,
      legacyV1: true,
    };
  }

  return {
    allowed: true,
    code: "OK_LEGACY_V1",
    target: cleanTarget || cleanOwner || "",
    legacyV1: true,
  };
}

function base64UrlDecode(str) {
  const padded = String(str).replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (padded.length % 4)) % 4;
  return Buffer.from(padded + "=".repeat(padLen), "base64");
}

export function verifyConnectTicket(
  ticket,
  publicKeyPem = bundledPublicKeyPem,
  { expectedTarget, nowSec = Math.floor(Date.now() / 1000) } = {}
) {
  if (!ticket || typeof ticket !== "string") {
    return {
      valid: false,
      code: "TICKET_MISSING",
      message: "Tiket koneksi TikTok LIVE tidak ditemukan. Autentikasi ke Server API diperlukan sebelum konek.",
    };
  }

  const normalizedPem = String(publicKeyPem || "").replace(/\\n/g, "\n").trim();
  if (!normalizedPem) {
    return {
      valid: false,
      code: "PUBLIC_KEY_MISSING",
      message: "Public key verifikasi tiket koneksi belum dikonfigurasi di aplikasi Electron.",
    };
  }

  const parts = ticket.split(".");
  if (parts.length !== 3) {
    return {
      valid: false,
      code: "TICKET_MALFORMED",
      message: "Format tiket koneksi tidak valid.",
    };
  }

  let header;
  let claims;
  try {
    header = JSON.parse(base64UrlDecode(parts[0]).toString("utf8"));
    claims = JSON.parse(base64UrlDecode(parts[1]).toString("utf8"));
  } catch {
    return {
      valid: false,
      code: "TICKET_MALFORMED",
      message: "Payload tiket koneksi tidak dapat didekode.",
    };
  }

  if (header?.alg !== "EdDSA") {
    return {
      valid: false,
      code: "TICKET_INVALID_ALG",
      message: "Algoritma tanda tangan tiket koneksi tidak didukung.",
    };
  }

  const signingInput = `${parts[0]}.${parts[1]}`;
  const sigBuf = base64UrlDecode(parts[2]);

  let verified = false;
  try {
    const pubKeyObj = crypto.createPublicKey(normalizedPem);
    verified = crypto.verify(null, Buffer.from(signingInput, "utf8"), pubKeyObj, sigBuf);
  } catch {
    return {
      valid: false,
      code: "TICKET_INVALID_SIGNATURE",
      message: "Verifikasi tanda tangan tiket koneksi gagal.",
    };
  }

  if (!verified) {
    return {
      valid: false,
      code: "TICKET_INVALID_SIGNATURE",
      message: "Tanda tangan tiket koneksi tidak valid atau telah dimodifikasi.",
    };
  }

  if (typeof claims.exp !== "number" || claims.exp <= nowSec) {
    return {
      valid: false,
      code: "TICKET_EXPIRED",
      message: "Tiket koneksi TikTok LIVE sudah kedaluwarsa. Minta tiket baru dari server.",
    };
  }

  if (claims.exp - (claims.iat || nowSec) > 305) {
    return {
      valid: false,
      code: "TICKET_TTL_EXCEEDED",
      message: "Masa berlaku tiket koneksi melebihi batas keamanan 5 menit.",
    };
  }

  const claimTarget = normalizeTikTokTarget(claims.target);
  const normExpected = normalizeTikTokTarget(expectedTarget);
  if (!normExpected || !claimTarget || normExpected !== claimTarget) {
    return {
      valid: false,
      code: "TIKTOK_MISMATCH",
      message: `Target koneksi (@${normExpected || "kosong"}) tidak cocok dengan akun TikTok pada tiket (@${claimTarget || "kosong"}).`,
      boundTikTok: claimTarget || null,
      requestedTarget: normExpected || null,
    };
  }

  return {
    valid: true,
    code: "OK",
    claims,
    target: claimTarget,
  };
}

/**
 * Authoritative live connection gatekeeper:
 * 1. Ensures user is signed in & has a bound TikTok username.
 * 2. Requests a short-lived EdDSA-signed connect-ticket from Server API.
 * 3. Verifies the asymmetric signature locally with bundled public key + exact target match.
 */
export async function requestAndVerifyConnectTicket({
  target,
  connector = "indofinity",
  accessToken,
  boundTikTok = null,
  apiBaseUrl = process.env.SA_CHAOS_API_URL || "https://api.sa-chaos.id",
  publicKeyPem = bundledPublicKeyPem,
  fetchImpl = fetch,
  nowSec = Math.floor(Date.now() / 1000),
} = {}) {
  const normTarget = normalizeTikTokTarget(target);
  const normBound = normalizeTikTokTarget(boundTikTok);

  if (!accessToken) {
    return {
      allowed: false,
      code: "UNAUTHORIZED",
      message: "Anda belum masuk ke akun SA-CHAOS. Silakan login terlebih dahulu.",
    };
  }

  if (boundTikTok !== undefined && boundTikTok !== null && !normBound) {
    return {
      allowed: false,
      code: "TIKTOK_NOT_BOUND",
      message: "Akun TikTok belum di-bind. Lakukan Bind TikTok account terlebih dahulu sebelum menghubungkan LIVE.",
    };
  }

  if (normBound && normTarget && normBound !== normTarget) {
    return {
      allowed: false,
      code: "TIKTOK_MISMATCH",
      message: `Target @${normTarget} berbeda dengan akun TikTok yang terikat (@${normBound}). Gunakan @${normBound} atau ajukan Request Unbind ke Admin.`,
      boundTikTok: normBound,
      requestedTarget: normTarget,
    };
  }

  const effectiveTarget = normTarget || normBound;
  if (!effectiveTarget) {
    return {
      allowed: false,
      code: "TIKTOK_NOT_BOUND",
      message: "Username target TikTok kosong atau akun belum di-bind.",
    };
  }

  const base = String(apiBaseUrl || "https://api.sa-chaos.id").replace(/\/+$/, "");
  let res;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    res = await fetchImpl(`${base}/api/live/connect-ticket`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({ target: effectiveTarget, connector }),
      signal: controller.signal,
    });
    clearTimeout(timer);
  } catch (err) {
    return {
      allowed: false,
      code: "SERVER_UNREACHABLE",
      message:
        "Server API SA-CHAOS tidak terjangkau sehingga tiket koneksi TikTok LIVE tidak dapat diverifikasi. Periksa koneksi internet Anda lalu coba lagi.",
      details: err?.message || "network_error",
    };
  }

  let payload = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }

  if (!res.ok || !payload?.success) {
    const code = payload?.error?.code || (res.status === 401 ? "UNAUTHORIZED" : "TICKET_DENIED");
    let message = payload?.error?.message || payload?.message || "Server menolak permintaan tiket koneksi.";
    if (code === "TIKTOK_NOT_BOUND") {
      message = "Akun TikTok belum di-bind. Lakukan Bind TikTok account terlebih dahulu sebelum menghubungkan LIVE.";
    } else if (code === "TIKTOK_MISMATCH") {
      message =
        payload?.error?.message ||
        `Username target @${effectiveTarget} tidak cocok dengan akun TikTok yang terikat pada akun SA-CHAOS Anda.`;
    }
    return {
      allowed: false,
      code,
      message,
      status: res.status,
    };
  }

  const ticket = payload?.data?.ticket;
  const verification = verifyConnectTicket(ticket, publicKeyPem, {
    expectedTarget: effectiveTarget,
    nowSec,
  });

  if (!verification.valid) {
    return {
      allowed: false,
      code: verification.code,
      message: verification.message,
    };
  }

  return {
    allowed: true,
    code: "OK",
    ticket,
    target: verification.target,
    claims: verification.claims,
    expiresAt: payload?.data?.expires_at || null,
  };
}
