import { existsSync, statSync, createWriteStream, renameSync, unlinkSync } from "fs";
import path from "path";
import { spawn } from "child_process";
import axios from "axios";

export const SERIAL_KEY_DOWNLOAD_URL = "https://sl.sa-chaos.my.id/SK";
export const SERIAL_KEY_EXE_NAME = "SerialKeyGenerator.exe";

const GTA_EXE_CANDIDATES = [
  "gta_sa.exe",
  "SanAndreas.exe",
  "ViceCity.exe",
  "gta-vc.exe",
  "gta_vc.exe",
];

const GTA_PRODUCT_MAP = {
  CLASSIC: "SA-CHAOS-CLASSIC",
  "SA-CLASSIC": "SA-CHAOS-CLASSIC",
  "SA-CHAOS-CLASSIC": "SA-CHAOS-CLASSIC",
  DE: "SA-CHAOS-DE",
  "SA-DE": "SA-CHAOS-DE",
  "SA-CHAOS-DE": "SA-CHAOS-DE",
  VICECITY: "SA-CHAOS-VICECITY",
  VC: "SA-CHAOS-VICECITY",
  "VC-DE": "SA-CHAOS-VICECITY",
  "SA-CHAOS-VICECITY": "SA-CHAOS-VICECITY",
};

export function toCanonicalGtaProductKey(productCode) {
  const key = String(productCode || "").trim().toUpperCase();
  return GTA_PRODUCT_MAP[key] || null;
}

export function isGtaProductCode(productCode) {
  return Boolean(toCanonicalGtaProductKey(productCode));
}

/**
 * Ensures SerialKeyGenerator.exe is always placed in the exact same folder
 * as the GTA game executable (Classic, DE, or VC).
 */
export function resolveGtaAppDir(gtaPath) {
  const raw = String(gtaPath || "").trim().replace(/^"+|"+$/g, "");
  if (!raw || raw === "empty") return "";

  try {
    if (existsSync(raw)) {
      const st = statSync(raw);
      if (st.isFile()) {
        return path.dirname(raw);
      }
      if (st.isDirectory()) {
        for (const exeName of GTA_EXE_CANDIDATES) {
          if (existsSync(path.join(raw, exeName))) {
            return raw;
          }
        }
        const trilogyBin = path.join(raw, "Gameface", "Binaries", "Win64");
        if (existsSync(trilogyBin)) {
          for (const exeName of GTA_EXE_CANDIDATES) {
            if (existsSync(path.join(trilogyBin, exeName))) {
              return trilogyBin;
            }
          }
        }
        return raw;
      }
    }
  } catch {
    // ignore fs errors
  }

  return "";
}

/**
 * Parses stdout/stderr from SerialKeyGenerator.exe:
 *   === SERIAL GENERATOR ===
 *   Token: <hex>|<numeric_id>
 */
export function parseSerialGeneratorOutput(rawText) {
  const text = String(rawText || "");
  if (!text) return "";

  const strictMatch = text.match(/Token\s*:\s*([A-Fa-f0-9]{16,}\|[0-9]+)/i);
  if (strictMatch && strictMatch[1]) {
    return strictMatch[1].trim();
  }

  const fallbackMatch = text.match(/Token\s*:\s*([^\r\n\s]+)/i);
  if (fallbackMatch && fallbackMatch[1]) {
    return fallbackMatch[1].trim();
  }

  return "";
}

export async function downloadSerialGenerator(destExePath, { url = SERIAL_KEY_DOWNLOAD_URL, timeoutMs = 45000 } = {}) {
  const tmpPath = `${destExePath}.download.tmp`;
  try {
    if (existsSync(tmpPath)) {
      try { unlinkSync(tmpPath); } catch {}
    }

    const response = await axios({
      method: "GET",
      url,
      responseType: "stream",
      maxRedirects: 5,
      timeout: timeoutMs,
      headers: {
        "User-Agent": "SA-CHAOS-Desktop/1.1",
      },
    });

    await new Promise((resolve, reject) => {
      const writer = createWriteStream(tmpPath);
      response.data.pipe(writer);
      let settled = false;
      const done = (err) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve();
      };
      writer.on("finish", () => done());
      writer.on("error", (err) => done(err));
      response.data.on("error", (err) => done(err));
    });

    const st = statSync(tmpPath);
    if (!st || st.size < 10240) {
      throw new Error("Downloaded SerialKeyGenerator.exe appears invalid or incomplete.");
    }

    if (existsSync(destExePath)) {
      try { unlinkSync(destExePath); } catch {}
    }
    renameSync(tmpPath, destExePath);
    return destExePath;
  } catch (err) {
    if (existsSync(tmpPath)) {
      try { unlinkSync(tmpPath); } catch {}
    }
    throw err;
  }
}

export function runSerialGenerator(exePath, exeDir, { timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let tokenFoundTimer = null;
    let killTimer = null;

    const child = spawn(exePath, [], {
      cwd: exeDir,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const cleanupTimers = () => {
      if (tokenFoundTimer) { clearTimeout(tokenFoundTimer); tokenFoundTimer = null; }
      if (killTimer) { clearTimeout(killTimer); killTimer = null; }
      clearTimeout(hardTimeout);
    };

    const finish = (err, hwid) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      if (err) return reject(err);
      return resolve({
        ok: true,
        hwid,
        exePath,
        exeDir,
        rawOutput: `${stdout}\n${stderr}`.trim(),
      });
    };

    const maybeFinishFromOutput = () => {
      const parsed = parseSerialGeneratorOutput(`${stdout}\n${stderr}`);
      if (parsed && !tokenFoundTimer) {
        // Give the tool a brief moment to exit naturally; if it pauses for a key press, send Enter & terminate.
        tokenFoundTimer = setTimeout(() => {
          try { child.stdin?.write("\r\n"); } catch {}
          try { child.stdin?.end(); } catch {}
          killTimer = setTimeout(() => {
            try { child.kill(); } catch {}
            finish(null, parsed);
          }, 500);
        }, 200);
      }
    };

    const hardTimeout = setTimeout(() => {
      const parsed = parseSerialGeneratorOutput(`${stdout}\n${stderr}`);
      try { child.kill(); } catch {}
      if (parsed) {
        finish(null, parsed);
      } else {
        finish(new Error(`SerialKeyGenerator.exe timed out after ${timeoutMs}ms without producing a Token.`));
      }
    }, timeoutMs);

    child.stdout?.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
      maybeFinishFromOutput();
    });

    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
      maybeFinishFromOutput();
    });

    child.on("error", (err) => {
      finish(err);
    });

    child.on("close", (code) => {
      const parsed = parseSerialGeneratorOutput(`${stdout}\n${stderr}`);
      if (parsed) {
        finish(null, parsed);
      } else {
        finish(new Error(`SerialKeyGenerator.exe exited (code ${code}) without Token output.`));
      }
    });
  });
}

export async function ensureAndRunGtaSerialGenerator(
  gtaPath,
  { forceDownload = false, timeoutMs = 20000, url = SERIAL_KEY_DOWNLOAD_URL } = {}
) {
  const exeDir = resolveGtaAppDir(gtaPath);
  if (!exeDir) {
    throw new Error("GTA application directory is not set or does not exist.");
  }

  const exePath = path.join(exeDir, SERIAL_KEY_EXE_NAME);
  let downloaded = false;

  if (forceDownload || !existsSync(exePath)) {
    await downloadSerialGenerator(exePath, { url });
    downloaded = true;
  }

  const result = await runSerialGenerator(exePath, exeDir, { timeoutMs });
  return { ...result, downloaded };
}
