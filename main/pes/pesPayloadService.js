// Online license lease + runtime payload ("PRS") fetch for PES sidecars.
//
// Both come from api.sa-chaos.id and REQUIRE a signed-in V2 account:
//  1. POST /api/live/heartbeat  -> short-lived EdDSA "license lease" the sidecar
//     verifies locally and fails closed on when it can no longer be refreshed.
//  2. GET  /api/products/:key/prs -> the per-game offsets/AOB/shellcode payload
//     (base64 + hash-bound signed envelope). This payload is NOT compiled into
//     the shipped .exe, so without a valid, licensed, HWID-matched account there
//     is literally nothing for the sidecar to run.
//
// Pure/injectable (pass `fetchImpl`) so it is unit-testable without a network.

const DEFAULT_API_BASE_URL = "https://api.sa-chaos.id";

// Server rejections that mean "this license will never work from here" — the
// caller should stop the sidecar rather than keep retrying.
export const FATAL_LICENSE_CODES = new Set([
  "UNAUTHORIZED",
  "NO_LICENSE",
  "LICENSE_REVOKED",
  "LICENSE_EXPIRED",
  "LICENSE_INACTIVE",
  "HWID_MISMATCH",
  "PRODUCT_NOT_FOUND",
  "BLOCKED",
  "ATTESTATION_REQUIRED",
  "ATTESTATION_EXPIRED",
  "ATTESTATION_INVALID",
]);

function normalizeBase(raw) {
  return String(raw || DEFAULT_API_BASE_URL).trim().replace(/\/+$/, "");
}

export async function fetchSidecarRuntime({
  productKey,
  hwid,
  accessToken,
  apiBaseUrl = "",
  fetchImpl = globalThis.fetch,
  timeoutMs = 6000,
  leaseOnly = false,
  binarySha256 = "",
  binaryName = "",
  guardCaps = "",
  attest = null,
} = {}) {
  const key = String(productKey || "").trim();
  if (!key) {
    return { ok: false, code: "PRODUCT_KEY_MISSING", message: "Product key kosong." };
  }
  if (!accessToken) {
    return {
      ok: false,
      code: "UNAUTHORIZED",
      message: "Anda belum login ke akun SA-CHAOS. Silakan login dulu untuk menjalankan mod.",
    };
  }
  if (typeof fetchImpl !== "function") {
    return { ok: false, code: "FETCH_UNAVAILABLE", message: "HTTP client tidak tersedia." };
  }

  const base = normalizeBase(apiBaseUrl);
  const hw = String(hwid || "").trim();

  async function call(method, pathname, body, extraHeaders = null) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(`${base}${pathname}`, {
        method,
        headers: {
          Accept: "application/json",
          ...(body ? { "Content-Type": "application/json" } : {}),
          Authorization: `Bearer ${accessToken}`,
          ...(extraHeaders || {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
      let json = null;
      try {
        json = await res.json();
      } catch {
        json = null;
      }
      return { status: res.status, ok: res.ok, json };
    } finally {
      clearTimeout(timer);
    }
  }

  // 1. Heartbeat -> signed license lease. We attach the SHA-256 of the running
  // sidecar .exe so the server can flag edited/patched/outdated binaries per user.
  const hbBody = { product: key, hwid: hw };
  if (/^[0-9a-fA-F]{64}$/.test(String(binarySha256 || ""))) {
    hbBody.binary_sha256 = String(binarySha256).toLowerCase();
    if (binaryName) hbBody.binary_name = String(binaryName).slice(0, 255);
  }
  let hb;
  try {
    hb = await call("POST", "/api/live/heartbeat", hbBody);
  } catch (err) {
    return {
      ok: false,
      code: "SERVER_UNREACHABLE",
      message: "Server lisensi tidak terjangkau. Periksa koneksi internet Anda lalu coba lagi.",
      details: err?.message || "network_error",
    };
  }
  if (!hb.ok || !hb.json?.success || !hb.json?.data?.lease) {
    const code = hb.json?.error?.code || (hb.status === 401 ? "UNAUTHORIZED" : "LICENSE_DENIED");
    return {
      ok: false,
      code,
      message: hb.json?.error?.message || hb.json?.message || "Lisensi ditolak server.",
      status: hb.status,
    };
  }

  const result = {
    ok: true,
    lease: hb.json.data.lease,
    leaseExpiresAt: hb.json.data.lease_expires_at || null,
    graceSeconds: hb.json.data.grace_seconds || null,
    licenseStatus: hb.json.data.license_status || null,
    licenseExpiresAt: hb.json.data.license_expires_at || null,
    product: hb.json.data.product || key,
  };

  if (leaseOnly) {
    return result;
  }

  // 2. Runtime payload (PRS). Forward v2 guard capabilities & attestation headers
  // ONLY when the sidecar binary advertised them (keeps mixed old/new fleet safe).
  const prsHeaders = {};
  const cleanCaps = String(guardCaps || "").trim();
  if (cleanCaps) {
    prsHeaders["X-SA-Chaos-Guard-Caps"] = cleanCaps;
  }
  if (attest && attest.signature && attest.ts !== undefined && attest.ts !== null) {
    prsHeaders["X-SA-Chaos-Attest"] = String(attest.signature);
    prsHeaders["X-SA-Chaos-Attest-TS"] = String(attest.ts);
  }
  let pr;
  try {
    pr = await call(
      "GET",
      `/api/products/${encodeURIComponent(key)}/prs?hwid=${encodeURIComponent(hw)}`,
      undefined,
      prsHeaders
    );
  } catch (err) {
    return {
      ok: false,
      code: "SERVER_UNREACHABLE",
      message: "Server payload tidak terjangkau. Periksa koneksi internet Anda lalu coba lagi.",
      details: err?.message || "network_error",
    };
  }
  if (!pr.ok || !pr.json?.success || !pr.json?.data?.payload_b64 || !pr.json?.data?.envelope) {
    const code = pr.json?.error?.code || (pr.status === 503 ? "PAYLOAD_UNAVAILABLE" : "PAYLOAD_DENIED");
    return {
      ok: false,
      code,
      message: pr.json?.error?.message || pr.json?.message || "Payload sidecar tidak tersedia di server.",
      status: pr.status,
    };
  }

  const d = pr.json.data;
  result.payload = {
    product: d.product || key,
    payload_version: d.payload_version,
    payload_sha256: d.payload_sha256,
    payload_b64: d.payload_b64,
    envelope: d.envelope,
    ...(d.enc ? { enc: d.enc } : {}),
    ...(d.key_kdf ? { key_kdf: d.key_kdf } : {}),
    ...(d.t_scheme ? { t_scheme: d.t_scheme } : {}),
  };
  return result;
}
