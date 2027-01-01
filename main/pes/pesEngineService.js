import { spawn, execFile } from "child_process";
import crypto from "crypto";
import fs from "fs";
import net from "net";
import path from "path";
import { EventEmitter } from "events";
import WebSocket from "ws";
import { APP_DATA_ROOT, GeneralConfig, readJson, writeJson } from "../server/shared.js";
import {
  PES_PRODUCTS,
  normalizePesProductId,
  isActionAllowedForProduct,
  isDownhillProduct,
  getSidecarRunningPort,
} from "./sidecarRegistry.js";
import {
  pesLicenseService,
  resolveUserAgentForProduct,
  resolveApiBaseUrl,
  resolveCanonicalProductKey,
} from "./pesLicenseService.js";
import { fetchSidecarRuntime, FATAL_LICENSE_CODES } from "./pesPayloadService.js";
import { reportTamperEvent } from "../security/tamperReporter.js";

const PES_SIDECAR_CACHE_DIR = path.join(APP_DATA_ROOT, "pes");
const DOWNHILL_SIDECAR_CACHE_DIR = path.join(APP_DATA_ROOT, "downhill");

export function getDownloadEndpointForProduct(productId = "", apiBaseUrl = "") {
  const base = resolveApiBaseUrl(apiBaseUrl || global.saChaosAuthSession?.apiBaseUrl || "");
  const norm = normalizePesProductId(productId);
  const key = norm ? resolveCanonicalProductKey(norm) : "SA-CHAOS-PES6";
  return `${base}/api/products/${encodeURIComponent(key)}/sidecar-download`;
}

export function getSidecarCacheDirForProduct(productId = "") {
  return isDownhillProduct(productId) ? DOWNHILL_SIDECAR_CACHE_DIR : PES_SIDECAR_CACHE_DIR;
}

let isElectronPackaged = false;
try {
  const electronMod = await import("electron");
  isElectronPackaged = Boolean((electronMod.app || electronMod.default?.app)?.isPackaged);
} catch {
  isElectronPackaged = false;
}

export const DEFAULT_SIDECAR_WS_PORT = 8765;
export const PES_WS_URL = `ws://127.0.0.1:${DEFAULT_SIDECAR_WS_PORT}`;
const WS_RECONNECT_DELAY_MS = 1750;
const STATUS_POLL_INTERVAL_MS = 1000;
const SWITCH_COOLDOWN_MS = 500;
const LICENSE_RECHECK_INTERVAL_MS = 15 * 60 * 1000; // Re-verify with SA-CHAOS API V2 every 15 min
const UNAUTHORIZED_RECHECK_COOLDOWN_MS = 60 * 1000; // Min gap between ticket refreshes forced by the sidecar
const MAX_LOG_ENTRIES = 120;

const PES_ENGINE_CONFIG_PATH = path.join(APP_DATA_ROOT, "pes-engine-config.json");

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function loadEngineConfig() {
  const cfg = readJson(PES_ENGINE_CONFIG_PATH, {});
  return {
    sidecarDir: typeof cfg?.sidecarDir === "string" ? cfg.sidecarDir : "",
    gamePaths: cfg?.gamePaths && typeof cfg.gamePaths === "object" ? cfg.gamePaths : {},
  };
}

function saveEngineConfig(cfg) {
  writeJson(PES_ENGINE_CONFIG_PATH, cfg);
}

class PesEngineService extends EventEmitter {
  constructor() {
    super();
    this.config = loadEngineConfig();
    this.activeProduct = null; // "pes6" | "pes13" | "pes21" | null
    this.sidecarProcess = null;
    this.sidecarPid = null;
    this.sidecarCommand = null;
    this.sidecarStartedAt = 0;

    this.ws = null;
    this.wsConnected = false;
    this.shouldMaintainWs = false;
    this.reconnectTimer = null;
    this.statusPollTimer = null;
    this.licenseRecheckTimer = null;
    this._wsAuthToken = "";
    this._lastUnauthorizedRecheckAt = 0;

    this.lastStatus = null;
    this.activeTimers = [];
    this.reloadStatus = null;
    this.downloadProgress = null; // { productId, status, percent, downloadedBytes, totalBytes, message }
    this.logs = [];
    this._switchingPromise = null;
    this._disposed = false;

    // Auto-start sidecar in background whenever PES license becomes verified for the active PES product
    pesLicenseService.on("changed", (licState) => {
      if (this._disposed) return;
      if (!licState?.verified) {
        if (this.sidecarProcess) {
          this.stopSidecar({ disconnectWs: true, waitRestoreMs: 250 }).catch(() => {});
        }
        return;
      }
      const activeProd =
        this.activeProduct || normalizePesProductId(GeneralConfig?.General?.Product || "");
      if (activeProd && pesLicenseService.isProductVerified(activeProd)) {
        const alreadyRunningSame =
          this.activeProduct === activeProd && (this.sidecarProcess || this.wsConnected);
        if (!alreadyRunningSame) {
          this.startProduct(activeProd).catch((err) => {
            this._pushLog("warn", `Auto-start sidecar ${activeProd.toUpperCase()} warning: ${err?.message || err}`);
          });
        }
      }
    });
  }

  _fileSha256(filePath) {
    try {
      const hash = crypto.createHash("sha256");
      const data = fs.readFileSync(filePath);
      hash.update(data);
      return hash.digest("hex");
    } catch {
      return "";
    }
  }

  /**
   * Probes a compiled v2 sidecar binary for its capability string and fresh
   * HMAC-SHA256 attestation (`--sa-chaos-attest <sub> <hwid>`).
   * Older v1 sidecar binaries (or Python dev scripts) do not support this flag
   * and cleanly fall back to null so Electron omits X-SA-Chaos-Guard-Caps.
   */
  async _probeGuardAttestation(launch, userSub, hwid) {
    if (!launch?.command || !userSub || !hwid) return null;
    if (!String(launch.command).toLowerCase().endsWith(".exe")) return null;
    return new Promise((resolve) => {
      execFile(
        launch.command,
        ["--sa-chaos-attest", String(userSub), String(hwid)],
        { cwd: launch.cwd, windowsHide: true, timeout: 3000 },
        (err, stdout) => {
          if (err || !stdout) return resolve(null);
          try {
            const parsed = JSON.parse(String(stdout).trim());
            if (!parsed || typeof parsed !== "object" || !parsed.caps) return resolve(null);
            return resolve({
              caps: String(parsed.caps).trim(),
              attest:
                parsed.attest && parsed.ts
                  ? { ts: Number(parsed.ts), signature: String(parsed.attest).trim() }
                  : null,
            });
          } catch {
            return resolve(null);
          }
        }
      );
    });
  }

  async _requestPresignedDownload(productId, options = {}) {
    const normProd = normalizePesProductId(productId);
    if (!normProd) {
      return {
        ok: false,
        code: "INVALID_PRODUCT",
        message: `Produk sidecar tidak valid: ${productId}`,
      };
    }

    const licState = pesLicenseService.getState();
    const fetchImpl = options.fetchImpl || globalThis.fetch;
    const accessToken = String(options.accessToken ?? global.saChaosAuthSession?.accessToken ?? "").trim();
    if (!accessToken) {
      return {
        ok: false,
        code: "UNAUTHORIZED",
        message: "Silakan login ke akun SA-CHAOS terlebih dahulu sebelum mengunduh sidecar.",
      };
    }

    const url = getDownloadEndpointForProduct(normProd, options.apiBaseUrl);
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 12000);
      const res = await fetchImpl(url, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
          "User-Agent": resolveUserAgentForProduct(normProd),
        },
        body: JSON.stringify({ hwid: licState.hwid }),
        signal: controller.signal,
      });
      clearTimeout(timer);

      let body = null;
      try {
        body = await res.json();
      } catch {}

      if (res.ok && body?.success && body?.data?.download_url) {
        return { ok: true, ...body.data };
      }

      const code = String(body?.error?.code || (res.status === 401 ? "UNAUTHORIZED" : `HTTP_${res.status}`));
      const message =
        body?.error?.message ||
        body?.message ||
        `Gagal mendapatkan Pre-Signed URL dari server SA-CHAOS (HTTP ${res.status}).`;
      return { ok: false, code, message };
    } catch (err) {
      return {
        ok: false,
        code: "PRESIGN_ERROR",
        message: `Gagal menghubungi server unduhan SA-CHAOS: ${err?.message || err}`,
      };
    }
  }

  async _fetchManifestByUrl(manifestUrl) {
    if (!manifestUrl) return null;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      const res = await fetch(manifestUrl, {
        method: "GET",
        cache: "no-store",
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    }
  }

  /**
   * Downloads (or updates) the sidecar EXE for `productId` using a 60-second Pre-Signed URL
   * from SA-CHAOS API V2 (`POST /api/products/:productKey/sidecar-download`; S3 bucket remains strictly PRIVATE).
   */
  async ensureSidecarBinary(productIdRaw, { forceDownload = false } = {}) {
    const productId = normalizePesProductId(productIdRaw);
    const meta = PES_PRODUCTS[productId];
    if (!meta) {
      return { ok: false, code: "INVALID_PRODUCT", message: `Produk sidecar tidak valid: ${productIdRaw}` };
    }

    const cacheDir = getSidecarCacheDirForProduct(productId);
    fs.mkdirSync(cacheDir, { recursive: true });
    const targetPath = path.join(cacheDir, meta.sidecarExe);

    const presign = await this._requestPresignedDownload(productId);
    if (!presign.ok) {
      this._pushLog("error", presign.message);
      return presign;
    }

    const manifest = await this._fetchManifestByUrl(presign.manifest_url);
    const manifestEntry = manifest?.files?.[productId] || null;
    const expectedSha = String(manifestEntry?.sha256 || "").trim().toLowerCase();
    const downloadUrl = presign.download_url;

    if (!forceDownload && fs.existsSync(targetPath)) {
      if (!expectedSha || this._fileSha256(targetPath) === expectedSha) {
        return { ok: true, cached: true, filePath: targetPath };
      }
      this._pushLog("info", `Update sidecar ${meta.sidecarExe} tersedia di S3 (SHA-256 baru). Mengunduh...`);
    }

    this.downloadProgress = {
      productId,
      status: "downloading",
      percent: 0,
      downloadedBytes: 0,
      totalBytes: Number(manifestEntry?.size || 0),
      message: `Mengunduh ${meta.sidecarExe} (Private S3 Presigned)...`,
    };
    this._emitState();
    this._pushLog("info", `Downloading ${meta.sidecarExe} via 60s presigned S3 URL`);

    const tmpPath = `${targetPath}.tmp.${Date.now()}`;
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 120000);
      const res = await fetch(downloadUrl, { method: "GET", signal: controller.signal });
      clearTimeout(timeoutId);

      if (!res.ok) {
        throw new Error(`S3 returned HTTP ${res.status} untuk ${meta.sidecarExe}`);
      }

      const totalBytes = Number(res.headers.get("content-length") || manifestEntry?.size || 0);
      const chunks = [];
      let downloadedBytes = 0;

      if (res.body && typeof res.body.getReader === "function") {
        const reader = res.body.getReader();
        let lastEmit = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(Buffer.from(value));
          downloadedBytes += value.byteLength;
          const now = Date.now();
          if (now - lastEmit > 150) {
            lastEmit = now;
            const percent = totalBytes > 0 ? Math.min(99, Math.round((downloadedBytes / totalBytes) * 100)) : 0;
            this.downloadProgress = {
              productId,
              status: "downloading",
              percent,
              downloadedBytes,
              totalBytes,
              message: `Mengunduh ${meta.sidecarExe} (${percent}%)...`,
            };
            this._emitState();
          }
        }
      } else {
        const ab = await res.arrayBuffer();
        chunks.push(Buffer.from(ab));
        downloadedBytes = ab.byteLength;
      }

      const fullBuf = Buffer.concat(chunks);
      if (expectedSha) {
        const actualSha = crypto.createHash("sha256").update(fullBuf).digest("hex");
        if (actualSha !== expectedSha) {
          throw new Error(`Verifikasi SHA-256 gagal untuk ${meta.sidecarExe} (file korup).`);
        }
      }

      fs.writeFileSync(tmpPath, fullBuf);

      // Stop running sidecar (and any lingering process with the same EXE name) so Windows releases the file lock
      const wasActiveSame = this.activeProduct === productId && Boolean(this.sidecarProcess || this.wsConnected);
      if (this.activeProduct === productId && this.sidecarProcess) {
        await this.stopSidecar({ disconnectWs: true, waitRestoreMs: 400 });
      }
      if (process.platform === "win32") {
        await new Promise((resolve) => {
          execFile("taskkill", ["/IM", meta.sidecarExe, "/T", "/F"], { windowsHide: true }, () => resolve());
        });
        await sleep(350);
      }

      // Retry atomic replace in case Windows Defender / OS briefly holds a lock on the EXE
      let replaced = false;
      let lastRenameErr = null;
      for (let attempt = 0; attempt < 6; attempt++) {
        try {
          if (fs.existsSync(targetPath)) {
            fs.unlinkSync(targetPath);
          }
          fs.renameSync(tmpPath, targetPath);
          replaced = true;
          break;
        } catch (renameErr) {
          lastRenameErr = renameErr;
          await sleep(300 * (attempt + 1));
        }
      }
      if (!replaced) {
        throw lastRenameErr || new Error(`Tidak bisa menimpa ${meta.sidecarExe} (file sedang dipakai).`);
      }

      this.downloadProgress = {
        productId,
        status: "done",
        percent: 100,
        downloadedBytes,
        totalBytes: downloadedBytes,
        message: `${meta.sidecarExe} siap digunakan.`,
      };
      this._pushLog("info", `Downloaded ${meta.sidecarExe} (${downloadedBytes} bytes) to ${targetPath}`);
      this._emitState();

      // Auto-restart sidecar in background if it was running before the update
      if (wasActiveSame) {
        this.startProduct(productId).catch((err) => {
          this._pushLog("warn", `Auto-restart sidecar after S3 sync warning: ${err?.message || err}`);
        });
      }

      setTimeout(() => {
        if (this.downloadProgress?.productId === productId && this.downloadProgress?.status === "done") {
          this.downloadProgress = null;
          this._emitState();
        }
      }, 2500);

      return { ok: true, cached: false, filePath: targetPath, bytes: downloadedBytes };
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {}
      const msg = `Gagal download ${meta.sidecarExe} dari S3: ${err?.message || err}`;
      this.downloadProgress = {
        productId,
        status: "error",
        percent: 0,
        downloadedBytes: 0,
        totalBytes: 0,
        message: msg,
      };
      this._pushLog("error", msg);
      this._emitState();
      return { ok: false, code: "S3_DOWNLOAD_FAILED", message: msg };
    }
  }

  _pushLog(level, message, meta = null) {
    const entry = {
      ts: Date.now(),
      level,
      message: String(message || ""),
      meta,
    };
    this.logs.push(entry);
    if (this.logs.length > MAX_LOG_ENTRIES) {
      this.logs.splice(0, this.logs.length - MAX_LOG_ENTRIES);
    }
    this.emit("log", entry);

    // Mirror sidecar logs into the main app log (logHistory via console.*),
    // so PES sidecar output shows in the unified "Logs" view instead of only
    // the PES engine state/endpoint. Prefixed + tagged for easy filtering.
    try {
      const prod = this.activeProduct || "";
      const tag = prod
        ? (prod === "downhill" ? "[DOWNHILL]" : `[PES ${String(prod).toUpperCase()}]`)
        : "[Sidecar]";
      const line = `${tag} ${entry.message}`;
      switch (level) {
        case "error":
        case "stderr":
          console.error(line);
          break;
        case "warn":
          console.warn(line);
          break;
        case "info":
          console.info(line);
          break;
        default: // stdout, effect, log, and any other level
          console.log(line);
          break;
      }
    } catch {
      // never let logging break the engine
    }
  }

  _emitState() {
    this.emit("state", this.getState());
  }

  getSidecarSearchDirs(productId = "") {
    const normProd = normalizePesProductId(productId || this.activeProduct || "");
    const isDownhill = normProd === "downhill";
    const dirs = [];
    if (this.config.sidecarDir) {
      dirs.push(this.config.sidecarDir);
    }
    if (isDownhill) {
      // Prioritize Downhill-specific S3 cache & downhill-sidecars/ folder
      dirs.push(DOWNHILL_SIDECAR_CACHE_DIR);
      if (process.resourcesPath) {
        dirs.push(path.join(process.resourcesPath, "downhill"));
        dirs.push(path.join(process.resourcesPath, "sidecars", "downhill"));
      }
      dirs.push(path.join(process.cwd(), "downhill-sidecars"));
      dirs.push(path.join(process.cwd(), "downhill"));
      dirs.push(path.join(process.cwd(), "data", "downhill"));
    }
    // Always prioritize S3-synced local cache (%APPDATA%\SA-CHAOS\data\pes) for PES sidecars
    dirs.push(PES_SIDECAR_CACHE_DIR);
    if (process.resourcesPath) {
      dirs.push(path.join(process.resourcesPath, "pes"));
      dirs.push(path.join(process.resourcesPath, "sidecars", "pes"));
    }
    dirs.push(path.join(process.cwd(), "pes-sidecars"));
    dirs.push(path.join(process.cwd(), "pes"));
    dirs.push(path.join(process.cwd(), "data", "pes"));
    // Dev source folder (pure Python WebSocket engines without hardcoded owner)
    if (!isElectronPackaged && !isDownhill) {
      dirs.push("D:\\PES 21 CHAOS");
    }
    return [...new Set(dirs.filter(Boolean))];
  }

  getPortForProduct(productId = this.activeProduct) {
    return getSidecarRunningPort(productId, DEFAULT_SIDECAR_WS_PORT);
  }

  getWsUrlForProduct(productId = this.activeProduct) {
    return `ws://127.0.0.1:${this.getPortForProduct(productId)}`;
  }

  resolveSidecarLaunch(productId) {
    const meta = PES_PRODUCTS[productId];
    if (!meta) return null;

    const searchDirs = this.getSidecarSearchDirs(productId);
    const portStr = String(this.getPortForProduct(productId));

    const findExe = () => {
      if (!meta.sidecarExe) return null;
      for (const dir of searchDirs) {
        const exePath = path.join(dir, meta.sidecarExe);
        if (fs.existsSync(exePath)) {
          return {
            mode: "exe",
            command: exePath,
            args: ["--host", "127.0.0.1", "--port", portStr],
            cwd: dir,
            filePath: exePath,
          };
        }
      }
      return null;
    };

    const findPy = () => {
      if (!meta.sidecarPy) return null;
      for (const dir of searchDirs) {
        const pyPath = path.join(dir, meta.sidecarPy);
        if (fs.existsSync(pyPath)) {
          return {
            mode: "python",
            command: "python",
            args: [pyPath, "--host", "127.0.0.1", "--port", portStr],
            cwd: dir,
            filePath: pyPath,
          };
        }
      }
      return null;
    };

    // Packaged app: always prefer bundled pure sidecar EXE (no Python required for end users)
    // Dev mode: prefer pure sidecar EXE in pes-sidecars/, otherwise Python engine directly
    if (isElectronPackaged) {
      return findExe() || findPy();
    }
    return findExe() || findPy();
  }

  setSidecarDir(dirPath) {
    const clean = String(dirPath || "").trim();
    this.config.sidecarDir = clean;
    saveEngineConfig(this.config);
    this._pushLog("info", `Sidecar directory updated: ${clean || "(auto)"}`);
    this._emitState();
    return this.getState();
  }

  getState() {
    const sidecarAvailability = {};
    for (const pid of Object.keys(PES_PRODUCTS)) {
      const found = this.resolveSidecarLaunch(pid);
      sidecarAvailability[pid] = found
        ? { found: true, mode: found.mode, filePath: found.filePath }
        : { found: false, mode: null, filePath: null };
    }

    const activePort = this.getPortForProduct(this.activeProduct);
    return {
      activeProduct: this.activeProduct,
      wsPort: activePort,
      wsUrl: `ws://127.0.0.1:${activePort}`,
      wsConnected: this.wsConnected,
      sidecarRunning: Boolean(this.sidecarProcess && !this.sidecarProcess.killed),
      sidecarPid: this.sidecarPid,
      sidecarCommand: this.sidecarCommand,
      sidecarStartedAt: this.sidecarStartedAt,
      sidecarDir: this.config.sidecarDir,
      gamePaths: { ...this.config.gamePaths },
      sidecarAvailability,
      status: this.lastStatus,
      activeTimers: this.activeTimers,
      reloadStatus: this.reloadStatus,
      downloadProgress: this.downloadProgress,
      downloadEndpoint: getDownloadEndpointForProduct(this.activeProduct || ""),
      logs: this.logs.slice(-50),
    };
  }

  async stopSidecar({ disconnectWs = true, waitRestoreMs = SWITCH_COOLDOWN_MS } = {}) {
    if (disconnectWs) {
      this._stopWsLoop();
    }

    const proc = this.sidecarProcess;
    const pid = this.sidecarPid;
    this.sidecarProcess = null;
    this.sidecarPid = null;
    this.sidecarCommand = null;
    this.sidecarStartedAt = 0;

    if (proc && !proc.killed) {
      const label = this.activeProduct ? this.activeProduct.toUpperCase() : "game";
      this._pushLog("info", `Stopping active ${label} sidecar (PID ${pid})...`);
      await new Promise((resolve) => {
        let settled = false;
        const finish = () => {
          if (!settled) {
            settled = true;
            resolve();
          }
        };

        // Graceful first (gives the sidecar a chance to restore game-memory hooks).
        try {
          proc.kill("SIGTERM");
        } catch {
          // ignore
        }

        if (process.platform === "win32") {
          // A PyInstaller onefile EXE spawns a child process that SIGTERM on the
          // bootloader does NOT terminate. Always kill the whole tree by PID so no
          // orphaned sidecar survives; short grace lets a clean unhook run first.
          setTimeout(() => {
            if (!pid) return finish();
            execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => finish());
          }, 600);
        } else {
          proc.once("exit", finish);
          setTimeout(() => {
            if (!settled) {
              try {
                proc.kill("SIGKILL");
              } catch {}
              finish();
            }
          }, 1200);
        }
      });

      if (waitRestoreMs > 0) {
        // Wait ~500ms so game memory hooks restore cleanly before spawning another sidecar
        await sleep(waitRestoreMs);
      }
    }

    if (disconnectWs) {
      this.activeProduct = null;
      this.lastStatus = null;
      this.activeTimers = [];
    }
    this._emitState();
    return { ok: true };
  }

  async _isPortInUse(port = 8765, host = "127.0.0.1", timeoutMs = 400) {
    return new Promise((resolve) => {
      const sock = net.createConnection({ port, host });
      let done = false;
      const finish = (inUse) => {
        if (done) return;
        done = true;
        try { sock.destroy(); } catch {}
        resolve(inUse);
      };
      sock.setTimeout(timeoutMs);
      sock.once("connect", () => finish(true));
      sock.once("timeout", () => finish(false));
      sock.once("error", () => finish(false));
    });
  }

  async _waitForPortFree(port = 8765, timeoutMs = 2500) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const busy = await this._isPortInUse(port);
      if (!busy) return true;
      await sleep(150);
    }
    return !(await this._isPortInUse(port));
  }

  async _killOrphanedSidecars() {
    if (process.platform !== "win32") return;
    const exes = [
      ...new Set(
        [...Object.values(PES_PRODUCTS).map((p) => p.sidecarExe), "SA_CHAOS_DOWNHILL.exe"].filter(Boolean)
      ),
    ];
    await Promise.all(
      exes.map(
        (exe) =>
          new Promise((resolve) => {
            execFile("taskkill", ["/IM", exe, "/T", "/F"], { windowsHide: true }, () => resolve());
          })
      )
    );
  }

  /**
   * Starts or switches to a sidecar product (`pes6` | `pes13` | `pes21` | `downhill`).
   * Strictly enforces license verification against SA-CHAOS API V2 (`/api/products/:productKey/license`)
   * and Main Process `verifiedProducts` BEFORE spawning any sidecar.
   */
  async startProduct(productIdRaw, { skipSpawnIfMissing = false, forceRestart = false } = {}) {
    const productId = normalizePesProductId(productIdRaw);
    if (!productId || !PES_PRODUCTS[productId]) {
      return {
        ok: false,
        code: "INVALID_PRODUCT",
        message: `Produk sidecar tidak valid: ${productIdRaw}`,
      };
    }

    // If already starting the exact same product, share the in-flight promise (prevents duplicate port 8765 spawns)
    if (this._switchingPromise && this._switchingProduct === productId && !forceRestart) {
      return this._switchingPromise;
    }

    // Serialize concurrent start/switch calls
    if (this._switchingPromise) {
      await this._switchingPromise.catch(() => {});
    }

    // Never spawn a duplicate sidecar on port 8765 if the same product sidecar is already alive
    if (
      !forceRestart &&
      this.activeProduct === productId &&
      ((this.sidecarProcess && !this.sidecarProcess.killed) || this.wsConnected)
    ) {
      if (!this.wsConnected) this._startWsLoop();
      return {
        ok: true,
        alreadyRunning: true,
        productId,
        pid: this.sidecarPid,
        state: this.getState(),
      };
    }

    const run = async () => {
      // 1. Main Process License Enforcement (SA-CHAOS API V2 RSA-2048 sig_v2 ticket)
      const verifyRes = await pesLicenseService.verifyProduct(productId);
      if (!verifyRes.ok || !pesLicenseService.isProductVerified(productId)) {
        const msg =
          verifyRes.message ||
          `Lisensi tidak mencakup produk ${productId.toUpperCase()}. Sidecar diblokir.`;
        this._pushLog("error", `[LICENSE BLOCKED] ${msg}`);
        return {
          ok: false,
          code: verifyRes.code || "PRODUCT_NOT_ALLOWED",
          message: msg,
          licenseState: pesLicenseService.getState(),
        };
      }

      // 2. Stop previous sidecar cleanly & clear any orphaned sidecar holding target port
      const targetPort = this.getPortForProduct(productId);
      const targetWsUrl = `ws://127.0.0.1:${targetPort}`;
      if (this.sidecarProcess || (this.activeProduct && this.activeProduct !== productId) || forceRestart) {
        await this.stopSidecar({ disconnectWs: true, waitRestoreMs: SWITCH_COOLDOWN_MS });
      }
      await this._killOrphanedSidecars();
      const portFree = await this._waitForPortFree(targetPort, 2500);

      this.activeProduct = productId;
      this.lastStatus = null;
      this.activeTimers = [];

      if (!portFree) {
        this._pushLog(
          "warn",
          `Port ${targetPort} masih digunakan oleh proses lain — menyambungkan langsung ke WebSocket ${targetWsUrl} tanpa spawn duplikat.`
        );
        this._startWsLoop();
        this._emitState();
        return {
          ok: true,
          reusedExistingPort: true,
          productId,
          wsPort: targetPort,
          message: `Terhubung ke sidecar aktif pada ${targetWsUrl}.`,
          state: this.getState(),
        };
      }

      // 3. Locate sidecar — auto-download from CloudHost S3 if not present locally (or check S3 update in packaged mode)
      let launch = this.resolveSidecarLaunch(productId);
      if (!launch && !skipSpawnIfMissing) {
        const dlRes = await this.ensureSidecarBinary(productId, { forceDownload: false });
        if (dlRes.ok) {
          launch = this.resolveSidecarLaunch(productId);
        }
      } else if (launch && isElectronPackaged && launch.mode === "exe" && !skipSpawnIfMissing) {
        // Silently sync newer S3 version if manifest hash changed
        await this.ensureSidecarBinary(productId, { forceDownload: false }).catch(() => {});
        launch = this.resolveSidecarLaunch(productId);
      }

      if (!launch) {
        if (skipSpawnIfMissing) {
          this._pushLog(
            "warn",
            `Sidecar ${PES_PRODUCTS[productId].sidecarExe} tidak ditemukan; mencoba koneksi ke WebSocket eksternal ${targetWsUrl}.`
          );
          this._startWsLoop();
          this._emitState();
          return {
            ok: true,
            externalOnly: true,
            productId,
            wsPort: targetPort,
            message: `Terhubung ke mode WebSocket eksternal (${targetWsUrl}).`,
            state: this.getState(),
          };
        }
        const meta = PES_PRODUCTS[productId];
        const expectedFiles = meta.sidecarPy ? `${meta.sidecarExe} atau ${meta.sidecarPy}` : meta.sidecarExe;
        const msg = `File sidecar ${expectedFiles} tidak ditemukan. Atur folder sidecar di panel ${meta.name}.`;
        this._pushLog("error", msg);
        this.activeProduct = null;
        this._emitState();
        return {
          ok: false,
          code: "SIDECAR_NOT_FOUND",
          message: msg,
          searchedDirs: this.getSidecarSearchDirs(productId),
        };
      }

      this._pushLog(
        "info",
        `Spawning ${PES_PRODUCTS[productId].name} sidecar (${launch.mode}): ${launch.filePath}`
      );

      // Online license lease + runtime payload from api.sa-chaos.id. The payload
      // (offsets/AOB/shellcode) lives only on the server, so a pirated/patched
      // copy without a valid licensed account has nothing to inject. Fail closed.
      const runtimeMeta = PES_PRODUCTS[productId];
      // SHA-256 of the sidecar binary we are about to launch, so the server can
      // flag an edited/patched/outdated EXE for this account (detection only).
      const sidecarBinaryPath = launch.filePath || launch.command || "";
      this._sidecarBinarySha256 = sidecarBinaryPath ? this._fileSha256(sidecarBinaryPath) : "";
      this._sidecarBinaryName = sidecarBinaryPath ? path.basename(sidecarBinaryPath) : "";
      const liveHwid = pesLicenseService.getHwidInfo(false)?.hwid || "";
      const userSub = global.saChaosAuthSession?.user?.id || "";
      const guardProbe = await this._probeGuardAttestation(launch, userSub, liveHwid);
      const runtime = await fetchSidecarRuntime({
        productKey: runtimeMeta?.saChaosKey || productId,
        hwid: liveHwid,
        accessToken: global.saChaosAuthSession?.accessToken || "",
        apiBaseUrl: global.saChaosAuthSession?.apiBaseUrl || "",
        binarySha256: this._sidecarBinarySha256,
        binaryName: this._sidecarBinaryName,
        guardCaps: guardProbe?.caps || "",
        attest: guardProbe?.attest || null,
      });
      if (!runtime.ok) {
        if (
          runtime.code === "ATTESTATION_INVALID" ||
          runtime.code === "ATTESTATION_REQUIRED" ||
          runtime.code === "ATTESTATION_EXPIRED"
        ) {
          reportTamperEvent({
            product: runtimeMeta?.saChaosKey || productId,
            eventType: "attestation_failed",
            severity: "critical",
            binaryName: this._sidecarBinaryName || null,
            binarySha256: this._sidecarBinarySha256 || null,
            details: { code: runtime.code, message: runtime.message || "" },
            dedupKey: `${runtimeMeta?.saChaosKey || productId}:${runtime.code}`,
          }).catch(() => {});
        }
        this.activeProduct = null;
        const msg = `Tidak bisa mengambil payload runtime dari server (${runtime.code}): ${runtime.message}`;
        this._pushLog("error", msg);
        this._emitState();
        return { ok: false, code: runtime.code, message: runtime.message };
      }

      try {
        const signedTicket = pesLicenseService.getSignedTicket(productId);
        this._wsAuthToken = crypto.randomBytes(32).toString("hex");
        const childEnv = { ...process.env };
        if (signedTicket) {
          childEnv.SA_CHAOS_TICKET = Buffer.from(JSON.stringify(signedTicket), "utf8").toString("base64");
        }
        childEnv.SA_CHAOS_LEASE = Buffer.from(runtime.lease, "utf8").toString("base64");
        childEnv.SA_CHAOS_PRS = Buffer.from(JSON.stringify(runtime.payload), "utf8").toString("base64");
        childEnv.SA_CHAOS_WS_TOKEN = this._wsAuthToken;

        const child = spawn(launch.command, launch.args, {
          cwd: launch.cwd,
          env: childEnv,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        });

        this.sidecarProcess = child;
        this.sidecarPid = child.pid || null;
        this.sidecarCommand = `${launch.command} ${launch.args.join(" ")}`;
        this.sidecarStartedAt = Date.now();

        child.stdout?.on("data", (chunk) => {
          const text = chunk.toString("utf8").trim();
          if (text) this._pushLog("stdout", text);
        });

        child.stderr?.on("data", (chunk) => {
          const text = chunk.toString("utf8").trim();
          if (text) this._pushLog("stderr", text);
        });

        child.on("error", (err) => {
          this._pushLog("error", `Sidecar spawn error: ${err.message}`);
          if (this.sidecarProcess === child) {
            this.sidecarProcess = null;
            this.sidecarPid = null;
            this._emitState();
          }
        });

        child.on("exit", (code, signal) => {
          this._pushLog("warn", `Sidecar exited (code=${code}, signal=${signal || "none"})`);
          if (Number(code) === 22) {
            reportTamperEvent({
              product: runtimeMeta?.saChaosKey || productId,
              eventType: "debugger_detected",
              severity: "critical",
              binaryName: this._sidecarBinaryName || null,
              binarySha256: this._sidecarBinarySha256 || null,
              details: { exit_code: 22, source: "sidecar_guard" },
              dedupKey: `${runtimeMeta?.saChaosKey || productId}:exit22`,
            }).catch(() => {});
          }
          if (this.sidecarProcess === child) {
            this.sidecarProcess = null;
            this.sidecarPid = null;
            this._emitState();
          }
        });
      } catch (err) {
        this.activeProduct = null;
        this._pushLog("error", `Gagal menjalankan sidecar: ${err.message}`);
        this._emitState();
        return {
          ok: false,
          code: "SPAWN_FAILED",
          message: `Gagal menjalankan sidecar: ${err.message}`,
        };
      }

      // 4. Start WebSocket auto-reconnect + status polling + 15-min background license re-verification
      this._startWsLoop();
      this._startLicenseRecheckLoop();
      this._emitState();

      return {
        ok: true,
        productId,
        pid: this.sidecarPid,
        launchMode: launch.mode,
        filePath: launch.filePath,
        state: this.getState(),
      };
    };

    this._switchingProduct = productId;
    this._switchingPromise = run().finally(() => {
      this._switchingPromise = null;
      this._switchingProduct = null;
    });
    return this._switchingPromise;
  }

  _startWsLoop() {
    this.shouldMaintainWs = true;
    this._clearTimersOnly();
    this._connectWs();
  }

  _startLicenseRecheckLoop() {
    if (this.licenseRecheckTimer) {
      clearInterval(this.licenseRecheckTimer);
      this.licenseRecheckTimer = null;
    }
    this.licenseRecheckTimer = setInterval(() => this._recheckLicense(), LICENSE_RECHECK_INTERVAL_MS);
  }

  async _recheckLicense() {
    if (this._disposed || !this.activeProduct) return;
    const pid = this.activeProduct;
    try {
      const res = await pesLicenseService.verifyProduct(pid);
      if (res.ok && pesLicenseService.isProductVerified(pid)) {
        const freshTicket = pesLicenseService.getSignedTicket(pid);
        if (freshTicket && this.wsConnected) {
          this._rawSend({ action: "_refresh_ticket", ticket: freshTicket });
        }
        // Also refresh the online license lease so the sidecar keeps running,
        // and fail closed if the account was revoked/expired server-side.
        try {
          const meta = PES_PRODUCTS[pid];
          const rt = await fetchSidecarRuntime({
            productKey: meta?.saChaosKey || pid,
            hwid: pesLicenseService.getHwidInfo(false)?.hwid || "",
            accessToken: global.saChaosAuthSession?.accessToken || "",
            apiBaseUrl: global.saChaosAuthSession?.apiBaseUrl || "",
            leaseOnly: true,
            binarySha256: this._sidecarBinarySha256 || "",
            binaryName: this._sidecarBinaryName || "",
          });
          if (rt.ok && rt.lease && this.wsConnected) {
            this._rawSend({ action: "_refresh_lease", lease: rt.lease });
          } else if (!rt.ok && FATAL_LICENSE_CODES.has(String(rt.code || ""))) {
            this._pushLog(
              "error",
              `[LEASE REVOKED: ${rt.code}] ${rt.message || "Lisensi online tidak aktif."} Menghentikan sidecar...`
            );
            await this.stopSidecar({ disconnectWs: true, waitRestoreMs: 250 });
          }
        } catch {
          // transient network error — sidecar's own lease-grace window handles it
        }
        return;
      }
      // Only terminate sidecar on definitive server rejection (not transient network blip)
      const hardCodes = new Set([
        "NOT_REGISTERED",
        "REVOKED",
        "EXPIRED",
        "HWID_MISMATCH",
        "PRODUCT_NOT_ALLOWED",
        "SIGNATURE_INVALID",
        "NONCE_MISMATCH",
        "PRODUCT_MISMATCH",
      ]);
      if (hardCodes.has(String(res.code || ""))) {
        this._pushLog(
          "error",
          `[LICENSE RECHECK FAILED: ${res.code}] ${res.message || "Lisensi tidak aktif."} Menghentikan sidecar...`
        );
        await this.stopSidecar({ disconnectWs: true, waitRestoreMs: 250 });
      }
    } catch {
      // Ignore transient network errors; sidecar's own 45-min window protects against permanent offline bypass
    }
  }

  _stopWsLoop() {
    this.shouldMaintainWs = false;
    this._clearTimersOnly();
    if (this.licenseRecheckTimer) {
      clearInterval(this.licenseRecheckTimer);
      this.licenseRecheckTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.removeAllListeners();
        this.ws.close();
      } catch {}
      this.ws = null;
    }
    this.wsConnected = false;
  }

  _clearTimersOnly() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.statusPollTimer) {
      clearInterval(this.statusPollTimer);
      this.statusPollTimer = null;
    }
  }

  _scheduleReconnect() {
    if (!this.shouldMaintainWs || this._disposed) return;
    if (this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this._connectWs();
    }, WS_RECONNECT_DELAY_MS);
  }

  _connectWs() {
    if (!this.shouldMaintainWs || this._disposed) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    const targetWsUrl = this.getWsUrlForProduct(this.activeProduct);
    try {
      const ws = new WebSocket(targetWsUrl);
      this.ws = ws;

      ws.on("open", () => {
        if (this.ws !== ws) return;
        this.wsConnected = true;
        this._pushLog("info", `WebSocket connected to ${targetWsUrl}`);
        this._emitState();

        // Send saved game path if any
        if (this.activeProduct && this.config.gamePaths?.[this.activeProduct]) {
          this._rawSend({
            action: "set_game_path",
            path: this.config.gamePaths[this.activeProduct],
          });
        }

        // Immediate status request + 1s polling
        this._rawSend({ action: "status" });
        if (this.statusPollTimer) clearInterval(this.statusPollTimer);
        this.statusPollTimer = setInterval(() => {
          if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this._rawSend({ action: "status" });
          }
        }, STATUS_POLL_INTERVAL_MS);
      });

      ws.on("message", (raw) => {
        if (this.ws !== ws) return;
        this._handleWsMessage(raw);
      });

      ws.on("close", () => {
        if (this.ws !== ws) return;
        const wasConnected = this.wsConnected;
        this.wsConnected = false;
        this.ws = null;
        if (this.statusPollTimer) {
          clearInterval(this.statusPollTimer);
          this.statusPollTimer = null;
        }
        if (wasConnected) {
          this._pushLog("warn", `WebSocket disconnected from ${targetWsUrl}`);
          this._emitState();
        }
        this._scheduleReconnect();
      });

      ws.on("error", () => {
        // Error will be followed by close event; suppress noisy ECONNREFUSED during sidecar boot
      });
    } catch {
      this._scheduleReconnect();
    }
  }

  _rawSend(payload) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    try {
      const securedPayload =
        payload && typeof payload === "object" && this._wsAuthToken
          ? { ...payload, _auth: this._wsAuthToken }
          : payload;
      this.ws.send(JSON.stringify(securedPayload));
      return true;
    } catch {
      return false;
    }
  }

  _normalizeTimers(rawTimers) {
    if (Array.isArray(rawTimers)) return rawTimers;
    if (rawTimers && typeof rawTimers === "object") {
      return Object.entries(rawTimers).map(([group, val]) => {
        if (val && typeof val === "object") {
          return { group, ...val };
        }
        return { group, remaining: Number(val) || 0 };
      });
    }
    return [];
  }

  _handleWsMessage(raw) {
    let msg = null;
    try {
      msg = JSON.parse(raw.toString("utf8"));
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;

    const eventType = String(msg.event || msg.type || "").toLowerCase();

    // Broadcast: connected
    if (eventType === "connected") {
      this._pushLog("info", `Sidecar handshake: ${msg.game || msg.message || "connected"}`);
      if (msg.status && typeof msg.status === "object") {
        this._updateStatus(msg.status);
      }
      return;
    }

    // Broadcast: active_timers (sidecar) / timers_update (legacy name)
    if (eventType === "active_timers" || eventType === "timers_update") {
      this.activeTimers = this._normalizeTimers(msg.active_timers ?? msg.timers ?? []);
      if (this.lastStatus && typeof this.lastStatus === "object") {
        this.lastStatus = { ...this.lastStatus, active_timers: this.activeTimers };
      }
      this.emit("timers", this.activeTimers);
      this.emit("status", this.lastStatus);
      return;
    }

    // Broadcast: game_reload_status
    if (eventType === "game_reload_status") {
      this.reloadStatus = {
        ...msg,
        ts: Date.now(),
      };
      const reloadText = msg.error || msg.stage || msg.status || msg.state || msg.message || "update";
      this._pushLog(msg.ok === false ? "error" : "info", `Game reload status: ${reloadText}`);
      this.emit("reload", this.reloadStatus);
      return;
    }

    // Broadcast: effect_fired (Downhill sidecar)
    if (eventType === "effect_fired") {
      const label = msg.label || msg.action || "effect";
      const by = msg.sender ? ` dari ${msg.sender}` : "";
      this._pushLog("effect", `Efek dijalankan: ${label}${by}`, msg);
      this.emit("effect_fired", msg);
      return;
    }

    // Status response payload (detect by presence of `attached` or `action === "status"`)
    if (
      msg.action === "status" ||
      typeof msg.attached === "boolean" ||
      "in_match" in msg ||
      "frame_count" in msg
    ) {
      const statusObj = msg.data && typeof msg.data === "object" ? msg.data : msg;
      this._updateStatus(statusObj);
      return;
    }

    // Sidecar refuses commands while its ticket is stale (e.g. after PC sleep): send a fresh one now
    // instead of waiting for the next 15-minute recheck. The 1s status poll repeats this reply, so throttle it.
    if (msg.code === "UNAUTHORIZED") {
      const now = Date.now();
      if (now - this._lastUnauthorizedRecheckAt < UNAUTHORIZED_RECHECK_COOLDOWN_MS) return;
      this._lastUnauthorizedRecheckAt = now;
      this._pushLog("warn", "Sidecar menolak perintah (UNAUTHORIZED). Memperbarui tiket lisensi...");
      this._recheckLicense();
      return;
    }

    // Generic action reply (the sidecar reports failures in `error`)
    const failure = msg.message || msg.error;
    if (msg.ok === false && failure) {
      this._pushLog("warn", `Sidecar reply: ${msg.action ? `[${msg.action}] ` : ""}${failure}`);
    }
  }

  _updateStatus(statusObj) {
    this.lastStatus = {
      ...statusObj,
      _receivedAt: Date.now(),
    };
    if (statusObj.active_timers !== undefined) {
      this.activeTimers = this._normalizeTimers(statusObj.active_timers);
    }
    this.emit("status", this.lastStatus);
  }

  /**
   * Sends a PES Chaos effect over ws://127.0.0.1:8765.
   * Enforces:
   *  1. Active product is verified in pesLicenseService.verifiedProducts
   *  2. Action is allowed for activeProduct (blocks PES 13 Control Chaos on PES 6 / PES 21)
   */
  sendEffect(params = {}) {
    const action = String(params.action || "").trim().toLowerCase();
    if (!action) {
      return { ok: false, code: "INVALID_ACTION", message: "Parameter action wajib diisi." };
    }

    const productId = normalizePesProductId(params.productId || this.activeProduct);
    if (!productId) {
      return {
        ok: false,
        code: "NO_ACTIVE_PRODUCT",
        message: "Belum ada produk sidecar aktif. Pilih dan jalankan game terlebih dahulu.",
      };
    }

    // Enforce Main Process product entitlement
    if (!pesLicenseService.isProductVerified(productId)) {
      return {
        ok: false,
        code: "PRODUCT_NOT_ALLOWED",
        message: `Produk ${productId.toUpperCase()} belum berlisensi. Pengiriman efek ditolak.`,
      };
    }

    // Enforce per-game capability matrix (e.g. Control Chaos only on PES 13, Downhill effects only on Downhill)
    if (!isActionAllowedForProduct(productId, action)) {
      const productName = PES_PRODUCTS[productId]?.name || productId.toUpperCase();
      return {
        ok: false,
        code: "ACTION_NOT_SUPPORTED",
        message: `Efek "${action}" tidak tersedia untuk ${productName}.`,
      };
    }

    if (!this.wsConnected || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return {
        ok: false,
        code: "WS_DISCONNECTED",
        message: `WebSocket sidecar (${this.getWsUrlForProduct(this.activeProduct)}) belum terhubung.`,
      };
    }

    const side = ["auto", "home", "away"].includes(String(params.side || "auto").toLowerCase())
      ? String(params.side || "auto").toLowerCase()
      : "auto";
    const target = ["cursor", "ball_owner"].includes(String(params.target || "cursor").toLowerCase())
      ? String(params.target || "cursor").toLowerCase()
      : "cursor";
    const card = ["none", "yellow", "red"].includes(String(params.card || "none").toLowerCase())
      ? String(params.card || "none").toLowerCase()
      : "none";
    const durationNum = Number(params.duration ?? 0);
    let duration = Number.isFinite(durationNum) && durationNum >= 0 ? durationNum : 0;
    if (productId === "downhill" && duration > 60) {
      duration = 60;
    }
    const value =
      params.value !== undefined && params.value !== null && params.value !== ""
        ? Number(params.value)
        : null;

    const payload = {
      action,
      side,
      target,
      card,
      duration,
      value: Number.isFinite(value) ? value : null,
      sender: String(params.sender || ""),
      gift_name: String(params.gift_name || params.giftName || ""),
    };

    if (params.group) payload.group = String(params.group);
    if (params.path) payload.path = String(params.path);

    const sent = this._rawSend(payload);
    if (!sent) {
      return { ok: false, code: "SEND_FAILED", message: "Gagal mengirim payload ke WebSocket sidecar." };
    }

    this._pushLog(
      "effect",
      `Sent [${action}] (${productId.toUpperCase()})` +
        (duration > 0 ? ` ${duration}s` : "") +
        (payload.sender ? ` by ${payload.sender}` : ""),
      payload
    );

    return { ok: true, payload };
  }

  cancelTimer(group) {
    if (!group) {
      return { ok: false, code: "INVALID_GROUP", message: "Nama group timer wajib diisi." };
    }
    return this.sendEffect({ action: "cancel_timer", group: String(group) });
  }

  clearTimers() {
    return this.sendEffect({ action: "clear_timers" });
  }

  setGamePath(productIdRaw, exePath) {
    const productId = normalizePesProductId(productIdRaw || this.activeProduct);
    if (!productId) {
      return { ok: false, code: "INVALID_PRODUCT", message: "Produk sidecar tidak valid." };
    }
    const clean = String(exePath || "").trim();
    this.config.gamePaths = {
      ...this.config.gamePaths,
      [productId]: clean,
    };
    saveEngineConfig(this.config);

    if (this.activeProduct === productId && this.wsConnected && pesLicenseService.isProductVerified(productId)) {
      this._rawSend({ action: "set_game_path", path: clean });
    }
    this._emitState();
    return { ok: true, productId, path: clean, state: this.getState() };
  }

  reloadGame(customPath = "") {
    const p =
      String(customPath || "").trim() ||
      (this.activeProduct ? this.config.gamePaths?.[this.activeProduct] || "" : "");
    return this.sendEffect({
      action: "reload_game",
      ...(p ? { path: p } : {}),
    });
  }

  reloadMod() {
    return this.sendEffect({ action: "reload_mod" });
  }

  resolveGameExePath(productIdRaw) {
    const productId = normalizePesProductId(productIdRaw || this.activeProduct);
    const meta = PES_PRODUCTS[productId];
    if (!productId || !meta) return "";

    const direct = String(this.config.gamePaths?.[productId] || "").trim();
    if (direct && fs.existsSync(direct)) {
      return direct;
    }

    // Fallback to saved ProductPaths / GTA_PATH in GeneralConfig
    const folderCandidates = [
      GeneralConfig?.General?.ProductPaths?.[meta.saChaosKey],
      GeneralConfig?.General?.GTA_PATH,
    ].filter(Boolean);

    for (const dir of folderCandidates) {
      const candidate = path.join(String(dir), meta.processName);
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
    return "";
  }

  async launchGame(productIdRaw) {
    const productId = normalizePesProductId(productIdRaw || this.activeProduct);
    const meta = PES_PRODUCTS[productId];
    if (!productId || !meta) {
      return { ok: false, code: "INVALID_PRODUCT", message: `Produk sidecar tidak valid: ${productIdRaw}` };
    }

    if (!pesLicenseService.isProductVerified(productId)) {
      return {
        ok: false,
        code: "PRODUCT_NOT_ALLOWED",
        message: `Produk ${meta.name} belum berlisensi.`,
      };
    }

    // Ensure sidecar is running in background ONLY if not already running/starting for this product
    const alreadyActive =
      this.activeProduct === productId &&
      Boolean((this.sidecarProcess && !this.sidecarProcess.killed) || this.wsConnected || this._switchingPromise);
    if (!alreadyActive) {
      this.startProduct(productId).catch((err) => {
        this._pushLog("warn", `Auto-start sidecar before game launch warning: ${err?.message || err}`);
      });
    }

    const exePath = this.resolveGameExePath(productId);
    if (!exePath) {
      return {
        ok: false,
        code: "GAME_PATH_NOT_SET",
        message: `Path ${meta.processName} belum diatur. Silakan pilih file ${meta.processName} terlebih dahulu.`,
      };
    }

    try {
      this._pushLog("info", `Launching game ${meta.name}: ${exePath}`);
      const child = spawn(exePath, [], {
        cwd: path.dirname(exePath),
        detached: true,
        stdio: "ignore",
      });
      child.unref();
      return { ok: true, productId, exePath, pid: child.pid || null };
    } catch (err) {
      const msg = `Gagal membuka ${meta.processName}: ${err?.message || err}`;
      this._pushLog("error", msg);
      return { ok: false, code: "LAUNCH_GAME_FAILED", message: msg };
    }
  }

  async dispose() {
    this._disposed = true;
    await this.stopSidecar({ disconnectWs: true, waitRestoreMs: 0 });
    // Backstop: guarantee no sidecar process (incl. PyInstaller child procs or any
    // untracked orphan) survives app shutdown.
    await this._killOrphanedSidecars();
  }
}

export const pesEngineService = new PesEngineService();
export default pesEngineService;
