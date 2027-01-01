import crypto from "crypto";
import fs from "fs";
import path from "path";
import { execFile } from "child_process";
import { app } from "electron";
import { pesLicenseService, resolveApiBaseUrl } from "../pes/pesLicenseService.js";

const DEFAULT_TAMPER_HMAC_SECRET = "SA_CHAOS_TAMPER_REPORTER_SECRET_v1_9f4e2a8c1b6d3e7f";
const REPORT_COOLDOWN_MS = 10 * 60 * 1000;
const SCAN_INTERVAL_MS = 45 * 1000;

const RE_TOOLS = new Set([
  "x64dbg.exe",
  "x32dbg.exe",
  "ida.exe",
  "ida64.exe",
  "idaq.exe",
  "idaq64.exe",
  "ollydbg.exe",
  "dnspy.exe",
  "ilspy.exe",
  "cheatengine-x86_64.exe",
  "cheatengine-i386.exe",
  "httpdebuggerui.exe",
  "fiddler.exe",
  "processhacker.exe",
]);

const SNIFFER_TOOLS = new Set(["wireshark.exe", "tshark.exe", "dumpcap.exe"]);

const recentReports = new Map();
let cachedAsarHash = null;
let cachedAsarName = null;
let monitorTimer = null;

function hashFileSha256(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return "";
    const hash = crypto.createHash("sha256");
    const fd = fs.openSync(filePath, "r");
    try {
      const buf = Buffer.allocUnsafe(64 * 1024);
      let bytes = 0;
      while ((bytes = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
        hash.update(bytes === buf.length ? buf : buf.subarray(0, bytes));
      }
    } finally {
      fs.closeSync(fd);
    }
    return hash.digest("hex");
  } catch {
    return "";
  }
}

function resolveElectronBinaryInfo() {
  if (cachedAsarHash !== null) {
    return { binaryName: cachedAsarName, binarySha256: cachedAsarHash };
  }
  try {
    const asarPath = path.join(process.resourcesPath || "", "app.asar");
    if (fs.existsSync(asarPath)) {
      cachedAsarName = "app.asar";
      cachedAsarHash = hashFileSha256(asarPath);
      return { binaryName: cachedAsarName, binarySha256: cachedAsarHash };
    }
    const exePath = process.execPath || "";
    cachedAsarName = exePath ? path.basename(exePath) : "SA-CHAOS.exe";
    cachedAsarHash = exePath ? hashFileSha256(exePath) : "";
    return { binaryName: cachedAsarName, binarySha256: cachedAsarHash };
  } catch {
    cachedAsarName = "SA-CHAOS.exe";
    cachedAsarHash = "";
    return { binaryName: cachedAsarName, binarySha256: cachedAsarHash };
  }
}

function resolveHwidSafe() {
  try {
    return pesLicenseService.getHwidInfo(false)?.hwid || "";
  } catch {
    return "";
  }
}

/**
 * Sends an authenticated (JWT and/or HMAC-SHA256) tamper / anti-decompile report
 * to POST /api/security/tamper-report. Deduplicated per session cooldown.
 */
export async function reportTamperEvent({
  product = "sa-chaos-electron",
  eventType = "other",
  severity = undefined,
  binaryName = null,
  binarySha256 = null,
  details = null,
  dedupKey = "",
} = {}) {
  const key = `${product}|${eventType}|${dedupKey || ""}`;
  const now = Date.now();
  const last = recentReports.get(key) || 0;
  if (now - last < REPORT_COOLDOWN_MS) {
    return { ok: false, skipped: true };
  }
  recentReports.set(key, now);

  const apiBase = resolveApiBaseUrl(global.saChaosAuthSession?.apiBaseUrl || "");
  const accessToken = String(global.saChaosAuthSession?.accessToken || "").trim();
  const secret = String(process.env.SA_CHAOS_TAMPER_SECRET || DEFAULT_TAMPER_HMAC_SECRET).trim();
  const hwid = resolveHwidSafe();
  const fallbackBin = !binaryName && !binarySha256 ? resolveElectronBinaryInfo() : null;

  const payload = {
    product: String(product || "sa-chaos-electron").trim().toLowerCase(),
    event_type: String(eventType || "other").trim().toLowerCase(),
    ...(severity ? { severity } : {}),
    ...(hwid ? { hwid } : {}),
    ...(binaryName || fallbackBin?.binaryName ? { binary_name: binaryName || fallbackBin.binaryName } : {}),
    ...(binarySha256 || fallbackBin?.binarySha256 ? { binary_sha256: binarySha256 || fallbackBin.binarySha256 } : {}),
    ...(details != null ? { details } : {}),
  };

  const rawBody = JSON.stringify(payload);
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = crypto.createHmac("sha256", secret).update(`${ts}.${rawBody}`).digest("hex");

  const headers = {
    "Content-Type": "application/json",
    "X-SA-Chaos-Tamper-Ts": ts,
    "X-SA-Chaos-Tamper-Sig": sig,
    "User-Agent": `SA-CHAOS-Electron/${app?.getVersion?.() || "0.0.0"}`,
  };
  if (accessToken) {
    headers.Authorization = `Bearer ${accessToken}`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(`${apiBase}/api/security/tamper-report`, {
      method: "POST",
      headers,
      body: rawBody,
      signal: controller.signal,
    });
    return { ok: res.ok, status: res.status };
  } catch {
    return { ok: false, status: 0 };
  } finally {
    clearTimeout(timer);
  }
}

function scanRunningProcessesWindows() {
  if (process.platform !== "win32") return;
  execFile(
    "tasklist",
    ["/FO", "CSV", "/NH"],
    { timeout: 4000, windowsHide: true, maxBuffer: 2 * 1024 * 1024 },
    (err, stdout) => {
      if (err || !stdout) return;
      const lines = String(stdout).split(/\r?\n/);
      for (const line of lines) {
        const m = line.match(/^"([^"]+)"/);
        if (!m) continue;
        const proc = m[1].trim().toLowerCase();
        if (RE_TOOLS.has(proc)) {
          reportTamperEvent({
            product: "sa-chaos-electron",
            eventType: "re_tool_detected",
            severity: "high",
            details: { tool: proc, app_version: app?.getVersion?.() || "" },
            dedupKey: proc,
          }).catch(() => {});
        } else if (SNIFFER_TOOLS.has(proc)) {
          reportTamperEvent({
            product: "sa-chaos-electron",
            eventType: "sniffer_detected",
            severity: "medium",
            details: { tool: proc, app_version: app?.getVersion?.() || "" },
            dedupKey: proc,
          }).catch(() => {});
        }
      }
    }
  );
}

/**
 * Starts lightweight anti-decompile / anti-tamper monitoring for packaged
 * SA-CHAOS Electron builds (detection/reporting only; never blocks startup).
 */
export function initElectronTamperMonitor(mainWindow) {
  const isPackaged = Boolean(app?.isPackaged);
  if (!isPackaged) return;

  // 1. Inspect / remote-debugging CLI flags
  const allArgs = [...(process.execArgv || []), ...(process.argv || [])].map((a) => String(a || "").toLowerCase());
  const badFlags = allArgs.filter(
    (a) =>
      a.startsWith("--inspect") ||
      a.startsWith("--remote-debugging-port") ||
      a.startsWith("--remote-debugging-pipe")
  );
  if (badFlags.length > 0) {
    reportTamperEvent({
      product: "sa-chaos-electron",
      eventType: "inspect_flag",
      severity: "high",
      details: { flags: badFlags, app_version: app?.getVersion?.() || "" },
      dedupKey: badFlags.join(","),
    }).catch(() => {});
  }

  // 2. Check if app.asar was replaced by an unpacked `resources/app` directory
  try {
    const asarPath = path.join(process.resourcesPath || "", "app.asar");
    const unpackedAppDir = path.join(process.resourcesPath || "", "app");
    if (!fs.existsSync(asarPath) && fs.existsSync(unpackedAppDir)) {
      reportTamperEvent({
        product: "sa-chaos-electron",
        eventType: "asar_tampered",
        severity: "critical",
        binaryName: "resources/app",
        details: { reason: "app.asar missing while resources/app exists", app_version: app?.getVersion?.() || "" },
        dedupKey: "asar_missing",
      }).catch(() => {});
    }
  } catch {
    // ignore fs probe error
  }

  // 3. Report if DevTools is opened in packaged production build
  if (mainWindow && mainWindow.webContents) {
    mainWindow.webContents.on("devtools-opened", () => {
      reportTamperEvent({
        product: "sa-chaos-electron",
        eventType: "devtools_detected",
        severity: "low",
        details: { window: "main", app_version: app?.getVersion?.() || "" },
        dedupKey: "main_devtools",
      }).catch(() => {});
    });
  }

  // 4. Periodic background RE-tool / sniffer scan (Windows)
  if (!monitorTimer) {
    setTimeout(() => scanRunningProcessesWindows(), 8000);
    monitorTimer = setInterval(() => scanRunningProcessesWindows(), SCAN_INTERVAL_MS);
    if (monitorTimer.unref) monitorTimer.unref();
  }
}

export function stopElectronTamperMonitor() {
  if (monitorTimer) {
    clearInterval(monitorTimer);
    monitorTimer = null;
  }
}
