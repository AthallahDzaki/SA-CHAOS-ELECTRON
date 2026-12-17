import fs from "fs";
import path from "path";
import { SIGNING_SERVERS, DEFAULT_SIGNING_SERVER } from "./tiktok-constants.js";
import { APP_DATA_ROOT, OFFICIAL_USER_AGENT } from "./shared.js";

const ALLOWED_SIGNER_SUFFIXES = Object.freeze(["sa-chaos.id", "sa-chaos.my.id"]);
const VALID_STATUSES = new Set(["active", "planning", "maintenance"]);
const DEFAULT_API_BASE_URL = "https://api.sa-chaos.id";
const DEFAULT_TTL_MS = 5 * 60 * 1000; // 5 minutes
const CACHE_FILENAME = "signing-servers-cache.json";

export function isAllowedSignerUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || "").trim());
    if (parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    return ALLOWED_SIGNER_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
  } catch {
    return false;
  }
}

function normalizeUrl(rawUrl) {
  const parsed = new URL(String(rawUrl || "").trim());
  const base = `${parsed.origin}${parsed.pathname === "/" ? "" : parsed.pathname}`;
  return base.replace(/\/+$/, "");
}

function buildFallbackState() {
  const map = {};
  for (const srv of Object.values(SIGNING_SERVERS)) {
    map[srv.id] = { ...srv };
  }
  return {
    map,
    defaultId: DEFAULT_SIGNING_SERVER,
    fetchedAtMs: 0,
    source: "fallback",
  };
}

let state = buildFallbackState();
let inFlightPromise = null;

function getCacheFilePath() {
  if (!APP_DATA_ROOT) return null;
  return path.join(APP_DATA_ROOT, CACHE_FILENAME);
}

function sanitizeServerList(rawServers, requestedDefaultId) {
  const list = Array.isArray(rawServers) ? rawServers : [];
  const map = {};

  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const id = String(item.id || "").trim().toLowerCase();
    const name = String(item.name || "").trim();
    const rawUrl = String(item.url || "").trim();
    const status = String(item.status || "planning").trim().toLowerCase();

    if (!/^[a-z0-9_-]{2,48}$/.test(id) || map[id]) continue;
    if (!name || name.length > 80) continue;
    if (!isAllowedSignerUrl(rawUrl)) continue;
    if (!VALID_STATUSES.has(status)) continue;

    map[id] = {
      id,
      name,
      url: normalizeUrl(rawUrl),
      status,
    };
  }

  const values = Object.values(map);
  if (values.length === 0) return null;

  const cleanDefault = String(requestedDefaultId || "").trim().toLowerCase();
  const matched = cleanDefault && map[cleanDefault] && map[cleanDefault].status === "active" ? map[cleanDefault] : null;
  const firstActive = values.find((s) => s.status === "active") || values[0];

  return {
    map,
    defaultId: (matched || firstActive).id,
  };
}

function loadDiskCacheIfPresent() {
  const cachePath = getCacheFilePath();
  if (!cachePath) return;
  try {
    if (!fs.existsSync(cachePath)) return;
    const raw = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    const sanitized = sanitizeServerList(raw?.servers, raw?.default_server);
    if (sanitized) {
      state = {
        ...sanitized,
        fetchedAtMs: 0, // still refresh remotely on startup
        source: "disk-cache",
      };
    }
  } catch {
    // ignore corrupt disk cache
  }
}

function persistDiskCache(servers, defaultServerId) {
  const cachePath = getCacheFilePath();
  if (!cachePath) return;
  try {
    const dir = path.dirname(cachePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      cachePath,
      JSON.stringify({ default_server: defaultServerId, servers, saved_at: new Date().toISOString() }, null, 2) + "\n",
      "utf8"
    );
  } catch {
    // non-fatal
  }
}

// Hydrate from disk cache on module load (non-fatal)
loadDiskCacheIfPresent();

export function getSigningServersMap() {
  return state.map;
}

export function getSigningServersList() {
  return Object.values(state.map).map((s) => ({
    id: s.id,
    name: s.name,
    url: s.url,
    status: s.status,
  }));
}

export function getDefaultSigningServerId() {
  return state.defaultId || DEFAULT_SIGNING_SERVER;
}

export function resolveSigningServer(serverId) {
  const clean = String(serverId || "").trim().toLowerCase();
  if (clean && state.map[clean] && state.map[clean].status === "active") {
    return state.map[clean];
  }
  const def = state.map[state.defaultId];
  if (def && def.status === "active") return def;
  const firstActive = Object.values(state.map).find((s) => s.status === "active");
  return firstActive || def || Object.values(state.map)[0] || SIGNING_SERVERS.los_santos;
}

export function setSigningServers(servers, defaultServerId = "", { persist = false, source = "manual" } = {}) {
  const sanitized = sanitizeServerList(servers, defaultServerId);
  if (!sanitized) return false;
  state = {
    ...sanitized,
    fetchedAtMs: Date.now(),
    source,
  };
  if (persist) {
    persistDiskCache(getSigningServersList(), state.defaultId);
  }
  return true;
}

export function resetSigningServersRegistry() {
  state = buildFallbackState();
  inFlightPromise = null;
}

/**
 * Fetches the latest signing server list from api.sa-chaos.id/api/live/signing-servers.
 * Safe to call repeatedly: deduplicates in-flight calls and respects a 5-minute TTL.
 * Never throws; always falls back cleanly to cached/default servers.
 */
export async function refreshSigningServers({
  apiBaseUrl = "",
  force = false,
  ttlMs = DEFAULT_TTL_MS,
  timeoutMs = 3000,
  fetchFn = globalThis.fetch,
  persist = true,
} = {}) {
  const now = Date.now();
  if (!force && state.fetchedAtMs > 0 && now - state.fetchedAtMs < ttlMs) {
    return {
      ok: true,
      cached: true,
      source: state.source,
      defaultServerId: state.defaultId,
      servers: getSigningServersList(),
    };
  }

  if (inFlightPromise && !force) {
    return inFlightPromise;
  }

  const base = String(apiBaseUrl || process.env.SA_CHAOS_API_URL || DEFAULT_API_BASE_URL)
    .trim()
    .replace(/\/+$/, "");
  const endpoint = `${base}/api/live/signing-servers`;

  const run = (async () => {
    if (typeof fetchFn !== "function") {
      return {
        ok: false,
        cached: true,
        source: state.source,
        defaultServerId: state.defaultId,
        servers: getSigningServersList(),
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchFn(endpoint, {
        method: "GET",
        headers: {
          Accept: "application/json",
          "User-Agent": OFFICIAL_USER_AGENT,
        },
        signal: controller.signal,
      });

      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }

      const json = await res.json();
      const payload = json?.data || json;
      const updated = setSigningServers(payload?.servers, payload?.default_server || payload?.defaultServer, {
        persist,
        source: "remote",
      });

      if (!updated) {
        throw new Error("Remote signing servers payload contained no valid entries.");
      }

      return {
        ok: true,
        cached: false,
        source: state.source,
        defaultServerId: state.defaultId,
        servers: getSigningServersList(),
      };
    } catch (err) {
      // Back off slightly on failure so frequent polls don't spam offline API
      state.fetchedAtMs = Date.now() - Math.max(0, ttlMs - 30000);
      return {
        ok: false,
        cached: true,
        error: err?.message || String(err),
        source: state.source,
        defaultServerId: state.defaultId,
        servers: getSigningServersList(),
      };
    } finally {
      clearTimeout(timer);
    }
  })();

  if (!force) {
    inFlightPromise = run.finally(() => {
      inFlightPromise = null;
    });
    return inFlightPromise;
  }
  return run;
}
