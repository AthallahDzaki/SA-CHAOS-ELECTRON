import crypto from "crypto";
import { execFileSync } from "child_process";
import path from "path";
import { EventEmitter } from "events";
import { APP_DATA_ROOT, readJson, writeJson } from "../server/shared.js";
import { normalizePesProductId, PES_PRODUCT_IDS } from "./pesRegistry.js";

export const PES_VERIFY_ENDPOINT = "https://updater.sa-chaos.my.id/pes/verify.php";
export const PES_USER_AGENT = "PES-CHAOS-MOD";
export const ONLINE_CLOCK_MAX_SKEW_SEC = 600;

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

function formatLicenseErrorMessage(code, serverMessage, httpStatus) {
  if (serverMessage && String(serverMessage).trim()) {
    return httpStatus && httpStatus >= 400
      ? `[HTTP ${httpStatus}] ${serverMessage}`
      : String(serverMessage);
  }
  switch (code) {
    case "NOT_REGISTERED":
      return "Akun TikTok belum terdaftar pada lisensi PES Chaos. Silakan hubungi Athallah Dzaki.";
    case "REVOKED":
      return "Lisensi Anda telah dicabut/dinonaktifkan. Silakan hubungi Athallah Dzaki.";
    case "EXPIRED":
      return "Masa aktif lisensi Anda telah berakhir. Silakan perpanjang lisensi.";
    case "HWID_MISMATCH":
      return "HWID perangkat tidak cocok dengan perangkat yang terdaftar pada lisensi ini.";
    case "PRODUCT_NOT_ALLOWED":
      return "Lisensi Anda tidak mencakup produk PES yang dipilih.";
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

  getState() {
    const hwidInfo = this.getHwidInfo(false);
    return {
      ...this.state,
      hwid: hwidInfo.hwid,
      hwidSource: hwidInfo.source,
      verifiedProducts: [...this.state.verifiedProducts],
      entitlements: PES_PRODUCT_IDS.reduce((acc, pid) => {
        acc[pid] = this.isProductVerified(pid);
        return acc;
      }, {}),
    };
  }

  isProductVerified(productId) {
    const norm = normalizePesProductId(productId);
    if (!norm) return false;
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
      lastMessage: "Sesi lisensi PES dihapus.",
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
      return this._signedTickets.get("");
    }
    return null;
  }

  /**
   * Calls verify.php with product="" (login) or product="pes6"|"pes13"|"pes21" (per-product check).
   * Enforces HTTP error body reading, nonce match, product match, RSA-2048 sig_v2, and online clock check.
   */
  async verifyLicense({ owner, product = "" } = {}) {
    const normOwner = normalizeOwnerUsername(owner || this.state.owner);
    const requestedProduct = product ? normalizePesProductId(product) : "";

    if (!normOwner) {
      return {
        ok: false,
        code: "INVALID_PARAMS",
        message: "Masukkan username TikTok terlebih dahulu (tanpa @).",
        state: this.getState(),
      };
    }

    if (product && !requestedProduct) {
      return {
        ok: false,
        code: "INVALID_PRODUCT",
        message: `Produk PES tidak dikenal: ${product}`,
        state: this.getState(),
      };
    }

    const hwidInfo = this.getHwidInfo(false);
    const nonce = crypto.randomBytes(16).toString("hex");

    let httpStatus = 0;
    let rawText = "";
    let data = null;

    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 12000);
      const response = await fetch(PES_VERIFY_ENDPOINT, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": PES_USER_AGENT,
        },
        body: JSON.stringify({
          owner: normOwner,
          hwid: hwidInfo.hwid,
          nonce,
          product: requestedProduct,
        }),
        signal: controller.signal,
      });
      clearTimeout(timeoutId);

      httpStatus = response.status;
      rawText = await response.text();
      try {
        data = JSON.parse(rawText);
      } catch {
        data = null;
      }
    } catch (err) {
      const msg =
        err?.name === "AbortError"
          ? "Timeout saat menghubungi server lisensi PES."
          : `Gagal menghubungi server lisensi PES: ${err?.message || "Network error"}`;
      return {
        ok: false,
        code: "NETWORK_ERROR",
        httpStatus: 0,
        message: msg,
        state: this.getState(),
      };
    }

    // Rule 1: On HTTP 4xx/5xx, read JSON body & show data.message + HTTP code (never fake connection error)
    if (httpStatus >= 400) {
      const code = String(data?.code || `HTTP_${httpStatus}`);
      const message = formatLicenseErrorMessage(code, data?.message, httpStatus);
      this.state.lastCode = code;
      this.state.lastMessage = message;
      this.state.lastCheckedProduct = requestedProduct;
      if (!requestedProduct) {
        this.state.verified = false;
        this.state.verifiedProducts = [];
      }
      this.emit("changed", this.getState());
      return {
        ok: false,
        code,
        httpStatus,
        message,
        data,
        state: this.getState(),
      };
    }

    if (!data || typeof data !== "object") {
      return {
        ok: false,
        code: "INVALID_RESPONSE",
        httpStatus,
        message: `Respon server lisensi tidak valid (HTTP ${httpStatus}).`,
        state: this.getState(),
      };
    }

    // Rule 2: Verify nonce and requested product match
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
    if (respProd !== requestedProduct) {
      return {
        ok: false,
        code: "PRODUCT_MISMATCH",
        httpStatus,
        message: `Validasi keamanan gagal: produk respon (${respProd}) tidak cocok dengan permintaan (${requestedProduct}).`,
        state: this.getState(),
      };
    }

    // Rule 3: Mandatory RSA-2048 SHA-256 sig_v2 verification
    const sigOk = verifySigV2(data);
    if (!sigOk) {
      this.state.verified = false;
      this.state.verifiedProducts = [];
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

    // Rule 4: Online clock check (|server_ts - nowOnlineSec| <= 600)
    const serverTs = Number(data.server_ts || 0);
    const clockCheck = await fetchOnlineTimeSec();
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

    // Rule 5: Check data.ok === true and handle specific error codes
    const normProducts = normalizeProductsArray(data.products).filter((p) =>
      PES_PRODUCT_IDS.includes(p)
    );
    const code = String(data.code || (data.ok ? "VALID" : "DENIED"));
    const message = formatLicenseErrorMessage(code, data.message, httpStatus);

    if (data.ok !== true) {
      this.state.lastCode = code;
      this.state.lastMessage = message;
      this.state.lastCheckedProduct = requestedProduct;
      if (code === "PRODUCT_NOT_ALLOWED") {
        // Still update verifiedProducts from signed server list if login was valid
        if (normProducts.length > 0 && this.state.owner === normOwner) {
          this.state.verifiedProducts = normProducts;
        }
      } else {
        this.state.verified = false;
        this.state.verifiedProducts = [];
      }
      this.emit("changed", this.getState());
      return {
        ok: false,
        code,
        httpStatus,
        message,
        products: normProducts,
        state: this.getState(),
      };
    }

    // Valid! Update verified state
    this.state = {
      verified: true,
      owner: normalizeOwnerUsername(data.owner || normOwner),
      hwid: hwidInfo.hwid,
      hwidSource: hwidInfo.source,
      verifiedProducts: normProducts,
      expiresAt: Number(data.expires_at || 0),
      serverTs,
      verifiedAt: Math.floor(Date.now() / 1000),
      lastCode: code,
      lastMessage: message,
      lastCheckedProduct: requestedProduct,
    };
    this._signedTickets.set(requestedProduct, {
      ok: true,
      owner: String(data.owner ?? ""),
      expires_at: Number(data.expires_at ?? 0),
      server_ts: serverTs,
      nonce: String(data.nonce ?? ""),
      products: normProducts,
      product: respProd,
      sig_v2: String(data.sig_v2 ?? ""),
      hwid: hwidInfo.hwid,
    });
    this._saveMeta(this.state.owner);
    this.emit("changed", this.getState());

    return {
      ok: true,
      code,
      httpStatus,
      message,
      owner: this.state.owner,
      product: requestedProduct,
      products: normProducts,
      expiresAt: this.state.expiresAt,
      serverTs,
      clockSource: clockCheck.source,
      state: this.getState(),
    };
  }

  /**
   * Initial login verification (product = "") to fetch all owned PES products.
   */
  async verifyLogin(owner) {
    return this.verifyLicense({ owner, product: "" });
  }

  /**
   * Per-product verification before spawning a sidecar (product = "pes6" | "pes13" | "pes21").
   */
  async verifyProduct(productId, owner = "") {
    const normProd = normalizePesProductId(productId);
    if (!normProd) {
      return {
        ok: false,
        code: "INVALID_PRODUCT",
        message: `Produk PES tidak dikenal: ${productId}`,
        state: this.getState(),
      };
    }
    return this.verifyLicense({
      owner: owner || this.state.owner,
      product: normProd,
    });
  }
}

export const pesLicenseService = new PesLicenseService();
export default pesLicenseService;
