import crypto from "crypto";
import { execFileSync } from "child_process";
import path from "path";
import { EventEmitter } from "events";
import { APP_DATA_ROOT, readJson, writeJson } from "../server/shared.js";
import { normalizePesProductId, PES_PRODUCT_IDS, PES_PRODUCTS, isDownhillProduct } from "./sidecarRegistry.js";

export const DEFAULT_API_BASE_URL = "https://api.sa-chaos.id";
export const PES_USER_AGENT = "SA-CHAOS-CLIENT";
export const DOWNHILL_USER_AGENT = "SA-CHAOS-DOWNHILL";
export const ONLINE_CLOCK_MAX_SKEW_SEC = 600;

export function resolveApiBaseUrl(raw = "") {
  return String(raw || process.env.SA_CHAOS_API_URL || DEFAULT_API_BASE_URL)
    .trim()
    .replace(/\/+$/, "");
}

export function resolveCanonicalProductKey(productId = "") {
  const norm = normalizePesProductId(productId);
  if (!norm) return String(productId || "").trim().toUpperCase();
  return PES_PRODUCTS[norm]?.saChaosKey || `SA-CHAOS-${norm.toUpperCase()}`;
}

export function resolveLicenseEndpointForProduct(productId = "", apiBaseUrl = "") {
  const base = resolveApiBaseUrl(apiBaseUrl || global.saChaosAuthSession?.apiBaseUrl || "");
  const norm = normalizePesProductId(productId);
  if (!norm) {
    return `${base}/api/sidecar/license`;
  }
  const key = resolveCanonicalProductKey(norm);
  return `${base}/api/products/${encodeURIComponent(key)}/license`;
}

export function resolveUserAgentForProduct(productId = "") {
  return isDownhillProduct(productId) ? DOWNHILL_USER_AGENT : PES_USER_AGENT;
}

const PUBLIC_KEY_N_HEX =
  "d5e03e0ca202af0e2e5287ec6a5457ff0647e0fa19fbfb1e3f2dc21d7ae25cda" +
  "93a742c23ab0f56479f0fa25f5901c7b0a43328be1a0dae717f744c1a95e21d7" +
  "972cf621704549431b8a1f24087e5bd198d9d1568ddd58a1f73d6a20a25c3a34" +
  "f003a76673c77c72c79c3841e27c4941bb91821976849e002b9f985b7599b5dc" +
  "6d3bbc7b731ce10c3ed2ff81847b00964135f62b3ff8040bcb2df6dce7e3ec47" +
  "3a5e105dd288f6d9391bd8e54df5629d32f4060d51d7a4d516b5f285f826fce1" +
  "92dae5ecc0b2cacdec131dbc3939d893af4ce021dc1f530de77dde759918b694" +
  "5cfc94008360775e3c8d21d19bff061d3a6ed1ada9ecb76ba82cb717b31a7ce3";

const RSA_PUBLIC_KEY = crypto.createPublicKey({
  key: {
    kty: "RSA",
    n: Buffer.from(PUBLIC_KEY_N_HEX, "hex").toString("base64url"),
    e: "AQAB",
  },
  format: "jwk",
});

const CLOCK_SOURCES = [
  "https://www.google.com",
  "https://cloudflare.com",
  "https://1.1.1.1",
];

const BAD_UUIDS = new Set([
  "",
  "00000000-0000-0000-0000-000000000000",
  "FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF",
  "03000200-0400-0500-0006-000700080009",
]);

const BAD_SERIALS = new Set([
  "",
  "NONE",
  "DEFAULT STRING",
  "TO BE FILLED BY O.E.M.",
  "NOT SPECIFIED",
  "N/A",
  "0",
  "00000000",
  "123456789",
  "SYSTEM SERIAL NUMBER",
]);

const PES_META_PATH = path.join(APP_DATA_ROOT, "pes-license-meta.json");

let cachedHwid = null;
let cachedHwidSource = null;

function readTpmEkModulusHash() {
  try {
    const out = execFileSync(
      "reg",
      [
        "query",
        "HKLM\\SYSTEM\\CurrentControlSet\\Services\\TPM\\WMI\\Endorsement",
        "/v",
        "EkPub",
      ],
      { encoding: "utf8", timeout: 3000, windowsHide: true }
    );
    const m = out.match(/REG_BINARY\s+([0-9A-Fa-f]+)/);
    if (!m) return "";
    const buf = Buffer.from(m[1], "hex");
    if (buf.length > 24 && buf.subarray(0, 4).toString("ascii") === "RSA1") {
      const cbExp = buf.readUInt32LE(8);
      const cbMod = buf.readUInt32LE(12);
      if (cbMod >= 128 && 24 + cbExp + cbMod <= buf.length) {
        const mod = buf.subarray(24 + cbExp, 24 + cbExp + cbMod);
        return crypto.createHash("sha256").update(mod).digest("hex");
      }
    }
  } catch {
    // TPM EK registry key unavailable — fall through to SMBIOS
  }
  return "";
}

function readSmbiosIds() {
  try {
    const ps =
      "$u=(Get-CimInstance Win32_ComputerSystemProduct).UUID;" +
      "$s=(Get-CimInstance Win32_BaseBoard).SerialNumber;" +
      "Write-Output ($u+'|'+$s)";
    const out = execFileSync("powershell", ["-NoProfile", "-Command", ps], {
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
    }).trim();
    const [rawU = "", rawS = ""] = out.split("|");
    const u = rawU.trim().toUpperCase();
    const s = rawS.trim().toUpperCase();
    return {
      sysUuid: BAD_UUIDS.has(u) ? "" : u,
      bbSerial: BAD_SERIALS.has(s) ? "" : s,
    };
  } catch {
    return { sysUuid: "", bbSerial: "" };
  }
}

/**
 * Computes Hybrid HWID (`SA-CHAOS-HWID-v2` — 100% identical to Python/Cython launcher, no admin).
 */
export function getHybridHwid(forceRefresh = false) {
  if (cachedHwid && !forceRefresh) {
    return cachedHwid;
  }

  const tpmHash = readTpmEkModulusHash();
  if (tpmHash) {
    cachedHwid = crypto
      .createHash("sha256")
      .update(`TPM2:${tpmHash}`, "utf8")
      .digest("hex")
      .slice(0, 32);
    cachedHwidSource = "TPM2";
    return cachedHwid;
  }

  const { sysUuid, bbSerial } = readSmbiosIds();
  if (sysUuid || bbSerial) {
    cachedHwid = crypto
      .createHash("sha256")
      .update(`SMBIOS:${sysUuid}|${bbSerial}`, "utf8")
      .digest("hex")
      .slice(0, 32);
    cachedHwidSource = "SMBIOS";
    return cachedHwid;
  }

  const pcName = (process.env.COMPUTERNAME || "PC").trim().toUpperCase();
  let mguid = "";
  try {
    const out = execFileSync(
      "reg",
      [
        "query",
        "HKLM\\SOFTWARE\\Microsoft\\Cryptography",
        "/v",
        "MachineGuid",
      ],
      { encoding: "utf8", timeout: 3000, windowsHide: true }
    );
    const m = out.match(/REG_SZ\s+(.+)/);
    if (m) mguid = m[1].trim().toUpperCase();
  } catch {
    // MachineGuid unavailable
  }

  cachedHwid = crypto
    .createHash("sha256")
    .update(`OS:${pcName}|${mguid}`, "utf8")
    .digest("hex")
    .slice(0, 32);
  cachedHwidSource = "OS";
  return cachedHwid;
}

export function getHybridHwidInfo(forceRefresh = false) {
  const hwid = getHybridHwid(forceRefresh);
  return {
    hwid,
    source: cachedHwidSource || "UNKNOWN",
    scheme: "SA-CHAOS-HWID-v2",
  };
}

export function normalizeOwnerUsername(raw) {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/^@+/, "");
}

export function normalizeProductsArray(products) {
  if (!Array.isArray(products)) return [];
  const normalized = products
    .map((p) => String(p ?? "").trim().toLowerCase())
    .filter(Boolean);
  return [...new Set(normalized)].sort();
}

export function buildSigBaseV2(data) {
  const normProducts = normalizeProductsArray(data?.products);
  const respProd = String(data?.product ?? "").trim().toLowerCase();
  return [
    data?.ok ? "1" : "0",
    String(data?.owner ?? ""),
    String(data?.expires_at ?? 0),
    String(data?.server_ts ?? 0),
    String(data?.nonce ?? ""),
    normProducts.join(","),
    respProd,
  ].join("|");
}

export function verifySigV2(data) {
  const sigB64 = String(data?.sig_v2 || "").trim();
  if (!sigB64) return false;
  try {
    const sigBaseV2 = buildSigBaseV2(data);
    return crypto.verify(
      "sha256",
      Buffer.from(sigBaseV2, "utf8"),
      RSA_PUBLIC_KEY,
      Buffer.from(sigB64, "base64")
    );
  } catch {
    return false;
  }
}

async function fetchOnlineTimeSec() {
  for (const url of CLOCK_SOURCES) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      const res = await fetch(url, {
        method: "HEAD",
        cache: "no-store",
        signal: controller.signal,
      });
      clearTimeout(timer);
      const dateHeader = res.headers.get("date");
      if (dateHeader) {
        const ms = Date.parse(dateHeader);
        if (Number.isFinite(ms) && ms > 0) {
          return { ok: true, nowSec: Math.floor(ms / 1000), source: url };
        }
      }
    } catch {
      // try next clock source
    }
  }
  return { ok: false, nowSec: 0, source: null };
}

function formatLicenseErrorMessage(code, serverMessage, httpStatus, productId = "") {
  const isDownhill = isDownhillProduct(productId);
  const productLabel = isDownhill ? "Downhill Revived" : "PES Chaos";
  if (serverMessage && String(serverMessage).trim()) {
    return httpStatus && httpStatus >= 400
      ? `[HTTP ${httpStatus}] ${serverMessage}`
      : String(serverMessage);
  }
  switch (code) {
    case "NOT_REGISTERED":
      return `Akun TikTok belum terdaftar pada lisensi ${productLabel}. Silakan hubungi Athallah Dzaki.`;
    case "REVOKED":
      return "Lisensi Anda telah dicabut/dinonaktifkan. Silakan hubungi Athallah Dzaki.";
    case "EXPIRED":
      return "Masa aktif lisensi Anda telah berakhir. Silakan perpanjang lisensi.";
    case "HWID_MISMATCH":
      return "HWID perangkat tidak cocok dengan perangkat yang terdaftar pada lisensi ini.";
    case "PRODUCT_NOT_ALLOWED":
      return isDownhill
        ? "Lisensi Anda tidak mencakup produk Downhill Revived."
        : "Lisensi Anda tidak mencakup produk yang dipilih.";
    case "SERVER_CONFIG_ERROR":
      return "Server lisensi sedang mengalami kesalahan konfigurasi. Coba lagi nanti.";
    default:
      return httpStatus && httpStatus >= 400
        ? `Verifikasi lisensi ditolak server (HTTP ${httpStatus}).`
        : "Verifikasi lisensi gagal.";
  }
}

class PesLicenseService extends EventEmitter {
  constructor() {
    super();
    const savedMeta = this._loadMeta();
    this.state = {
      verified: false,
      owner: savedMeta.lastOwner || "",
      hwid: "",
      hwidSource: "",
      verifiedProducts: [],
      expiresAt: 0,
      serverTs: 0,
      verifiedAt: 0,
      lastCode: null,
      lastMessage: "",
      lastCheckedProduct: "",
    };
    this._signedTickets = new Map();
    this._cloudEntitlements = new Map();
    this._cloudOwner = "";
  }

  _loadMeta() {
    try {
      const data = readJson(PES_META_PATH, {});
      return {
        lastOwner: normalizeOwnerUsername(data?.lastOwner || ""),
      };
    } catch {
      return { lastOwner: "" };
    }
  }

  _saveMeta(owner) {
    try {
      writeJson(PES_META_PATH, {
        lastOwner: normalizeOwnerUsername(owner),
        updatedAt: Date.now(),
      });
    } catch {
      // ignore persistence failure
    }
  }

  getHwidInfo(forceRefresh = false) {
    const info = getHybridHwidInfo(forceRefresh);
    this.state.hwid = info.hwid;
    this.state.hwidSource = info.source;
    return info;
  }

  syncCloudEntitlements({ owner = "", products = [] } = {}) {
    this._cloudEntitlements.clear();
    this._cloudOwner = String(owner || "").trim();
    const nowMs = Date.now();
    for (const item of Array.isArray(products) ? products : []) {
      const pesId = normalizePesProductId(item?.product_key || item?.pesProductId || item?.id || "");
      if (!pesId) continue;
      const statusOk = item?.license_status ? String(item.license_status).toLowerCase() === "active" : true;
      const hasAccess = item?.has_access !== undefined ? Boolean(item.has_access) : statusOk;
      if (!hasAccess || !statusOk) continue;

      let expiresAtSec = 0;
      if (item?.expires_at) {
        const ms = new Date(item.expires_at).getTime();
        if (Number.isFinite(ms)) {
          if (ms <= nowMs) continue;
          expiresAtSec = Math.floor(ms / 1000);
        }
      }
      this._cloudEntitlements.set(pesId, {
        expiresAtSec,
        edition: item?.edition || "Standard",
        owner: this._cloudOwner,
      });
    }
    this.emit("changed", this.getState());
    return this.getState();
  }

  clearCloudEntitlements() {
    this._cloudEntitlements.clear();
    this._cloudOwner = "";
    this.emit("changed", this.getState());
    return this.getState();
  }

  isCloudProductVerified(productId) {
    const norm = normalizePesProductId(productId);
    if (!norm) return false;
    const entry = this._cloudEntitlements.get(norm);
    if (!entry) return false;
    if (entry.expiresAtSec > 0 && Math.floor(Date.now() / 1000) > entry.expiresAtSec) {
      return false;
    }
    return true;
  }

  getState() {
    const hwidInfo = this.getHwidInfo(false);
    const mergedProducts = Array.from(
      new Set([
        ...this.state.verifiedProducts,
        ...PES_PRODUCT_IDS.filter((pid) => this.isCloudProductVerified(pid)),
      ])
    );
    const hasAnyVerified = Boolean(this.state.verified || mergedProducts.length > 0);
    return {
      ...this.state,
      verified: hasAnyVerified,
      owner: this.state.owner || this._cloudOwner || "",
      hwid: hwidInfo.hwid,
      hwidSource: hwidInfo.source,
      verifiedProducts: mergedProducts,
      entitlements: PES_PRODUCT_IDS.reduce((acc, pid) => {
        acc[pid] = this.isProductVerified(pid);
        return acc;
      }, {}),
    };
  }

  isProductVerified(productId) {
    const norm = normalizePesProductId(productId);
    if (!norm) return false;
    if (this.isCloudProductVerified(norm)) {
      return true;
    }
    if (!this.state.verified) return false;
    if (this.state.expiresAt > 0 && Math.floor(Date.now() / 1000) > this.state.expiresAt) {
      return false;
    }
    return this.state.verifiedProducts.includes(norm);
  }

  logout() {
    const hwidInfo = this.getHwidInfo(false);
    this.state = {
      verified: false,
      owner: "",
      hwid: hwidInfo.hwid,
      hwidSource: hwidInfo.source,
      verifiedProducts: [],
      expiresAt: 0,
      serverTs: 0,
      verifiedAt: 0,
      lastCode: "LOGGED_OUT",
      lastMessage: "Sesi lisensi dihapus.",
      lastCheckedProduct: "",
    };
    this._signedTickets.clear();
    this._saveMeta("");
    this.emit("changed", this.getState());
    return this.getState();
  }

  getSignedTicket(productId = "") {
    const norm = productId ? normalizePesProductId(productId) : "";
    if (norm && this._signedTickets.has(norm)) {
      return this._signedTickets.get(norm);
    }
    if (this._signedTickets.has("")) {
      const generic = this._signedTickets.get("");
      if (!norm) return generic;
      if (Array.isArray(generic?.products) && generic.products.includes(norm)) {
        return generic;
      }
    }
    return null;
  }

  /**
   * Unified license verification via SA-CHAOS API V2 (`POST /api/products/:productKey/license`
   * or `POST /api/sidecar/license` when product is empty). Legacy PHP verify.php is no longer used.
   */
  async verifyLicense({
    product = "",
    accessToken = "",
    apiBaseUrl = "",
    fetchImpl = globalThis.fetch,
    verifySigImpl = verifySigV2,
    clockImpl = fetchOnlineTimeSec,
  } = {}) {
    if (product && !normalizePesProductId(product)) {
      return {
        ok: false,
        code: "INVALID_PRODUCT",
        message: `Produk tidak dikenal: ${product}`,
        state: this.getState(),
      };
    }
    return this.verifyProductViaApi({
      productId: product ? normalizePesProductId(product) : "",
      accessToken,
      apiBaseUrl,
      fetchImpl,
      verifySigImpl,
      clockImpl,
    });
  }

  /**
   * Issues and verifies an RSA-2048 sig_v2 sidecar license ticket directly from
   * SA-CHAOS API V2 (`POST /api/products/:productKey/license` or `POST /api/sidecar/license`),
   * replacing legacy PHP verify.php for all sidecar games (PES 6/13/21 & Downhill).
   */
  async verifyProductViaApi({
    productId = "",
    accessToken = "",
    apiBaseUrl = "",
    fetchImpl = globalThis.fetch,
    verifySigImpl = verifySigV2,
    clockImpl = fetchOnlineTimeSec,
  } = {}) {
    const requestedRaw = String(productId || "").trim();
    const normProd = requestedRaw ? normalizePesProductId(requestedRaw) : "";
    if (requestedRaw && !normProd) {
      return {
        ok: false,
        code: "INVALID_PRODUCT",
        message: `Produk tidak dikenal: ${productId}`,
        state: this.getState(),
      };
    }

    const token = String(accessToken || global.saChaosAuthSession?.accessToken || "").trim();
    if (!token) {
      return {
        ok: false,
        code: "UNAUTHORIZED",
        httpStatus: 401,
        message: "Anda belum login ke akun SA-CHAOS. Silakan login terlebih dahulu.",
        state: this.getState(),
      };
    }

    const hwidInfo = this.getHwidInfo(false);
    const nonce = crypto.randomBytes(16).toString("hex");
    const url = resolveLicenseEndpointForProduct(normProd, apiBaseUrl);

    let httpStatus = 0;
    let body = null;
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 12000);
      const response = await fetchImpl(url, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
          "User-Agent": resolveUserAgentForProduct(normProd),
        },
        body: JSON.stringify({
          hwid: hwidInfo.hwid,
          nonce,
          ...(normProd ? { product: normProd } : {}),
        }),
        signal: controller.signal,
      });
      clearTimeout(timeoutId);
      httpStatus = response.status;
      try {
        body = await response.json();
      } catch {
        body = null;
      }
    } catch (err) {
      const msg =
        err?.name === "AbortError"
          ? "Timeout saat menghubungi server lisensi SA-CHAOS."
          : `Gagal menghubungi server lisensi SA-CHAOS: ${err?.message || "Network error"}`;
      return {
        ok: false,
        code: "NETWORK_ERROR",
        httpStatus: 0,
        message: msg,
        state: this.getState(),
      };
    }

    if (httpStatus >= 400 || !body?.success || !body?.data) {
      const code = String(body?.error?.code || (httpStatus === 401 ? "UNAUTHORIZED" : `HTTP_${httpStatus}`));
      const serverMsg = body?.error?.message || body?.message || "";
      const message = formatLicenseErrorMessage(code, serverMsg, httpStatus, normProd);
      this.state.lastCode = code;
      this.state.lastMessage = message;
      this.state.lastCheckedProduct = normProd;
      if (!normProd) {
        this.state.verified = false;
        this.state.verifiedProducts = [];
      }
      this.emit("changed", this.getState());
      return {
        ok: false,
        code,
        httpStatus,
        message,
        state: this.getState(),
      };
    }

    const data = body.data;
    if (String(data.nonce ?? "") !== nonce) {
      return {
        ok: false,
        code: "NONCE_MISMATCH",
        httpStatus,
        message: "Validasi keamanan gagal: nonce tidak cocok (kemungkinan replay/MITM).",
        state: this.getState(),
      };
    }

    const respProd = String(data.product ?? "").trim().toLowerCase();
    if (respProd !== normProd) {
      return {
        ok: false,
        code: "PRODUCT_MISMATCH",
        httpStatus,
        message: `Validasi keamanan gagal: produk respon (${respProd}) tidak cocok dengan permintaan (${normProd}).`,
        state: this.getState(),
      };
    }

    if (!verifySigImpl(data)) {
      this.state.lastCode = "SIGNATURE_INVALID";
      this.state.lastMessage = "Signature RSA-2048 (sig_v2) tidak valid! Respon lisensi ditolak.";
      this.emit("changed", this.getState());
      return {
        ok: false,
        code: "SIGNATURE_INVALID",
        httpStatus,
        message: this.state.lastMessage,
        state: this.getState(),
      };
    }

    const serverTs = Number(data.server_ts || 0);
    const clockCheck = await clockImpl();
    if (!clockCheck.ok) {
      return {
        ok: false,
        code: "ONLINE_CLOCK_UNAVAILABLE",
        httpStatus,
        message: "Gagal memverifikasi jam online (Google/Cloudflare/1.1.1.1). Pastikan koneksi internet aktif.",
        state: this.getState(),
      };
    }

    const skew = Math.abs(serverTs - clockCheck.nowSec);
    if (!Number.isFinite(serverTs) || serverTs <= 0 || skew > ONLINE_CLOCK_MAX_SKEW_SEC) {
      return {
        ok: false,
        code: "CLOCK_SKEW",
        httpStatus,
        message: `Selisih waktu server terlalu besar (${skew}s > ${ONLINE_CLOCK_MAX_SKEW_SEC}s). Verifikasi ditolak.`,
        state: this.getState(),
      };
    }

    const signedProducts = normalizeProductsArray(data.products);
    if (normProd && !signedProducts.includes(normProd)) {
      return {
        ok: false,
        code: "PRODUCT_NOT_ALLOWED",
        httpStatus,
        message: formatLicenseErrorMessage("PRODUCT_NOT_ALLOWED", "", httpStatus, normProd),
        state: this.getState(),
      };
    }

    const verifiedOwner = normalizeOwnerUsername(data.owner || this._cloudOwner || this.state.owner);
    const normProducts = signedProducts.filter(
      (p) => PES_PRODUCT_IDS.includes(p) || Boolean(normalizePesProductId(p))
    );
    this.state = {
      verified: true,
      owner: verifiedOwner,
      hwid: hwidInfo.hwid,
      hwidSource: hwidInfo.source,
      verifiedProducts: Array.from(new Set([...normProducts])).sort(),
      expiresAt: Number(data.expires_at || 0),
      serverTs,
      verifiedAt: Math.floor(Date.now() / 1000),
      lastCode: "VALID",
      lastMessage: data.message || "Lisensi aktif.",
      lastCheckedProduct: normProd,
    };
    this._signedTickets.set(normProd, {
      ok: true,
      owner: String(data.owner ?? ""),
      expires_at: Number(data.expires_at ?? 0),
      server_ts: serverTs,
      nonce: String(data.nonce ?? ""),
      products: signedProducts,
      product: respProd,
      sig_v2: String(data.sig_v2 ?? ""),
      hwid: hwidInfo.hwid,
    });
    this._saveMeta(this.state.owner);
    this.emit("changed", this.getState());

    return {
      ok: true,
      code: "VALID",
      source: "api_v2",
      httpStatus,
      message: this.state.lastMessage,
      owner: this.state.owner,
      product: normProd,
      products: this.state.verifiedProducts,
      expiresAt: this.state.expiresAt,
      serverTs,
      clockSource: clockCheck.source,
      state: this.getState(),
    };
  }

  /**
   * Initial login verification via API V2 (`POST /api/sidecar/license` or per-product `/license`).
   */
  async verifyLogin(_owner = "", product = "", options = {}) {
    return this.verifyProductViaApi({
      productId: product ? normalizePesProductId(product) : "",
      ...options,
    });
  }

  /**
   * Per-product verification before spawning a sidecar ("pes6" | "pes13" | "pes21" | "downhill").
   * Uses unified SA-CHAOS API V2 (`POST /api/products/:key/license`) exclusively (no legacy PHP verify.php).
   */
  async verifyProduct(productId, _owner = "", options = {}) {
    const normProd = normalizePesProductId(productId);
    if (!normProd) {
      return {
        ok: false,
        code: "INVALID_PRODUCT",
        message: `Produk tidak dikenal: ${productId}`,
        state: this.getState(),
      };
    }

    return this.verifyProductViaApi({
      productId: normProd,
      accessToken: options.accessToken ?? global.saChaosAuthSession?.accessToken ?? "",
      apiBaseUrl: options.apiBaseUrl ?? global.saChaosAuthSession?.apiBaseUrl ?? "",
      fetchImpl: options.fetchImpl || globalThis.fetch,
      verifySigImpl: options.verifySigImpl || verifySigV2,
      clockImpl: options.clockImpl || fetchOnlineTimeSec,
    });
  }
}

export const pesLicenseService = new PesLicenseService();
export default pesLicenseService;
