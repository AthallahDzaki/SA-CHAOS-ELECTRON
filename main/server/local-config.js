import express from "express";
import cors from "cors";
import path from "path";
import crypto from "crypto";
import axios from "axios";
import fileUpload from "express-fileupload";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, unlinkSync, copyFileSync } from "fs";
import { fileURLToPath } from "url";
import { readJson, writeJson, APP_DATA_ROOT, OFFICIAL_USER_AGENT, GeneralConfig } from "./shared.js";
import { fetchIndofinityStatus, extractIndofinityToken, verifyTokenOwner, normalizeUsername, launchIndofinityApp } from "./indofinity.js";
import { captureTikTokCookies } from "./tiktok-cookie.js";
import { globalTikTokAuthManager } from "./tiktok-auth-session.js";
import { globalTikTokProviderManager } from "./tiktok-provider-manager.js";
import {
  TIKTOK_PROVIDERS,
  DEFAULT_PROVIDER,
  FALLBACK_PROVIDER,
  DEFAULT_SIGNING_SERVER,
  SIGNING_SERVERS,
  AUTO_FALLBACK_ENABLED_DEFAULT,
} from "./tiktok-constants.js";
import {
  getSigningServersMap,
  getSigningServersList,
  resolveSigningServer,
  refreshSigningServers,
} from "./signing-servers-registry.js";
import { getLatestHeartbeatData, runHeartbeatCheck } from "./heartbeat.js";
import { exclusiveManager } from "./exclusive.js";
import { extractSaweriaStreamKey } from "./saweria-mediashare-client.js";
import { extractSociaBuzzChannelId } from "./sociabuzz-mediashare-client.js";
import { extractTrakteerOverlayToken } from "./trakteer-mediashare-client.js";
import { extractTakoOverlayKey } from "./tako-overlay-client.js";
import { sendSigned } from "./security.js";
import {
  requestAndVerifyConnectTicket,
  normalizeTikTokTarget,
  verifyConnectTicket,
  evaluateLegacyV1LiveAccess,
} from "./connect-ticket-verifier.js";
import {
  globalTikTokObsStreamService,
  verifyObsAddonTicket,
} from "./tiktok-obs-stream.js";
import {
  isGtaProductCode,
  toCanonicalGtaProductKey,
  resolveGtaAppDir,
  ensureAndRunGtaSerialGenerator,
} from "./gta-serial-key.js";
import { loadAndConvertPesLegacyFolder } from "../pes/pesMigrator.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// __dirname is main/server, so __dirname/../../renderer points to the renderer folder in app.asar
const RENDERER_PATH = path.join(__dirname, "..", "..", "renderer");
import { SelectGTASA } from "./utils.js";
import { checkAndSyncAutoUpdaterExe, syncModViaAutoUpdaterOrFallback, checkAndSyncDesktopApp, runFallbackUpdater } from "./updater.js";
import {
  getGlobalP2PStatus,
  updateGlobalP2PConfig,
  getGlobalP2POrchestrator,
  DEFAULT_P2P_GENERAL_SETTINGS
} from "./p2p/index.js";
let dialog = null;
try {
  const electron = await import("electron");
  dialog = electron.dialog || electron.default?.dialog;
} catch {}
import { exec } from "child_process";
import { logHistory } from "./logger.js";
import { TikTokGatewayStatus } from "./tiktok.js";
import { randomNess } from "./random.js";
import { FeatureHub } from "./features/index.js";
import {
  PES_PRODUCTS,
  normalizePesProductId,
  isPesProduct,
  getSidecarRunningPort,
  buildSaChaosEffectListForPes,
  getRegistrySnapshot,
  hydratePesProductsFromCatalog,
} from "../pes/sidecarRegistry.js";
import { pesLicenseService } from "../pes/pesLicenseService.js";
import { pesEngineService } from "../pes/pesEngineService.js";
import {
  ANGKRINGAN_KEY,
  buildAngkringanEffectList,
  withDefaultAngkringanGifts,
} from "../games/angkringan.js";

const UNKNOWN_PRODUCT_KEY = "UNKNOWN";
const dynamicKeyStore = { UNKNOWN: UNKNOWN_PRODUCT_KEY };
export const PRODUCT_KEYS = new Proxy(dynamicKeyStore, {
  get(target, prop) {
    if (typeof prop !== "string") return target[prop];
    if (prop in target) return target[prop];
    if (prop === "__esModule" || prop === "then" || prop === "toJSON") return undefined;
    const upper = prop.toUpperCase().replace(/_/g, "-");
    if (upper === UNKNOWN_PRODUCT_KEY) return UNKNOWN_PRODUCT_KEY;
    return upper.startsWith("SA-CHAOS-") ? upper : `SA-CHAOS-${upper}`;
  },
});

// Read-through catalog cache synced exclusively from the Server API (/api/products)
const dynamicProductMap = new Map();
const dynamicAliasMap = new Map();
let dynamicCatalogMeta = {
  fetched_at: null,
  etag: null,
  source: "uninitialized",
};

function parseValidPort(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1024 || n > 65535) return null;
  return n;
}

export function isMobileProduct(productKey, metadata = null) {
  const normalized = normalizeProductKey(productKey);
  const item = dynamicProductMap.get(normalized) || metadata || null;
  const exe = String(item?.exe_name || item?.exe || "").toLowerCase();
  const cat = String(item?.category || "").toLowerCase();
  const transport = String(item?.metadata?.transport || "").toLowerCase();
  return (
    transport === "tcp_mobile" ||
    exe.endsWith(".apk") ||
    cat === "android" ||
    cat === "mobile" ||
    normalized.includes("ANDROID") ||
    normalized.includes("MOBILE")
  );
}

export function resolveProductRunningPort(productKey, metadata = null, fallbackPort = null) {
  const normalized = normalizeProductKey(productKey);
  const catalogItem = dynamicProductMap.get(normalized) || null;
  const metaObj = metadata?.metadata || metadata || {};
  const catalogMeta = catalogItem?.metadata || {};

  const explicit =
    parseValidPort(metadata?.running_port) ??
    parseValidPort(metadata?.runningPort) ??
    parseValidPort(metaObj?.runningPort) ??
    parseValidPort(metaObj?.running_port) ??
    parseValidPort(metaObj?.defaultWsPort) ??
    parseValidPort(catalogItem?.running_port) ??
    parseValidPort(catalogItem?.runningPort) ??
    parseValidPort(catalogMeta?.runningPort) ??
    parseValidPort(catalogMeta?.running_port) ??
    parseValidPort(catalogMeta?.defaultWsPort);

  if (explicit) return explicit;

  if (isPesProduct(normalized)) {
    return getSidecarRunningPort(normalized, 8765);
  }
  if (isMobileProduct(normalized, catalogItem || metadata)) {
    return 55993;
  }

  if (normalized === "SA-CHAOS-CLASSIC" || normalized === "SA-CHAOS-SONIC") return 42069;
  if (normalized === "SA-CHAOS-MOUNTAIN") return 34429;
  if (normalized === "SA-CHAOS-DE" || normalized === "SA-CHAOS-VICECITY") return 55992;

  return parseValidPort(fallbackPort) || 55992;
}

function normalizeCatalogItem(raw) {
  if (!raw || typeof raw !== "object") return null;
  const key = String(raw.product_key || raw.key || "").trim().toUpperCase();
  if (!key || key === UNKNOWN_PRODUCT_KEY) return null;
  const metadata = raw.metadata || raw.metadata_json || {};
  const runningPort =
    parseValidPort(raw.running_port) ??
    parseValidPort(raw.runningPort) ??
    parseValidPort(metadata.runningPort) ??
    parseValidPort(metadata.running_port) ??
    parseValidPort(metadata.defaultWsPort);
  return {
    id: raw.id ?? null,
    key,
    product_key: key,
    name: raw.title || raw.name || key,
    title: raw.title || raw.name || key,
    shortName: raw.short_name || raw.shortName || key.replace(/^SA-CHAOS-/, ""),
    short_name: raw.short_name || raw.shortName || key.replace(/^SA-CHAOS-/, ""),
    category: raw.category || "general",
    exe: raw.exe_name || raw.exeName || raw.exe || "",
    exe_name: raw.exe_name || raw.exeName || raw.exe || "",
    badgeColor: raw.badge_color || raw.badgeColor || "#7C5CFF",
    badge_color: raw.badge_color || raw.badgeColor || "#7C5CFF",
    icon: raw.icon || "fas fa-gamepad",
    description: raw.description || "",
    effect_list_url: raw.effect_list_url || raw.effectListUrl || "",
    is_active: raw.is_active !== false,
    sort_order: Number(raw.sort_order ?? raw.sortOrder ?? 0),
    running_port: runningPort,
    runningPort,
    isPes: Boolean(metadata.isPes || String(raw.category || "").toLowerCase() === "pes"),
    pesProductId: metadata.pesProductId || undefined,
    metadata,
  };
}

export function hydrateDynamicProductCatalog(products = [], meta = {}) {
  const list = (Array.isArray(products) ? products : [])
    .map(normalizeCatalogItem)
    .filter(Boolean)
    .sort((a, b) => a.sort_order - b.sort_order);

  dynamicProductMap.clear();
  dynamicAliasMap.clear();

  for (const item of list) {
    dynamicProductMap.set(item.product_key, item);
    const suffix = item.product_key.replace(/^SA-CHAOS-/, "");
    dynamicKeyStore[suffix] = item.product_key;

    dynamicAliasMap.set(item.product_key.toUpperCase(), item.product_key);
    dynamicAliasMap.set(suffix.toUpperCase(), item.product_key);
    if (item.short_name) {
      dynamicAliasMap.set(item.short_name.toUpperCase().replace(/\s+/g, "-"), item.product_key);
    }
    const aliases = Array.isArray(item.metadata?.aliases) ? item.metadata.aliases : [];
    for (const alias of aliases) {
      dynamicAliasMap.set(String(alias).trim().toUpperCase().replace(/_/g, "-"), item.product_key);
    }
  }

  hydratePesProductsFromCatalog(list);
  dynamicCatalogMeta = {
    fetched_at: meta.fetched_at || meta.fetchedAt || new Date().toISOString(),
    etag: meta.etag || null,
    source: meta.source || "api",
  };

  return list;
}

export function upsertDynamicProductMetadata(rawProduct) {
  const item = normalizeCatalogItem(rawProduct);
  if (!item) return null;
  dynamicProductMap.set(item.product_key, item);
  const suffix = item.product_key.replace(/^SA-CHAOS-/, "");
  dynamicKeyStore[suffix] = item.product_key;
  dynamicAliasMap.set(item.product_key.toUpperCase(), item.product_key);
  dynamicAliasMap.set(suffix.toUpperCase(), item.product_key);
  if (item.short_name) {
    dynamicAliasMap.set(item.short_name.toUpperCase().replace(/\s+/g, "-"), item.product_key);
  }
  const aliases = Array.isArray(item.metadata?.aliases) ? item.metadata.aliases : [];
  for (const alias of aliases) {
    dynamicAliasMap.set(String(alias).trim().toUpperCase().replace(/_/g, "-"), item.product_key);
  }
  hydratePesProductsFromCatalog(Array.from(dynamicProductMap.values()));
  return item;
}

function resolveProductEffectUrl(productKey) {
  const normalizedKey = normalizeProductKey(productKey);
  const item = dynamicProductMap.get(normalizedKey) || dynamicProductMap.get(productKey);
  return item?.effect_list_url || "";
}

const DEFAULT_COMBO_CONFIG = Object.freeze({
  BetaEnabled: false,
  ChainDelayMs: 350,
  MaxComboLength: 5,
  DeduplicateMs: 1200,
});

const DEFAULT_SPINWHEEL_SETTINGS = Object.freeze({
  spinDuration: 7,
  soundEnabled: true,
  winnerDuration: 5,
  autoHide: true,
  chatCommand: "!spin",
  minDiamonds: 1,
});

export function detectProductFromGamePath(rawPath) {
  const trimmed = String(rawPath || "").trim();
  const lower = trimmed.toLowerCase();
  const cleanPath = trimmed.replace(/\\[^\\]+\.exe$/i, "");

  let product = UNKNOWN_PRODUCT_KEY;
  for (const item of dynamicProductMap.values()) {
    const exeCandidates = [
      item.exe_name,
      ...(Array.isArray(item.metadata?.exeAliases) ? item.metadata.exeAliases : []),
    ]
      .map((e) => String(e || "").trim())
      .filter(Boolean);

    const matched = exeCandidates.some((exe) => {
      const exeLower = exe.toLowerCase();
      return lower.endsWith(exeLower) || (cleanPath && existsSync(path.join(cleanPath, exe)));
    });

    if (matched) {
      product = item.product_key;
      break;
    }
  }

  return {
    product,
    cleanPath,
    exePath: lower.endsWith(".exe") ? trimmed : "",
  };
}

export function normalizeProductKey(rawValue) {
  const value = String(rawValue || "")
    .trim()
    .toUpperCase()
    .replace(/_/g, "-");

  if (!value || value === UNKNOWN_PRODUCT_KEY) {
    return UNKNOWN_PRODUCT_KEY;
  }

  if (value.includes("MULTI") || value.includes("ALL")) {
    return "ALL";
  }

  if (dynamicAliasMap.has(value)) {
    return dynamicAliasMap.get(value);
  }

  if (value.startsWith("SA-CHAOS-")) {
    return value;
  }

  if (value.length >= 2) {
    const prefixed = `SA-CHAOS-${value}`;
    if (dynamicAliasMap.has(prefixed)) {
      return dynamicAliasMap.get(prefixed);
    }
    return prefixed;
  }

  return UNKNOWN_PRODUCT_KEY;
}

function ensureNumber(value, fallbackValue) {
  let parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return fallbackValue;
  }
  return parsed;
}

export const ENTRY_INFO_POOL_MIN = 600;
export const ENTRY_INFO_POOL_MAX = 16384;
export const ENTRY_INFO_POOL_DEFAULT = 2400;

export function normalizeTrafficDensityValue(raw) {
  let value = String(raw ?? "").trim().toLowerCase();
  if (!value || value === "vanilla" || value === "default" || value === "normal" || value === "off") {
    return "vanilla";
  }
  if (value === "lively" || value === "ramai") {
    return "lively";
  }
  if (value === "max" || value === "high" || value === "padat") {
    return "max";
  }
  if (value === "extreme" || value === "jam" || value === "macet") {
    return "extreme";
  }

  const num = Number(value);
  if (Number.isFinite(num)) {
    if (num <= 0.5) return "vanilla";
    if (num < 1.5) return "lively";
    if (num < 2.5) return "max";
    if (num < 3.5) return "extreme";
    if (num >= 5) {
      const clamped = Math.round(Math.min(150, Math.max(5, num)));
      return String(clamped);
    }
  }

  return "vanilla";
}

export function normalizeEntryInfoPoolPatch(raw, fallback = true) {
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "number") return raw !== 0;
  const val = String(raw ?? "").trim().toLowerCase();
  if (val === "1" || val === "true" || val === "yes" || val === "on") return true;
  if (val === "0" || val === "false" || val === "no" || val === "off") return false;
  return Boolean(fallback);
}

export function normalizeEntryInfoPoolSize(raw, fallback = ENTRY_INFO_POOL_DEFAULT) {
  const num = parseInt(raw, 10);
  if (!Number.isFinite(num)) {
    return Math.min(ENTRY_INFO_POOL_MAX, Math.max(ENTRY_INFO_POOL_MIN, fallback));
  }
  return Math.min(ENTRY_INFO_POOL_MAX, Math.max(ENTRY_INFO_POOL_MIN, num));
}

export function syncChaosModIni(gtaPath, settings = {}) {
  const cleanGtaPath = String(gtaPath || "").trim();
  if (!cleanGtaPath || cleanGtaPath === "empty" || !existsSync(cleanGtaPath)) {
    return { ok: false, reason: "missing_gta_path" };
  }

  const updates = {};
  if (settings.trafficDensity !== undefined) {
    updates.TrafficDensity = normalizeTrafficDensityValue(settings.trafficDensity);
  }
  if (settings.enableEntryInfoPoolPatch !== undefined) {
    updates.EnableEntryInfoPoolPatch = normalizeEntryInfoPoolPatch(settings.enableEntryInfoPoolPatch) ? "1" : "0";
  }
  if (settings.entryInfoPoolSize !== undefined) {
    updates.EntryInfoPoolSize = String(normalizeEntryInfoPoolSize(settings.entryInfoPoolSize));
  }

  if (Object.keys(updates).length === 0) {
    return { ok: true, skipped: true };
  }

  try {
    const chaosModDir = path.join(cleanGtaPath, "ChaosMod");
    if (!existsSync(chaosModDir)) {
      mkdirSync(chaosModDir, { recursive: true });
    }
    const iniPath = path.join(chaosModDir, "config.ini");

    if (!existsSync(iniPath)) {
      const initialLines = [
        "[Settings]",
        "ShowHUD=1",
        `EnableEntryInfoPoolPatch=${updates.EnableEntryInfoPoolPatch ?? "1"}`,
        `EntryInfoPoolSize=${updates.EntryInfoPoolSize ?? String(ENTRY_INFO_POOL_DEFAULT)}`,
        `TrafficDensity=${updates.TrafficDensity ?? "vanilla"}`,
        "",
      ];
      writeFileSync(iniPath, initialLines.join("\r\n"), "utf8");
      return { ok: true, path: iniPath, updates };
    }

    const rawContent = readFileSync(iniPath, "utf8");
    const eol = rawContent.includes("\r\n") ? "\r\n" : "\n";
    const lines = rawContent.split(/\r?\n/);

    let settingsStart = -1;
    let settingsEnd = lines.length;
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (/^\[.+\]$/.test(trimmed)) {
        if (trimmed.toLowerCase() === "[settings]") {
          settingsStart = i;
        } else if (settingsStart !== -1) {
          settingsEnd = i;
          break;
        }
      }
    }

    const pendingKeys = new Map(
      Object.entries(updates).map(([k, v]) => [k.toLowerCase(), { key: k, value: v }])
    );

    if (settingsStart === -1) {
      if (lines.length > 0 && lines[lines.length - 1].trim() !== "") {
        lines.push("");
      }
      lines.push("[Settings]");
      for (const { key, value } of pendingKeys.values()) {
        lines.push(`${key}=${value}`);
      }
    } else {
      for (let i = settingsStart + 1; i < settingsEnd; i++) {
        const line = lines[i];
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith(";") || trimmed.startsWith("#")) {
          continue;
        }
        const eqIdx = line.indexOf("=");
        if (eqIdx === -1) continue;
        const existingKey = line.slice(0, eqIdx).trim();
        const lowerKey = existingKey.toLowerCase();
        if (pendingKeys.has(lowerKey)) {
          const entry = pendingKeys.get(lowerKey);
          lines[i] = `${existingKey}=${entry.value}`;
          pendingKeys.delete(lowerKey);
        }
      }

      if (pendingKeys.size > 0) {
        let insertAt = settingsEnd;
        while (insertAt > settingsStart + 1 && lines[insertAt - 1].trim() === "") {
          insertAt--;
        }
        const toInsert = Array.from(pendingKeys.values()).map(({ key, value }) => `${key}=${value}`);
        lines.splice(insertAt, 0, ...toInsert);
      }
    }

    let finalText = lines.join(eol);
    if (!finalText.endsWith(eol)) {
      finalText += eol;
    }
    writeFileSync(iniPath, finalText, "utf8");
    return { ok: true, path: iniPath, updates };
  } catch (err) {
    console.warn("[LocalConfig] Failed to sync ChaosMod/config.ini:", err.message);
    return { ok: false, error: err.message };
  }
}

export const DEFAULT_MEDIASHARE_CONFIG = Object.freeze({
  enabled: true,
  volume: 85,
  muted: false,
  position: "top-right",
  scale: 1.0,
  width: 0,
  height: 0,
  marginX: 22,
  marginY: 22,
  opacity: 1.0,
  maxDurationSec: 0,
  maxQueueSize: 32,
  showHeader: true,
  showMessage: true,
  showProgress: true,
  groovyEnabled: true,
  groovySpinMode: 1,
  groovyIntensity: 1.0,
  antiNsfwEnabled: true,
  youtubeOnly: false,
  blockedKeywords: "",
  blockedUrls: "",
});

const VALID_MEDIASHARE_POSITIONS = new Set([
  "top-right",
  "top-left",
  "bottom-right",
  "bottom-left",
  "top-center",
  "center",
]);

function clampNumber(raw, min, max, fallback, decimals = null) {
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  const clamped = Math.max(min, Math.min(max, num));
  if (decimals === 0) return Math.round(clamped);
  if (typeof decimals === "number" && decimals > 0) {
    const factor = Math.pow(10, decimals);
    return Math.round(clamped * factor) / factor;
  }
  return clamped;
}

function toBool(raw, fallback) {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw === "boolean") return raw;
  const s = String(raw).trim().toLowerCase();
  if (s === "true" || s === "1" || s === "yes" || s === "on") return true;
  if (s === "false" || s === "0" || s === "no" || s === "off") return false;
  return fallback;
}

export function normalizeMediaShareConfig(raw = {}, base = DEFAULT_MEDIASHARE_CONFIG) {
  const src = raw && typeof raw === "object" ? raw : {};
  const fallback = base && typeof base === "object" ? { ...DEFAULT_MEDIASHARE_CONFIG, ...base } : { ...DEFAULT_MEDIASHARE_CONFIG };
  const rawPos = String(src.position ?? fallback.position ?? "top-right").trim().toLowerCase();
  const position = VALID_MEDIASHARE_POSITIONS.has(rawPos) ? rawPos : "top-right";

  return {
    enabled: toBool(src.enabled, fallback.enabled),
    volume: clampNumber(src.volume, 0, 100, fallback.volume, 0),
    muted: toBool(src.muted, fallback.muted),
    position,
    scale: clampNumber(src.scale, 0.5, 2.0, fallback.scale, 2),
    width: clampNumber(src.width, 0, 1920, fallback.width, 0),
    height: clampNumber(src.height, 0, 1080, fallback.height, 0),
    marginX: clampNumber(src.marginX, 0, 400, fallback.marginX, 0),
    marginY: clampNumber(src.marginY, 0, 400, fallback.marginY, 0),
    opacity: clampNumber(src.opacity, 0.2, 1.0, fallback.opacity, 2),
    maxDurationSec: clampNumber(src.maxDurationSec, 0, 86400, fallback.maxDurationSec, 0),
    maxQueueSize: clampNumber(src.maxQueueSize, 1, 50, fallback.maxQueueSize, 0),
    showHeader: toBool(src.showHeader, fallback.showHeader),
    showMessage: toBool(src.showMessage, fallback.showMessage),
    showProgress: toBool(src.showProgress, fallback.showProgress),
    groovyEnabled: toBool(src.groovyEnabled, fallback.groovyEnabled),
    groovySpinMode: clampNumber(src.groovySpinMode, 0, 2, fallback.groovySpinMode, 0),
    groovyIntensity: clampNumber(src.groovyIntensity, 0.4, 2.2, fallback.groovyIntensity, 2),
    antiNsfwEnabled: toBool(src.antiNsfwEnabled, fallback.antiNsfwEnabled),
    youtubeOnly: toBool(src.youtubeOnly, fallback.youtubeOnly),
    blockedKeywords: String(src.blockedKeywords ?? fallback.blockedKeywords ?? "").trim(),
    blockedUrls: String(src.blockedUrls ?? fallback.blockedUrls ?? "").trim(),
  };
}

export function broadcastMediaShareConfig(rawConfig) {
  const normalized = normalizeMediaShareConfig(rawConfig);
  const bagibagiUrl = String(
    rawConfig?.bagibagiAlertboxUrl ??
      GeneralConfig?.DonationRelay?.BagiBagiAlertboxUrl ??
      ""
  ).trim();
  const wsServer = global.wsServerInstance;
  if (!wsServer || !wsServer.clients) {
    return 0;
  }

  const payload = {
    type: "mediashare_config",
    data: {
      ...normalized,
      bagibagiAlertboxUrl: bagibagiUrl,
    },
  };

  let sentCount = 0;
  wsServer.clients.forEach((client) => {
    try {
      if (client && client.readyState === 1) {
        sendSigned(client, payload);
        sentCount++;
      }
    } catch (err) {
      console.warn("[LocalConfig] Failed to broadcast mediashare_config:", err.message);
    }
  });
  return sentCount;
}

export function broadcastMediaShareControl(options = {}) {
  const wsServer = global.wsServerInstance;
  if (!wsServer || !wsServer.clients) {
    return 0;
  }

  const action = String(options.action || "").trim().toLowerCase();
  let data;
  if (action === "skip" || action === "stop") {
    data = { action };
  } else if (action === "test") {
    const rawUrl = String(options.url || "").trim();
    data = {
      action: "test",
      url: rawUrl || "https://www.youtube.com/watch?v=2z6CdT6kzQY",
      sender: String(options.sender || "Test Preview").trim() || "Test Preview",
      title: String(options.title || "Rp 10.000").trim() || "Rp 10.000",
      message: String(options.message || "Preview posisi & volume MediaShare").trim(),
      durationMs: clampNumber(options.durationMs, 3000, 120000, 15000, 0),
    };
  } else {
    return 0;
  }

  const payload = {
    type: "mediashare_control",
    data,
  };

  let sentCount = 0;
  wsServer.clients.forEach((client) => {
    try {
      if (client && client.readyState === 1) {
        sendSigned(client, payload);
        sentCount++;
      }
    } catch (err) {
      console.warn("[LocalConfig] Failed to broadcast mediashare_control:", err.message);
    }
  });
  return sentCount;
}

export function normalizeAudioVolume(raw, fallback = 100) {
  if (raw === undefined || raw === null || raw === "") {
    return fallback;
  }
  const num = Number(raw);
  if (!Number.isFinite(num)) {
    return fallback;
  }
  // Support 0.0-1.0 float (e.g. 0.8 -> 80) when strictly between 0 and 1
  if (num > 0 && num <= 1 && String(raw).includes(".")) {
    return Math.round(num * 100);
  }
  return Math.max(0, Math.min(100, Math.round(num)));
}

export function broadcastAudioVolume(volume) {
  const normalized = normalizeAudioVolume(volume, 100);
  const wsServer = global.wsServerInstance;
  if (!wsServer || !wsServer.clients) {
    return 0;
  }

  const payload = {
    type: "set_volume",
    data: {
      audioVolume: normalized,
    },
  };

  let sentCount = 0;
  wsServer.clients.forEach((client) => {
    try {
      if (client && client.readyState === 1) {
        sendSigned(client, payload);
        sentCount++;
      }
    } catch (err) {
      console.warn("[LocalConfig] Failed to broadcast set_volume:", err.message);
    }
  });
  return sentCount;
}

export function broadcastMusicControl(action = "stop") {
  const wsServer = global.wsServerInstance;
  if (!wsServer || !wsServer.clients) {
    return 0;
  }

  const isStopAll =
    action === "stop_all" ||
    action === "clear_queue" ||
    action === "effect_stop_all_music";
  const effectID = isStopAll ? "effect_stop_all_music" : "effect_stop_music";

  const payload = {
    type: "effect",
    data: {
      effectID,
    },
  };

  let sentCount = 0;
  wsServer.clients.forEach((client) => {
    try {
      if (client && client.readyState === 1) {
        sendSigned(client, payload);
        sentCount++;
      }
    } catch (err) {
      console.warn(`[LocalConfig] Failed to broadcast ${effectID}:`, err.message);
    }
  });
  return sentCount;
}

export function broadcastTrafficDensity(trafficDensity) {
  const normalized = normalizeTrafficDensityValue(trafficDensity);
  const wsServer = global.wsServerInstance;
  if (!wsServer || !wsServer.clients) {
    return 0;
  }

  const payload = {
    type: "traffic_density",
    data: {
      trafficDensity: normalized,
    },
  };

  let sentCount = 0;
  wsServer.clients.forEach((client) => {
    try {
      if (client && client.readyState === 1) {
        sendSigned(client, payload);
        sentCount++;
      }
    } catch (err) {
      console.warn("[LocalConfig] Failed to broadcast traffic_density:", err.message);
    }
  });
  return sentCount;
}

export class LocalConfigHandler {
  constructor(options = {}) {
    this.app = express();
    this.port = options.port || 9001;
    this.productCode = options.productCode || PRODUCT_KEYS.UNKNOWN;
    this.version = options.version || "1.0.0";
    this.enableGithubSync = options.enableGithubSync !== false;
    this.version = options.serverVersion;
    
    // Solusi 1: Mengubah default interval menjadi 5 menit (300000ms) agar lebih bersahabat dengan rate limit
    this.githubSyncIntervalMs = ensureNumber(options.githubSyncIntervalMs, 300000);

    this.rootPath = APP_DATA_ROOT;
    this.configPath = path.resolve(this.rootPath, "config.json");
    this.configExamplePath = path.resolve(this.rootPath, "config.json.ex");
    this.effectsPath = path.resolve(this.rootPath, "effects.json");
    this.effectsCachePath = path.resolve(this.rootPath, "effects.cache.json");
    this.giftsPath = path.resolve(this.rootPath, "gifts.json");
    this.giftImgPath = path.resolve(this.rootPath, "gift-img.json");
    this.goalPath = path.resolve(this.rootPath, "gce.json");
    this.spinwheelPath = path.resolve(this.rootPath, "spinwheel-effects.json");
    this.saweriaPath = path.resolve(this.rootPath, "saweria.json");
    this.voteConfigPath = path.resolve(this.rootPath, "vote-config.json");
    this.excludedEffectsPath = path.resolve(this.rootPath, "excluded-effects.json");
    this.productsCachePath = path.resolve(this.rootPath, "products.cache.json");
    this.authSession = {
      user: null,
      tiktok_username: null,
      accessToken: null,
      apiBaseUrl: process.env.SA_CHAOS_API_URL || "https://api.sa-chaos.id",
      syncedAt: null,
      lastConnectBlockError: null,
    };
    global.saChaosAuthSession = this.authSession;
    this.loadProductCatalogCache();

    this.syncTimer = null;
    this.eventClients = new Set();
    this.syncClientId = `electron-${crypto.randomUUID()}`;
    this.cloudSyncAbort = null;
    this.cloudSyncReconnectTimer = null;
    this.cloudPushTimer = null;
    this.isApplyingCloudConfig = false;
    this.licensedProduct = null;
    this.licensedEdition = null;
    this.licensedVersion = null;
    this.lastSyncMeta = {
      status: "idle",
      source: "local",
      updatedAt: null,
      productKey: normalizeProductKey(this.productCode),
      url: "",
      message: "Sync has not started",
    };

    this.updateCallbacks = {
      config: options.onConfigChanged,
      effects: options.onEffectsChanged,
      gifts: options.onGiftsChanged,
      goal: options.onGoalChanged,
      spinwheel: options.onSpinwheelChanged,
      saweria: options.onSaweriaChanged,
      executeEffect: options.onExecuteEffect,
    };

    this.pendingSpins = new Map();
    this.spinQueue = [];
    this.isSpinning = false;

    this.app.use((req, res, next) => {
      res.setHeader("Access-Control-Allow-Private-Network", "true");
      res.setHeader("X-SA-CHAOS-Bridge", "local-config");
      next();
    });

    this.app.use(
      cors({
        origin: "*",
        methods: "*",
        allowedHeaders: "*",
        exposedHeaders: "*",
      }),
    );

    this.app.use(
      fileUpload({
        limits: { fileSize: 50 * 1024 * 1024 },
        abortOnLimit: true,
      }),
    );

      this.app.use(express.json({ limit: "50mb" }));
      this.app.use(express.urlencoded({ extended: true, limit: "50mb" }));
      
      // Fix Next.js RSC payload requests where .__PAGE__.txt is requested instead of /__PAGE__.txt
      this.app.use((req, res, next) => {
        if (req.path.endsWith('.__PAGE__.txt')) {
          req.url = req.url.replace('.__PAGE__.txt', '/__PAGE__.txt');
        }
        next();
      });

      // Force root / index.html to load V2 dashboard (keep /overlay/* and /config/* unaffected)
      this.app.get(["/", "/index.html"], (_req, res) => {
        return res.redirect(302, "/v2");
      });

      this.app.use(express.static(RENDERER_PATH, { extensions: ['html'], index: false }));

    this.ensureBootFiles();
    this.featureHub = new FeatureHub({
      localConfig: this,
      onExecuteEffect: (effect, sender) => this.executeGoalEffect(effect, sender),
    });
    global.featureHub = this.featureHub;
    this.app.use("/config", this.featureHub.createRouter());
    this.app.use("/config", this.handleConfigRoutes());

    this.app.use((err, req, res, next) => {
      console.log("[LocalConfig] Internal Error:", err);
      res.status(500).json({ status: "error", message: "Local Config API: " + err.message });
    });

      this.app.get("*", (req, res, next) => {
        // Skip config API routes
        if (req.path.startsWith("/config/")) {
          return next();
        }

        let cleanPath = req.path;
        // Remove trailing slash to help resolve static HTML pages
        if (cleanPath.endsWith("/") && cleanPath.length > 1) {
          cleanPath = cleanPath.slice(0, -1);
        }
        
        const htmlPath = path.join(RENDERER_PATH, cleanPath + ".html");
        const indexHtmlPath = path.join(RENDERER_PATH, cleanPath, "index.html");
        
        if (existsSync(htmlPath)) {
          return res.sendFile(htmlPath);
        } else if (existsSync(indexHtmlPath)) {
          return res.sendFile(indexHtmlPath);
        } else if (cleanPath === "/" && existsSync(path.join(RENDERER_PATH, "index.html"))) {
          return res.sendFile(path.join(RENDERER_PATH, "index.html"));
        }
        
        // Return custom 404 page if exists
        const notFoundPath = path.join(RENDERER_PATH, "404.html");
        if (existsSync(notFoundPath)) {
          return res.status(404).sendFile(notFoundPath);
        }

        res.status(404).send("Not Found");
      });

    this.server = this.app.listen(this.port, () => {
      console.log(`[LocalConfig] Server is running on port ${this.port}`);
      console.log(`[LocalConfig] Endpoint: http://localhost:${this.port}/config/getconfig`);
    });

    this.server.on("error", (error) => {
      console.log("[LocalConfig] Failed to start server:", error.message);
    });

    if (this.enableGithubSync) {
      this.startGithubSyncLoop();
    }
  }

  ensureBootFiles() {
    if (!existsSync(this.configPath)) {
      let fallbackConfig = this.readJSON(this.configExamplePath, {});
      this.writeJSON(this.configPath, fallbackConfig);
    }

    if (!existsSync(this.effectsPath)) {
      this.writeJSON(this.effectsPath, { Function: [] });
    }

    if (!existsSync(this.giftsPath)) {
      this.writeJSON(this.giftsPath, []);
    }

    // Multi-Product initialization:
    // Seed the active product's per-product gift file from gifts.json if gifts.json already has content
    let activeProduct = this.getProductCode();
    let activeProductGiftsPath = this.getProductGiftsPath(activeProduct);
    if (!existsSync(activeProductGiftsPath) && existsSync(this.giftsPath)) {
      let existingGifts = this.readJSON(this.giftsPath, []);
      if (Array.isArray(existingGifts) && existingGifts.length > 0) {
        this.writeJSON(activeProductGiftsPath, existingGifts);
        console.log(`[LocalConfig] Seeded per-product gift file for ${activeProduct} from existing gifts.json`);
      }
    }

    if (!existsSync(this.giftImgPath)) {
      this.writeJSON(this.giftImgPath, []);
    }

    if (!existsSync(this.goalPath)) {
      this.writeJSON(this.goalPath, { goals: [], id: "", effect: "" });
    }

    if (!existsSync(this.spinwheelPath)) {
      this.writeJSON(this.spinwheelPath, { effects: [] });
    }

    if (!existsSync(this.saweriaPath)) {
      this.writeJSON(this.saweriaPath, []);
    }

    if (!existsSync(this.voteConfigPath)) {
      this.writeJSON(this.voteConfigPath, this.getDefaultVoteConfig());
    }

    if (!existsSync(this.excludedEffectsPath)) {
      this.writeJSON(this.excludedEffectsPath, []);
    }

    let config = this.readJSON(this.configPath, this.readJSON(this.configExamplePath, {}));
    if (this.ensureConfigShape(config)) {
      this.writeJSON(this.configPath, config);
    }

    if (
      normalizeProductKey(config?.General?.Product || this.productCode) === PRODUCT_KEYS.DE &&
      config?.General?.GTA_PATH &&
      config.General.GTA_PATH !== "empty"
    ) {
      syncChaosModIni(config.General.GTA_PATH, {
        trafficDensity: config.General.TrafficDensity,
      });
    }
  }

  handleConfigRoutes() {
    let router = express.Router();

    router.get("/", (req, res) => {
      res.json({
        status: "success",
        product: this.getProductCode(),
        version: this.version,
        isUpdateReady: !!global.isUpdateReadyToApply,
        endpoints: this.buildEndpointList(),
        gatewayStatus: TikTokGatewayStatus,
      });
    });

    router.get("/browse-folder", (req, res) => {
      let result = dialog.showOpenDialogSync({
        title: "Pilih Folder 'data' SA-CHAOS Lama",
        properties: ["openDirectory"]
      });
      if (result && result.length > 0) {
        res.json({ status: "success", path: result[0] });
      } else {
        res.json({ status: "cancelled" });
      }
    });

    router.post("/change-gta-path", async (req, res) => {
      try {
        let gtaPath = await SelectGTASA();
        if (gtaPath && gtaPath !== "empty") {
          const { product: detectedRaw, cleanPath, exePath } = detectProductFromGamePath(gtaPath);
          let config = this.getConfig();
          config.General = config.General || {};
          config.General.GTA_PATH = cleanPath;
          const detectedProduct =
            detectedRaw !== PRODUCT_KEYS.UNKNOWN ? detectedRaw : this.getProductCode() || PRODUCT_KEYS.CLASSIC;

          config.General.ProductPaths = config.General.ProductPaths || {};
          config.General.ProductPaths[detectedProduct] = cleanPath;
          this.writeJSON(this.configPath, config);

          const detectedPesId = normalizePesProductId(detectedProduct);
          if (detectedPesId && exePath) {
            pesEngineService.setGamePath(detectedPesId, exePath);
          } else {
            if (detectedProduct === PRODUCT_KEYS.DE) {
              syncChaosModIni(cleanPath, { trafficDensity: config.General.TrafficDensity });
            }
            checkAndSyncAutoUpdaterExe(cleanPath).catch(console.error);
          }

          // Auto-verify token.txt from this game folder if it exists (non-PES games)
          let tokenValidated = false;
          let tokenFilePath = path.join(cleanPath, "ChaosMod", "token.txt");
          if (!detectedPesId && existsSync(tokenFilePath)) {
            try {
              let tokenVal = readFileSync(tokenFilePath, "utf8").trim();
              if (tokenVal) {
                const response = await axios.get(
                  `https://updater.sa-chaos.my.id/check.php?token=${encodeURIComponent(tokenVal)}`,
                  { headers: { "User-Agent": OFFICIAL_USER_AGENT } }
                );
                if (response.data && response.data.status !== "error") {
                  this.applyApiLicense(response.data);
                  tokenValidated = true;
                  const detectedOwner = response.data.owner || null;
                  global.legacyV1TokenSession = {
                    validated: true,
                    owner: detectedOwner,
                    expiredAt: response.data.expired_at || response.data.expired_timestamp || null,
                    validatedAt: new Date().toISOString(),
                  };
                  if (detectedOwner) {
                    global.tokenOwner = detectedOwner;
                    if (global.TiktokHandler) {
                      global.TiktokHandler.setTokenOwner(detectedOwner);
                    }
                  }
                }
              }
            } catch (err) {
              console.warn("[LocalConfig] Auto token verification from GTA path warning:", err.message);
            }
          }

          await this.switchProduct(detectedProduct, { force: true }).catch((err) =>
            console.warn("[LocalConfig] Product switch error on change-gta-path:", err.message)
          );
          return res.json({ status: "success", path: cleanPath, product: detectedProduct, tokenValidated });
        }
        return res.json({ status: "cancelled" });
      } catch (e) {
        return res.status(500).json({ status: "error", message: e.message });
      }
    });

    router.get("/autoupdater-status", (req, res) => {
      res.json(global.autoUpdaterSyncStatus || {
        status: "idle",
        percent: 0,
        message: "",
        error: null,
        updatedAt: Date.now()
      });
    });

    router.get("/desktop-updater-status", async (req, res) => {
      if (req.query.check === "true" || !global.desktopAppUpdateStatus?.latestVersion) {
        await checkAndSyncDesktopApp(false).catch(() => {});
      }
      res.json(global.desktopAppUpdateStatus || {
        status: "idle",
        updateAvailable: false,
        percent: 0,
        detail: "",
        error: null,
        updatedAt: Date.now()
      });
    });

    router.post("/trigger-desktop-update", async (req, res) => {
      console.log("[LocalConfig] Menerima permintaan manual trigger update desktop app...");
      const updateUrl = `https://updater.sa-chaos.my.id/velopack.php/`;
      const selectedChannel = String(GeneralConfig?.General?.UpdateChannel || "release").toLowerCase() === "beta" ? "beta" : "win";
      
      // Jalankan proses update di background agar response HTTP tidak hanging
      runFallbackUpdater({
        updateUrl,
        channel: selectedChannel,
        onProgress: (p) => {
          if (!global.desktopAppUpdateStatus) global.desktopAppUpdateStatus = {};
          global.desktopAppUpdateStatus.status = "downloading";
          global.desktopAppUpdateStatus.percent = p.percent || 0;
          global.desktopAppUpdateStatus.detail = p.detail || "";
          global.desktopAppUpdateStatus.updatedAt = Date.now();
          try {
            this.emitUpdate("desktop-update-progress", global.desktopAppUpdateStatus);
          } catch (e) {}
        }
      }).catch((err) => {
        console.error("[LocalConfig] Trigger desktop update error:", err.message);
        if (global.desktopAppUpdateStatus) {
          global.desktopAppUpdateStatus.status = "error";
          global.desktopAppUpdateStatus.error = err.message;
          global.desktopAppUpdateStatus.updatedAt = Date.now();
        }
      });

      res.json({
        status: "started",
        message: "Proses pembaruan desktop app (Direct S3) dimulai."
      });
    });

    router.post("/auto-update", async (req, res) => {
      const logFn = (msg) => {
        console.log("[AutoUpdater]", msg);
      };

      try {
        let config = this.getConfig();
        let gtaPath = config.General?.GTA_PATH;
        if (!gtaPath || gtaPath === "empty" || !existsSync(gtaPath)) {
          return res.status(400).json({
            status: "error",
            message: "Direktori GTA SA belum diatur atau tidak ditemukan.",
          });
        }

        const result = await syncModViaAutoUpdaterOrFallback(gtaPath, {
          allowPromptOnInvalid: false,
          logger: logFn
        });
        return res.json(result);
      } catch (e) {
        return res.status(500).json({ status: "error", message: e.message });
      }
    });

    router.post("/migrate-legacy", (req, res) => {
      try {
        let oldPath = req.body.oldDataPath;
        if (!oldPath) {
          return res.status(400).json({ status: "error", message: "Path tidak boleh kosong." });
        }
        
        let dataPath = oldPath;
        if (!existsSync(path.join(dataPath, "config.json"))) {
          if (existsSync(path.join(dataPath, "data", "config.json"))) {
            dataPath = path.join(dataPath, "data");
          } else {
            return res.status(400).json({ status: "error", message: "Folder tidak valid. Pastikan Anda memilih folder instalasi server lama atau folder 'data'." });
          }
        }
        
        const filesToCopy = ["config.json", "effects.json", "gifts.json", "gift-img.json", "gce.json", "saweria.json", "spinwheel-effects.json", "vote-config.json", "excluded-effects.json"];
        let copiedCount = 0;
        
        for (const file of filesToCopy) {
          const srcFile = path.join(dataPath, file);
          const destFile = path.join(this.rootPath, file);
          if (existsSync(srcFile)) {
            copyFileSync(srcFile, destFile);
            copiedCount++;
          }
        }
        
        if (copiedCount > 0) {
          // Re-load the config to runtime
          let config = this.readJSON(this.configPath, this.readJSON(this.configExamplePath, {}));
          this.ensureConfigShape(config);

          // Re-evaluate product code dynamically from synced API catalog
          let gtaPath = config.General?.GTA_PATH || "";
          if (gtaPath) {
            const detected = detectProductFromGamePath(gtaPath);
            if (detected.product && detected.product !== PRODUCT_KEYS.UNKNOWN) {
              config.General.Product = detected.product;
              this.productCode = detected.product;
            }
            this.writeJSON(this.configPath, config);
          }

          this.emitUpdate("config", {
            source: "migrate",
            config,
          });
          return res.json({ status: "success", message: `Berhasil migrasi ${copiedCount} file konfigurasi.` });
        } else {
          return res.status(400).json({ status: "error", message: "Tidak ada data yang disalin." });
        }
      } catch (e) {
        return res.status(500).json({ status: "error", message: e.message });
      }
    });

    router.post("/migrate-pes/preview", (req, res) => {
      try {
        const sourcePath = String(req.body?.sourcePath || req.body?.oldDataPath || "").trim();
        const targetProduct = String(req.body?.targetProduct || "auto").trim();
        if (!sourcePath) {
          return res.status(400).json({ status: "error", message: "Path folder PES tidak boleh kosong." });
        }
        const existingImages = this.readJSON(this.giftImgPath, []);
        const preview = loadAndConvertPesLegacyFolder({
          sourcePath,
          targetProduct,
          existingGiftImages: Array.isArray(existingImages) ? existingImages : [],
        });
        return res.json({
          status: "success",
          resolvedDir: preview.resolvedDir,
          detectedPesId: preview.detectedPesId,
          targetPesId: preview.targetPesId,
          targetProductKey: preview.targetProductKey,
          targetProductName: preview.targetProductName,
          foundFiles: preview.foundFiles,
          gameExePath: preview.gameExePath || null,
          tiktokPatch: preview.tiktokPatch,
          stats: preview.stats,
        });
      } catch (e) {
        return res.status(400).json({ status: "error", message: e.message });
      }
    });

    router.post("/migrate-pes", (req, res) => {
      try {
        const sourcePath = String(req.body?.sourcePath || req.body?.oldDataPath || "").trim();
        const targetProduct = String(req.body?.targetProduct || "auto").trim();
        const applyTikTokConfig = req.body?.applyTikTokConfig !== false;
        if (!sourcePath) {
          return res.status(400).json({ status: "error", message: "Path folder PES tidak boleh kosong." });
        }

        const existingImages = this.readJSON(this.giftImgPath, []);
        const converted = loadAndConvertPesLegacyFolder({
          sourcePath,
          targetProduct,
          existingGiftImages: Array.isArray(existingImages) ? existingImages : [],
        });

        // 1. Save converted gifts to the target PES product's gift file (and active gifts.json if currently selected)
        if (converted.foundFiles.gifts && converted.gifts.length > 0) {
          const targetGiftsPath = this.getProductGiftsPath(converted.targetProductKey);
          this.writeJSON(targetGiftsPath, converted.gifts);
          if (this.getProductCode() === converted.targetProductKey) {
            this.saveGifts(converted.gifts);
          }
        }

        // 2. Merge gift images into gift-img.json
        if (converted.giftImages.length > 0) {
          this.writeJSON(this.giftImgPath, converted.giftImages);
        }

        // 3. Apply game_exe_path & TikTok settings from tiktok_config.json
        const config = this.getConfig();
        config.General = config.General || {};
        config.General.ProductPaths = config.General.ProductPaths || {};
        config.Tiktok = config.Tiktok || {};

        if (converted.gameExePath) {
          pesEngineService.setGamePath(converted.targetPesId, converted.gameExePath);
          const gameDir = path.extname(converted.gameExePath)
            ? path.dirname(converted.gameExePath)
            : converted.gameExePath;
          config.General.ProductPaths[converted.targetProductKey] = gameDir;
          if (this.getProductCode() === converted.targetProductKey) {
            config.General.GTA_PATH = gameDir;
          }
        }

        if (applyTikTokConfig && converted.tiktokPatch) {
          const tp = converted.tiktokPatch;
          if (tp.provider === "indofinity") {
            config.Tiktok.TiktokUseIndofinity = true;
            config.Tiktok.Provider = "indofinity";
          }
          if (tp.api_token) {
            config.Tiktok.IndofinityApiToken = tp.api_token;
          }
          // Note: Do NOT overwrite TiktokUsername or TiktokEnable during migration,
          // because V2 enforces 1-to-1 bound TikTok accounts and enabling live here
          // would trigger an unintended live-connect attempt before the user binds TikTok.
        }

        this.ensureConfigShape(config);
        this.writeJSON(this.configPath, config);

        // 4. Emit live SSE updates & push to Cloud Config if authenticated
        this.emitUpdate("config", { source: "migrate-pes", config, product: converted.targetProductKey });
        if (this.getProductCode() === converted.targetProductKey) {
          this.emitUpdate("gifts", {
            source: "migrate-pes",
            gifts: this.getGiftList(false),
            product: converted.targetProductKey,
          });
        }
        if (this.authSession?.accessToken) {
          this.pushCloudConfig(converted.targetProductKey).catch((err) => {
            console.warn("[LocalConfig] Cloud push after PES migration warning:", err?.message || err);
          });
        }

        const msg = `Migrasi ${converted.targetProductName} selesai: ${converted.stats.mappedGifts} gift aktif (${converted.stats.totalGifts} total) berhasil diimpor.`;
        return res.json({
          status: "success",
          message: msg,
          targetPesId: converted.targetPesId,
          targetProductKey: converted.targetProductKey,
          targetProductName: converted.targetProductName,
          gameExePath: converted.gameExePath || null,
          stats: converted.stats,
        });
      } catch (e) {
        return res.status(400).json({ status: "error", message: e.message });
      }
    });

    router.get("/events", (req, res) => {
      this.setupEventStream(req, res);
    });

    router.get("/sync-status", (req, res) => {
      res.json({
        status: "success",
        sync: this.lastSyncMeta,
        immune: {
          active: Boolean(global.isImmuneActive && global.isImmuneActive()),
          remainingMs: global.getImmuneRemainingMs ? global.getImmuneRemainingMs() : 0,
          durationMs: global.immuneDuration || 0,
          expiresAt: global.immuneUntil || 0,
        },
      });
    });

    router.get("/product", (req, res) => {
      const code = this.getProductCode();
      const meta = dynamicProductMap.get(code) || null;
      res.json({
        product: code,
        effectListUrl: meta?.effect_list_url || "",
        metadata: meta,
        licensedProduct: this.licensedProduct || code,
        licensedEdition: this.licensedEdition || null,
        licensedVersion: this.licensedVersion || null,
        isLicenseLocked: this.isLicenseLocked(),
      });
    });

    router.get("/get-product", (req, res) => {
      const code = this.getProductCode();
      const meta = dynamicProductMap.get(code) || null;
      res.json({
        status: "success",
        product: code,
        effectListUrl: meta?.effect_list_url || "",
        metadata: meta,
        licensedProduct: this.licensedProduct || code,
        licensedEdition: this.licensedEdition || null,
        licensedVersion: this.licensedVersion || null,
        isLicenseLocked: this.isLicenseLocked(),
      });
    });

    router.get("/products", (req, res) => {
      const products = Array.from(dynamicProductMap.values()).map((item) => ({
        ...item,
        ...(item.isPes && item.pesProductId
          ? { licensed: pesLicenseService.isProductVerified(item.pesProductId) }
          : {}),
      }));
      res.json({
        status: "success",
        activeProduct: this.getProductCode(),
        licensedProduct: this.licensedProduct || this.getProductCode(),
        licensedEdition: this.licensedEdition || null,
        licensedVersion: this.licensedVersion || null,
        isLicenseLocked: this.isLicenseLocked(),
        fetched_at: dynamicCatalogMeta.fetched_at,
        etag: dynamicCatalogMeta.etag,
        source: dynamicCatalogMeta.source,
        products,
        pesLicense: pesLicenseService.getState(),
      });
    });

    router.post("/products/sync", (req, res) => {
      try {
        const list = Array.isArray(req.body?.products) ? req.body.products : [];
        const synced = this.syncProductCatalog(list, {
          fetched_at: req.body?.fetched_at || new Date().toISOString(),
          etag: req.body?.etag || null,
          source: "api_sync",
        });
        const cfg = this.getConfig();
        const activeProd = this.getProductCode();
        const applied = this.applyActiveProductPort(activeProd, cfg);
        if (applied?.portChanged) {
          this.writeJSON(this.configPath, cfg);
          this.emitUpdate("config", { source: "products-sync-port", config: cfg, product: activeProd });
        }
        return res.json({
          status: "success",
          count: synced.length,
          runningPort: applied?.runningPort || null,
          fetched_at: dynamicCatalogMeta.fetched_at,
          etag: dynamicCatalogMeta.etag,
        });
      } catch (err) {
        return res.status(400).json({ status: "error", message: err.message });
      }
    });

    // ================= SA-CHAOS AUTH & CONNECT-TICKET ENFORCEMENT =================
    router.post("/auth/sync", (req, res) => {
      const user = req.body?.user || null;
      const tiktokUsername = normalizeTikTokTarget(req.body?.tiktok_username || user?.tiktok_username || "");
      const accessToken = req.body?.accessToken || null;
      const apiBaseUrl = req.body?.apiBaseUrl || this.authSession.apiBaseUrl;

      this.authSession = {
        user: user
          ? {
              id: user.id,
              username: user.username,
              role: user.role,
              status: user.status,
              tiktok_username: tiktokUsername || null,
              tiktok_bound_at: user.tiktok_bound_at || null,
              tiktok_bind_locked: Boolean(user.tiktok_bind_locked),
            }
          : null,
        tiktok_username: tiktokUsername || null,
        accessToken,
        apiBaseUrl,
        syncedAt: new Date().toISOString(),
        lastConnectBlockError: null,
      };
      global.saChaosAuthSession = this.authSession;

      if (tiktokUsername) {
        global.tokenOwner = tiktokUsername;
        if (global.TikTokProviderManager && typeof global.TikTokProviderManager.updateLicenseOwner === "function") {
          global.TikTokProviderManager.updateLicenseOwner(tiktokUsername);
        }
      } else if (!user) {
        global.tokenOwner = global.legacyV1TokenSession?.validated
          ? (global.legacyV1TokenSession.owner || "")
          : "";
      }

      if (user && accessToken) {
        const syncedOwner = tiktokUsername || user.username || "";
        const autoStartActivePesIfLicensed = () => {
          const activePesId = normalizePesProductId(this.getProductCode());
          if (activePesId && pesLicenseService.isProductVerified(activePesId)) {
            pesEngineService.startProduct(activePesId).catch((err) => {
              console.warn(`[LocalConfig] Auto-start active PES sidecar (${activePesId}) warning:`, err?.message || err);
            });
          }
        };

        if (Array.isArray(req.body?.products)) {
          pesLicenseService.syncCloudEntitlements({
            owner: syncedOwner,
            products: req.body.products,
          });
          autoStartActivePesIfLicensed();
        } else {
          // Fallback: fetch active products directly from SA-CHAOS API so PES entitlements unlock immediately
          axios
            .get(`${String(apiBaseUrl || "https://api.sa-chaos.id").replace(/\/+$/, "")}/api/auth/me`, {
              headers: { Authorization: `Bearer ${accessToken}` },
              timeout: 10000,
            })
            .then((meRes) => {
              const cloudProducts = meRes?.data?.data?.products;
              if (Array.isArray(cloudProducts)) {
                pesLicenseService.syncCloudEntitlements({
                  owner: syncedOwner,
                  products: cloudProducts,
                });
                autoStartActivePesIfLicensed();
              }
            })
            .catch((err) => {
              console.warn("[LocalConfig] Failed to sync PES cloud entitlements from /api/auth/me:", err?.message || err);
            });
        }

        // Non-blocking reconciliation + live SSE stream for Website Cloud Settings
        this.pullCloudConfig(null, { reconcileLocal: true }).catch((err) => {
          console.warn("[LocalConfig] Cloud config auto-pull skipped:", err?.message || err);
        });
        this.startCloudRealtimeSync();

        // Auto-provision GTA SerialKeyGenerator HWID (1 folder with GTA exe) for GTA Classic/DE/VC
        const currentCfg = this.getConfig();
        const activeGtaPath = String(currentCfg?.General?.GTA_PATH || "").trim();
        const activeProduct = this.getProductCode();
        if (activeGtaPath && activeGtaPath !== "empty" && isGtaProductCode(activeProduct)) {
          this.provisionGtaSerialHwid(activeGtaPath, activeProduct).catch((err) => {
            console.warn("[LocalConfig] GTA SerialKeyGenerator auto-sync warning:", err?.message || err);
          });
        }
      } else {
        pesLicenseService.clearCloudEntitlements();
        this.stopCloudRealtimeSync();
      }

      return res.json({
        status: "success",
        authenticated: Boolean(user),
        tiktok_username: this.authSession.tiktok_username,
        syncedAt: this.authSession.syncedAt,
      });
    });

    router.post("/cloud/pull", async (req, res) => {
      try {
        const result = await this.pullCloudConfig(req.body?.productKey || null, {
          reconcileLocal: req.body?.reconcileLocal === true,
        });
        return res.json({ status: "success", ...result });
      } catch (err) {
        return res.status(502).json({ status: "error", message: err?.message || "Gagal menarik setting Cloud." });
      }
    });

    router.post("/cloud/push", async (req, res) => {
      try {
        if (this.cloudPushTimer) {
          clearTimeout(this.cloudPushTimer);
          this.cloudPushTimer = null;
        }
        const result = await this.pushCloudConfig(req.body?.productKey || null);
        return res.json({ status: "success", ...result });
      } catch (err) {
        return res.status(502).json({ status: "error", message: err?.message || "Gagal menyimpan setting ke Cloud." });
      }
    });

    router.get("/auth/status", (_req, res) => {
      return res.json({
        status: "success",
        authenticated: Boolean(this.authSession?.user),
        username: this.authSession?.user?.username || null,
        tiktok_username: this.authSession?.tiktok_username || null,
        tiktok_bind_locked: Boolean(this.authSession?.user?.tiktok_bind_locked),
        syncedAt: this.authSession?.syncedAt || null,
        lastConnectBlockError: this.authSession?.lastConnectBlockError || null,
      });
    });

    router.post("/live/verify-connect", async (req, res) => {
      const target = normalizeTikTokTarget(req.body?.target || req.body?.username || "");
      const connector = req.body?.connector || "indofinity";
      const result = await this.verifyLiveConnect({
        target,
        connector,
        ticket: req.body?.ticket || null,
      });
      if (!result.allowed) {
        return res.status(result.code === "SERVER_UNREACHABLE" ? 503 : 403).json({
          status: "blocked",
          allowed: false,
          code: result.code,
          message: result.message,
          boundTikTok: this.authSession?.tiktok_username || null,
        });
      }
      return res.json({
        status: "success",
        allowed: true,
        target: result.target,
        expiresAt: result.expiresAt || null,
      });
    });

    // ================= SA CHAOS PES SERIES REST ROUTES =================
    router.get("/pes/registry", (_req, res) => {
      res.json({ ok: true, registry: getRegistrySnapshot() });
    });

    router.get("/pes/state", (_req, res) => {
      res.json({
        ok: true,
        license: pesLicenseService.getState(),
        engine: pesEngineService.getState(),
      });
    });

    router.post("/pes/verify-login", async (req, res) => {
      const owner = req.body?.owner || "";
      const product = req.body?.product || req.body?.productId || "";
      const result = await pesLicenseService.verifyLogin(owner, product);
      res.status(result.ok ? 200 : 400).json(result);
    });

    router.post("/pes/verify-product", async (req, res) => {
      const productId = req.body?.productId || req.body?.product || "";
      const owner = req.body?.owner || "";
      const result = await pesLicenseService.verifyProduct(productId, owner);
      res.status(result.ok ? 200 : 403).json(result);
    });

    router.post("/pes/logout", async (_req, res) => {
      await pesEngineService.stopSidecar({ disconnectWs: true, waitRestoreMs: 250 });
      res.json({ ok: true, license: pesLicenseService.logout() });
    });

    router.post("/pes/start", async (req, res) => {
      const productId = req.body?.productId || req.body?.product || "";
      const skipSpawnIfMissing = Boolean(req.body?.skipSpawnIfMissing);
      const result = await pesEngineService.startProduct(productId, { skipSpawnIfMissing });
      res.status(result.ok ? 200 : (result.code === "PRODUCT_NOT_ALLOWED" ? 403 : 400)).json(result);
    });

    router.post("/pes/stop", async (_req, res) => {
      const result = await pesEngineService.stopSidecar({ disconnectWs: true, waitRestoreMs: 500 });
      res.json({ ...result, engine: pesEngineService.getState() });
    });

    router.post("/pes/download-sidecar", async (req, res) => {
      const productId = req.body?.productId || req.body?.product || "";
      const forceDownload = Boolean(req.body?.forceDownload);
      const result = await pesEngineService.ensureSidecarBinary(productId, { forceDownload });
      res.status(result.ok ? 200 : 400).json({ ...result, engine: pesEngineService.getState() });
    });

    router.post("/pes/send-effect", (req, res) => {
      const result = pesEngineService.sendEffect(req.body || {});
      res.status(result.ok ? 200 : (result.code === "PRODUCT_NOT_ALLOWED" ? 403 : 400)).json(result);
    });

    router.post("/pes/cancel-timer", (req, res) => {
      const result = pesEngineService.cancelTimer(req.body?.group);
      res.status(result.ok ? 200 : 400).json(result);
    });

    router.post("/pes/clear-timers", (_req, res) => {
      const result = pesEngineService.clearTimers();
      res.status(result.ok ? 200 : 400).json(result);
    });

    router.post("/pes/set-game-path", (req, res) => {
      const result = pesEngineService.setGamePath(req.body?.productId, req.body?.path);
      res.status(result.ok ? 200 : 400).json(result);
    });

    router.post("/pes/reload-game", (req, res) => {
      const result = pesEngineService.reloadGame(req.body?.path || "");
      res.status(result.ok ? 200 : 400).json(result);
    });

    router.post("/pes/launch-game", async (req, res) => {
      const productId = req.body?.productId || req.body?.product || "";
      const result = await pesEngineService.launchGame(productId);
      res.status(result.ok ? 200 : 400).json(result);
    });

    router.post("/pes/set-sidecar-dir", (req, res) => {
      const engine = pesEngineService.setSidecarDir(req.body?.dir || req.body?.path || "");
      res.json({ ok: true, engine });
    });

    router.post("/switch-product", async (req, res) => {
      try {
        let target = req.body?.product || req.body?.productKey || req.body?.product_key;
        if (!target) {
          return res.status(400).json({ status: "error", message: "Parameter 'product' diperlukan" });
        }
        let force = Boolean(req.body?.force);
        let metadata = req.body?.metadata || null;
        let result = await this.switchProduct(target, { force, metadata });
        return res.json(result);
      } catch (err) {
        const isForbidden = this.isLicenseLocked() && !req.body?.force;
        return res.status(isForbidden ? 403 : 500).json({
          status: isForbidden ? "forbidden" : "error",
          message: err.message,
          licensedProduct: this.licensedProduct,
          current: this.getProductCode(),
        });
      }
    });

    router.post("/set-product", async (req, res) => {
      try {
        let target = req.body?.product || req.body?.productKey || req.body?.product_key;
        if (!target) {
          return res.status(400).json({ status: "error", message: "Parameter 'product' diperlukan" });
        }
        let force = Boolean(req.body?.force);
        let metadata = req.body?.metadata || null;
        let result = await this.switchProduct(target, { force, metadata });
        return res.json(result);
      } catch (err) {
        const isForbidden = this.isLicenseLocked() && !req.body?.force;
        return res.status(isForbidden ? 403 : 500).json({
          status: isForbidden ? "forbidden" : "error",
          message: err.message,
          licensedProduct: this.licensedProduct,
          current: this.getProductCode(),
        });
      }
    });

    router.get("/logs", (req, res) => {
      res.json({
        status: "success",
        logs: logHistory || [],
      });
    });

    router.post("/clear-logs", (req, res) => {
      if (Array.isArray(logHistory)) {
        logHistory.length = 0;
      }
      res.json({
        status: "success",
        message: "Logs cleared successfully",
      });
    });

    router.get("/getconfig", (req, res) => {
      res.json(this.getConfig());
    });

    router.get("/getconfig-status", (req, res) => {
      res.json({
        status: "success",
        config: this.getConfig(),
      });
    });

    router.post("/setconfig", (req, res) => {
      let config = this.getConfig();
      let bodyData = this.normalizePayload(req.body);

      if (typeof bodyData !== "object" || bodyData == null || Array.isArray(bodyData)) {
        return res.status(400).json({ status: "error", message: "Invalid payload" });
      }

      if (bodyData.path != undefined) {
        let pathKey = String(bodyData.path || "").trim();
        if (pathKey === "") {
          return res.status(400).json({ status: "error", message: "Path cannot be empty" });
        }

        if (bodyData.value == undefined) {
          return res.status(400).json({ status: "error", message: "Value is required" });
        }

        this.setByPath(config, pathKey, this.normalizePayload(bodyData.value));
      } else {
        let partialConfig =
          bodyData.config != undefined ? this.normalizePayload(bodyData.config) : bodyData;
        if (
          typeof partialConfig !== "object" ||
          partialConfig == null ||
          Array.isArray(partialConfig) ||
          Object.keys(partialConfig).length === 0
        ) {
          return res
            .status(400)
            .json({ status: "error", message: "Config payload cannot be empty" });
        }

        config = this.deepMerge(config, partialConfig);
      }

      this.ensureConfigShape(config);
      this.writeJSON(this.configPath, config);
      this.emitUpdate("config", {
        source: "setconfig",
        config,
      });

      return res.json({ status: "success", message: "Config updated", config });
    });

    router.get("/gifts", (req, res) => {
      let gifts = this.getGiftList(true);
      return res.json(gifts);
    });

    router.get("/getgifts", (req, res) => {
      let gifts = this.getGiftList(false);
      return res.json({ status: "success", gifts });
    });

    router.get("/getgift", (req, res) => {
      let gifts = this.getGiftList(false);
      let gift = this.findGift(gifts, req.query);
      if (!gift) {
        return res.status(404).json({ status: "error", message: "Gift not found" });
      }

      return res.json({ status: "success", gift });
    });

    router.post("/setgift", (req, res) => {
      let payload = this.normalizePayload(req.body);
      let gifts = this.readJSON(this.giftsPath, []);
      if (!Array.isArray(gifts)) {
        return res.status(500).json({ status: "error", message: "Invalid gifts file structure" });
      }

      let gift = this.findGift(gifts, payload);
      if (!gift) {
        return res.status(404).json({ status: "error", message: "Gift not found" });
      }

      let effects = this.getEffectsList();
      let disableEffect = this.toBoolean(payload.disable) || this.toBoolean(payload.clear);
      let effectInput =
        payload.effectId ??
        payload.effect_id ??
        payload.effect ??
        payload.effectDescription ??
        payload.effect_description ??
        payload.run_effect;

      if (
        disableEffect ||
        effectInput == undefined ||
        String(effectInput).trim() === "" ||
        String(effectInput).trim().toLowerCase() === "disable"
      ) {
        gift.run_effect = "";
      } else if (
        String(effectInput).trim().toLowerCase() === "none" ||
        String(effectInput).trim().toLowerCase() === "no_effect"
      ) {
        gift.run_effect = "none";
      } else if (String(effectInput).trim().toLowerCase() === "random") {
        gift.run_effect = "random";
      } else if (
        String(effectInput).trim().toLowerCase() === "spinwheel" ||
        String(effectInput).trim().toLowerCase() === "wheel"
      ) {
        gift.run_effect = "spinwheel";
      } else if (String(effectInput).trim().toLowerCase() === "immune") {
        gift.run_effect = "immune";
      } else {
        let selectedEffect = this.resolveEffectByInput(effects, effectInput);
        if (!selectedEffect) {
          return res.status(404).json({ status: "error", message: "Effect not found" });
        }

        if (!selectedEffect.description) {
          return res.status(400).json({ status: "error", message: "Effect description is empty" });
        }

        gift.run_effect = selectedEffect.description;
      }

      let customLabelPayload =
        payload.custom_label ??
        payload.customLabel ??
        payload["custom-label"] ??
        payload.overlay_text ??
        payload.label;
      if (customLabelPayload !== undefined) {
        gift.custom_label = String(customLabelPayload || "").trim();
      }

      let comboPayload = payload.run_combo ?? payload.runCombo ?? payload["run-combo"];
      if (comboPayload != undefined) {
        let combo = this.normalizeComboList(comboPayload);
        let config = this.getConfig();
        let maxComboLength = ensureNumber(
          config.ComboEffect?.MaxComboLength,
          DEFAULT_COMBO_CONFIG.MaxComboLength,
        );
        combo = combo.slice(0, maxComboLength);
        gift.run_combo = combo.filter((effectId) => this.findEffectById(effects, effectId) != null);
      }

      let durationPayload =
        payload.duration ??
        payload.duration_ms ??
        payload.durationMs ??
        payload["duration-ms"] ??
        payload.effect_duration;
      if (durationPayload !== undefined) {
        let parsedDuration = parseInt(durationPayload, 10);
        gift.duration = Number.isFinite(parsedDuration) && parsedDuration > 0 ? parsedDuration : 0;
      }

      let repeatPayload =
        payload.repeat_count ??
        payload.run_count ??
        payload.repeatCount ??
        payload.runCount ??
        payload["repeat-count"] ??
        payload["run-count"];
      if (repeatPayload !== undefined) {
        let parsedRepeat = parseInt(repeatPayload, 10);
        gift.repeat_count = Number.isFinite(parsedRepeat) && parsedRepeat > 0 ? parsedRepeat : 1;
        gift.run_count = gift.repeat_count;
      }

      this.saveGifts(gifts);
      this.emitUpdate("gifts", {
        source: "setgift",
        gifts,
      });

      return res.json({ status: "success", message: "Gift updated", gift });
    });

    router.get("/effects", (req, res) => {
      return res.json(this.readEffects());
    });

    router.get("/geteffects", (req, res) => {
      return res.json({ status: "success", effects: this.readEffects() });
    });

    router.get("/exclusive-locks", (req, res) => {
      return res.json({
        status: "success",
        locks: exclusiveManager.getActiveLocks(),
      });
    });

    router.post("/update-effects", async (req, res) => {
      let syncResult = await this.syncEffectsFromGithub("manual");
      if (syncResult.status !== "success") {
        return res.status(500).json({
          status: "error",
          message: syncResult.message || "Failed to sync effect list",
        });
      }

      return res.json({
        status: "success",
        message: syncResult.changed
          ? "Effects synchronized from GitHub"
          : "Effects already up to date",
        sync: syncResult,
      });
    });

    router.get("/goal-config-effect", (req, res) => {
      let goalConfig = this.normalizeGoalConfig(
        this.readJSON(this.goalPath, { goals: [], id: "", effect: "" }),
      );
      this.writeJSON(this.goalPath, goalConfig);
      return res.json(goalConfig);
    });

    router.get("/getgoal", (req, res) => {
      let goal = this.normalizeGoalConfig(
        this.readJSON(this.goalPath, { goals: [], id: "", effect: "" }),
      );
      return res.json({ status: "success", goal });
    });

    router.post("/setgoal", (req, res) => {
      let payload = this.normalizePayload(req.body);
      if (typeof payload !== "object" || payload == null || Array.isArray(payload)) {
        return res.status(400).json({ status: "error", message: "Invalid payload" });
      }

      let goalConfig = this.normalizeGoalConfig(
        this.readJSON(this.goalPath, { goals: [], id: "", effect: "" }),
      );

      if (payload.goals != undefined) {
        let goals = this.normalizePayload(payload.goals);
        if (!Array.isArray(goals)) {
          return res.status(400).json({ status: "error", message: "goals must be array" });
        }
        goalConfig = this.normalizeGoalConfig({ goals });
      } else {
        goalConfig = this.normalizeGoalConfig(this.deepMerge(goalConfig, payload));
      }

      this.writeJSON(this.goalPath, goalConfig);
      this.emitUpdate("goal", {
        source: "setgoal",
        goal: goalConfig,
      });
      this.scheduleCloudPush("setgoal");

      return res.json({ status: "success", message: "Goal config updated", goal: goalConfig });
    });

    router.post("/handle-goal-config", (req, res) => {
      let incomingGoals = [];
      if (req.body["goals"] != undefined) {
        try {
          incomingGoals =
            typeof req.body["goals"] === "string"
              ? JSON.parse(req.body["goals"])
              : req.body["goals"];
        } catch (error) {
          return res.status(400).json({ status: "error", message: "Invalid goals payload" });
        }

        if (!Array.isArray(incomingGoals)) {
          return res.status(400).json({ status: "error", message: "Invalid goals payload" });
        }
      } else if (req.body["run-effect"] != undefined) {
        incomingGoals = [{ name: "Goal 1", id: req.body["run-effect"] }];
      }

      let effectList = this.getEffectsList();
      let sanitizedGoals = [];
      let usedKeys = new Set();

      for (let i = 0; i < incomingGoals.length; i++) {
        let goalItem = incomingGoals[i];
        if (!goalItem || typeof goalItem !== "object") {
          continue;
        }

        let effectId = String(goalItem.id || goalItem.effect_id || "").trim();
        if (effectId === "" || effectId === "disable") {
          continue;
        }

        let selectedEffect = this.findEffectById(effectList, effectId);
        if (!selectedEffect) {
          return res
            .status(400)
            .json({ status: "error", message: `Effect not found on goal ${i + 1}` });
        }

        if (!selectedEffect.description) {
          return res
            .status(400)
            .json({ status: "error", message: `Description problem on goal ${i + 1}` });
        }

        let goalName = String(goalItem.name || "").trim() || `Goal ${sanitizedGoals.length + 1}`;
        let keyBase = this.toGoalKey(goalItem.key || goalName, sanitizedGoals.length + 1);
        let key = keyBase;
        let suffix = 2;
        while (usedKeys.has(key)) {
          key = `${keyBase}-${suffix}`;
          suffix++;
        }
        usedKeys.add(key);

        sanitizedGoals.push({
          name: goalName,
          key,
          id: selectedEffect.id,
          effect: selectedEffect.name,
        });
      }

      let goalConfig = this.normalizeGoalConfig({ goals: sanitizedGoals });
      this.writeJSON(this.goalPath, goalConfig);
      this.emitUpdate("goal", {
        source: "handle-goal-config",
        goal: goalConfig,
      });
      this.scheduleCloudPush("handle-goal-config");

      return res.json({ status: "success", goals: goalConfig.goals });
    });

    const getSpinwheelData = (req, res) => {
      let spinwheel = this.readJSON(this.spinwheelPath, { effects: [], settings: {} });
      if (!spinwheel || typeof spinwheel !== "object") {
        spinwheel = { effects: [], settings: { ...DEFAULT_SPINWHEEL_SETTINGS } };
      }
      return res.json({
        effects: Array.isArray(spinwheel.effects) ? spinwheel.effects : [],
        settings: { ...DEFAULT_SPINWHEEL_SETTINGS, ...(spinwheel.settings || {}) },
      });
    };

    router.get("/spinnwheel-effects", getSpinwheelData);
    router.get("/spinwheel-effects", getSpinwheelData);

    router.post("/handle-spinwheel-config", (req, res) => {
      let currentSpinwheel = this.readJSON(this.spinwheelPath, { effects: [], settings: {} });
      let effects = currentSpinwheel.effects || [];

      if (req.body["effects"] != undefined) {
        try {
          effects =
            typeof req.body["effects"] === "string"
              ? JSON.parse(req.body["effects"])
              : req.body["effects"];
        } catch (error) {
          return res.status(400).json({ status: "error", message: "Invalid effects payload" });
        }
      }

      if (!Array.isArray(effects)) {
        return res.status(400).json({ status: "error", message: "Invalid effects payload" });
      }

      let effectList = this.getEffectsList();
      let sanitized = effects
        .map((item) => {
          let effectId = String(item?.id || item?.effect_id || "").trim();
          if (effectId === "") {
            return null;
          }

          let selectedEffect = this.findEffectById(effectList, effectId);
          let customLabel = String(item?.custom_label || item?.customLabel || item?.custom_name || "").trim();
          let displayName = String(item?.name || "").trim();

          if (!selectedEffect) {
            if (effectList.length > 0) {
              return null;
            }
            let fallbackName = customLabel || displayName || effectId;
            let fallbackEntry = {
              id: effectId,
              name: fallbackName,
            };
            if (customLabel) {
              fallbackEntry.custom_label = customLabel;
            }
            return fallbackEntry;
          }

          let defaultName = String(selectedEffect.name || "").trim();
          let finalCustomLabel =
            (customLabel && customLabel !== defaultName ? customLabel : "") ||
            (displayName && displayName !== defaultName ? displayName : "");
          let finalName = finalCustomLabel || defaultName;

          let entry = {
            id: selectedEffect.id,
            name: finalName,
          };
          if (finalCustomLabel) {
            entry.custom_label = finalCustomLabel;
          }
          return entry;
        })
        .filter((item) => item != null);

      let nextSettings = { ...DEFAULT_SPINWHEEL_SETTINGS, ...(currentSpinwheel.settings || {}) };
      if (req.body["settings"] != undefined) {
        try {
          let parsedSettings =
            typeof req.body["settings"] === "string"
              ? JSON.parse(req.body["settings"])
              : req.body["settings"];
          if (parsedSettings && typeof parsedSettings === "object") {
            nextSettings = { ...nextSettings, ...parsedSettings };
          }
        } catch (e) {
          // ignore error
        }
      }

      if (nextSettings.minDiamonds !== undefined) {
        nextSettings.minDiamonds = Math.max(1, parseInt(nextSettings.minDiamonds, 10) || 1);
      }

      let spinwheel = { effects: sanitized, settings: nextSettings };
      this.saveSpinwheelConfig(spinwheel);
      this.emitUpdate("spinwheel", {
        source: "handle-spinwheel-config",
        spinwheel,
      });
      this.scheduleCloudPush("handle-spinwheel-config");

      return res.json({ status: "success", spinwheel });
    });

    router.post("/spinwheel/spin", (req, res) => {
      let options = {
        username: req.body["username"] || req.body["user"] || "Streamer",
        nickname: req.body["nickname"] || req.body["name"] || "Streamer",
        giftName: req.body["giftName"] || req.body["gift"] || "",
        source: req.body["source"] || "manual",
        forceTargetIndex: req.body["targetIndex"] !== undefined ? parseInt(req.body["targetIndex"], 10) : undefined,
      };

      let result = this.triggerSpinwheel(options);
      if (result.error) {
        return res.status(400).json({ status: "error", message: result.error });
      }
      return res.json({ status: "success", ...result });
    });

    router.post("/spinwheel/execute", (req, res) => {
      let spinId = req.body["spinId"] || req.body["spin_id"];
      let effectId = req.body["effectId"] || req.body["effect_id"] || req.body["id"];
      let user = {
        username: req.body["username"] || req.body["user"] || "Spinwheel",
        nickname: req.body["nickname"] || req.body["name"] || "Spinwheel",
      };

      let result = this.confirmSpinwheelExecution(spinId, effectId, user, false);
      return res.json(result);
    });

    router.get("/immune/status", (req, res) => {
      let active = Boolean(global.isImmuneActive && global.isImmuneActive());
      let remainingMs = global.getImmuneRemainingMs ? global.getImmuneRemainingMs() : 0;
      return res.json({
        status: "success",
        active,
        remainingMs,
        durationMs: global.immuneDuration || 0,
        expiresAt: global.immuneUntil || 0,
      });
    });

    router.post("/immune/trigger", (req, res) => {
      let durationMs = parseInt(req.body["duration"] || req.body["durationMs"] || req.body["duration_ms"], 10);
      let config = this.getConfig();
      if (!Number.isFinite(durationMs) || durationMs <= 0) {
        durationMs = Number(config.General?.ImmuneDuration || 30000);
      }
      let result = null;
      if (global.TiktokHandler && typeof global.TiktokHandler.activateImmune === "function") {
        result = global.TiktokHandler.activateImmune(durationMs, { username: "Manual Trigger", nickname: "Dashboard/Debug" });
      } else {
        global.immuneUntil = Date.now() + durationMs;
        global.immuneDuration = durationMs;
        result = { active: true, durationMs, expiresAt: global.immuneUntil };
      }
      return res.json({ status: "success", ...result });
    });

    router.post("/immune/cancel", (req, res) => {
      global.immuneUntil = 0;
      global.immuneDuration = 0;
      if (global.immuneTimer) {
        clearTimeout(global.immuneTimer);
        global.immuneTimer = null;
      }
      this.broadcastEvent("immune-status", {
        active: false,
        durationMs: 0,
        remainingMs: 0,
        expiresAt: 0,
        timestamp: new Date().toISOString(),
      });
      console.log("[IMMUNE] Mode Immune dibatalkan secara manual.");
      return res.json({ status: "success", active: false });
    });

    router.post(["/execute-effect", "/debug/execute-effect"], (req, res) => {
      let effectId = req.body["effectId"] || req.body["effect_id"] || req.body["id"];
      let duration = req.body["duration"];
      let username = req.body["username"] || req.body["user"] || "Debug Menu";
      let nickname = req.body["nickname"] || req.body["name"] || "Debug Menu";

      if (!effectId) {
        return res.status(400).json({ status: "error", message: "Effect ID is required" });
      }

      let effectList = this.getEffectsList();
      let effect = this.findEffectById(effectList, effectId);
      if (!effect) {
        effect = effectList.find((e) =>
          String(e.id) === String(effectId) ||
          String(e.name || "").toLowerCase() === String(effectId).toLowerCase() ||
          String(e.description || "").toLowerCase() === String(effectId).toLowerCase()
        );
      }

      if (!effect) {
        return res.status(404).json({ status: "error", message: `Effect '${effectId}' not found` });
      }

      let effectToRun = { ...effect };
      if (duration && Number(duration) > 0) {
        effectToRun.duration = Number(duration);
      }

      let user = {
        username,
        nickname,
        source: "debug_menu",
      };

      if (typeof this.updateCallbacks.executeEffect === "function") {
        try {
          this.updateCallbacks.executeEffect(effectToRun, user);
          this.broadcastEvent("effect-executed", {
            effect: effectToRun,
            user,
            timestamp: new Date().toISOString(),
          });
          console.log(`[DebugMenu] Executed effect: ${effectToRun.name || effectToRun.description} (ID: ${effectToRun.id})`);
          return res.json({
            status: "success",
            message: `Efek '${effectToRun.name || effectToRun.description}' berhasil dijalankan!`,
            effect: effectToRun,
          });
        } catch (err) {
          return res.status(500).json({ status: "error", message: err.message });
        }
      } else {
        return res.status(500).json({ status: "error", message: "Execution handler tidak terdaftar" });
      }
    });

    router.get(["/excluded-effects", "/get-excluded-effects"], (req, res) => {
      let productKey = req.query.product || req.query.productKey;
      let exclusions = this.getExcludedEffects(productKey);
      return res.json({
        status: "success",
        product: productKey || this.getProductCode(),
        excludedEffects: exclusions,
        totalExcluded: exclusions.length,
      });
    });

    router.post(["/handle-excluded-effects", "/set-excluded-effects", "/excluded-effects"], (req, res) => {
      let raw = req.body?.excludedEffects ?? req.body?.effects ?? req.body?.excluded ?? req.body;
      let list = [];
      if (typeof raw === "string") {
        try {
          list = JSON.parse(raw);
        } catch {
          list = raw.split(",").map((s) => s.trim()).filter(Boolean);
        }
      } else if (Array.isArray(raw)) {
        list = raw;
      } else if (raw && Array.isArray(raw.excludedEffects)) {
        list = raw.excludedEffects;
      }

      // Normalisasi ke array of string IDs
      let normalized = list
        .map((item) => (typeof item === "object" && item ? item.id || item.name : item))
        .map((id) => String(id || "").trim())
        .filter((id) => id !== "");

      // Hilangkan duplikat
      normalized = Array.from(new Set(normalized));

      let productKey = req.body?.product || req.body?.productKey || this.getProductCode();
      this.saveExcludedEffects(normalized, productKey);

      this.emitUpdate("excluded-effects", {
        source: "handle-excluded-effects",
        product: productKey,
        excludedEffects: normalized,
      });
      this.scheduleCloudPush("handle-excluded-effects", 150, productKey);

      console.log(`[LocalConfig] Saved ${normalized.length} excluded effects for product ${productKey}`);
      return res.json({
        status: "success",
        message: "Daftar pengecualian Random Effect berhasil disimpan!",
        product: productKey,
        excludedEffects: normalized,
        totalExcluded: normalized.length,
      });
    });

    router.get(["/vote-config", "/get-vote-config"], (req, res) => {
      let voteConfig = this.getVoteConfig();
      return res.json({ status: "success", data: voteConfig });
    });

    router.post("/handle-vote-config", (req, res) => {
      let currentVoteConfig = this.getVoteConfig();
      let body = req.body || {};

      let parsedSettings = {};
      if (typeof body.settings === "object" && body.settings !== null) {
        parsedSettings = body.settings;
      } else if (typeof body.settings === "string") {
        try {
          parsedSettings = JSON.parse(body.settings);
        } catch (e) {
          parsedSettings = {};
        }
      }

      let parsedGiftPoints = null;
      if (Array.isArray(body.giftPoints)) {
        parsedGiftPoints = body.giftPoints;
      } else if (typeof body.giftPoints === "string") {
        try {
          parsedGiftPoints = JSON.parse(body.giftPoints);
        } catch (e) {
          parsedGiftPoints = null;
        }
      }

      // Merge settings
      let nextSettings = { ...currentVoteConfig.settings, ...parsedSettings };

      if (body["enabled"] !== undefined) {
        nextSettings.enabled = body["enabled"] === true || body["enabled"] === "true";
      } else if (body["enable-vote"] !== undefined) {
        nextSettings.enabled = body["enable-vote"] === true || body["enable-vote"] === "true";
      }

      if (body["cooldown"] !== undefined) {
        let cd = parseInt(body["cooldown"], 10);
        if (Number.isFinite(cd) && cd > 0) nextSettings.cooldown = cd;
      } else if (body["vote-cooldown"] !== undefined) {
        let cd = parseInt(body["vote-cooldown"], 10);
        if (Number.isFinite(cd) && cd > 0) nextSettings.cooldown = cd;
      }

      if (body["chatVotePoints"] !== undefined) {
        let pt = parseInt(body["chatVotePoints"], 10);
        if (Number.isFinite(pt) && pt > 0) nextSettings.chatVotePoints = pt;
      }

      if (body["allowRepeatGifts"] !== undefined) {
        nextSettings.allowRepeatGifts = body["allowRepeatGifts"] === true || body["allowRepeatGifts"] === "true";
      }

      if (body["multiplyByStreak"] !== undefined) {
        nextSettings.multiplyByStreak = body["multiplyByStreak"] === true || body["multiplyByStreak"] === "true";
      }

      let nextGiftPoints = Array.isArray(parsedGiftPoints) ? parsedGiftPoints : currentVoteConfig.giftPoints;
      let sanitizedGiftPoints = (nextGiftPoints || []).map((item) => ({
        giftId: Number(item.giftId || item.id || 0),
        giftName: String(item.giftName || item.name || "").trim(),
        target: String(item.target || "1").trim(),
        points: Math.max(1, parseInt(item.points || 1, 10)),
        multiplyByCount: item.multiplyByCount !== false && item.multiplyByCount !== "false",
      })).filter((item) => item.giftId > 0 || item.giftName.length > 0);

      let finalVoteConfig = {
        settings: nextSettings,
        giftPoints: sanitizedGiftPoints,
      };

      this.writeJSON(this.voteConfigPath, finalVoteConfig);

      // Sync with Tiktok general config
      let config = this.getConfig();
      if (config.Tiktok) {
        config.Tiktok.TiktokVoteEnable = Boolean(nextSettings.enabled);
        config.Tiktok.TiktokVoteCooldown = Number(nextSettings.cooldown) || 30000;
        this.writeJSON(this.configPath, config);
        this.emitUpdate("config", {
          source: "handle-vote-config",
          config,
        });
      }

      if (global.TiktokHandler) {
        if (typeof global.TiktokHandler.reloadConfigFromGeneral === "function") {
          global.TiktokHandler.reloadConfigFromGeneral();
        }
        if (typeof global.TiktokHandler.reloadVoteConfig === "function") {
          global.TiktokHandler.reloadVoteConfig();
        }
        if (typeof global.TiktokHandler.broadcastVoteToSSE === "function") {
          global.TiktokHandler.broadcastVoteToSSE(true);
        }
      }

      this.emitUpdate("vote-config", {
        source: "handle-vote-config",
        voteConfig: finalVoteConfig,
      });
      this.scheduleCloudPush("handle-vote-config");

      return res.json({ status: "success", data: finalVoteConfig });
    });

    router.post("/vote/reset", (req, res) => {
      if (global.TiktokHandler && typeof global.TiktokHandler.resetVoteRound === "function") {
        global.TiktokHandler.resetVoteRound();
        return res.json({ status: "success", message: "Putaran vote berhasil di-reset" });
      }
      return res.json({ status: "error", message: "TikTok Handler belum aktif" });
    });

    router.post("/vote/start", (req, res) => {
      if (global.TiktokHandler && typeof global.TiktokHandler.forceStartVote === "function") {
        global.TiktokHandler.forceStartVote();
        return res.json({ status: "success", message: "Voting berhasil dimulai" });
      }
      return res.json({ status: "error", message: "TikTok Handler belum aktif" });
    });

    router.get("/logs", (req, res) => {
      return res.json({ status: "success", logs: logHistory });
    });

    router.get("/check-audio-path", (req, res) => {
      let config = this.getConfig();
      let audioPath = String(config.General?.GTA_PATH || "") + "\\ChaosMod\\audio";

      if (audioPath !== "\\ChaosMod\\audio" && existsSync(audioPath)) {
        return res.json({ status: "success", path: audioPath });
      }

      return res.json({ status: "error", message: "Audio path not found" });
    });

    router.get("/get-audio-effect", (req, res) => {
      let config = this.getConfig();
      let audioPath = String(config.General?.GTA_PATH || "") + "\\ChaosMod\\audio";

      if (audioPath !== "\\ChaosMod\\audio" && existsSync(audioPath)) {
        let files = readdirSync(audioPath).filter((fileName) => {
          return (
            fileName.endsWith(".mp3") || fileName.endsWith(".ogg") || fileName.endsWith(".wav")
          );
        });

        return res.json({ status: "success", files });
      }

      return res.json({ status: "error", message: "Audio path not found" });
    });

    router.post("/select-gta-path", async (req, res) => {
      let gtaPath = await SelectGTASA();
      if (gtaPath && gtaPath !== "empty") {
        const { product: detectedRaw, cleanPath, exePath } = detectProductFromGamePath(gtaPath);
        let config = this.getConfig();
        config.General = config.General || {};
        config.General.GTA_PATH = cleanPath;
        const detectedProduct =
          detectedRaw !== PRODUCT_KEYS.UNKNOWN ? detectedRaw : this.getProductCode() || PRODUCT_KEYS.CLASSIC;

        config.General.ProductPaths = config.General.ProductPaths || {};
        config.General.ProductPaths[detectedProduct] = cleanPath;
        this.writeJSON(this.configPath, config);
        if (detectedProduct === PRODUCT_KEYS.DE) {
          syncChaosModIni(cleanPath, { trafficDensity: config.General.TrafficDensity });
        }

        // If a PES executable was chosen, also save its path in pesEngineService for Reload Game
        const detectedPesId = normalizePesProductId(detectedProduct);
        if (detectedPesId && exePath) {
          pesEngineService.setGamePath(detectedPesId, exePath);
        }

        // Auto-verify token.txt from this game folder if it exists (non-PES games)
        let tokenValidated = false;
        let tokenFilePath = path.join(cleanPath, "ChaosMod", "token.txt");
        if (!detectedPesId && existsSync(tokenFilePath)) {
          try {
            let tokenVal = readFileSync(tokenFilePath, "utf8").trim();
            if (tokenVal) {
              const response = await axios.get(
                `https://updater.sa-chaos.my.id/check.php?token=${encodeURIComponent(tokenVal)}`,
                { headers: { "User-Agent": OFFICIAL_USER_AGENT } }
              );
              if (response.data && response.data.status !== "error") {
                this.applyApiLicense(response.data);
                tokenValidated = true;
                const detectedOwner = response.data.owner || null;
                global.legacyV1TokenSession = {
                  validated: true,
                  owner: detectedOwner,
                  expiredAt: response.data.expired_at || response.data.expired_timestamp || null,
                  validatedAt: new Date().toISOString(),
                };
                if (detectedOwner) {
                  global.tokenOwner = detectedOwner;
                  if (global.TiktokHandler) {
                    global.TiktokHandler.setTokenOwner(detectedOwner);
                  }
                }
              }
            }
          } catch (err) {
            console.warn("[LocalConfig] Auto token verification from game path warning:", err.message);
          }
        }

        await this.switchProduct(detectedProduct, { force: true }).catch((err) =>
          console.warn("[LocalConfig] Product switch error on select-gta-path:", err.message)
        );

        let serialHwidResult = null;
        if (!detectedPesId && isGtaProductCode(detectedProduct)) {
          serialHwidResult = await this.provisionGtaSerialHwid(cleanPath, detectedProduct).catch((err) => {
            console.warn("[LocalConfig] GTA SerialKeyGenerator error on select-gta-path:", err?.message || err);
            return { ok: false, error: err?.message || "Failed to run SerialKeyGenerator" };
          });
        }

        return res.json({
          status: "success",
          path: cleanPath,
          product: detectedProduct,
          tokenValidated,
          gtaSerialHwid: serialHwidResult?.ok ? serialHwidResult.hwid : null,
        });
      }

      return res.json({ status: "error", message: "Game Path not found" });
    });

    router.post("/gta-serial-hwid", async (req, res) => {
      try {
        const cfg = this.getConfig();
        const gtaPath = String(req.body?.gtaPath || cfg?.General?.GTA_PATH || "").trim();
        const productCode = String(req.body?.product || this.getProductCode() || "").trim();
        if (!gtaPath || gtaPath === "empty") {
          return res.status(400).json({ status: "error", message: "GTA Path belum diatur." });
        }
        if (!isGtaProductCode(productCode)) {
          return res.status(400).json({ status: "error", message: "SerialKeyGenerator hanya untuk GTA (Classic, DE, VC)." });
        }
        const result = await this.provisionGtaSerialHwid(gtaPath, productCode, {
          force: true,
          forceDownload: Boolean(req.body?.forceDownload),
        });
        return res.json({ status: "success", ...result });
      } catch (err) {
        return res.status(500).json({ status: "error", message: err?.message || "Gagal menjalankan SerialKeyGenerator." });
      }
    });



    router.get("/tiktok-provider/status", async (req, res) => {
      try {
        const forceRefresh = String(req.query?.refresh || "").toLowerCase() === "true";
        const apiBaseUrl = this.authSession?.apiBaseUrl || process.env.SA_CHAOS_API_URL || "https://api.sa-chaos.id";
        if (global.TikTokProviderManager) {
          await global.TikTokProviderManager.refreshSigningServers({
            apiBaseUrl,
            force: forceRefresh,
            timeoutMs: 2500,
          }).catch(() => {});
        } else {
          await refreshSigningServers({
            apiBaseUrl,
            force: forceRefresh,
            timeoutMs: 2500,
          }).catch(() => {});
        }

        const cfg = this.getConfig();
        const serverId = cfg?.Tiktok?.SigningServer || DEFAULT_SIGNING_SERVER;
        const serverObj = resolveSigningServer(serverId);
        const status = global.TikTokProviderManager
          ? global.TikTokProviderManager.getStatus()
          : {
              selectedProvider: cfg?.Tiktok?.Provider || DEFAULT_PROVIDER,
              defaultProvider: DEFAULT_PROVIDER,
              fallbackProvider: FALLBACK_PROVIDER,
              providerRole: (cfg?.Tiktok?.Provider || DEFAULT_PROVIDER) === TIKTOK_PROVIDERS.INDOFINITY ? "manual_fallback" : "primary",
              channel: (cfg?.Tiktok?.Provider || DEFAULT_PROVIDER) === TIKTOK_PROVIDERS.INDOFINITY ? "IndoFinity (Fallback)" : "SA-CHAOS Signer (Default)",
              isCustomBeta: (cfg?.Tiktok?.Provider || DEFAULT_PROVIDER) === TIKTOK_PROVIDERS.CUSTOM_BETA,
              signingServer: serverObj.name,
              signingServerId: serverObj.id,
              signingServerUrl: serverObj.url,
              availableSigningServers: getSigningServersList(),
              autoFallbackEnabled: cfg?.Tiktok?.AutoFallbackIndofinity !== false,
              fallbackActive: false,
              fallbackReason: null,
              roomStatus: "unknown",
              connectionStatus: "disconnected",
              isAuthenticated: globalTikTokAuthManager.isAuthenticated(),
              signerAuthenticated: globalTikTokAuthManager.isAuthenticated(),
              connectedAs: globalTikTokAuthManager.getConnectedAs() || "",
            };
        return res.json({ status: "success", data: status });
      } catch (err) {
        return res.status(500).json({ status: "error", message: err.message });
      }
    });

    router.post("/tiktok-provider/switch", async (req, res) => {
      try {
        const target = req.body?.provider;
        const clean = String(target).toLowerCase() === "indofinity" ? TIKTOK_PROVIDERS.INDOFINITY : TIKTOK_PROVIDERS.CUSTOM_BETA;
        if (global.TikTokProviderManager) {
          await global.TikTokProviderManager.setProvider(clean);
        } else {
          const cfg = this.getConfig();
          if (!cfg.Tiktok) cfg.Tiktok = {};
          if (!cfg.General) cfg.General = {};
          cfg.Tiktok.Provider = clean;
          cfg.General.TiktokProvider = clean;
          cfg.Tiktok.TiktokUseIndofinity = clean === TIKTOK_PROVIDERS.INDOFINITY;
          this.writeJSON(this.configPath, cfg);
        }
        return res.json({
          status: "success",
          provider: clean,
          data: global.TikTokProviderManager ? global.TikTokProviderManager.getStatus() : null,
        });
      } catch (err) {
        return res.status(500).json({ status: "error", message: err.message });
      }
    });

    router.post("/tiktok-provider/config", async (req, res) => {
      try {
        const { signingServer, autoFallbackEnabled, provider } = req.body || {};
        const cfg = this.getConfig();
        if (!cfg.Tiktok) cfg.Tiktok = {};
        if (!cfg.General) cfg.General = {};

        if (signingServer !== undefined) {
          const cleanServer = String(signingServer).trim().toLowerCase();
          const serversMap = getSigningServersMap();
          if (!serversMap[cleanServer] || serversMap[cleanServer].status !== "active") {
            return res.status(400).json({
              status: "error",
              message: `Signing server "${cleanServer}" tidak tersedia atau belum aktif.`,
            });
          }
          cfg.Tiktok.SigningServer = cleanServer;
          if (global.TikTokProviderManager) {
            global.TikTokProviderManager.setSigningServer(cleanServer, { saveConfig: false });
          }
        }

        if (autoFallbackEnabled !== undefined) {
          const enabled = autoFallbackEnabled === true || autoFallbackEnabled === "true";
          cfg.Tiktok.AutoFallbackIndofinity = enabled;
          if (global.TikTokProviderManager) {
            global.TikTokProviderManager.setAutoFallback(enabled, { saveConfig: false });
          }
        }

        if (provider !== undefined) {
          const cleanProvider =
            String(provider).toLowerCase() === "indofinity"
              ? TIKTOK_PROVIDERS.INDOFINITY
              : TIKTOK_PROVIDERS.CUSTOM_BETA;
          cfg.Tiktok.Provider = cleanProvider;
          cfg.General.TiktokProvider = cleanProvider;
          cfg.Tiktok.TiktokUseIndofinity = cleanProvider === TIKTOK_PROVIDERS.INDOFINITY;
          if (global.TikTokProviderManager) {
            await global.TikTokProviderManager.setProvider(cleanProvider, { saveConfig: false });
          }
        }

        this.ensureConfigShape(cfg);
        this.writeJSON(this.configPath, cfg);
        this.emitUpdate("config", { source: "tiktok-provider-config", config: cfg });

        return res.json({
          status: "success",
          data: global.TikTokProviderManager ? global.TikTokProviderManager.getStatus() : null,
        });
      } catch (err) {
        return res.status(500).json({ status: "error", message: err.message });
      }
    });

    router.post("/tiktok-provider/retry-signer", async (_req, res) => {
      try {
        const data = global.TikTokProviderManager
          ? await global.TikTokProviderManager.retryPrimarySigner()
          : null;
        return res.json({ status: "success", data });
      } catch (err) {
        return res.status(500).json({ status: "error", message: err.message });
      }
    });

    router.get("/tiktok-auth/status", (req, res) => {
      try {
        return res.json({
          status: "success",
          data: {
            authenticated: globalTikTokAuthManager.isAuthenticated(),
            connectedAs: globalTikTokAuthManager.getConnectedAs(),
            authState: globalTikTokAuthManager.authState,
          },
        });
      } catch (err) {
        return res.status(500).json({ status: "error", message: err.message });
      }
    });

    router.post("/tiktok-auth/login", async (req, res) => {
      try {
        const result = await globalTikTokAuthManager.openLoginWindow(global.mainWindowInstance);
        return res.json({ status: "success", result });
      } catch (err) {
        return res.status(500).json({ status: "error", message: err.message });
      }
    });

    router.post("/tiktok-auth/logout", async (req, res) => {
      try {
        await globalTikTokAuthManager.clearSession();
        if (global.TikTokProviderManager && global.TikTokProviderManager.getProvider() === TIKTOK_PROVIDERS.CUSTOM_BETA) {
          global.TikTokProviderManager.customConnector.disconnect();
        }
        return res.json({ status: "success", message: "TikTok session cleared." });
      } catch (err) {
        return res.status(500).json({ status: "error", message: err.message });
      }
    });

    router.get("/indofinity/status", async (req, res) => {
      try {
        const force = req.query.force === "true" || req.query.refresh === "true";
        const latest = getLatestHeartbeatData();

        let data = latest;
        if (force || !latest || latest.lastCheck === 0) {
          data = await runHeartbeatCheck({ config: this.getConfig() });
        }

        return res.json({
          status: "success",
          data: {
            ok: Boolean(data.ok),
            connected: Boolean(data.connected),
            live: Boolean(data.live),
            uniqueId: data.uniqueId || "",
            loggedIn: Boolean(data.loggedIn),
            tokenOwner: data.owner || "",
            verification: {
              match: Boolean(data.matched),
              message: data.verificationMessage || "",
              owner: data.owner || "",
              currentUser: data.uniqueId || ""
            },
            lastCheck: data.lastCheck,
            error: data.error || null,
            raw: data.raw || null
          }
        });
      } catch (err) {
        return res.json({
          status: "error",
          message: err.message
        });
      }
    });

    router.get("/heartbeat", (req, res) => {
      res.json({
        status: "success",
        heartbeat: getLatestHeartbeatData()
      });
    });

    router.post("/heartbeat/check", async (req, res) => {
      try {
        const result = await runHeartbeatCheck({ config: this.getConfig() });
        res.json({
          status: "success",
          heartbeat: result
        });
      } catch (e) {
        res.status(500).json({ status: "error", message: e.message });
      }
    });

    router.get("/tiktok-vote/status", (req, res) => {
      if (global.TiktokHandler && typeof global.TiktokHandler.getVoteSnapshot === "function") {
        return res.json({ status: "success", data: global.TiktokHandler.getVoteSnapshot() });
      }
      const config = this.getConfig();
      return res.json({
        status: "success",
        data: {
          enabled: Boolean(config.Tiktok?.TiktokVoteEnable),
          mode: "Cooldown",
          remaining: 0,
          cooldown: config.Tiktok?.TiktokVoteCooldown || 30000,
          effects: [],
          votes: [0, 0, 0],
          percentages: [0, 0, 0],
          totalVotes: 0,
          winningIndex: 0,
          winningEffect: "",
          lastWinner: "",
          timestamp: Date.now()
        }
      });
    });

    router.post("/indofinity/detect-token", async (req, res) => {
      try {
        const result = extractIndofinityToken();
        if (result && result.token) {
          return res.json({
            status: "success",
            token: result.token,
            source: result.source,
            strategy: result.strategy
          });
        }
        return res.json({
          status: "not_found",
          message: "Token tidak ditemukan di LevelDB IndoFinity."
        });
      } catch (err) {
        return res.json({
          status: "error",
          message: err.message
        });
      }
    });

    router.post("/indofinity/launch", async (req, res) => {
      try {
        const result = launchIndofinityApp();
        if (result.ok) {
          return res.json({ status: "success", message: "IndoFinity sedang dibuka...", path: result.path });
        }
        return res.json({ status: "not_found", message: result.error || "Aplikasi IndoFinity tidak ditemukan." });
      } catch (err) {
        return res.json({ status: "error", message: err.message });
      }
    });

    router.post("/validate-token", async (req, res) => {
      let config = this.getConfig();
      let gtaPath = String(config.General?.GTA_PATH || "").trim();

      if (!gtaPath || gtaPath === "empty") {
        return res.json({ status: "missing_gta_path", message: "GTA Path is not set." });
      }

      let manualToken = req.body?.manualToken;
      let tokenValue = "";
      let tokenFilePath = path.join(gtaPath, "ChaosMod", "token.txt");

      if (manualToken) {
        tokenValue = String(manualToken).trim();
        try {
          if (!existsSync(path.join(gtaPath, "ChaosMod"))) {
            mkdirSync(path.join(gtaPath, "ChaosMod"), { recursive: true });
          }
          writeFileSync(tokenFilePath, tokenValue, "utf8");
        } catch (e) {
          console.error("Failed to write token file", e);
        }
      } else {
        if (!existsSync(tokenFilePath)) {
          return res.json({ status: "invalid", message: "Token file not found in GTA Path." });
        }
        try {
          tokenValue = readFileSync(tokenFilePath, "utf8").trim();
        } catch (e) {
          return res.json({ status: "invalid", message: "Failed to read token file." });
        }
      }

      if (!tokenValue) {
        return res.json({ status: "invalid", message: "Token is empty." });
      }

      try {
        const response = await axios.get(`https://updater.sa-chaos.my.id/check.php?token=${encodeURIComponent(tokenValue)}`, {
          headers: { "User-Agent": OFFICIAL_USER_AGENT }
        });
        if (response.data && response.data.status === "error") {
          return res.json({ status: "invalid", message: response.data.message || "Invalid Token." });
        }
        
        let expiredAt = null;
        let owner = null;
        if (response.data) {
          expiredAt = response.data.expired_at || response.data.expired_timestamp || null;
          owner = response.data.owner || null;
        }

        if (owner) {
          global.tokenOwner = owner;
        }

        // Apply API License: extract edition / version and enforce multi-product switch
        const licenseInfo = this.applyApiLicense(response.data);
        if (
          licenseInfo &&
          licenseInfo.licensedProduct &&
          licenseInfo.licensedProduct !== PRODUCT_KEYS.UNKNOWN &&
          licenseInfo.licensedProduct !== "ALL"
        ) {
          const currentProd = this.getProductCode();
          if (currentProd !== licenseInfo.licensedProduct) {
            console.log(
              `[LocalConfig] Token license authorizes product ${licenseInfo.licensedProduct} (edition: ${licenseInfo.edition}). Auto-switching from ${currentProd}...`
            );
            await this.switchProduct(licenseInfo.licensedProduct, { force: true }).catch((err) =>
              console.warn("[LocalConfig] Auto-switch on token validation warning:", err.message)
            );
          }
        }

        // Check if current live user is detected and matches owner
        const currentLiveUser = global.TiktokHandler?.indofinityStatus?.uniqueId || "";
        const verification = verifyTokenOwner(owner, currentLiveUser);
        if (!verification.match) {
          if (global.TiktokHandler) {
            global.TiktokHandler.setOwnerMismatch(true, verification.message);
          }
          return res.json({
            status: "owner_mismatch",
            message: verification.message,
            owner: owner,
            currentLiveUser: currentLiveUser,
            expired_at: expiredAt,
            product: this.getProductCode(),
            licensedProduct: this.licensedProduct,
            edition: this.licensedEdition,
            version: this.licensedVersion,
          });
        }
        
        global.legacyV1TokenSession = {
          validated: true,
          owner: owner || null,
          expiredAt: expiredAt || null,
          validatedAt: new Date().toISOString(),
        };

        if (owner) {
          global.tokenOwner = owner;
          if (global.TiktokHandler) {
            global.TiktokHandler.setTokenOwner(owner);
          }
        }

        if (global.TiktokHandler && !global.TiktokHandler.tiktokConnection) {
          const activeProv = config?.Tiktok?.Provider || config?.General?.TiktokProvider || TIKTOK_PROVIDERS.INDOFINITY;
          if (activeProv !== TIKTOK_PROVIDERS.CUSTOM_BETA && typeof global.TiktokHandler.SetupTiktok === "function") {
            global.TiktokHandler.SetupTiktok();
          }
        }

        return res.json({
          status: "success",
          message: "Token is valid.",
          expired_at: expiredAt,
          owner: owner,
          product: this.getProductCode(),
          licensedProduct: this.licensedProduct,
          edition: this.licensedEdition,
          version: this.licensedVersion,
        });
      } catch (err) {
        console.error("Token validation error:", err);
        return res.json({ status: "invalid", message: "Failed to connect to validation server." });
      }
    });

    router.post("/handle-general-config", async (req, res) => {
      let config = this.getConfig();
      let general = config.General;
      let prevProduct = general?.Product;
      let productChanged = false;

      if (req.body["product"] != undefined || req.body["product_key"] != undefined || req.body["Product"] != undefined) {
        let requestedProduct = req.body["product"] || req.body["product_key"] || req.body["Product"];
        let normalized = normalizeProductKey(requestedProduct);
        if (normalized !== PRODUCT_KEYS.UNKNOWN && normalized !== prevProduct) {
          if (this.isLicenseLocked() && normalized !== this.licensedProduct) {
            console.warn(
              `[LocalConfig] Manual product switch rejected: token license is locked to ${this.licensedProduct}`
            );
          } else {
            await this.switchProduct(normalized).catch((err) =>
              console.warn("[LocalConfig] Product switch warning in handle-general-config:", err.message)
            );
            productChanged = true;
            prevProduct = normalized;
          }
        }
      }

      if (req.body["port"] != undefined) {
        let value = parseInt(req.body["port"], 10);
        if (!Number.isNaN(value) && value >= 1024 && value <= 65535) {
          general.GUIWebsocketPort = value;
          this.applyActiveProductPort(prevProduct, config, { explicitPort: value });
        }
      }

      const rawGtaPath = req.body["GTA_PATH"] ?? req.body["gta_path"];
      if (rawGtaPath != undefined) {
        general.GTA_PATH = rawGtaPath;
        const { product: detected } = detectProductFromGamePath(general.GTA_PATH);
        if (detected !== PRODUCT_KEYS.UNKNOWN && detected !== prevProduct) {
          await this.switchProduct(detected).catch((err) =>
            console.warn("[LocalConfig] Product switch warning on GTA_PATH:", err.message)
          );
          productChanged = true;
        }
      }

      const rawMinimize = req.body["minimize_to_tray"] ?? req.body["minimize-to-tray"];
      if (rawMinimize != undefined) {
        general.MinimizeToTray = String(rawMinimize).toLowerCase() === "true";
      }

      const rawVerbose = req.body["verbose_log"] ?? req.body["verbose-log"];
      if (rawVerbose != undefined) {
        general.VerboseLog = String(rawVerbose).toLowerCase() === "true";
      }

      const rawLogToFile = req.body["log_to_file"] ?? req.body["log-to-file"];
      if (rawLogToFile != undefined) {
        general.LogToFile = String(rawLogToFile).toLowerCase() === "true";
      }

      const activeProductAfterGta = normalizeProductKey(general?.Product || this.getProductCode());
      const isDefinitiveEdition = activeProductAfterGta === PRODUCT_KEYS.DE;

      const rawTrafficDensity =
        req.body["traffic_density"] ??
        req.body["trafficDensity"] ??
        req.body["TrafficDensity"] ??
        req.body["traffic-density"];
      const hasTrafficDensityUpdate = isDefinitiveEdition && rawTrafficDensity != undefined;
      if (hasTrafficDensityUpdate) {
        general.TrafficDensity = normalizeTrafficDensityValue(rawTrafficDensity);
      }

      const rawAudioVolume =
        req.body["audio_volume"] ??
        req.body["audioVolume"] ??
        req.body["AudioVolume"] ??
        req.body["volume"];
      const hasAudioVolumeUpdate = rawAudioVolume != undefined && rawAudioVolume !== "";
      if (hasAudioVolumeUpdate) {
        general.AudioVolume = normalizeAudioVolume(rawAudioVolume, general.AudioVolume ?? 100);
      }

      const rawEntryInfoPatch =
        req.body["enable_entry_info_pool_patch"] ??
        req.body["enableEntryInfoPoolPatch"] ??
        req.body["EnableEntryInfoPoolPatch"] ??
        req.body["enable-entry-info-pool-patch"];
      const hasEntryInfoPatchUpdate = isDefinitiveEdition && rawEntryInfoPatch != undefined;
      if (hasEntryInfoPatchUpdate) {
        general.EnableEntryInfoPoolPatch = normalizeEntryInfoPoolPatch(
          rawEntryInfoPatch,
          general.EnableEntryInfoPoolPatch ?? true,
        );
      }

      const rawEntryInfoPoolSize =
        req.body["entry_info_pool_size"] ??
        req.body["entryInfoPoolSize"] ??
        req.body["EntryInfoPoolSize"] ??
        req.body["entry-info-pool-size"];
      const hasEntryInfoPoolSizeUpdate = isDefinitiveEdition && rawEntryInfoPoolSize != undefined;
      if (hasEntryInfoPoolSizeUpdate) {
        general.EntryInfoPoolSize = normalizeEntryInfoPoolSize(
          rawEntryInfoPoolSize,
          general.EntryInfoPoolSize ?? ENTRY_INFO_POOL_DEFAULT,
        );
      }

      if (req.body["cooldown"] != undefined) {
        let value = parseInt(req.body["cooldown"], 10);
        if (!Number.isNaN(value)) {
          general.Cooldown = value;
        }
      }

      if (req.body["duration"] != undefined) {
        let value = parseInt(req.body["duration"], 10);
        if (!Number.isNaN(value)) {
          general.EffectDuration = value;
        }
      }

      if (req.body["immune_duration"] != undefined || req.body["immune-duration"] != undefined) {
        let rawVal = req.body["immune_duration"] ?? req.body["immune-duration"];
        let value = parseInt(rawVal, 10);
        if (!Number.isNaN(value) && value > 0) {
          general.ImmuneDuration = value;
        }
      }

      if (req.body["seed"] != undefined) {
        let seedRaw = String(req.body["seed"] || "").trim();
        if (seedRaw === "") {
          general.Seed = null;
        } else {
          let value = parseInt(seedRaw, 10);
          if (!Number.isNaN(value)) {
            general.Seed = value;
          }
        }
      }

      if (!config.ComboEffect) {
        config.ComboEffect = { ...DEFAULT_COMBO_CONFIG };
      }

      if (req.body["combo-beta-enabled"] != undefined || req.body["combo_beta_enabled"] != undefined) {
        config.ComboEffect.BetaEnabled =
          String(req.body["combo-beta-enabled"] ?? req.body["combo_beta_enabled"]).toLowerCase() === "true";
      }

      const comboDelayRaw =
        req.body["combo-chain-delay"] ??
        req.body["combo_chain_delay"] ??
        req.body["comboChainDelay"];
      if (comboDelayRaw != undefined) {
        config.ComboEffect.ChainDelayMs = ensureNumber(
          parseInt(comboDelayRaw, 10),
          config.ComboEffect.ChainDelayMs,
        );
      }

      const comboMaxLengthRaw =
        req.body["combo-max-length"] ??
        req.body["combo_max_length"] ??
        req.body["comboMaxLength"];
      if (comboMaxLengthRaw != undefined) {
        config.ComboEffect.MaxComboLength = ensureNumber(
          parseInt(comboMaxLengthRaw, 10),
          config.ComboEffect.MaxComboLength,
        );
      }

      const comboDeduplicateRaw =
        req.body["combo-deduplicate"] ??
        req.body["combo_deduplicate"] ??
        req.body["comboDeduplicate"];
      if (comboDeduplicateRaw != undefined) {
        config.ComboEffect.DeduplicateMs = ensureNumber(
          parseInt(comboDeduplicateRaw, 10),
          config.ComboEffect.DeduplicateMs,
        );
      }


      if (req.body["emulator-path"] != undefined) {
        if (!config.Sonic) {
          config.Sonic = {};
        }
        config.Sonic.EmulatorPath = String(req.body["emulator-path"] || "");
      }

      if (req.body["socket-host"] != undefined) {
        if (!config.Sonic) {
          config.Sonic = {};
        }
        config.Sonic.SocketHost = String(req.body["socket-host"] || "127.0.0.1");
      }

      if (req.body["socket-port"] != undefined) {
        if (!config.Sonic) {
          config.Sonic = {};
        }
        config.Sonic.SocketPort = ensureNumber(
          parseInt(req.body["socket-port"], 10),
          config.Sonic.SocketPort || 0,
        );
      }

      if (req.body["settings-page-port"] != undefined) {
        if (!config.Sonic) {
          config.Sonic = {};
        }
        config.Sonic.SettingsPagePort = ensureNumber(
          parseInt(req.body["settings-page-port"], 10),
          config.Sonic.SettingsPagePort || 0,
        );
      }

      if (req.body["queue-process-interval"] != undefined) {
        if (!config.Sonic) {
          config.Sonic = {};
        }
        config.Sonic.QueueProcessInterval = ensureNumber(
          parseInt(req.body["queue-process-interval"], 10),
          config.Sonic.QueueProcessInterval || 0,
        );
      }

      if (req.body["queue-ack-timeout"] != undefined) {
        if (!config.Sonic) {
          config.Sonic = {};
        }
        config.Sonic.QueueAckTimeout = ensureNumber(
          parseInt(req.body["queue-ack-timeout"], 10),
          config.Sonic.QueueAckTimeout || 0,
        );
      }

      if (req.body["queue-max-retry"] != undefined) {
        if (!config.Sonic) {
          config.Sonic = {};
        }
        config.Sonic.QueueMaxRetry = ensureNumber(
          parseInt(req.body["queue-max-retry"], 10),
          config.Sonic.QueueMaxRetry || 0,
        );
      }

      const rawDiamondEnabled =
        req.body["diamond_tracking_enabled"] ?? req.body["diamond-tracking-enabled"];
      if (rawDiamondEnabled != undefined) {
        if (!config.Tiktok) {
          config.Tiktok = {};
        }
        config.Tiktok.DiamondTrackingEnabled =
          String(rawDiamondEnabled).toLowerCase() === "true";
      }

      const rawDiamondAccepted =
        req.body["diamond_tracking_accepted"] ?? req.body["diamond-tracking-accepted"];
      if (rawDiamondAccepted != undefined) {
        if (!config.Tiktok) {
          config.Tiktok = {};
        }
        config.Tiktok.DiamondTrackingAccepted =
          String(rawDiamondAccepted).toLowerCase() === "true";
      }

      const p2pUpdates = {};
      if (req.body["p2p_updater_consent_accepted"] != undefined) {
        general.p2pUpdaterConsentAccepted =
          String(req.body["p2p_updater_consent_accepted"]).toLowerCase() === "true";
        p2pUpdates.p2pUpdaterConsentAccepted = general.p2pUpdaterConsentAccepted;
      }
      if (req.body["p2p_updater_enabled"] != undefined) {
        const wantEnable = String(req.body["p2p_updater_enabled"]).toLowerCase() === "true";
        if (wantEnable && !general.p2pUpdaterConsentAccepted) {
          return res.status(400).json({
            status: "error",
            message: "Persetujuan P2P Alpha diperlukan sebelum mengaktifkan fitur ini."
          });
        }
        general.p2pUpdaterEnabled = wantEnable;
        p2pUpdates.p2pUpdaterEnabled = wantEnable;
      }
      if (req.body["p2p_seeding_enabled"] != undefined) {
        general.p2pSeedingEnabled =
          String(req.body["p2p_seeding_enabled"]).toLowerCase() === "true";
        p2pUpdates.p2pSeedingEnabled = general.p2pSeedingEnabled;
      }
      if (req.body["p2p_max_upload_kbps"] != undefined) {
        const val = parseInt(req.body["p2p_max_upload_kbps"], 10);
        if (!Number.isNaN(val) && val >= 64) {
          general.p2pMaxUploadKBps = val;
          p2pUpdates.p2pMaxUploadKBps = val;
        }
      }
      if (req.body["p2p_max_cache_mb"] != undefined) {
        const val = parseInt(req.body["p2p_max_cache_mb"], 10);
        if (!Number.isNaN(val) && val >= 100) {
          general.p2pMaxCacheMB = val;
          p2pUpdates.p2pMaxCacheMB = val;
        }
      }

      const reqChannel = req.body["update_channel"] ?? req.body["updateChannel"] ?? req.body["update-channel"];
      if (reqChannel != undefined) {
        const cleanChannel = String(reqChannel).trim().toLowerCase() === "beta" ? "beta" : "release";
        general.UpdateChannel = cleanChannel;
        if (GeneralConfig && GeneralConfig.General) {
          GeneralConfig.General.UpdateChannel = cleanChannel;
        }
      }

      const reqProvider = req.body["tiktok_provider"] ?? req.body["tiktok-provider"] ?? req.body["tiktokProvider"];
      if (reqProvider != undefined) {
        const cleanProvider = String(reqProvider).toLowerCase() === "custom_beta" ? TIKTOK_PROVIDERS.CUSTOM_BETA : TIKTOK_PROVIDERS.INDOFINITY;
        if (!config.Tiktok) config.Tiktok = {};
        config.Tiktok.Provider = cleanProvider;
        general.TiktokProvider = cleanProvider;
        if (cleanProvider === TIKTOK_PROVIDERS.INDOFINITY) {
          config.Tiktok.TiktokUseIndofinity = true;
        } else {
          config.Tiktok.TiktokUseIndofinity = false;
        }
        if (global.TikTokProviderManager) {
          global.TikTokProviderManager.setProvider(cleanProvider).catch((e) =>
            console.warn("[LocalConfig] Provider switch warning:", e.message)
          );
        }
      }

      this.ensureConfigShape(config);
      this.writeJSON(this.configPath, config);

      if (isDefinitiveEdition && general.GTA_PATH && general.GTA_PATH !== "empty") {
        const iniSyncSettings = {};
        if (hasTrafficDensityUpdate || rawGtaPath != undefined) {
          iniSyncSettings.trafficDensity = general.TrafficDensity;
        }
        if (hasEntryInfoPatchUpdate) {
          iniSyncSettings.enableEntryInfoPoolPatch = general.EnableEntryInfoPoolPatch;
        }
        if (hasEntryInfoPoolSizeUpdate) {
          iniSyncSettings.entryInfoPoolSize = general.EntryInfoPoolSize;
        }
        if (Object.keys(iniSyncSettings).length > 0) {
          syncChaosModIni(general.GTA_PATH, iniSyncSettings);
        }
      }

      if (hasTrafficDensityUpdate) {
        broadcastTrafficDensity(general.TrafficDensity);
      }

      if (hasAudioVolumeUpdate) {
        broadcastAudioVolume(general.AudioVolume);
      }

      if (Object.keys(p2pUpdates).length > 0) {
        updateGlobalP2PConfig(p2pUpdates).catch((err) =>
          console.warn("[LocalConfig] P2P runtime sync warning:", err.message)
        );
      }
      this.emitUpdate("config", {
        source: "handle-general-config",
        config,
      });

      if (productChanged) {
        this.syncEffectsFromGithub("product-switch").catch((err) =>
          console.warn("[LocalConfig] Product switch sync error:", err.message)
        );
      } else {
        this.scheduleCloudPush("handle-general-config");
      }

      return res.json({
        status: "success",
        trafficDensity: general.TrafficDensity,
        audioVolume: normalizeAudioVolume(general.AudioVolume, 100),
      });
    });

    router.post("/audio-volume", (req, res) => {
      const config = this.readJSON(this.configPath, {});
      if (!config.General || typeof config.General !== "object") {
        config.General = {};
      }
      const rawVol =
        req.body?.audioVolume ??
        req.body?.audio_volume ??
        req.body?.volume ??
        req.body?.musicVolume ??
        req.body?.music_volume;
      const normalized = normalizeAudioVolume(rawVol, config.General.AudioVolume ?? 100);
      config.General.AudioVolume = normalized;
      this.writeJSON(this.configPath, config);
      if (GeneralConfig?.General) {
        GeneralConfig.General.AudioVolume = normalized;
      }
      const sent = broadcastAudioVolume(normalized);
      this.emitUpdate("audio-volume", {
        source: "audio-volume",
        audioVolume: normalized,
      });
      this.emitUpdate("config", {
        source: "audio-volume",
        config,
      });
      this.scheduleCloudPush("audio-volume", 80);
      return res.json({ ok: true, audioVolume: normalized, sent });
    });

    router.post("/music/control", (req, res) => {
      const action = String(req.body?.action || (req.body?.clearQueue ? "stop_all" : "stop"))
        .trim()
        .toLowerCase();
      const sent = broadcastMusicControl(action);
      return res.json({
        ok: true,
        action: action === "stop_all" || action === "clear_queue" ? "stop_all" : "stop",
        sent,
      });
    });

    router.get("/mediashare", (_req, res) => {
      const config = this.readJSON(this.configPath, {});
      const normalized = normalizeMediaShareConfig(config.MediaShare);
      if (!config.MediaShare) {
        config.MediaShare = normalized;
        this.writeJSON(this.configPath, config);
      }
      return res.json({ ok: true, config: normalized });
    });

    router.post("/mediashare", (req, res) => {
      const config = this.readJSON(this.configPath, {});
      const current = normalizeMediaShareConfig(config.MediaShare);
      const next = normalizeMediaShareConfig(req.body || {}, current);
      config.MediaShare = next;
      this.writeJSON(this.configPath, config);
      if (GeneralConfig) {
        GeneralConfig.MediaShare = { ...next };
      }
      const sent = broadcastMediaShareConfig(next);
      return res.json({ ok: true, config: next, sent });
    });

    router.post("/mediashare/control", (req, res) => {
      const body = req.body || {};
      const action = String(body.action || "").trim().toLowerCase();
      if (!["skip", "stop", "test"].includes(action)) {
        return res.status(400).json({ ok: false, error: "Action harus 'test', 'skip', atau 'stop'." });
      }
      const sent = broadcastMediaShareControl(body);
      return res.json({ ok: true, action, sent });
    });

    router.post("/accept-diamond-tracking", (req, res) => {
      let config = this.getConfig();
      if (!config.Tiktok) {
        config.Tiktok = {};
      }

      let accepted = req.body?.accepted === true || String(req.body?.accepted).toLowerCase() === "true";
      let enabled = req.body?.enabled !== false && String(req.body?.enabled).toLowerCase() !== "false";

      config.Tiktok.DiamondTrackingAccepted = accepted;
      config.Tiktok.DiamondTrackingEnabled = enabled;

      this.ensureConfigShape(config);
      this.writeJSON(this.configPath, config);
      this.emitUpdate("config", {
        source: "accept-diamond-tracking",
        config,
      });

      return res.json({ status: "success", accepted, enabled });
    });

    router.get("/p2p-status", (req, res) => {
      try {
        return res.json({
          status: "success",
          p2p: getGlobalP2PStatus()
        });
      } catch (err) {
        return res.status(500).json({ status: "error", message: err.message });
      }
    });

    router.get("/p2p-readiness", async (req, res) => {
      try {
        const { probeP2PReadiness } = await import("./p2p/index.js");
        const readiness = await probeP2PReadiness();
        return res.json({ status: "success", readiness });
      } catch (err) {
        return res.status(500).json({ status: "error", message: err.message });
      }
    });

    router.post("/p2p-config", async (req, res) => {
      try {
        const body = req.body || {};
        const patch = {};

        if (body.p2pUpdaterConsentAccepted !== undefined || body.p2p_updater_consent_accepted !== undefined) {
          const raw = body.p2pUpdaterConsentAccepted ?? body.p2p_updater_consent_accepted;
          patch.p2pUpdaterConsentAccepted = raw === true || String(raw).toLowerCase() === "true";
        }

        if (body.p2pUpdaterEnabled !== undefined || body.p2p_updater_enabled !== undefined) {
          const raw = body.p2pUpdaterEnabled ?? body.p2p_updater_enabled;
          patch.p2pUpdaterEnabled = raw === true || String(raw).toLowerCase() === "true";
        }

        if (body.p2pSeedingEnabled !== undefined || body.p2p_seeding_enabled !== undefined) {
          const raw = body.p2pSeedingEnabled ?? body.p2p_seeding_enabled;
          patch.p2pSeedingEnabled = raw === true || String(raw).toLowerCase() === "true";
        }

        if (body.p2pMaxUploadKBps !== undefined || body.p2p_max_upload_kbps !== undefined) {
          const raw = Number(body.p2pMaxUploadKBps ?? body.p2p_max_upload_kbps);
          if (Number.isFinite(raw) && raw >= 64) {
            patch.p2pMaxUploadKBps = raw;
          }
        }

        if (body.p2pMaxCacheMB !== undefined || body.p2p_max_cache_mb !== undefined) {
          const raw = Number(body.p2pMaxCacheMB ?? body.p2p_max_cache_mb);
          if (Number.isFinite(raw) && raw >= 100) {
            patch.p2pMaxCacheMB = raw;
          }
        }

        if (body.p2pBootstrapMultiaddrs !== undefined) {
          let list = body.p2pBootstrapMultiaddrs;
          if (typeof list === "string") {
            try {
              list = JSON.parse(list);
            } catch {
              list = list.split(",").map((s) => s.trim()).filter(Boolean);
            }
          }
          if (Array.isArray(list)) {
            patch.p2pBootstrapMultiaddrs = list;
          }
        }

        const snapshot = await updateGlobalP2PConfig(patch);
        const config = this.getConfig();
        this.emitUpdate("config", {
          source: "p2p-config",
          config
        });
        return res.json({
          status: "success",
          p2p: snapshot
        });
      } catch (err) {
        return res.status(400).json({
          status: "error",
          message: err.message
        });
      }
    });

    router.post("/p2p-cancel", (req, res) => {
      try {
        const cancelled = getGlobalP2POrchestrator().cancelP2PAndFallbackToS3();
        return res.json({
          status: "success",
          cancelled,
          p2p: getGlobalP2PStatus()
        });
      } catch (err) {
        return res.status(500).json({ status: "error", message: err.message });
      }
    });

    router.get("/update-channel", (req, res) => {
      const config = this.getConfig();
      const currentChannel = String(config?.General?.UpdateChannel || "release").toLowerCase() === "beta" ? "beta" : "release";
      return res.json({
        status: "success",
        channel: currentChannel,
        channels: [
          {
            id: "release",
            name: "Release (Stable)",
            description: "Channel rilis resmi stabil, direkomendasikan untuk gameplay dan live streaming sehari-hari."
          },
          {
            id: "beta",
            name: "Beta (Fitur Lebih Awal)",
            description: "Channel pengujian awal dengan fitur terbaru lebih cepat. Tidak menjamin kestabilan dan mungkin mengandung error."
          }
        ]
      });
    });

    router.post("/set-update-channel", async (req, res) => {
      const target = String(req.body?.channel || req.body?.update_channel || "").toLowerCase().trim();
      if (target !== "beta" && target !== "release") {
        return res.status(400).json({
          status: "error",
          message: "Channel tidak valid. Pilihan yang valid: 'release' atau 'beta'."
        });
      }

      const config = this.getConfig();
      if (!config.General) config.General = {};
      config.General.UpdateChannel = target;
      if (GeneralConfig && GeneralConfig.General) {
        GeneralConfig.General.UpdateChannel = target;
      }
      this.ensureConfigShape(config);
      this.writeJSON(this.configPath, config);

      try {
        const orch = getGlobalP2POrchestrator();
        if (orch && typeof orch.updateConfig === "function") {
          await orch.updateConfig({ channel: target === "beta" ? "beta" : "win" });
        }
      } catch (err) {
        console.warn("[LocalConfig] P2P channel update warning:", err.message);
      }

      // Trigger background check for new channel
      checkAndSyncDesktopApp(false).catch((err) => {
        console.warn("[LocalConfig] Desktop update re-check error:", err.message);
      });

      this.emitUpdate("config", {
        source: "set-update-channel",
        config
      });

      return res.json({
        status: "success",
        channel: target,
        message: target === "beta"
          ? "Berhasil beralih ke Channel Beta (Fitur Lebih Awal)."
          : "Berhasil beralih ke Channel Release (Stable)."
      });
    });

    router.post("/set-game-mode", (req, res) => {
      let config = this.getConfig();
      if (!config.Tiktok) {
        config.Tiktok = {};
      }
      let mode = String(req.body.mode || req.body["game-mode"] || "").toLowerCase().trim();

      const validModes = ["gift", "vote", "spinwheel", "hybrid_vote_gift", "hybrid_vote_spin", "custom"];
      if (!validModes.includes(mode)) {
        return res.status(400).json({
          status: "error",
          message: `Mode '${mode}' tidak valid. Pilihan: ${validModes.join(", ")}`,
        });
      }

      config.Tiktok.InteractionMode = mode;

      switch (mode) {
        case "gift": // GIFT MAYHEM
          config.Tiktok.TiktokEnable = true;
          config.Tiktok.TikfinityEnable = true;
          config.Tiktok.TiktokVoteEnable = false;
          config.Tiktok.TiktokForceEffect = true;
          break;
        case "vote": // DEMOCRACY ARENA
          config.Tiktok.TiktokEnable = true;
          config.Tiktok.TikfinityEnable = true;
          config.Tiktok.TiktokVoteEnable = true;
          config.Tiktok.TiktokForceEffect = false;
          break;
        case "spinwheel": // FORTUNE ROULETTE
          config.Tiktok.TiktokEnable = true;
          config.Tiktok.TikfinityEnable = true;
          config.Tiktok.TiktokVoteEnable = false;
          config.Tiktok.TiktokForceEffect = true;
          break;
        case "hybrid_vote_gift": // DUAL ANARCHY (VOTE & GIFT)
          config.Tiktok.TiktokEnable = true;
          config.Tiktok.TikfinityEnable = true;
          config.Tiktok.TiktokVoteEnable = true;
          config.Tiktok.TiktokForceEffect = true;
          break;
        case "hybrid_vote_spin": // ROULETTE DEMOCRACY (VOTE & SPIN)
          config.Tiktok.TiktokEnable = true;
          config.Tiktok.TikfinityEnable = true;
          config.Tiktok.TiktokVoteEnable = true;
          config.Tiktok.TiktokForceEffect = true;
          break;
        case "custom": // CUSTOM / SANDBOX
          // Leaves current settings as-is
          break;
      }

      this.ensureConfigShape(config);
      this.writeJSON(this.configPath, config);
      this.emitUpdate("config", {
        source: "set-game-mode",
        config,
      });

      console.log(`[LocalConfig] Chaos Game Mode updated to: ${mode.toUpperCase()}`);
      return res.json({
        status: "success",
        mode,
        tiktok: config.Tiktok,
      });
    });

    router.post("/tiktok/capture-cookies", async (req, res) => {
      try {
        const result = await captureTikTokCookies(global.mainWindowInstance);
        return res.json(result);
      } catch (err) {
        console.error("[capture-cookies route error]", err);
        return res.status(500).json({ status: "error", message: err.message });
      }
    });

    router.get("/tiktok/capture-cookies", async (req, res) => {
      try {
        const result = await captureTikTokCookies(global.mainWindowInstance);
        return res.json(result);
      } catch (err) {
        console.error("[capture-cookies route error]", err);
        return res.status(500).json({ status: "error", message: err.message });
      }
    });

    router.post("/handle-tiktok-config", async (req, res) => {
      let config = this.getConfig();
      if (!config.Tiktok) {
        config.Tiktok = {};
      }

      let tiktok = config.Tiktok;

      // Authoritative 1-to-1 binding check when an authenticated session is synced
      const requestedUsername =
        req.body["username"] !== undefined ? normalizeTikTokTarget(req.body["username"]) : normalizeTikTokTarget(tiktok.TiktokUsername);
      const wantsLiveEnable =
        req.body["enable-tiktok"] === "true" ||
        req.body["enable-indofinity"] === "true";

      if (this.authSession?.user) {
        const bound = normalizeTikTokTarget(this.authSession.tiktok_username);
        if (wantsLiveEnable && !bound) {
          const blockErr = {
            code: "TIKTOK_NOT_BOUND",
            message: "Akun TikTok belum di-bind. Lakukan Bind TikTok account terlebih dahulu sebelum mengaktifkan koneksi LIVE.",
          };
          this.authSession.lastConnectBlockError = blockErr;
          return res.status(403).json({ status: "error", ...blockErr });
        }
        if (bound && requestedUsername && requestedUsername !== bound) {
          const blockErr = {
            code: "TIKTOK_MISMATCH",
            message: `Username target (@${requestedUsername}) tidak cocok dengan akun TikTok yang terikat (@${bound}).`,
            boundTikTok: bound,
          };
          this.authSession.lastConnectBlockError = blockErr;
          return res.status(403).json({ status: "error", ...blockErr });
        }
      }

      if (req.body["enable-tiktok"] != undefined) {
        tiktok.TiktokEnable = req.body["enable-tiktok"] === "true";
      }

      if (req.body["enable-tikfinity"] != undefined) {
        tiktok.TikfinityEnable = req.body["enable-tikfinity"] === "true";
      }

      if (req.body["enable-tikfinity-http"] != undefined) {
        tiktok.TikfinityHTTPServer = req.body["enable-tikfinity-http"] === "true";
      }

      if (req.body["enable-build-in-chaos"] != undefined) {
        tiktok.TiktokUseBuiltInChaos = req.body["enable-build-in-chaos"] === "true";
      }

      if (req.body["username"] != undefined) {
        tiktok.TiktokUsername = req.body["username"];
      }

      if (req.body["session"] != undefined) {
        tiktok.TiktokSessionId = req.body["session"];
      }

      if (req.body["tt-target-idc"] != undefined) {
        tiktok.TiktokTtTargetIdc = String(req.body["tt-target-idc"] || "").trim();
      } else if (req.body["ttTargetIdc"] != undefined) {
        tiktok.TiktokTtTargetIdc = String(req.body["ttTargetIdc"] || "").trim();
      }

      if (req.body["sign-api-key"] != undefined) {
        tiktok.TiktokSignApiKey = String(req.body["sign-api-key"] || "").trim();
      } else if (req.body["signApiKey"] != undefined) {
        tiktok.TiktokSignApiKey = String(req.body["signApiKey"] || "").trim();
      }

      if (req.body["authenticate-ws"] != undefined) {
        tiktok.TiktokAuthenticateWs = req.body["authenticate-ws"] === "true" || req.body["authenticate-ws"] === true;
      } else if (req.body["authenticateWs"] != undefined) {
        tiktok.TiktokAuthenticateWs = req.body["authenticateWs"] === "true" || req.body["authenticateWs"] === true;
      }

      if (req.body["enable-vote"] != undefined) {
        tiktok.TiktokVoteEnable = req.body["enable-vote"] === "true";
      }

      if (req.body["vote-cooldown"] != undefined) {
        let value = parseInt(req.body["vote-cooldown"], 10);
        if (!Number.isNaN(value)) {
          tiktok.TiktokVoteCooldown = value;
        }
      }

      if (req.body["enable-force-effect"] != undefined) {
        tiktok.TiktokForceEffect = req.body["enable-force-effect"] === "true";
      }

      if (req.body["enable-indofinity"] != undefined) {
        tiktok.TiktokUseIndofinity = req.body["enable-indofinity"] === "true";
      }

      if (req.body["tiktok-provider"] != undefined) {
        const cleanProvider =
          String(req.body["tiktok-provider"]).toLowerCase() === "indofinity"
            ? TIKTOK_PROVIDERS.INDOFINITY
            : TIKTOK_PROVIDERS.CUSTOM_BETA;
        tiktok.Provider = cleanProvider;
        if (!config.General) config.General = {};
        config.General.TiktokProvider = cleanProvider;
        tiktok.TiktokUseIndofinity = cleanProvider === TIKTOK_PROVIDERS.INDOFINITY;
        if (global.TikTokProviderManager) {
          global.TikTokProviderManager.setProvider(cleanProvider, { saveConfig: false }).catch((e) =>
            console.warn("[LocalConfig] Provider switch warning:", e.message)
          );
        }
      }

      if (req.body["signing-server"] != undefined) {
        const srv = String(req.body["signing-server"]).trim().toLowerCase();
        const serversMap = getSigningServersMap();
        if (serversMap[srv] && serversMap[srv].status === "active") {
          tiktok.SigningServer = srv;
          if (global.TikTokProviderManager) {
            global.TikTokProviderManager.setSigningServer(srv, { saveConfig: false });
          }
        }
      }

      if (req.body["auto-fallback-indofinity"] != undefined) {
        const enabled = req.body["auto-fallback-indofinity"] === "true" || req.body["auto-fallback-indofinity"] === true;
        tiktok.AutoFallbackIndofinity = enabled;
        if (global.TikTokProviderManager) {
          global.TikTokProviderManager.setAutoFallback(enabled, { saveConfig: false });
        }
      }

      if (req.body["indofinity-api-token"] != undefined) {
        tiktok.IndofinityApiToken = String(req.body["indofinity-api-token"] || "").trim();
        if (!config.SonicTiktok) {
          config.SonicTiktok = {};
        }
        config.SonicTiktok.IndofinityApiToken = tiktok.IndofinityApiToken;
      }

      if (req.body["indofinity-port"] != undefined) {
        let portVal = parseInt(req.body["indofinity-port"], 10);
        if (!Number.isNaN(portVal) && portVal > 0) {
          tiktok.IndofinityPort = portVal;
        }
        if (!config.SonicTiktok) {
          config.SonicTiktok = {};
        }
        config.SonicTiktok.IndofinityPort = ensureNumber(
          portVal,
          config.SonicTiktok.IndofinityPort || 0,
        );
      }

      if (req.body["owner-unique-id"] != undefined) {
        if (!config.SonicTiktok) {
          config.SonicTiktok = {};
        }
        config.SonicTiktok.OwnerUniqueId = String(req.body["owner-unique-id"] || "");
      }

      if (req.body["force-gift-effect"] != undefined) {
        if (!config.SonicTiktok) {
          config.SonicTiktok = {};
        }
        config.SonicTiktok.ForceGiftEffect = String(req.body["force-gift-effect"] || "true");
      }

      this.ensureConfigShape(config);
      this.writeJSON(this.configPath, config);
      this.emitUpdate("config", {
        source: "handle-tiktok-config",
        config,
      });
      this.scheduleCloudPush("handle-tiktok-config");

      if (global.TiktokHandler && typeof global.TiktokHandler.reloadConfigFromGeneral === "function") {
        global.TiktokHandler.reloadConfigFromGeneral();
      }

      return res.json({ status: "success" });
    });

    router.post("/handle-gift-config", async (req, res) => {
      let gifts = this.readJSON(this.giftsPath, []);
      if (!Array.isArray(gifts)) {
        return res.status(500).json({ status: "error", message: "Invalid gifts file structure" });
      }

      let targetGift = gifts.find((item) => String(item.id) === String(req.body["gift"] || ""));
      if (!targetGift) {
        return res.status(400).json({ status: "error", message: "Gift not found" });
      }

      let config = this.getConfig();
      let effectList = this.getEffectsList();
      let effectId = String(req.body["run-effect"] || "").trim();
      let hasComboField = req.body["run-combo"] != undefined || req.body["run_combo"] != undefined;

      let customLabelPayload =
        req.body["custom_label"] ??
        req.body["custom-label"] ??
        req.body["overlay_text"] ??
        req.body["overlay-text"] ??
        req.body["label"];
      if (customLabelPayload !== undefined) {
        targetGift.custom_label = String(customLabelPayload || "").trim();
      }

      if (hasComboField) {
        let comboRaw = req.body["run-combo"] ?? req.body["run_combo"];
        let combo = this.normalizeComboList(comboRaw);
        let maxComboLength = ensureNumber(
          config.ComboEffect?.MaxComboLength,
          DEFAULT_COMBO_CONFIG.MaxComboLength,
        );
        combo = combo.slice(0, maxComboLength);
        targetGift.run_combo = combo.filter((comboEffectId) =>
          this.findEffectById(effectList, comboEffectId),
        );
      }

      let durationPayload =
        req.body["duration"] ??
        req.body["duration_ms"] ??
        req.body["durationMs"] ??
        req.body["duration-ms"] ??
        req.body["effect_duration"];
      if (durationPayload !== undefined) {
        let parsedDuration = parseInt(durationPayload, 10);
        targetGift.duration = Number.isFinite(parsedDuration) && parsedDuration > 0 ? parsedDuration : 0;
      }

      let repeatPayload =
        req.body["repeat_count"] ??
        req.body["run_count"] ??
        req.body["repeatCount"] ??
        req.body["runCount"] ??
        req.body["repeat-count"] ??
        req.body["run-count"];
      if (repeatPayload !== undefined) {
        let parsedRepeat = parseInt(repeatPayload, 10);
        targetGift.repeat_count = Number.isFinite(parsedRepeat) && parsedRepeat > 0 ? parsedRepeat : 1;
        targetGift.run_count = targetGift.repeat_count;
      }

      if (effectId !== "") {
        if (effectId === "disable") {
          targetGift.run_effect = "";
        } else if (effectId === "none" || effectId === "no_effect") {
          targetGift.run_effect = "none";
        } else if (effectId === "random") {
          targetGift.run_effect = "random";
        } else if (effectId === "spinwheel" || effectId === "wheel") {
          targetGift.run_effect = "spinwheel";
        } else if (effectId === "immune" || effectId.toLowerCase() === "immune") {
          targetGift.run_effect = "immune";
        } else {
          let selectedEffect = this.findEffectById(effectList, effectId);
          if (!selectedEffect) {
            return res.status(400).json({ status: "error", message: "Effect not found" });
          }

          if (!selectedEffect.description) {
            return res.status(400).json({ status: "error", message: "Description Problem!!" });
          }

          targetGift.run_effect = selectedEffect.description;

          let removeAudio = req.body["remove-audio"] === "true";
          let audioFile = req.files ? req.files["audio-effect"] : undefined;
          if (Array.isArray(audioFile)) {
            audioFile = audioFile[0];
          }

          if (removeAudio) {
            let gtaPath = String(config.General?.GTA_PATH || "");
            if (gtaPath !== "") {
              let audioPath = path.join(gtaPath, "ChaosMod", "audio");
              const commonExts = ["mp3", "ogg", "wav", "m4a", "aac"];
              for (const ext of commonExts) {
                let oldPath = path.join(audioPath, `effect_${selectedEffect.id}.${ext}`);
                if (existsSync(oldPath)) {
                  try {
                    unlinkSync(oldPath);
                  } catch (e) {
                    console.error("[LocalConfig] Failed to delete old audio:", e);
                  }
                }
              }
            }
          } else if (audioFile) {
            let gtaPath = String(config.General?.GTA_PATH || "");
            if (gtaPath !== "") {
              let audioPath = path.join(gtaPath, "ChaosMod", "audio");
              if (!existsSync(audioPath)) {
                mkdirSync(audioPath, { recursive: true });
              }

              let fileExtension =
                String(audioFile.name || "")
                  .split(".")
                  .pop() || "mp3";
              let newFileName = `effect_${selectedEffect.id}.${fileExtension}`;
              let newFilePath = path.join(audioPath, newFileName);

              try {
                // Delete previous audio files with different extensions to avoid conflicts
                const commonExts = ["mp3", "ogg", "wav", "m4a", "aac"];
                for (const ext of commonExts) {
                  if (ext !== fileExtension) {
                    let oldPath = path.join(audioPath, `effect_${selectedEffect.id}.${ext}`);
                    if (existsSync(oldPath)) {
                      try {
                        unlinkSync(oldPath);
                      } catch (e) {
                        console.error("[LocalConfig] Failed to delete old audio:", e);
                      }
                    }
                  }
                }

                await audioFile.mv(newFilePath);
              } catch (error) {
                return res
                  .status(500)
                  .json({ status: "error", message: "Failed to save audio file" });
              }
            }
          }
        }
      }

      this.saveGifts(gifts);
      this.emitUpdate("gifts", {
        source: "handle-gift-config",
        gifts,
      });
      this.scheduleCloudPush("handle-gift-config");

      return res.json({ status: "success", gift: targetGift });
    });

    router.post("/update-gifts", async (req, res) => {
      let username = String(
        req.body["username"] ||
          this.authSession?.tiktok_username ||
          (typeof global !== "undefined" ? global.tokenOwner : "") ||
          ""
      )
        .trim()
        .replace(/^@+/, "")
        .toLowerCase();
      const apiBaseUrl = String(
        this.authSession?.apiBaseUrl || process.env.SA_CHAOS_API_URL || "https://api.sa-chaos.id"
      ).replace(/\/+$/, "");

      let giftData = [];
      let sourceUsed = "sa-chaos-api";
      let giftScope = "global";
      let resolvedRoomId = null;
      let resolvedUsername = username || null;
      let fallbackReason = null;

      // Primary: Self-hosted SA-CHAOS API (/api/gifts) — per-user room_id resolution (unsigned-first, signed fallback, global fallback)
      try {
        const qs = new URLSearchParams({ refresh: "true" });
        if (username) qs.set("username", username);
        const headers = { "User-Agent": OFFICIAL_USER_AGENT };
        if (this.authSession?.accessToken) {
          headers.Authorization = `Bearer ${this.authSession.accessToken}`;
        }
        const primaryRes = await axios.get(`${apiBaseUrl}/api/gifts?${qs.toString()}`, {
          timeout: 15000,
          headers,
        });
        const payload = primaryRes.data?.data || {};
        const list = payload.gifts;
        if (Array.isArray(list) && list.length > 0) {
          giftScope = payload.scope || "global";
          resolvedRoomId = payload.room_id || null;
          resolvedUsername = payload.username || username || null;
          fallbackReason = payload.fallback_reason || null;
          giftData = list.map((item) => ({
            gift_id: item.gift_id ?? item.id,
            name: item.name,
            diamond_count: item.diamond_count,
            image: item.image || item.images?.image || "",
          }));
        }
      } catch (primaryErr) {
        console.warn("[LocalConfig] Primary SA-CHAOS /api/gifts fetch failed, trying IndoFinity fallback:", primaryErr.message);
      }

      // Fallback: IndoFinity API (only if SA-CHAOS API unreachable and username was provided)
      if (giftData.length === 0) {
        if (!username) {
          return res.status(502).json({
            status: "error",
            code: "GIFT_CATALOG_UNAVAILABLE",
            message: "Failed to fetch gift catalog from SA-CHAOS API.",
          });
        }
        try {
          const fallbackRes = await axios.get(
            `https://indofinity.com/api/v1/gifts?username=${encodeURIComponent(username)}`,
            { timeout: 12000 }
          );
          giftData = Array.isArray(fallbackRes.data?.data) ? fallbackRes.data.data : [];
          sourceUsed = "indofinity-fallback";
          giftScope = "room";
        } catch {
          return res.status(502).json({
            status: "error",
            code: "GIFT_CATALOG_UNAVAILABLE",
            message: "Failed to fetch gifts from SA-CHAOS API and fallback source.",
          });
        }
      }
      let currentGifts = this.readJSON(this.giftsPath, []);
      let currentImages = this.readJSON(this.giftImgPath, []);

      if (!Array.isArray(currentGifts)) {
        currentGifts = [];
      }

      if (!Array.isArray(currentImages)) {
        currentImages = [];
      }

      let giftMap = new Map(currentGifts.map((gift) => [String(gift.id), gift]));
      let imageMap = new Map(currentImages.map((image) => [String(image.id), image]));
      let apiGiftIds = new Set(giftData.map((gift) => String(gift.gift_id)));

      let addedGifts = giftData
        .filter(item => !giftMap.has(String(item.gift_id)))
        .map(item => ({ id: item.gift_id, name: item.name }));
    
      let addedGiftCount = addedGifts.length;

      let nextGifts = giftData
        .map((item) => {
          let id = String(item.gift_id);
          let existing = giftMap.get(id) || {};

          return {
            id: item.gift_id,
            name: item.name,
            diamond_count: item.diamond_count,
            run_effect: String(existing.run_effect || ""),
            run_combo: this.normalizeComboList(existing.run_combo),
            custom_label: String(existing.custom_label || ""),
            duration: Number(existing.duration || 0),
            repeat_count: Math.max(1, Number(existing.repeat_count || existing.run_count || 1)),
            run_count: Math.max(1, Number(existing.repeat_count || existing.run_count || 1)),
          };
        })
        .sort((left, right) => Number(left.diamond_count || 0) - Number(right.diamond_count || 0));

      let nextImages = giftData.map((item) => {
        let id = String(item.gift_id);
        let existing = imageMap.get(id) || {};
        return {
          id: item.gift_id,
          name: item.name,
          image: item.image ?? existing.image ?? "",
        };
      });

      let removedGiftCount = currentGifts.filter((gift) => !apiGiftIds.has(String(gift.id))).length;
      let removedImageCount = currentImages.filter(
        (image) => !apiGiftIds.has(String(image.id)),
      ).length;

      this.saveGifts(nextGifts);
      this.writeJSON(this.giftImgPath, nextImages);

      // Multi-Product: also update gift list items in other existing product gift files
      try {
        const productFiles = readdirSync(this.rootPath).filter(
          (f) => f.startsWith("gifts_") && f.endsWith(".json")
        );
        const currentActiveProductPath = this.getProductGiftsPath(this.getProductCode());
        for (const file of productFiles) {
          const filePath = path.resolve(this.rootPath, file);
          if (filePath === currentActiveProductPath) continue;
          let prodGifts = this.readJSON(filePath, []);
          if (!Array.isArray(prodGifts)) continue;
          let prodGiftMap = new Map(prodGifts.map((g) => [String(g.id), g]));
          let updatedProdGifts = giftData
            .map((item) => {
              let id = String(item.gift_id);
              let existing = prodGiftMap.get(id) || {};
              return {
                id: item.gift_id,
                name: item.name,
                diamond_count: item.diamond_count,
                run_effect: String(existing.run_effect || ""),
                run_combo: this.normalizeComboList(existing.run_combo),
                custom_label: String(existing.custom_label || ""),
                duration: Number(existing.duration || 0),
                repeat_count: Math.max(1, Number(existing.repeat_count || existing.run_count || 1)),
                run_count: Math.max(1, Number(existing.repeat_count || existing.run_count || 1)),
              };
            })
            .sort((left, right) => Number(left.diamond_count || 0) - Number(right.diamond_count || 0));
          this.writeJSON(filePath, updatedProdGifts);
        }
      } catch (err) {
        console.warn("[LocalConfig] Warning updating other product gift files:", err.message);
      }

      this.emitUpdate("gifts", {
        source: "update-gifts",
        gifts: nextGifts,
      });

      return res.json({
        status: "success",
        source: sourceUsed,
        scope: giftScope,
        username: resolvedUsername,
        room_id: resolvedRoomId,
        fallback_reason: fallbackReason,
        count: nextGifts.length,
        message: `Gifts updated successfully (${sourceUsed}). ${addedGiftCount} gifts added, ${removedGiftCount} gifts removed.`,
        new_gifts: nextGifts,
      });
    });

    router.post("/handle-saweria-config", (req, res) => {
      let saweria = this.readJSON(this.saweriaPath, []);
      if (!Array.isArray(saweria)) {
        saweria = [];
      }

      let effectList = this.getEffectsList();
      let effectId = String(req.body["run-effect"] || "").trim();
      let price = parseInt(req.body["money-amount"], 10);

      if (Number.isNaN(price)) {
        return res.status(400).json({ status: "error", message: "Invalid money amount" });
      }

      let entry = saweria.find((item) => Number(item.price) === price);
      if (!entry) {
        entry = {
          price,
          run_effect: "",
          effect_id: "",
        };
        saweria.push(entry);
      }

      if (effectId === "disable" || effectId === "") {
        entry.run_effect = "";
        entry.effect_id = "";
      } else if (effectId === "none" || effectId === "no_effect") {
        entry.run_effect = "none";
        entry.effect_id = "none";
      } else if (effectId === "random") {
        entry.run_effect = "random";
        entry.effect_id = "random";
      } else if (effectId === "spinwheel" || effectId === "wheel") {
        entry.run_effect = "spinwheel";
        entry.effect_id = "spinwheel";
      } else if (effectId.toLowerCase() === "immune") {
        entry.run_effect = "immune";
        entry.effect_id = "immune";
      } else {
        let selectedEffect = this.findEffectById(effectList, effectId);
        if (!selectedEffect) {
          return res.status(400).json({ status: "error", message: "Effect not found" });
        }

        if (!selectedEffect.description) {
          return res.status(400).json({ status: "error", message: "Description Problem!!" });
        }

        entry.run_effect = selectedEffect.description;
        entry.effect_id = selectedEffect.id;
      }

      this.writeJSON(this.saweriaPath, saweria);
      this.emitUpdate("saweria", {
        source: "handle-saweria-config",
        saweria,
      });
      this.scheduleCloudPush("handle-saweria-config");

      return res.json({ status: "success" });
    });

    router.get("/saweria-config-effect", (req, res) => {
      let saweria = this.readJSON(this.saweriaPath, []);
      if (!Array.isArray(saweria)) {
        saweria = [];
      }

      return res.json(saweria);
    });

    router.get("/get-saweria-effect", (req, res) => {
      let saweria = this.readJSON(this.saweriaPath, []);
      if (!Array.isArray(saweria)) {
        saweria = [];
      }

      let price = parseInt(req.query.price, 10);
      if (Number.isNaN(price)) {
        return res.status(400).json({ status: "error", message: "Invalid money amount" });
      }

      let found = saweria.find((item) => Number(item.price) === price);
      return res.json(found || { price, run_effect: "" });
    });

    const normalizeIndofinityReforward = (raw = {}) => {
      const src = raw && typeof raw === "object" ? raw : {};
      const pickEntry = (key) => {
        const entry = src[key] && typeof src[key] === "object" ? src[key] : {};
        return {
          url: String(entry.url || "").trim(),
          secret: String(entry.secret || "").trim(),
        };
      };
      return {
        enabled: Boolean(src.enabled),
        saweria: pickEntry("saweria"),
        sociabuzz: pickEntry("sociabuzz"),
        trakteer: pickEntry("trakteer"),
        bagibagi: pickEntry("bagibagi"),
        tako: pickEntry("tako"),
      };
    };

    const buildDonationRelayResponse = (relayCfg) => {
      const cleanBase = String(relayCfg.RelayUrl || "")
        .trim()
        .replace(/\/+$/, "")
        .replace(/^wss:\/\//i, "https://")
        .replace(/^ws:\/\//i, "http://");
      const userKey = String(relayCfg.UserKey || "").trim();
      const secretQuery = relayCfg.WebhookSecret
        ? `?secret=${encodeURIComponent(relayCfg.WebhookSecret)}`
        : "";
      const makeUrl = (platform) =>
        cleanBase && userKey
          ? `${cleanBase}/webhook/${platform}/${userKey}${secretQuery}`
          : "";

      return {
        ok: true,
        config: {
          Enabled: Boolean(relayCfg.Enabled),
          RelayUrl: String(relayCfg.RelayUrl || ""),
          UserKey: userKey,
          WebhookSecret: String(relayCfg.WebhookSecret || ""),
          ServerSecret: String(relayCfg.ServerSecret || ""),
          SaweriaStreamKey: String(relayCfg.SaweriaStreamKey || ""),
          SociaBuzzChannelId: String(relayCfg.SociaBuzzChannelId || ""),
          TrakteerOverlayToken: String(relayCfg.TrakteerOverlayToken || ""),
          TakoOverlayKey: String(relayCfg.TakoOverlayKey || ""),
          BagiBagiAlertboxUrl: String(relayCfg.BagiBagiAlertboxUrl || ""),
          IndofinityReforward: normalizeIndofinityReforward(relayCfg.IndofinityReforward),
        },
        status: global.donationRelayClient
          ? global.donationRelayClient.getStatus()
          : { enabled: Boolean(relayCfg.Enabled), connected: false, state: "disabled" },
        mediashareStatus: global.saweriaMediashareClient
          ? global.saweriaMediashareClient.getStatus()
          : { enabled: Boolean(relayCfg.SaweriaStreamKey), connected: false, state: "disabled" },
        sociabuzzMediashareStatus: global.sociabuzzMediashareClient
          ? global.sociabuzzMediashareClient.getStatus()
          : { enabled: Boolean(relayCfg.SociaBuzzChannelId), connected: false, state: "disabled" },
        trakteerMediashareStatus: global.trakteerMediashareClient
          ? global.trakteerMediashareClient.getStatus()
          : { enabled: Boolean(relayCfg.TrakteerOverlayToken), connected: false, state: "disabled" },
        takoOverlayStatus: global.takoOverlayClient
          ? global.takoOverlayClient.getStatus()
          : { enabled: Boolean(relayCfg.TakoOverlayKey), connected: false, state: "disabled" },
        webhookUrls: {
          saweria: makeUrl("saweria"),
          sociabuzz: makeUrl("sociabuzz"),
          trakteer: makeUrl("trakteer"),
          tako: makeUrl("tako"),
          bagibagi: makeUrl("bagibagi"),
          custom: makeUrl("custom"),
        },
      };
    };

    const ensureDonationRelayConfig = () => {
      const config = this.readJSON(this.configPath, {});
      let dirty = false;
      if (!config.DonationRelay || typeof config.DonationRelay !== "object") {
        config.DonationRelay = {
          Enabled: true,
          RelayUrl: "https://relay.sa-chaos.id",
          UserKey: "",
          WebhookSecret: "",
          ServerSecret: "",
        };
        dirty = true;
      }
      if (!config.DonationRelay.RelayUrl) {
        config.DonationRelay.RelayUrl = "https://relay.sa-chaos.id";
        dirty = true;
      }
      if (!config.DonationRelay.UserKey || String(config.DonationRelay.UserKey).trim().length < 8) {
        config.DonationRelay.UserKey = crypto.randomBytes(12).toString("hex");
        dirty = true;
      }
      if (dirty) {
        this.writeJSON(this.configPath, config);
        this.emitUpdate("config", { source: "donation-relay-init", config });
      }
      return config;
    };

    router.get("/donation-relay", (_req, res) => {
      const config = ensureDonationRelayConfig();
      return res.json(buildDonationRelayResponse(config.DonationRelay));
    });

    router.post("/donation-relay", (req, res) => {
      const config = ensureDonationRelayConfig();
      const body = req.body || {};
      const current = config.DonationRelay;

      const enabledRaw = body.Enabled ?? body.enabled;
      const enabled =
        enabledRaw === undefined
          ? Boolean(current.Enabled)
          : enabledRaw === true || enabledRaw === "true" || enabledRaw === "1" || enabledRaw === 1;

      const rawStreamKeyInput =
        body.SaweriaStreamKey ?? body.saweriaStreamKey ?? current.SaweriaStreamKey ?? "";
      const extractedStreamKey = extractSaweriaStreamKey(rawStreamKeyInput);

      const rawSociaBuzzInput =
        body.SociaBuzzChannelId ?? body.sociaBuzzChannelId ?? body.sociabuzzChannelId ?? current.SociaBuzzChannelId ?? "";
      const extractedSociaBuzzId = extractSociaBuzzChannelId(rawSociaBuzzInput);

      const rawTrakteerInput =
        body.TrakteerOverlayToken ?? body.trakteerOverlayToken ?? current.TrakteerOverlayToken ?? "";
      const extractedTrakteerToken = extractTrakteerOverlayToken(rawTrakteerInput);

      const rawTakoInput =
        body.TakoOverlayKey ?? body.takoOverlayKey ?? current.TakoOverlayKey ?? "";
      const extractedTakoKey = extractTakoOverlayKey(rawTakoInput);

      const rawBagiBagiUrl = String(
        body.BagiBagiAlertboxUrl ?? body.bagiBagiAlertboxUrl ?? body.bagibagiAlertboxUrl ?? current.BagiBagiAlertboxUrl ?? ""
      ).trim();
      const validBagiBagiUrl = /^https?:\/\/(www\.)?bagibagi\.co\//i.test(rawBagiBagiUrl)
        ? rawBagiBagiUrl
        : "";

      const rawReforward =
        body.IndofinityReforward ?? body.indofinityReforward ?? current.IndofinityReforward ?? {};
      const nextReforward = normalizeIndofinityReforward(rawReforward);

      const nextRelay = {
        Enabled: enabled,
        RelayUrl: String(body.RelayUrl ?? body.relayUrl ?? current.RelayUrl ?? "").trim(),
        UserKey: String(body.UserKey ?? body.userKey ?? current.UserKey ?? "").trim() || current.UserKey,
        WebhookSecret: String(body.WebhookSecret ?? body.webhookSecret ?? current.WebhookSecret ?? "").trim(),
        ServerSecret: String(body.ServerSecret ?? body.serverSecret ?? current.ServerSecret ?? "").trim(),
        SaweriaStreamKey: extractedStreamKey,
        SociaBuzzChannelId: extractedSociaBuzzId,
        TrakteerOverlayToken: extractedTrakteerToken,
        TakoOverlayKey: extractedTakoKey,
        BagiBagiAlertboxUrl: validBagiBagiUrl,
        IndofinityReforward: nextReforward,
      };

      config.DonationRelay = nextRelay;
      this.writeJSON(this.configPath, config);
      this.emitUpdate("config", { source: "donation-relay-save", config });

      // Forward Bagibagi Alertbox URL to game via mediashare_config
      const currentMediaShare = normalizeMediaShareConfig(config.MediaShare);
      broadcastMediaShareConfig({
        ...currentMediaShare,
        bagibagiAlertboxUrl: validBagiBagiUrl,
      });

      this.scheduleCloudPush("donation-relay");
      return res.json(buildDonationRelayResponse(nextRelay));
    });

    router.post("/donation-relay/regenerate-key", (_req, res) => {
      const config = ensureDonationRelayConfig();
      config.DonationRelay.UserKey = crypto.randomBytes(12).toString("hex");
      this.writeJSON(this.configPath, config);
      this.emitUpdate("config", { source: "donation-relay-regenerate-key", config });

      return res.json(buildDonationRelayResponse(config.DonationRelay));
    });

    router.post("/donation-relay/test", async (req, res) => {
      const config = ensureDonationRelayConfig();
      const relayCfg = config.DonationRelay;
      const amount = Number(req.body?.amount ?? 5000);
      const donatorName = String(req.body?.donator_name ?? "Test Donatur").trim() || "Test Donatur";
      const message = String(req.body?.message ?? "Test dari SA-CHAOS").trim();
      const cleanBase = String(relayCfg.RelayUrl || "")
        .trim()
        .replace(/\/+$/, "")
        .replace(/^wss:\/\//i, "https://")
        .replace(/^ws:\/\//i, "http://");

      if (!cleanBase || !relayCfg.UserKey) {
        return res.status(400).json({
          ok: false,
          error: "Relay URL dan User Key harus diisi terlebih dahulu.",
        });
      }

      try {
        const testUrl = `${cleanBase}/webhook/test/${encodeURIComponent(relayCfg.UserKey)}${
          relayCfg.WebhookSecret ? `?secret=${encodeURIComponent(relayCfg.WebhookSecret)}` : ""
        }`;
        const response = await axios.post(
          testUrl,
          { donator_name: donatorName, amount, message },
          { timeout: 6000 }
        );
        return res.json({
          ok: true,
          relayResponse: response.data,
        });
      } catch (err) {
        return res.status(502).json({
          ok: false,
          error: err.response?.data?.error || err.message || "Gagal menghubungi Relay Server",
        });
      }
    });

    // ─── PAID ADD-ON: TikTok OBS Stream Key (Server Ed25519 Ticket Enforced) ───
    router.get("/obs-stream/status", async (_req, res) => {
      try {
        if (globalTikTokObsStreamService.authManager && !globalTikTokObsStreamService.authManager.isAuthenticated()) {
          await globalTikTokObsStreamService.authManager.restoreSession().catch(() => {});
        }
        const current = globalTikTokObsStreamService.getStatus();
        if (current.catalog.topicsCount === 0 && current.catalog.gamesCount === 0) {
          await globalTikTokObsStreamService.fetchCatalog().catch(() => {});
        }
      } catch {}
      return res.json({
        status: "success",
        data: globalTikTokObsStreamService.getStatus(),
      });
    });

    router.post("/obs-stream/login", async (_req, res) => {
      try {
        const result = await globalTikTokObsStreamService.loginBroadcastAccount(
          global.mainWindowInstance
        );
        return res.json(result);
      } catch (err) {
        return res.status(500).json({
          status: "error",
          code: "OBS_LOGIN_FAILED",
          message: err?.message || "Failed to open TikTok LIVE Broadcast login window.",
        });
      }
    });

    router.post("/obs-stream/logout", async (_req, res) => {
      try {
        const result = await globalTikTokObsStreamService.logoutBroadcastAccount();
        return res.json(result);
      } catch (err) {
        return res.status(500).json({
          status: "error",
          code: "OBS_LOGOUT_FAILED",
          message: err?.message || "Failed to log out TikTok LIVE Broadcast account.",
        });
      }
    });

    router.post("/obs-stream/catalog", async (_req, res) => {
      const gate = await verifyObsAddonTicket({
        accessToken: this.authSession?.accessToken || null,
        boundTikTok: this.authSession?.tiktok_username || null,
        apiBaseUrl: this.authSession?.apiBaseUrl || process.env.SA_CHAOS_API_URL || "https://api.sa-chaos.id",
      });
      if (!gate.allowed) {
        return res.status(gate.status || 403).json({
          status: "error",
          code: gate.code,
          message: gate.message,
        });
      }
      try {
        const catalog = await globalTikTokObsStreamService.fetchCatalog();
        return res.json({ status: "success", data: catalog });
      } catch (err) {
        return res.status(err?.code === "TIKTOK_NOT_LOGGED_IN" ? 401 : 502).json({
          status: "error",
          code: err?.code || "OBS_CATALOG_FAILED",
          message: err?.message || "Failed to fetch TikTok LIVE catalog.",
        });
      }
    });

    router.post("/obs-stream/create", async (req, res) => {
      const gate = await verifyObsAddonTicket({
        accessToken: this.authSession?.accessToken || null,
        boundTikTok: this.authSession?.tiktok_username || null,
        apiBaseUrl: this.authSession?.apiBaseUrl || process.env.SA_CHAOS_API_URL || "https://api.sa-chaos.id",
      });
      if (!gate.allowed) {
        return res.status(gate.status || 403).json({
          status: "error",
          code: gate.code,
          message: gate.message,
        });
      }
      try {
        const room = await globalTikTokObsStreamService.createRoom({
          title: req.body?.title || "Live",
          hashtagId: req.body?.hashtagId || req.body?.hashtag_id || null,
          gameTagId: req.body?.gameTagId || req.body?.game_tag_id || null,
        });
        return res.json({ status: "success", data: room });
      } catch (err) {
        const httpStatus =
          err?.code === "TIKTOK_NOT_LOGGED_IN" || err?.code === "TIKTOK_SESSION_EXPIRED" ? 401 : 502;
        return res.status(httpStatus).json({
          status: "error",
          code: err?.code || "OBS_ROOM_REFUSED",
          message: err?.message || "Failed to create TikTok LIVE room.",
        });
      }
    });

    router.post("/obs-stream/end", async (_req, res) => {
      const gate = await verifyObsAddonTicket({
        accessToken: this.authSession?.accessToken || null,
        boundTikTok: this.authSession?.tiktok_username || null,
        apiBaseUrl: this.authSession?.apiBaseUrl || process.env.SA_CHAOS_API_URL || "https://api.sa-chaos.id",
      });
      if (!gate.allowed) {
        return res.status(gate.status || 403).json({
          status: "error",
          code: gate.code,
          message: gate.message,
        });
      }
      try {
        const result = await globalTikTokObsStreamService.endRoom();
        return res.json({ status: "success", data: result });
      } catch (err) {
        const httpStatus =
          err?.code === "TIKTOK_NOT_LOGGED_IN" || err?.code === "TIKTOK_SESSION_EXPIRED" ? 401 : 502;
        return res.status(httpStatus).json({
          status: "error",
          code: err?.code || "OBS_END_FAILED",
          message: err?.message || "Failed to end TikTok LIVE room.",
        });
      }
    });

    return router;
  }

  buildEndpointList() {
    return [
      "/config/getconfig",
      "/config/product",
      "/config/products",
      "/config/switch-product",
      "/config/set-product",
      "/config/gifts",
      "/config/effects",
      "/config/check-audio-path",
      "/config/get-audio-effect",
      "/config/goal-config-effect",
      "/config/spinnwheel-effects",
      "/config/spinwheel-effects",
      "/config/spinwheel/spin",
      "/config/spinwheel/execute",
      "/config/get-saweria-effect",
      "/config/handle-general-config",
      "/config/audio-volume",
      "/config/music/control",
      "/config/mediashare",
      "/config/mediashare/control",
      "/config/handle-tiktok-config",
      "/config/tiktok/capture-cookies",
      "/config/obs-stream/status",
      "/config/obs-stream/login",
      "/config/obs-stream/logout",
      "/config/obs-stream/catalog",
      "/config/obs-stream/create",
      "/config/obs-stream/end",
      "/config/set-game-mode",
      "/config/handle-gift-config",
      "/config/handle-goal-config",
      "/config/handle-spinwheel-config",
      "/config/handle-saweria-config",
      "/config/donation-relay",
      "/config/donation-relay/regenerate-key",
      "/config/donation-relay/test",
      "/config/update-gifts",
      "/config/update-effects",
      "/config/excluded-effects",
      "/config/handle-excluded-effects",
      "/config/events",
      "/config/sync-status",
      "/config/indofinity/status",
      "/config/indofinity/launch",
      "/config/tiktok-vote/status",
      "/config/vote-config",
      "/config/get-vote-config",
      "/config/handle-vote-config",
      "/config/vote/reset",
      "/config/vote/start",
      "/config/execute-effect",
      "/config/heartbeat",
      "/config/immune/status",
      "/config/immune/trigger",
      "/config/immune/cancel",
    ];
  }

  setupEventStream(req, res) {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();

    res.write("retry: 5000\n\n");
    this.eventClients.add(res);

    this.writeEvent(res, "bridge-ready", {
      status: "success",
      product: this.getProductCode(),
      sync: this.lastSyncMeta,
      timestamp: new Date().toISOString(),
    });

    let keepAlive = setInterval(() => {
      try {
        res.write(": ping\n\n");
      } catch (error) {
        clearInterval(keepAlive);
        this.eventClients.delete(res);
      }
    }, 15000);

    req.on("close", () => {
      clearInterval(keepAlive);
      this.eventClients.delete(res);
    });
  }

  writeEvent(res, eventName, payload) {
    res.write(`event: ${eventName}\n`);
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  }

  broadcastEvent(eventName, payload) {
    let deadClients = [];
    this.eventClients.forEach((client) => {
      try {
        this.writeEvent(client, eventName, payload);
      } catch (error) {
        deadClients.push(client);
      }
    });

    deadClients.forEach((client) => {
      this.eventClients.delete(client);
    });
  }

  /** Goal hanya menyimpan ID efek, jadi data lengkapnya diambil dari daftar efek game aktif. */
  executeGoalEffect(effect, sender = {}) {
    const run = this.updateCallbacks.executeEffect;
    if (typeof run !== "function") return;
    const list = this.getEffectsList().filter((e) => String(e.id).toLowerCase() !== "immune");
    const found =
      effect.id === "random"
        ? list[Math.floor(Math.random() * list.length)]
        : this.findEffectById(this.getEffectsList(), effect.id);
    if (!found) {
      console.warn(`[GoalService] Efek '${effect.id}' tidak ada di game aktif.`);
      return;
    }
    run(found, { nickname: sender.sender, username: sender.sender, ...sender });
  }

  emitUpdate(type, payload = {}) {
    let callback = this.updateCallbacks[type];
    if (typeof callback === "function") {
      try {
        callback(payload);
      } catch (error) {
        console.log(`[LocalConfig] Callback error on ${type}:`, error.message);
      }
    }

    this.broadcastEvent(`${type}-changed`, {
      type,
      timestamp: new Date().toISOString(),
      ...payload,
    });
    this.featureHub?.refreshAngkringan();
  }

  triggerSpinwheel(options = {}) {
    if (global.isImmuneActive && global.isImmuneActive()) {
      let remSec = Math.ceil((global.getImmuneRemainingMs ? global.getImmuneRemainingMs() : 0) / 1000);
      console.log(`[IMMUNE BLOCKED] Spin Wheel dibatalkan karena mode Immune sedang aktif (${remSec}s tersisa).`);
      return { error: `Mode Immune sedang aktif (${remSec}s tersisa). Spin Wheel diblokir.` };
    }

    let spinwheel = this.readJSON(this.spinwheelPath, { effects: [], settings: {} });
    let effects = Array.isArray(spinwheel?.effects) ? spinwheel.effects : [];
    if (effects.length < 2) {
      console.warn("[Spinwheel] Need at least 2 effects to spin the wheel");
      return { error: "Dibutuhkan minimal 2 efek pada roda untuk memutar." };
    }

    let settings = {
      ...DEFAULT_SPINWHEEL_SETTINGS,
      ...(spinwheel.settings || {}),
    };

    let targetIndex =
      Number.isInteger(options.forceTargetIndex) &&
      options.forceTargetIndex >= 0 &&
      options.forceTargetIndex < effects.length
        ? options.forceTargetIndex
        : randomNess(0, effects.length - 1);

    let winner = effects[targetIndex];
    let spinId = `spin_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

    let user = {
      username: String(options.username || options.user || "Streamer").trim(),
      nickname: String(options.nickname || options.name || options.username || "Streamer").trim(),
      giftName: String(options.giftName || options.gift || "").trim(),
      amount: options.amount || "",
      source: String(options.source || "manual").trim(),
    };

    let spinPayload = {
      spinId,
      effects,
      targetIndex,
      winner,
      user,
      settings,
      timestamp: Date.now(),
    };

    if (this.isSpinning) {
      this.spinQueue.push({ spinPayload, winner, user, settings });
      console.log(`[Spinwheel] Spin queued for ${user.nickname}! Queue position: #${this.spinQueue.length}`);
      return {
        spinId,
        queued: true,
        position: this.spinQueue.length,
        targetIndex,
        winner,
        user,
        settings,
      };
    }

    this._dispatchSpin(spinPayload, winner, user, settings);
    return {
      spinId,
      targetIndex,
      winner,
      user,
      settings,
    };
  }

  _dispatchSpin(spinPayload, winner, user, settings) {
    this.isSpinning = true;
    let spinId = spinPayload.spinId;

    // Store in pendingSpins map
    this.pendingSpins.set(spinId, {
      spinPayload,
      executed: false,
      timeout: null,
    });

    // Broadcast SSE event to OBS overlay
    this.broadcastEvent("spinwheel-spin", spinPayload);

    // Fallback timer: if overlay doesn't confirm execution within spinDuration + 2500ms, execute automatically!
    let delayMs = (settings.spinDuration || 7) * 1000 + 2500;
    let fallbackTimer = setTimeout(() => {
      this.confirmSpinwheelExecution(spinId, winner.id, user, true);
    }, delayMs);

    let pendingRecord = this.pendingSpins.get(spinId);
    if (pendingRecord) {
      pendingRecord.timeout = fallbackTimer;
    }

    console.log(`[Spinwheel] Spin triggered! Winner: ${winner.name} (#${spinPayload.targetIndex + 1}) by ${user.nickname}`);
  }

  confirmSpinwheelExecution(spinId, effectId, user = {}, isFallback = false) {
    let pending = spinId ? this.pendingSpins.get(spinId) : null;
    if (!pending) {
      if (effectId) {
        let effectList = this.getEffectsList();
        let effect = this.findEffectById(effectList, effectId);
        if (effect && typeof this.updateCallbacks.executeEffect === "function") {
          this.updateCallbacks.executeEffect(effect, user);
          return { status: "success", executed: true, effect };
        }
      }
      return { status: "ignored", message: "Spin not found or already executed" };
    }

    if (pending.executed) {
      return { status: "already_executed", spinId };
    }

    pending.executed = true;
    if (pending.timeout) {
      clearTimeout(pending.timeout);
      pending.timeout = null;
    }

    let winnerEffect = pending.spinPayload.winner;
    let effectList = this.getEffectsList();
    let matchedEffect = this.findEffectById(effectList, winnerEffect.id) || winnerEffect;

    console.log(`[Spinwheel] Executing winner effect to game: ${matchedEffect.name} (Source: ${isFallback ? "Fallback Timeout" : "Overlay Callback"})`);
    if (typeof this.updateCallbacks.executeEffect === "function") {
      this.updateCallbacks.executeEffect(matchedEffect, pending.spinPayload.user || user);
    }

    let winnerDurationMs = Math.max(1000, Number(pending.spinPayload?.settings?.winnerDuration || 5) * 1000);
    setTimeout(() => {
      this.isSpinning = false;
      if (this.spinQueue.length > 0) {
        let next = this.spinQueue.shift();
        this._dispatchSpin(next.spinPayload, next.winner, next.user, next.settings);
      }
    }, winnerDurationMs);

    // Clean up after 30 seconds
    setTimeout(() => {
      this.pendingSpins.delete(spinId);
    }, 30000);

    return {
      status: "success",
      executed: true,
      effect: matchedEffect,
    };
  }

  async startGithubSyncLoop() {
    await this.syncEffectsFromGithub("startup");

    this.syncTimer = setInterval(() => {
      this.syncEffectsFromGithub("interval");
    }, this.githubSyncIntervalMs);

    if (typeof this.syncTimer.unref === "function") {
      this.syncTimer.unref();
    }
  }

  stopGithubSyncLoop() {
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
  }

  stop() {
    this.stopGithubSyncLoop();
    if (this.server) {
      this.server.close();
    }
  }

  // Solusi 2: Modifikasi method sync dengan validasi Caching ETag (If-None-Match)
  async syncEffectsFromGithub(reason = "interval") {
    let config = this.getConfig();
    let productKey = this.resolveProductKey(config);
    // Efek angkringan ada di aplikasi ini, jadi tidak pernah diambil dari luar.
    let effectUrl = productKey === ANGKRINGAN_KEY ? "" : resolveProductEffectUrl(productKey);

    if (!effectUrl) {
      this.lastSyncMeta = {
        status: "skipped",
        source: "local",
        updatedAt: new Date().toISOString(),
        productKey,
        url: "",
        message: "No GitHub URL configured for current product",
      };
      return {
        status: "skipped",
        changed: false,
        message: this.lastSyncMeta.message,
      };
    }

    // Ambil cache lokal per-product (jika ada)
    let cachedMetaData = this.readJSON(this.effectsCachePath, {});
    let productCache =
      cachedMetaData.products?.[productKey] ||
      (cachedMetaData.productKey === productKey ? cachedMetaData : null);
    let oldEtag = productCache?.etag || "";

    try {
      // Kirim header If-None-Match ke GitHub Raw
      let response = await axios.get(effectUrl, {
        timeout: 15000,
        headers: oldEtag ? { "If-None-Match": oldEtag } : {}
      });

      // Jika kode eksekusi sampai di sini, artinya status HTTP = 200 OK (Ada perubahan di repo GitHub)
      let newEtag = response.headers["etag"] || "";
      let remoteEffects = this.normalizeEffectsPayload(response.data);
      let localEffects = this.readEffects();
      let mergedEffects = this.mergeEffectData(localEffects, remoteEffects);

      let changed = JSON.stringify(localEffects) !== JSON.stringify(mergedEffects);
      if (changed) {
        this.writeJSON(this.effectsPath, mergedEffects);
      }

      // Simpan data berserta ETag barunya ke cache lokal (per-product)
      if (!cachedMetaData.products) {
        cachedMetaData.products = {};
      }
      cachedMetaData.products[productKey] = {
        updatedAt: new Date().toISOString(),
        productKey,
        url: effectUrl,
        etag: newEtag,
        data: mergedEffects,
      };
      cachedMetaData.updatedAt = new Date().toISOString();
      cachedMetaData.productKey = productKey;
      cachedMetaData.url = effectUrl;
      cachedMetaData.etag = newEtag;
      cachedMetaData.data = mergedEffects;
      this.writeJSON(this.effectsCachePath, cachedMetaData);

      let reconcileResult = this.reconcileWithEffects(mergedEffects);

      this.lastSyncMeta = {
        status: "success",
        source: "github",
        updatedAt: new Date().toISOString(),
        productKey,
        url: effectUrl,
        message: changed
          ? "Effect list synchronized from GitHub"
          : "Effect list already up to date",
      };

      if (changed || reconcileResult.changedSections.length > 0) {
        this.emitUpdate("effects", {
          source: "github",
          reason,
          effects: mergedEffects,
          sync: this.lastSyncMeta,
          reconcile: reconcileResult,
        });
      }

      return {
        status: "success",
        changed,
        reconcile: reconcileResult,
        sync: this.lastSyncMeta,
      };
    } catch (error) {
      // Catch blok untuk menangani respons HTTP khusus dari Axios
      if (error.response && error.response.status === 304) {
        // Status 304 Not Modified berarti file di GitHub tidak berubah.
        // PENTING: Jika pengguna baru saja beralih produk, effects.json saat ini mungkin masih berisi efek produk sebelumnya!
        // Pastikan effects.json memuat efek dari productCache untuk productKey saat ini.
        let changed = false;
        let reconcileResult = { changedSections: [] };
        if (productCache?.data) {
          try {
            let cachedProductEffects = this.normalizeEffectsPayload(productCache.data);
            let currentEffects = this.readEffects();
            if (JSON.stringify(currentEffects) !== JSON.stringify(cachedProductEffects)) {
              this.writeJSON(this.effectsPath, cachedProductEffects);
              reconcileResult = this.reconcileWithEffects(cachedProductEffects);
              changed = true;
            }
          } catch (e) {
            console.warn("[LocalConfig] Failed restoring cached product effects on 304:", e.message);
          }
        }

        this.lastSyncMeta = {
          status: "success",
          source: "github",
          updatedAt: new Date().toISOString(),
          productKey,
          url: effectUrl,
          message: "Effect list up to date (cached via 304 Not Modified)",
        };

        if (changed || reconcileResult.changedSections.length > 0) {
          this.emitUpdate("effects", {
            source: "github-cache",
            reason,
            effects: this.readEffects(),
            sync: this.lastSyncMeta,
            reconcile: reconcileResult,
          });
        }

        return {
          status: "success",
          changed,
          reconcile: reconcileResult,
          sync: this.lastSyncMeta,
        };
      }

      // Handle khusus jika terkena limit (429) atau error jaringan agar tidak crash
      // Coba pulihkan dari cache produk ini jika ada
      let changed = false;
      let reconcileResult = { changedSections: [] };
      if (productCache?.data) {
        try {
          let cachedProductEffects = this.normalizeEffectsPayload(productCache.data);
          let currentEffects = this.readEffects();
          if (JSON.stringify(currentEffects) !== JSON.stringify(cachedProductEffects)) {
            this.writeJSON(this.effectsPath, cachedProductEffects);
            reconcileResult = this.reconcileWithEffects(cachedProductEffects);
            changed = true;
          }
        } catch (e) {}
      }

      let currentActiveEffects = this.readEffects();
      let hasCachedEffects = Array.isArray(currentActiveEffects.Function) && currentActiveEffects.Function.length > 0;

      this.lastSyncMeta = {
        status: hasCachedEffects ? "cached" : "error",
        source: "device_cache",
        updatedAt: productCache?.updatedAt || cachedMetaData.updatedAt || new Date().toISOString(),
        productKey,
        url: effectUrl,
        message: hasCachedEffects
          ? `GitHub offline/down (${error.message}). Menggunakan cache lokal device (${currentActiveEffects.Function.length} efek).`
          : `Gagal sinkronisasi dari GitHub: ${error.message}`,
      };

      console.log(`[LocalConfig] GitHub sync notice: ${this.lastSyncMeta.message}`);

      if (changed || reconcileResult.changedSections.length > 0) {
        this.emitUpdate("effects", {
          source: "device_cache",
          reason,
          effects: currentActiveEffects,
          sync: this.lastSyncMeta,
          reconcile: reconcileResult,
        });
      }

      return {
        status: hasCachedEffects ? "cached" : "error",
        changed,
        source: "device_cache",
        message: this.lastSyncMeta.message,
        sync: this.lastSyncMeta,
      };
    }
  }

  mergeEffectData(localEffects, remoteEffects) {
    let merged = {
      ...(localEffects && typeof localEffects === "object" && !Array.isArray(localEffects)
        ? localEffects
        : {}),
    };

    Object.keys(remoteEffects).forEach((key) => {
      merged[key] = remoteEffects[key];
    });

    if (!Array.isArray(merged.Function)) {
      merged.Function = [];
    }

    return merged;
  }

  normalizeEffectsPayload(payload) {
    if (Array.isArray(payload)) {
      return { Function: payload };
    }

    if (payload && typeof payload === "object") {
      if (Array.isArray(payload.Function)) {
        return payload;
      }

      if (Array.isArray(payload.effects)) {
        return {
          ...payload,
          Function: payload.effects,
        };
      }
    }

    throw new Error("Invalid effect payload from source");
  }

  reconcileWithEffects(effectsPayload) {
    let changedSections = [];
    let effectList = Array.isArray(effectsPayload?.Function) ? effectsPayload.Function : [];

    // SAFEGUARD: Jangan pernah reconcile jika list efek kosong (misal saat GitHub down)
    // agar konfigurasi gift, goal, saweria, dan spinwheel pengguna TIDAK TERHAPUS.
    if (effectList.length === 0) {
      console.log("[LocalConfig] Reconcile dilewati karena daftar efek kosong (melindungi konfigurasi pengguna).");
      return {
        changedSections: [],
      };
    }

    let effectById = new Map();
    let effectDescriptionSet = new Set();

    effectList.forEach((effect) => {
      if (!effect || typeof effect !== "object") {
        return;
      }

      let id = String(effect.id || "").trim();
      if (id !== "") {
        effectById.set(id.toLowerCase(), effect);
      }

      let description = String(effect.description || "").trim();
      if (description !== "") {
        effectDescriptionSet.add(description.toLowerCase());
      }
    });

    let gifts = this.readJSON(this.giftsPath, []);
    if (Array.isArray(gifts)) {
      let giftsChanged = false;
      gifts.forEach((gift) => {
        let runEffect = String(gift.run_effect || "").trim();
        if (
          runEffect !== "" &&
          !this.isSpecialRunEffect(runEffect) &&
          !effectDescriptionSet.has(runEffect.toLowerCase())
        ) {
          gift.run_effect = "";
          giftsChanged = true;
        }

        let normalizedCombo = this.normalizeComboList(gift.run_combo);
        let filteredCombo = normalizedCombo.filter((comboId) =>
          effectById.has(comboId.toLowerCase()),
        );
        if (
          JSON.stringify(normalizedCombo) !== JSON.stringify(filteredCombo) ||
          !Array.isArray(gift.run_combo)
        ) {
          gift.run_combo = filteredCombo;
          giftsChanged = true;
        }
      });

      if (giftsChanged) {
        this.saveGifts(gifts);
        changedSections.push("gifts");
        this.emitUpdate("gifts", {
          source: "effects-reconcile",
          gifts,
        });
      }
    }

    let goalRaw = this.normalizeGoalConfig(
      this.readJSON(this.goalPath, { goals: [], id: "", effect: "" }),
    );
    let nextGoals = [];
    let usedGoalKeys = new Set();

    goalRaw.goals.forEach((goal, index) => {
      let goalEffect = effectById.get(
        String(goal.id || "")
          .trim()
          .toLowerCase(),
      );
      if (!goalEffect) {
        return;
      }

      let goalName = String(goal.name || "").trim() || `Goal ${nextGoals.length + 1}`;
      let keyBase = this.toGoalKey(goal.key || goalName, nextGoals.length + 1);
      let key = keyBase;
      let suffix = 2;

      while (usedGoalKeys.has(key)) {
        key = `${keyBase}-${suffix}`;
        suffix++;
      }

      usedGoalKeys.add(key);
      nextGoals.push({
        name: goalName,
        key,
        id: String(goalEffect.id),
        effect: String(goalEffect.name || ""),
      });
    });

    let nextGoalConfig = this.normalizeGoalConfig({ goals: nextGoals });
    if (JSON.stringify(goalRaw) !== JSON.stringify(nextGoalConfig)) {
      this.saveGoalConfig(nextGoalConfig);
      changedSections.push("goal");
      this.emitUpdate("goal", {
        source: "effects-reconcile",
        goal: nextGoalConfig,
      });
    }

    let saweria = this.readJSON(this.saweriaPath, []);
    if (Array.isArray(saweria)) {
      let saweriaChanged = false;
      saweria.forEach((entry) => {
        let effectId = String(entry.effect_id || "").trim();
        if (effectId === "") {
          return;
        }

        if (!effectById.has(effectId.toLowerCase()) && !this.isSpecialRunEffect(effectId)) {
          entry.effect_id = "";
          entry.run_effect = "";
          saweriaChanged = true;
        }
      });

      if (saweriaChanged) {
        this.writeJSON(this.saweriaPath, saweria);
        changedSections.push("saweria");
        this.emitUpdate("saweria", {
          source: "effects-reconcile",
          saweria,
        });
      }
    }

    let spinwheel = this.readJSON(this.spinwheelPath, { effects: [] });
    if (spinwheel && typeof spinwheel === "object") {
      let currentEffects = Array.isArray(spinwheel.effects) ? spinwheel.effects : [];
      let nextSpinwheelEffects = currentEffects
        .map((item) => {
          let selectedEffect = effectById.get(
            String(item?.id || "")
              .trim()
              .toLowerCase(),
          );
          if (!selectedEffect) {
            return null;
          }

          let defaultEffectName = String(selectedEffect.name || "").trim();
          let customLabel = String(
            item?.custom_label || item?.customLabel || item?.custom_name || "",
          ).trim();
          let currentName = String(item?.name || "").trim();
          let resolvedCustomLabel =
            (customLabel && customLabel !== defaultEffectName ? customLabel : "") ||
            (currentName && currentName !== defaultEffectName ? currentName : "");
          let finalName = resolvedCustomLabel || defaultEffectName;

          let entry = {
            id: String(selectedEffect.id),
            name: finalName,
          };
          if (resolvedCustomLabel) {
            entry.custom_label = resolvedCustomLabel;
          }
          return entry;
        })
        .filter((item) => item != null);

      if (JSON.stringify(currentEffects) !== JSON.stringify(nextSpinwheelEffects)) {
        let nextSpinwheel = { effects: nextSpinwheelEffects, settings: spinwheel?.settings || { ...DEFAULT_SPINWHEEL_SETTINGS } };
        this.saveSpinwheelConfig(nextSpinwheel);
        changedSections.push("spinwheel");
        this.emitUpdate("spinwheel", {
          source: "effects-reconcile",
          spinwheel: nextSpinwheel,
        });
      }
    }

    return {
      changedSections,
    };
  }

  resolveProductKey(config) {
    let currentConfig = config || this.getConfig();
    let candidates = [
      currentConfig?.General?.Product,
      currentConfig?.General?.product,
      this.productCode,
      currentConfig?.General?.Mode,
      currentConfig?.General?.Variant,
      currentConfig?.product,
      currentConfig?.mode,
      currentConfig?.variant,
    ];

    for (let i = 0; i < candidates.length; i++) {
      let key = normalizeProductKey(candidates[i]);
      if (key !== PRODUCT_KEYS.UNKNOWN) {
        this.productCode = key;
        return key;
      }
    }

    let fallback = normalizeProductKey(this.productCode);
    let resolved = fallback !== PRODUCT_KEYS.UNKNOWN ? fallback : PRODUCT_KEYS.DE;
    this.productCode = resolved;
    return resolved;
  }

  getProductCode() {
    let config = this.getConfig();
    let key = this.resolveProductKey(config);
    if (key === PRODUCT_KEYS.UNKNOWN) {
      return PRODUCT_KEYS.DE;
    }

    return key;
  }

  applyApiLicense(apiPayload) {
    if (!apiPayload || typeof apiPayload !== "object") return null;
    const edition = String(apiPayload.edition || apiPayload.version || "").trim();
    const version = String(apiPayload.version || apiPayload.edition || "").trim();
    const rawTarget = edition || version || apiPayload.product || "";
    if (!rawTarget) return null;

    const normalizedTarget = normalizeProductKey(rawTarget);
    this.licensedEdition = edition || version;
    this.licensedVersion = version || edition;
    this.licensedProduct = normalizedTarget;
    global.licensedProduct = normalizedTarget;
    global.licensedEdition = this.licensedEdition;

    return {
      licensedProduct: this.licensedProduct,
      edition: this.licensedEdition,
      version: this.licensedVersion,
    };
  }

  isMultiProductLicense() {
    if (!this.licensedEdition && !this.licensedVersion) return false;
    const ed = String(this.licensedEdition || "").toUpperCase();
    const ver = String(this.licensedVersion || "").toUpperCase();
    return (
      ed.includes("MULTI") ||
      ed.includes("ALL") ||
      ver.includes("MULTI") ||
      ver.includes("ALL") ||
      this.licensedProduct === "ALL"
    );
  }

  isLicenseLocked() {
    return Boolean(
      this.licensedProduct &&
        this.licensedProduct !== PRODUCT_KEYS.UNKNOWN &&
        this.licensedProduct !== "ALL" &&
        !this.isMultiProductLicense()
    );
  }

  getLicensedProduct() {
    return this.licensedProduct;
  }

  getProductGiftsPath(productKey) {
    let key = normalizeProductKey(productKey || this.getProductCode());
    return path.resolve(this.rootPath, `gifts_${key}.json`);
  }

  getProductGoalPath(productKey) {
    let key = normalizeProductKey(productKey || this.getProductCode());
    return path.resolve(this.rootPath, `gce_${key}.json`);
  }

  getProductSpinwheelPath(productKey) {
    let key = normalizeProductKey(productKey || this.getProductCode());
    return path.resolve(this.rootPath, `spinwheel_${key}.json`);
  }

  saveGifts(gifts, productKey = null) {
    let targetKey = normalizeProductKey(productKey || this.getProductCode());
    let activeKey = this.getProductCode();

    if (targetKey === activeKey) {
      this.writeJSON(this.giftsPath, gifts);
    }
    let perProductPath = this.getProductGiftsPath(targetKey);
    this.writeJSON(perProductPath, gifts);
  }

  saveGoalConfig(goalConfig, productKey = null) {
    let targetKey = normalizeProductKey(productKey || this.getProductCode());
    let activeKey = this.getProductCode();
    if (targetKey === activeKey) {
      this.writeJSON(this.goalPath, goalConfig);
    }
    this.writeJSON(this.getProductGoalPath(targetKey), goalConfig);
  }

  saveSpinwheelConfig(spinwheelConfig, productKey = null) {
    let targetKey = normalizeProductKey(productKey || this.getProductCode());
    let activeKey = this.getProductCode();
    if (targetKey === activeKey) {
      this.writeJSON(this.spinwheelPath, spinwheelConfig);
    }
    this.writeJSON(this.getProductSpinwheelPath(targetKey), spinwheelConfig);
  }

  getProductExcludedEffectsPath(productKey) {
    let key = normalizeProductKey(productKey || this.getProductCode());
    return path.resolve(this.rootPath, `excluded_effects_${key}.json`);
  }

  getExcludedEffects(productKey = null) {
    let targetKey = normalizeProductKey(productKey || this.getProductCode());
    let activeKey = this.getProductCode();
    let filePath = targetKey === activeKey ? this.excludedEffectsPath : this.getProductExcludedEffectsPath(targetKey);
    let data = this.readJSON(filePath, null);
    if (data === null && targetKey === activeKey) {
      data = this.readJSON(this.getProductExcludedEffectsPath(targetKey), []);
    }
    if (Array.isArray(data)) return data;
    if (data && Array.isArray(data.excludedEffects)) return data.excludedEffects;
    return [];
  }

  saveExcludedEffects(excludedEffects, productKey = null) {
    let targetKey = normalizeProductKey(productKey || this.getProductCode());
    let activeKey = this.getProductCode();
    let list = Array.isArray(excludedEffects) ? excludedEffects : [];

    if (targetKey === activeKey) {
      this.writeJSON(this.excludedEffectsPath, list);
    }
    this.writeJSON(this.getProductExcludedEffectsPath(targetKey), list);
  }

  loadProductCatalogCache() {
    try {
      const cached = this.readJSON(this.productsCachePath, null);
      if (cached && Array.isArray(cached.products) && cached.products.length > 0) {
        hydrateDynamicProductCatalog(cached.products, {
          fetched_at: cached.fetched_at || null,
          etag: cached.etag || null,
          source: "disk_cache",
        });
      }
    } catch {
      // ignore missing/corrupt cache
    }
  }

  syncProductCatalog(products = [], meta = {}) {
    const hydrated = hydrateDynamicProductCatalog(products, meta);
    this.writeJSON(this.productsCachePath, {
      products: hydrated,
      fetched_at: dynamicCatalogMeta.fetched_at,
      etag: dynamicCatalogMeta.etag,
    });
    return hydrated;
  }

  async verifyLiveConnect({ target, connector = "indofinity", ticket = null, publicKeyPem, fetchImpl, nowSec } = {}) {
    const normTarget = normalizeTikTokTarget(target || this.authSession?.tiktok_username || "");

    // If a pre-fetched ticket was provided, verify it directly against the bundled public key
    if (ticket) {
      const check = verifyConnectTicket(ticket, publicKeyPem, { expectedTarget: normTarget, nowSec });
      if (!check.valid) {
        const block = { code: check.code, message: check.message, target: normTarget };
        this.authSession.lastConnectBlockError = block;
        return { allowed: false, ...block };
      }
      this.authSession.lastConnectBlockError = null;
      return { allowed: true, code: "OK", target: check.target, claims: check.claims };
    }

    const legacyGate = evaluateLegacyV1LiveAccess({
      target: normTarget,
      authSession: this.authSession,
      legacyV1Session: global.legacyV1TokenSession || null,
      fallbackOwner: global.tokenOwner || global.gameClientOwner || "",
    });
    if (legacyGate) {
      if (!legacyGate.allowed) {
        this.authSession.lastConnectBlockError = {
          code: legacyGate.code,
          message: legacyGate.message,
          target: normTarget,
          at: new Date().toISOString(),
        };
      } else {
        this.authSession.lastConnectBlockError = null;
      }
      return legacyGate;
    }

    const res = await requestAndVerifyConnectTicket({
      target: normTarget,
      connector,
      accessToken: this.authSession?.accessToken || null,
      boundTikTok: this.authSession?.tiktok_username || "",
      apiBaseUrl: this.authSession?.apiBaseUrl || process.env.SA_CHAOS_API_URL || "https://api.sa-chaos.id",
      publicKeyPem,
      fetchImpl,
      nowSec,
    });

    if (!res.allowed) {
      this.authSession.lastConnectBlockError = {
        code: res.code,
        message: res.message,
        target: normTarget,
        at: new Date().toISOString(),
      };
      if (global.mainWindowInstance && !global.mainWindowInstance.isDestroyed()) {
        try {
          global.mainWindowInstance.webContents.send("tiktok:live-connect-blocked", this.authSession.lastConnectBlockError);
        } catch {}
      }
    } else {
      this.authSession.lastConnectBlockError = null;
    }

    return res;
  }

  isConfiguredCloudGift(gift) {
    if (!gift || typeof gift !== "object") return false;
    const runEffect = String(gift.run_effect || "").trim().toLowerCase();
    const hasEffect = Boolean(runEffect && runEffect !== "disable");
    const hasCustomLabel = String(gift.custom_label || "").trim().length > 0;
    const hasCombo = Array.isArray(gift.run_combo) && gift.run_combo.length > 0;
    const hasDuration = Number(gift.duration || 0) > 0;
    const hasRepeat = Number(gift.repeat_count || gift.run_count || 1) > 1;
    return hasEffect || hasCustomLabel || hasCombo || hasDuration || hasRepeat;
  }

  buildCloudSnapshot(productKeyOverride = null) {
    const productKey = normalizeProductKey(productKeyOverride || this.getProductCode());
    const currentProduct = normalizeProductKey(this.getProductCode());
    const isCurrentProduct = productKey === currentProduct;

    const localCfg = this.getConfig();
    const generalCopy = { ...(localCfg.General || {}) };
    delete generalCopy.GTA_PATH;
    if (localCfg.ComboEffect && typeof localCfg.ComboEffect === "object") {
      generalCopy.ComboEffect = { ...localCfg.ComboEffect };
    }

    const giftsFilePath = isCurrentProduct ? this.giftsPath : this.getProductGiftsPath(productKey);
    const rawGifts = this.readJSON(giftsFilePath, []);
    const configuredGifts = Array.isArray(rawGifts)
      ? rawGifts
          .filter((g) => this.isConfiguredCloudGift(g))
          .map((g) => ({
            id: g.id,
            name: g.name,
            diamond_count: Number(g.diamond_count || 0),
            run_effect: String(g.run_effect || ""),
            custom_label: String(g.custom_label || ""),
            duration: Number(g.duration || 0),
            repeat_count: Math.max(1, Number(g.repeat_count || g.run_count || 1)),
            run_count: Math.max(1, Number(g.repeat_count || g.run_count || 1)),
            ...(Array.isArray(g.run_combo) && g.run_combo.length > 0 ? { run_combo: g.run_combo } : {}),
          }))
      : [];

    const spinwheelFilePath = isCurrentProduct
      ? this.spinwheelPath
      : this.getProductSpinwheelPath(productKey);
    const rawSpinwheel = this.readJSON(spinwheelFilePath, {
      effects: [],
      settings: { ...DEFAULT_SPINWHEEL_SETTINGS },
    });
    const spinwheel = {
      effects: Array.isArray(rawSpinwheel?.effects) ? rawSpinwheel.effects : [],
      settings: {
        ...DEFAULT_SPINWHEEL_SETTINGS,
        ...(rawSpinwheel?.settings && typeof rawSpinwheel.settings === "object" ? rawSpinwheel.settings : {}),
      },
    };

    const goalFilePath = isCurrentProduct ? this.goalPath : this.getProductGoalPath(productKey);
    const goal = this.normalizeGoalConfig(
      this.readJSON(goalFilePath, { goals: [], id: "", effect: "" })
    );

    const vote = this.getVoteConfig();
    const rawSaweria = this.readJSON(this.saweriaPath, []);
    const saweria = Array.isArray(rawSaweria) ? rawSaweria : [];
    const excludedEffects = this.getExcludedEffects(productKey);

    const rawRelay = localCfg.DonationRelay && typeof localCfg.DonationRelay === "object"
      ? localCfg.DonationRelay
      : {};
    const donationRelay = {
      Enabled: Boolean(rawRelay.Enabled),
      Provider: String(rawRelay.Provider || "saweria"),
      RelayUrl: String(rawRelay.RelayUrl || ""),
      UserKey: String(rawRelay.UserKey || ""),
      SaweriaStreamKey: String(rawRelay.SaweriaStreamKey || ""),
      SociaBuzzChannelId: String(rawRelay.SociaBuzzChannelId || ""),
      TrakteerOverlayToken: String(rawRelay.TrakteerOverlayToken || ""),
      TakoOverlayKey: String(rawRelay.TakoOverlayKey || ""),
      BagiBagiAlertboxUrl: String(rawRelay.BagiBagiAlertboxUrl || ""),
      IndofinityReforward: Boolean(rawRelay.IndofinityReforward),
    };

    const rawTiktok = localCfg.Tiktok && typeof localCfg.Tiktok === "object" ? localCfg.Tiktok : {};
    const tiktok = {};
    [
      "Provider",
      "TiktokUseIndofinity",
      "AutoFallbackEnabled",
      "TiktokVoteEnable",
      "TiktokVoteCooldown",
      "TiktokFollowEnable",
      "TiktokFollowCooldown",
      "TiktokShareEnable",
      "TiktokShareCooldown",
      "TiktokLikeEnable",
      "TiktokLikeCooldown",
      "TiktokCommentEnable",
      "TiktokCommentCooldown",
    ].forEach((k) => {
      if (rawTiktok[k] !== undefined) {
        tiktok[k] = rawTiktok[k];
      }
    });

    const streamFeatures =
      this.featureHub && typeof this.featureHub.exportCloudSnapshot === "function"
        ? this.featureHub.exportCloudSnapshot()
        : undefined;

    return {
      general: generalCopy,
      gifts: configuredGifts,
      spinwheel,
      vote,
      goal,
      saweria,
      excludedEffects,
      donationRelay,
      tiktok,
      ...(streamFeatures ? { streamFeatures } : {}),
    };
  }

  applyCloudBundleToLocal(productKey, cloud, { reconcileLocal = false, source = "cloud-sync" } = {}) {
    if (!cloud || typeof cloud !== "object") {
      return { appliedSections: [], missingLocalSections: [] };
    }
    const targetProduct = normalizeProductKey(productKey || this.getProductCode());
    const currentProduct = normalizeProductKey(this.getProductCode());
    const isCurrentProduct = targetProduct === currentProduct;
    const appliedSections = [];
    const missingLocalSections = [];

    this.isApplyingCloudConfig = true;
    try {
      const localCfg = this.getConfig();
      const prevVolume = normalizeAudioVolume(localCfg.General?.AudioVolume, 100);
      const prevTraffic = localCfg.General?.TrafficDensity;
      let configDirty = false;
      let audioVolumeChanged = false;
      let nextAudioVolume = prevVolume;
      let trafficChanged = false;

      if (cloud.general && typeof cloud.general === "object" && Object.keys(cloud.general).length > 0) {
        const safeGeneral = { ...cloud.general };
        delete safeGeneral.GTA_PATH;
        const incomingCombo =
          safeGeneral.ComboEffect && typeof safeGeneral.ComboEffect === "object"
            ? safeGeneral.ComboEffect
            : safeGeneral.comboEffect && typeof safeGeneral.comboEffect === "object"
              ? safeGeneral.comboEffect
              : null;
        delete safeGeneral.ComboEffect;
        delete safeGeneral.comboEffect;

        if (incomingCombo) {
          localCfg.ComboEffect = { ...(localCfg.ComboEffect || {}), ...incomingCombo };
          configDirty = true;
        }

        if (Object.keys(safeGeneral).length > 0) {
          localCfg.General = { ...(localCfg.General || {}), ...safeGeneral };
          if (safeGeneral.AudioVolume !== undefined || safeGeneral.audioVolume !== undefined) {
            nextAudioVolume = normalizeAudioVolume(
              safeGeneral.AudioVolume ?? safeGeneral.audioVolume,
              prevVolume
            );
            localCfg.General.AudioVolume = nextAudioVolume;
            audioVolumeChanged = nextAudioVolume !== prevVolume || source === "cloud-sse";
          }
          if (localCfg.General.TrafficDensity !== prevTraffic) {
            trafficChanged = true;
          }
          configDirty = true;
        }
        appliedSections.push("general");
      } else if (reconcileLocal && Object.keys(localCfg.General || {}).length > 0) {
        missingLocalSections.push("general");
      }

      if (cloud.tiktok && typeof cloud.tiktok === "object" && Object.keys(cloud.tiktok).length > 0) {
        const safeTiktok = { ...cloud.tiktok };
        delete safeTiktok.IndofinityApiToken;
        delete safeTiktok.SessionId;
        delete safeTiktok.Cookies;
        localCfg.Tiktok = { ...(localCfg.Tiktok || {}), ...safeTiktok };
        configDirty = true;
        appliedSections.push("tiktok");
      }

      if (cloud.donationRelay && typeof cloud.donationRelay === "object" && Object.keys(cloud.donationRelay).length > 0) {
        const safeRelay = { ...cloud.donationRelay };
        delete safeRelay.WebhookSecret;
        const prevBagibagi = String(localCfg.DonationRelay?.BagiBagiAlertboxUrl || "");
        localCfg.DonationRelay = { ...(localCfg.DonationRelay || {}), ...safeRelay };
        configDirty = true;
        appliedSections.push("donationRelay");
        if (
          isCurrentProduct &&
          String(localCfg.DonationRelay.BagiBagiAlertboxUrl || "") !== prevBagibagi
        ) {
          const media = normalizeMediaShareConfig(localCfg.MediaShare);
          broadcastMediaShareConfig({
            ...media,
            bagibagiAlertboxUrl: String(localCfg.DonationRelay.BagiBagiAlertboxUrl || ""),
          });
        }
      } else if (reconcileLocal && localCfg.DonationRelay && Object.keys(localCfg.DonationRelay).length > 0) {
        missingLocalSections.push("donationRelay");
      }

      if (configDirty) {
        this.ensureConfigShape(localCfg);
        this.writeJSON(this.configPath, localCfg);
        if (GeneralConfig?.General && localCfg.General?.AudioVolume !== undefined) {
          GeneralConfig.General.AudioVolume = localCfg.General.AudioVolume;
        }
        if (audioVolumeChanged) {
          broadcastAudioVolume(nextAudioVolume);
          this.emitUpdate("audio-volume", {
            source,
            audioVolume: nextAudioVolume,
          });
        }
        if (trafficChanged) {
          broadcastTrafficDensity(localCfg.General.TrafficDensity);
        }
        if (
          currentProduct === PRODUCT_KEYS.DE &&
          localCfg.General?.GTA_PATH &&
          localCfg.General.GTA_PATH !== "empty" &&
          (trafficChanged || cloud.general?.EnableEntryInfoPoolPatch !== undefined || cloud.general?.EntryInfoPoolSize !== undefined)
        ) {
          syncChaosModIni(localCfg.General.GTA_PATH, {
            trafficDensity: localCfg.General.TrafficDensity,
            enableEntryInfoPoolPatch: localCfg.General.EnableEntryInfoPoolPatch,
            entryInfoPoolSize: localCfg.General.EntryInfoPoolSize,
          });
        }
        if (cloud.tiktok && global.TikTokProviderManager && cloud.tiktok.SigningServer) {
          global.TikTokProviderManager.setSigningServer(cloud.tiktok.SigningServer, { saveConfig: false });
        }
        if (cloud.tiktok && global.TiktokHandler?.reloadConfigFromGeneral) {
          global.TiktokHandler.reloadConfigFromGeneral();
        }
        this.emitUpdate("config", {
          source,
          config: localCfg,
          product: currentProduct,
        });
      }

      const localGifts = this.readJSON(
        isCurrentProduct ? this.giftsPath : this.getProductGiftsPath(targetProduct),
        []
      );
      const localHasConfiguredGifts = Array.isArray(localGifts) && localGifts.some((g) => this.isConfiguredCloudGift(g));
      const cloudHasGiftsArray = Array.isArray(cloud.gifts);

      if (cloudHasGiftsArray && (cloud.gifts.length > 0 || !reconcileLocal)) {
        const cloudById = new Map(cloud.gifts.map((g) => [String(g.id), g]));
        let nextGifts = [];
        if (Array.isArray(localGifts) && localGifts.length > 0) {
          const seenIds = new Set();
          nextGifts = localGifts.map((lg) => {
            const key = String(lg.id);
            seenIds.add(key);
            const cg = cloudById.get(key);
            if (!cg) {
              // On live sync (e.g. Web removed mapping), clear trigger but retain gift catalog entry & icon
              if (!reconcileLocal) {
                const cleared = {
                  ...lg,
                  run_effect: "",
                  custom_label: "",
                  duration: 0,
                  repeat_count: 1,
                  run_count: 1,
                };
                delete cleared.run_combo;
                return cleared;
              }
              return lg;
            }
            const nextRepeat = Math.max(1, Number(cg.repeat_count ?? cg.run_count ?? lg.repeat_count ?? 1));
            const updated = {
              ...lg,
              run_effect: String(cg.run_effect ?? ""),
              custom_label: String(cg.custom_label ?? ""),
              duration: Number(cg.duration ?? 0),
              repeat_count: nextRepeat,
              run_count: nextRepeat,
            };
            if (Array.isArray(cg.run_combo) && cg.run_combo.length > 0) {
              updated.run_combo = cg.run_combo;
            } else {
              delete updated.run_combo;
            }
            return updated;
          });
          // Also append any cloud-only gift IDs if not in local catalog yet
          for (const cg of cloud.gifts) {
            if (!seenIds.has(String(cg.id))) {
              nextGifts.push({
                id: cg.id,
                name: cg.name || `Gift #${cg.id}`,
                diamond_count: Number(cg.diamond_count || 0),
                run_effect: String(cg.run_effect || ""),
                custom_label: String(cg.custom_label || ""),
                duration: Number(cg.duration || 0),
                repeat_count: Math.max(1, Number(cg.repeat_count || cg.run_count || 1)),
                run_count: Math.max(1, Number(cg.repeat_count || cg.run_count || 1)),
                ...(Array.isArray(cg.run_combo) && cg.run_combo.length > 0 ? { run_combo: cg.run_combo } : {}),
              });
            }
          }
        } else {
          nextGifts = cloud.gifts;
        }
        this.saveGifts(nextGifts, targetProduct);
        if (isCurrentProduct) {
          this.emitUpdate("gifts", { source, gifts: nextGifts, product: targetProduct });
        }
        appliedSections.push("gifts");
      } else if (reconcileLocal && localHasConfiguredGifts) {
        missingLocalSections.push("gifts");
      }

      if (
        cloud.spinwheel &&
        typeof cloud.spinwheel === "object" &&
        ((Array.isArray(cloud.spinwheel.effects) && cloud.spinwheel.effects.length > 0) ||
          (cloud.spinwheel.settings && Object.keys(cloud.spinwheel.settings).length > 0) ||
          !reconcileLocal)
      ) {
        const nextSpinwheel = {
          effects: Array.isArray(cloud.spinwheel.effects) ? cloud.spinwheel.effects : [],
          settings: {
            ...DEFAULT_SPINWHEEL_SETTINGS,
            ...(cloud.spinwheel.settings && typeof cloud.spinwheel.settings === "object"
              ? cloud.spinwheel.settings
              : {}),
          },
        };
        this.saveSpinwheelConfig(nextSpinwheel, targetProduct);
        if (isCurrentProduct) {
          this.emitUpdate("spinwheel", { source, spinwheel: nextSpinwheel, product: targetProduct });
        }
        appliedSections.push("spinwheel");
      } else if (reconcileLocal) {
        const localSpin = this.readJSON(
          isCurrentProduct ? this.spinwheelPath : this.getProductSpinwheelPath(targetProduct),
          { effects: [] }
        );
        if (Array.isArray(localSpin?.effects) && localSpin.effects.length > 0) {
          missingLocalSections.push("spinwheel");
        }
      }

      if (
        cloud.vote &&
        typeof cloud.vote === "object" &&
        ((Array.isArray(cloud.vote.giftPoints) && cloud.vote.giftPoints.length > 0) ||
          (cloud.vote.settings && Object.keys(cloud.vote.settings).length > 0) ||
          !reconcileLocal)
      ) {
        const prevVote = this.getVoteConfig();
        const nextVote = {
          settings: {
            ...(prevVote.settings || {}),
            ...(cloud.vote.settings && typeof cloud.vote.settings === "object" ? cloud.vote.settings : {}),
          },
          giftPoints: Array.isArray(cloud.vote.giftPoints) ? cloud.vote.giftPoints : prevVote.giftPoints || [],
        };
        this.writeJSON(this.voteConfigPath, nextVote);
        if (localCfg.Tiktok) {
          localCfg.Tiktok.TiktokVoteEnable = Boolean(nextVote.settings.enabled);
          localCfg.Tiktok.TiktokVoteCooldown = Number(nextVote.settings.cooldown || 30000);
          this.writeJSON(this.configPath, localCfg);
        }
        if (global.TiktokHandler) {
          global.TiktokHandler.reloadConfigFromGeneral?.();
          global.TiktokHandler.reloadVoteConfig?.();
          global.TiktokHandler.broadcastVoteToSSE?.(true);
        }
        this.emitUpdate("vote-config", { source, voteConfig: nextVote });
        appliedSections.push("vote");
      } else if (reconcileLocal) {
        const localVote = this.readJSON(this.voteConfigPath, null);
        if (localVote && Array.isArray(localVote.giftPoints) && localVote.giftPoints.length > 0) {
          missingLocalSections.push("vote");
        }
      }

      if (
        cloud.goal &&
        typeof cloud.goal === "object" &&
        ((Array.isArray(cloud.goal.goals) && cloud.goal.goals.length > 0) || !reconcileLocal)
      ) {
        const normalizedGoal = this.normalizeGoalConfig(cloud.goal);
        if (isCurrentProduct) {
          this.writeJSON(this.goalPath, normalizedGoal);
        }
        this.writeJSON(this.getProductGoalPath(targetProduct), normalizedGoal);
        if (isCurrentProduct) {
          this.emitUpdate("goal", { source, goal: normalizedGoal, product: targetProduct });
        }
        appliedSections.push("goal");
      } else if (reconcileLocal) {
        const localGoal = this.readJSON(
          isCurrentProduct ? this.goalPath : this.getProductGoalPath(targetProduct),
          { goals: [] }
        );
        if (Array.isArray(localGoal?.goals) && localGoal.goals.length > 0) {
          missingLocalSections.push("goal");
        }
      }

      const cloudSaweriaRules = Array.isArray(cloud.saweria)
        ? cloud.saweria
        : cloud.saweria && Array.isArray(cloud.saweria.rules)
          ? cloud.saweria.rules
          : null;
      if (Array.isArray(cloudSaweriaRules) && (cloudSaweriaRules.length > 0 || !reconcileLocal)) {
        this.writeJSON(this.saweriaPath, cloudSaweriaRules);
        this.emitUpdate("saweria", { source, saweria: cloudSaweriaRules });
        appliedSections.push("saweria");
      } else if (reconcileLocal) {
        const localSaweria = this.readJSON(this.saweriaPath, []);
        if (Array.isArray(localSaweria) && localSaweria.length > 0) {
          missingLocalSections.push("saweria");
        }
      }

      if (Array.isArray(cloud.excludedEffects) && (cloud.excludedEffects.length > 0 || !reconcileLocal)) {
        this.saveExcludedEffects(cloud.excludedEffects, targetProduct);
        if (isCurrentProduct) {
          this.emitUpdate("excluded-effects", {
            source,
            product: targetProduct,
            excludedEffects: cloud.excludedEffects,
          });
        }
        appliedSections.push("excludedEffects");
      } else if (reconcileLocal) {
        const localExcluded = this.getExcludedEffects(targetProduct);
        if (Array.isArray(localExcluded) && localExcluded.length > 0) {
          missingLocalSections.push("excludedEffects");
        }
      }

      if (cloud.streamFeatures && typeof cloud.streamFeatures === "object" && Object.keys(cloud.streamFeatures).length > 0) {
        if (this.featureHub && typeof this.featureHub.applyCloudSnapshot === "function") {
          this.featureHub.applyCloudSnapshot(cloud.streamFeatures);
        }
        appliedSections.push("streamFeatures");
      } else if (reconcileLocal && this.featureHub && typeof this.featureHub.exportCloudSnapshot === "function") {
        missingLocalSections.push("streamFeatures");
      }

      return { appliedSections, missingLocalSections };
    } finally {
      this.isApplyingCloudConfig = false;
    }
  }

  scheduleCloudPush(reason = "local-edit", delayMs = 180, productKeyOverride = null) {
    if (this.isApplyingCloudConfig) return;
    if (!this.authSession?.accessToken) return;
    const targetProduct = normalizeProductKey(productKeyOverride || this.getProductCode());
    if (!targetProduct || targetProduct === PRODUCT_KEYS.UNKNOWN) return;

    if (this.cloudPushTimer) {
      clearTimeout(this.cloudPushTimer);
    }
    this.cloudPushTimer = setTimeout(() => {
      this.cloudPushTimer = null;
      this.pushCloudConfig(targetProduct).catch((err) => {
        console.warn(`[LocalConfig] Auto-push cloud (${reason}) warning:`, err?.message || err);
      });
    }, Math.max(40, Number(delayMs) || 180));
  }

  stopCloudRealtimeSync() {
    if (this.cloudSyncReconnectTimer) {
      clearTimeout(this.cloudSyncReconnectTimer);
      this.cloudSyncReconnectTimer = null;
    }
    if (this.cloudSyncAbort) {
      try {
        this.cloudSyncAbort.abort();
      } catch {}
      this.cloudSyncAbort = null;
    }
  }

  startCloudRealtimeSync(attempt = 0) {
    this.stopCloudRealtimeSync();
    const token = this.authSession?.accessToken;
    const apiBase = String(
      this.authSession?.apiBaseUrl || process.env.SA_CHAOS_API_URL || "https://api.sa-chaos.id"
    ).replace(/\/+$/, "");
    if (!token || typeof fetch !== "function") return;

    const controller = new AbortController();
    this.cloudSyncAbort = controller;

    (async () => {
      try {
        const response = await fetch(`${apiBase}/api/cloud-config/events`, {
          method: "GET",
          headers: {
            Accept: "text/event-stream",
            Authorization: `Bearer ${token}`,
            "X-Sync-Client-Id": this.syncClientId,
            "X-Client-Type": "electron",
          },
          signal: controller.signal,
        });

        if (!response.ok || !response.body) {
          throw new Error(`HTTP ${response.status}`);
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder("utf-8");
        let buffer = "";
        let eventName = "message";
        let dataLines = [];

        while (!controller.signal.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? "";

          for (const line of lines) {
            if (line === "") {
              if (dataLines.length > 0) {
                const rawData = dataLines.join("\n");
                try {
                  const payload = JSON.parse(rawData);
                  if (eventName === "ready") {
                    this.scheduleRemoteStatePush(300);
                  } else if (eventName === "remote-command" && payload) {
                    this.featureHub?.handleRemoteCommand?.(payload).catch(() => {});
                  } else if (eventName === "cloud-config-updated" && payload) {
                    const eventClientId = payload.client_id || payload.clientId || null;
                    if (eventClientId && eventClientId === this.syncClientId) {
                      // Self-echo from our own push — skip
                    } else {
                      const activeProduct = normalizeProductKey(this.getProductCode());
                      const eventProduct = normalizeProductKey(
                        payload.product_key || payload.productKey || activeProduct
                      );
                      if (eventProduct === activeProduct && payload.config && typeof payload.config === "object") {
                        this.applyCloudBundleToLocal(eventProduct, payload.config, {
                          reconcileLocal: false,
                          source: "cloud-sse",
                        });
                      }
                    }
                  }
                } catch {}
              }
              eventName = "message";
              dataLines = [];
            } else if (line.startsWith(":")) {
              // keepalive comment
            } else if (line.startsWith("event:")) {
              eventName = line.slice(6).trim() || "message";
            } else if (line.startsWith("data:")) {
              dataLines.push(line.slice(5).trimStart());
            }
          }
        }
      } catch (err) {
        if (controller.signal.aborted) return;
        console.warn("[LocalConfig] Cloud SSE stream disconnected:", err?.message || err);
      }

      if (!controller.signal.aborted && this.authSession?.accessToken) {
        const delay = Math.min(15000, 1500 * Math.pow(2, Math.min(attempt, 4)));
        this.cloudSyncReconnectTimer = setTimeout(() => {
          this.startCloudRealtimeSync(attempt + 1);
        }, delay);
      }
    })();
  }

  scheduleRemoteStatePush(delayMs = 250) {
    if (!this.authSession?.accessToken || !this.featureHub?.exportRemoteLiveState) return;
    if (this._remoteStatePushTimer) clearTimeout(this._remoteStatePushTimer);
    this._remoteStatePushTimer = setTimeout(() => {
      this._remoteStatePushTimer = null;
      this.pushRemoteLiveState().catch(() => {});
    }, Math.max(50, Number(delayMs) || 250));
  }

  async pushRemoteLiveState() {
    const token = this.authSession?.accessToken;
    if (!token || !this.featureHub?.exportRemoteLiveState || typeof fetch !== "function") return;
    const apiBase = String(
      this.authSession?.apiBaseUrl || process.env.SA_CHAOS_API_URL || "https://api.sa-chaos.id"
    ).replace(/\/+$/, "");
    const state = this.featureHub.exportRemoteLiveState();
    await fetch(`${apiBase}/api/remote-control/state`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "X-Sync-Client-Id": this.syncClientId,
      },
      body: JSON.stringify({ state }),
    });
  }

  async pullCloudConfig(productKeyOverride = null, { reconcileLocal = true } = {}) {
    const token = this.authSession?.accessToken;
    const apiBase = String(
      this.authSession?.apiBaseUrl || process.env.SA_CHAOS_API_URL || "https://api.sa-chaos.id"
    ).replace(/\/+$/, "");
    const productKey = normalizeProductKey(productKeyOverride || this.getProductCode());
    if (!token || !productKey || productKey === PRODUCT_KEYS.UNKNOWN) {
      return { synced: false, reason: "NO_AUTH_OR_PRODUCT" };
    }

    const response = await axios.get(`${apiBase}/api/cloud-config/${encodeURIComponent(productKey)}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Sync-Client-Id": this.syncClientId,
      },
      timeout: 8000,
    });
    const cloud = response?.data?.data?.config || {};
    const cloudHasKeys = cloud && typeof cloud === "object" && Object.keys(cloud).length > 0;

    if (!cloudHasKeys) {
      if (reconcileLocal) {
        // Cloud empty: push existing local config (e.g. gifts already set in Electron) up to cloud
        const pushRes = await this.pushCloudConfig(productKey).catch(() => null);
        return { synced: Boolean(pushRes?.synced), pushedInitial: Boolean(pushRes?.synced), productKey };
      }
      return { synced: false, reason: "EMPTY_CLOUD_CONFIG", productKey };
    }

    const { appliedSections, missingLocalSections } = this.applyCloudBundleToLocal(productKey, cloud, {
      reconcileLocal,
      source: "cloud-pull",
    });

    if (reconcileLocal && missingLocalSections.length > 0) {
      // Backfill any sections present locally (such as 9 configured gifts) that Cloud didn't have yet
      this.pushCloudConfig(productKey).catch((err) => {
        console.warn("[LocalConfig] Cloud initial backfill warning:", err?.message || err);
      });
    }

    return {
      synced: true,
      productKey,
      appliedSections,
      missingLocalSections,
      updatedAt: response?.data?.data?.updated_at || null,
    };
  }

  async pushCloudConfig(productKeyOverride = null) {
    const token = this.authSession?.accessToken;
    const apiBase = String(
      this.authSession?.apiBaseUrl || process.env.SA_CHAOS_API_URL || "https://api.sa-chaos.id"
    ).replace(/\/+$/, "");
    const productKey = normalizeProductKey(productKeyOverride || this.getProductCode());
    if (!token || !productKey || productKey === PRODUCT_KEYS.UNKNOWN) {
      return { synced: false, reason: "NO_AUTH_OR_PRODUCT" };
    }

    const snapshot = this.buildCloudSnapshot(productKey);
    const response = await axios.put(
      `${apiBase}/api/cloud-config/${encodeURIComponent(productKey)}`,
      snapshot,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          "X-Sync-Client-Id": this.syncClientId,
          "X-Sync-Source": "electron",
        },
        timeout: 8000,
      }
    );
    return { synced: true, productKey, updatedAt: response?.data?.data?.updated_at || null };
  }

  applyActiveProductPort(productKey, config = null, { metadata = null, explicitPort = null } = {}) {
    const normalized = normalizeProductKey(productKey);
    const catalogItem = dynamicProductMap.get(normalized) || null;
    const label = catalogItem?.short_name || catalogItem?.title || normalized;
    const prevPort = Number(config?.General?.GUIWebsocketPort || GeneralConfig?.General?.GUIWebsocketPort || 0);
    const targetPort =
      parseValidPort(explicitPort) ??
      resolveProductRunningPort(normalized, metadata, prevPort);

    const isSidecar = isPesProduct(normalized);
    const isMobile = !isSidecar && isMobileProduct(normalized, catalogItem || metadata);

    if (config) {
      if (!config.General) config.General = {};
      config.General.GUIWebsocketPort = targetPort;
    }
    if (GeneralConfig?.General) {
      GeneralConfig.General.GUIWebsocketPort = targetPort;
    }

    if (isSidecar) {
      // Sidecar owns its own WebSocket port (default 8765 or product running_port)
      global.wsServerInstance?.setActivePort?.(null, label);
      global.mobileBridge?.stop?.();
    } else if (isMobile) {
      // Mobile TCP bridge owns its port (default 55993 or product running_port)
      global.wsServerInstance?.setActivePort?.(null, label);
      global.mobileBridge?.setPort?.(targetPort);
    } else {
      // Standard game profile: bind Electron WebSocket server exclusively to this game's running_port
      global.mobileBridge?.stop?.();
      global.wsServerInstance?.setActivePort?.(targetPort, label);
    }

    return {
      runningPort: targetPort,
      transport: isSidecar ? "sidecar" : isMobile ? "mobile_tcp" : "ws_server",
      portChanged: prevPort !== targetPort,
    };
  }

  async switchProduct(newProductRaw, { force = false, metadata = null } = {}) {
    if (metadata && typeof metadata === "object") {
      upsertDynamicProductMetadata({ ...metadata, product_key: metadata.product_key || metadata.key || newProductRaw });
    }
    const newProduct = normalizeProductKey(newProductRaw);
    if (newProduct === PRODUCT_KEYS.UNKNOWN) {
      throw new Error(`Produk tidak dikenal: ${newProductRaw}`);
    }

    const targetPesId = normalizePesProductId(newProduct);
    if (targetPesId && PES_PRODUCTS[targetPesId]) {
      // Enforce RSA/Cloud-verified entitlement before switching to a sidecar product
      if (!pesLicenseService.isProductVerified(targetPesId)) {
        const isDownhill = targetPesId === "downhill";
        throw new Error(
          `Produk ${PES_PRODUCTS[targetPesId].name} belum berlisensi (🔒). Silakan login & verifikasi lisensi${isDownhill ? "" : " PES"} terlebih dahulu.`
        );
      }
    } else if (!force && this.isLicenseLocked() && newProduct !== this.licensedProduct) {
      const activeEditionName = this.licensedEdition || this.licensedVersion || this.licensedProduct;
      throw new Error(
        `Produk dikunci sesuai lisensi token aktif Anda (${activeEditionName} -> ${this.licensedProduct}). Anda tidak dapat beralih ke ${newProduct} tanpa lisensi token yang sesuai.`
      );
    }

    const config = this.getConfig();
    const currentProduct = this.getProductCode();

    if (currentProduct === newProduct) {
      const applied = this.applyActiveProductPort(newProduct, config, { metadata });
      if (applied?.portChanged) {
        this.writeJSON(this.configPath, config);
        this.emitUpdate("config", { source: "switch-product-port", config, product: newProduct });
      }
      if (targetPesId && pesLicenseService.isProductVerified(targetPesId)) {
        pesEngineService.startProduct(targetPesId).catch((err) => {
          console.warn(`[LocalConfig] Ensure sidecar (${targetPesId}) running warning:`, err?.message || err);
        });
      }
      return {
        status: "success",
        product: newProduct,
        runningPort: applied?.runningPort || config.General?.GUIWebsocketPort || null,
        message: `Sudah berada di produk ${newProduct}`,
      };
    }

    console.log(`[LocalConfig] Switching multi-product from ${currentProduct} to ${newProduct}...`);

    // 1. Simpan konfigurasi produk saat ini ke file per-product agar tidak hilang
    let currentGifts = this.readJSON(this.giftsPath, []);
    if (Array.isArray(currentGifts) && currentGifts.length > 0) {
      this.writeJSON(this.getProductGiftsPath(currentProduct), currentGifts);
      console.log(`[LocalConfig] Preserved ${currentGifts.length} gifts for product ${currentProduct}`);
    }

    let currentGoals = this.readJSON(this.goalPath, null);
    if (currentGoals) {
      this.writeJSON(this.getProductGoalPath(currentProduct), currentGoals);
    }

    let currentSpinwheel = this.readJSON(this.spinwheelPath, null);
    if (currentSpinwheel) {
      this.writeJSON(this.getProductSpinwheelPath(currentProduct), currentSpinwheel);
    }

    let currentExcluded = this.readJSON(this.excludedEffectsPath, null);
    if (currentExcluded) {
      this.writeJSON(this.getProductExcludedEffectsPath(currentProduct), currentExcluded);
    }

    // 2. Muat atau inisialisasi konfigurasi untuk target produk baru
    let targetGiftsPath = this.getProductGiftsPath(newProduct);
    let nextGifts = [];
    if (existsSync(targetGiftsPath)) {
      nextGifts = this.readJSON(targetGiftsPath, []);
      console.log(`[LocalConfig] Restored ${nextGifts.length} gifts for product ${newProduct}`);
    } else {
      // Jika baru pertama kali beralih ke produk baru, buat template gift dengan daftar gift TikTok yang ada
      // tetapi kosongkan efek agar siap dikonfigurasi untuk efek game baru
      let baseGifts = Array.isArray(currentGifts) && currentGifts.length > 0 ? currentGifts : this.getGiftList(false);
      nextGifts = baseGifts.map((gift) => ({
        ...gift,
        run_effect: "",
        run_combo: [],
        custom_label: "",
      }));
      if (newProduct === ANGKRINGAN_KEY) {
        nextGifts = withDefaultAngkringanGifts(nextGifts);
      }
      this.writeJSON(targetGiftsPath, nextGifts);
      console.log(`[LocalConfig] Initialized fresh gift template for new product ${newProduct}`);
    }
    this.writeJSON(this.giftsPath, nextGifts);

    // Goals untuk target produk
    let targetGoalPath = this.getProductGoalPath(newProduct);
    if (existsSync(targetGoalPath)) {
      this.writeJSON(this.goalPath, this.readJSON(targetGoalPath, { goals: [], id: "", effect: "" }));
    } else {
      this.writeJSON(this.goalPath, { goals: [], id: "", effect: "" });
    }

    // Spinwheel untuk target produk
    let targetSpinwheelPath = this.getProductSpinwheelPath(newProduct);
    if (existsSync(targetSpinwheelPath)) {
      this.writeJSON(this.spinwheelPath, this.readJSON(targetSpinwheelPath, { effects: [], settings: { ...DEFAULT_SPINWHEEL_SETTINGS } }));
    } else {
      this.writeJSON(this.spinwheelPath, { effects: [], settings: { ...DEFAULT_SPINWHEEL_SETTINGS } });
    }

    // Excluded Effects untuk target produk
    let targetExcludedPath = this.getProductExcludedEffectsPath(newProduct);
    if (existsSync(targetExcludedPath)) {
      this.writeJSON(this.excludedEffectsPath, this.readJSON(targetExcludedPath, []));
    } else {
      this.writeJSON(this.excludedEffectsPath, []);
    }

    // 3. Perbarui konfigurasi & terapkan running port sesuai profil game aktif (atau Sidecar)
    if (!config.General) config.General = {};
    config.General.Product = newProduct;
    this.productCode = newProduct;
    const appliedPort = this.applyActiveProductPort(newProduct, config, { metadata });
    this.ensureConfigShape(config);
    this.writeJSON(this.configPath, config);

    // 4. Sinkronisasi efek untuk target produk dari GitHub / cache (atau registry lokal untuk PES)
    if (targetPesId) {
      const pesEffects = { Function: buildSaChaosEffectListForPes(targetPesId) };
      this.writeJSON(this.effectsPath, pesEffects);
      // Auto-start PES sidecar in background for the newly active licensed PES product
      if (pesLicenseService.isProductVerified(targetPesId)) {
        pesEngineService.startProduct(targetPesId).catch((err) => {
          console.warn(`[LocalConfig] Auto-start sidecar (${targetPesId}) warning:`, err?.message || err);
        });
      }
    } else {
      // Stop any running PES sidecar cleanly when switching away to a non-PES game
      if (pesEngineService.activeProduct) {
        pesEngineService.stopSidecar({ disconnectWs: true, waitRestoreMs: 500 }).catch(() => {});
      }
      if (newProduct === ANGKRINGAN_KEY) {
        const effects = { Function: buildAngkringanEffectList() };
        this.writeJSON(this.effectsPath, effects);
        this.emitUpdate("effects", { source: "builtin", effects });
      } else if (this.enableGithubSync) {
        try {
          await this.syncEffectsFromGithub("product-switch");
        } catch (err) {
          console.warn(`[LocalConfig] Product switch effect sync warning: ${err.message}`);
        }
      }
    }

    // 5. Emit real-time updates ke semua client SSE
    this.emitUpdate("config", { source: "switch-product", config, product: newProduct });
    this.emitUpdate("gifts", { source: "switch-product", gifts: this.getGiftList(false), product: newProduct });
    this.emitUpdate("goal", { source: "switch-product", product: newProduct });
    this.emitUpdate("spinwheel", { source: "switch-product", product: newProduct });

    if (this.authSession?.accessToken) {
      this.pullCloudConfig(newProduct, { reconcileLocal: true }).catch((err) => {
        console.warn("[LocalConfig] Product switch cloud pull skipped:", err?.message || err);
      });
      if (isGtaProductCode(newProduct)) {
        const targetGtaPath = String(
          config?.General?.ProductPaths?.[newProduct] || config?.General?.GTA_PATH || ""
        ).trim();
        if (targetGtaPath && targetGtaPath !== "empty") {
          this.provisionGtaSerialHwid(targetGtaPath, newProduct).catch((err) => {
            console.warn("[LocalConfig] Product switch GTA SerialKeyGenerator sync warning:", err?.message || err);
          });
        }
      }
    }

    return {
      status: "success",
      product: newProduct,
      runningPort: appliedPort?.runningPort || config.General?.GUIWebsocketPort || null,
      transport: appliedPort?.transport || "ws_server",
      message: `Berhasil beralih ke produk ${newProduct}. Konfigurasi tersimpan terpisah.`,
    };
  }

  ensureConfigShape(config) {
    let changed = false;
    if (!config || typeof config !== "object" || Array.isArray(config)) {
      config = {};
      changed = true;
    }

    if (!config.General || typeof config.General !== "object" || Array.isArray(config.General)) {
      config.General = {};
      changed = true;
    }

    Object.keys(DEFAULT_P2P_GENERAL_SETTINGS).forEach((key) => {
      if (config.General[key] === undefined) {
        config.General[key] = DEFAULT_P2P_GENERAL_SETTINGS[key];
        changed = true;
      }
    });

    const normalizedTraffic = normalizeTrafficDensityValue(config.General.TrafficDensity);
    if (config.General.TrafficDensity !== normalizedTraffic) {
      config.General.TrafficDensity = normalizedTraffic;
      changed = true;
    }

    const normalizedPoolPatch = normalizeEntryInfoPoolPatch(
      config.General.EnableEntryInfoPoolPatch,
      true,
    );
    if (config.General.EnableEntryInfoPoolPatch !== normalizedPoolPatch) {
      config.General.EnableEntryInfoPoolPatch = normalizedPoolPatch;
      changed = true;
    }

    const normalizedPoolSize = normalizeEntryInfoPoolSize(
      config.General.EntryInfoPoolSize,
      ENTRY_INFO_POOL_DEFAULT,
    );
    if (config.General.EntryInfoPoolSize !== normalizedPoolSize) {
      config.General.EntryInfoPoolSize = normalizedPoolSize;
      changed = true;
    }

    if (
      !config.RapidFire ||
      typeof config.RapidFire !== "object" ||
      Array.isArray(config.RapidFire)
    ) {
      config.RapidFire = {};
      changed = true;
    }

    if (!config.Tiktok || typeof config.Tiktok !== "object" || Array.isArray(config.Tiktok)) {
      config.Tiktok = {};
      changed = true;
    }

    if (config.Tiktok.Provider === undefined) {
      config.Tiktok.Provider =
        config.Tiktok.TiktokUseIndofinity === true
          ? TIKTOK_PROVIDERS.INDOFINITY
          : DEFAULT_PROVIDER;
      changed = true;
    }
    if (config.General.TiktokProvider === undefined) {
      config.General.TiktokProvider = config.Tiktok.Provider || DEFAULT_PROVIDER;
      changed = true;
    }
    if (config.Tiktok.SigningServer === undefined) {
      config.Tiktok.SigningServer = DEFAULT_SIGNING_SERVER;
      changed = true;
    }
    if (config.Tiktok.AutoFallbackIndofinity === undefined) {
      config.Tiktok.AutoFallbackIndofinity = AUTO_FALLBACK_ENABLED_DEFAULT;
      changed = true;
    }

    if (config.Tiktok.TiktokTtTargetIdc === undefined) {
      config.Tiktok.TiktokTtTargetIdc = "";
      changed = true;
    }
    if (config.Tiktok.TiktokSignApiKey === undefined) {
      config.Tiktok.TiktokSignApiKey = "";
      changed = true;
    }
    if (config.Tiktok.TiktokAuthenticateWs === undefined) {
      config.Tiktok.TiktokAuthenticateWs = true;
      changed = true;
    }

    if (
      !config.EffectForceEffect ||
      typeof config.EffectForceEffect !== "object" ||
      Array.isArray(config.EffectForceEffect)
    ) {
      config.EffectForceEffect = {};
      changed = true;
    }

    if (
      !config.EffectForceCategory ||
      typeof config.EffectForceCategory !== "object" ||
      Array.isArray(config.EffectForceCategory)
    ) {
      config.EffectForceCategory = {};
      changed = true;
    }

    if (
      !config.EffectDurations ||
      typeof config.EffectDurations !== "object" ||
      Array.isArray(config.EffectDurations)
    ) {
      config.EffectDurations = {};
      changed = true;
    }

    if (
      !config.ComboEffect ||
      typeof config.ComboEffect !== "object" ||
      Array.isArray(config.ComboEffect)
    ) {
      config.ComboEffect = {};
      changed = true;
    }

    Object.keys(DEFAULT_COMBO_CONFIG).forEach((key) => {
      if (config.ComboEffect[key] == undefined) {
        config.ComboEffect[key] = DEFAULT_COMBO_CONFIG[key];
        changed = true;
      }
    });

    let betaEnabled = config.ComboEffect.BetaEnabled;
    if (typeof betaEnabled !== "boolean") {
      config.ComboEffect.BetaEnabled = String(betaEnabled).toLowerCase() === "true";
      changed = true;
    }

    let chainDelayMs = ensureNumber(
      config.ComboEffect.ChainDelayMs,
      DEFAULT_COMBO_CONFIG.ChainDelayMs,
    );
    if (chainDelayMs !== config.ComboEffect.ChainDelayMs) {
      config.ComboEffect.ChainDelayMs = chainDelayMs;
      changed = true;
    }

    let maxComboLength = ensureNumber(
      config.ComboEffect.MaxComboLength,
      DEFAULT_COMBO_CONFIG.MaxComboLength,
    );
    if (maxComboLength !== config.ComboEffect.MaxComboLength) {
      config.ComboEffect.MaxComboLength = maxComboLength;
      changed = true;
    }

    let deduplicateMs = ensureNumber(
      config.ComboEffect.DeduplicateMs,
      DEFAULT_COMBO_CONFIG.DeduplicateMs,
    );
    if (deduplicateMs !== config.ComboEffect.DeduplicateMs) {
      config.ComboEffect.DeduplicateMs = deduplicateMs;
      changed = true;
    }

    return changed;
  }

  getConfig() {
    let fallback = this.readJSON(this.configExamplePath, {});
    let config = this.readJSON(this.configPath, fallback);
    if (typeof config !== "object" || config == null || Array.isArray(config)) {
      config = fallback;
    }

    if (this.ensureConfigShape(config)) {
      this.writeJSON(this.configPath, config);
    }

    return config;
  }

  readEffects() {
    const activePesId = normalizePesProductId(this.getProductCode());
    if (activePesId) {
      return { Function: buildSaChaosEffectListForPes(activePesId) };
    }
    if (this.getProductCode() === ANGKRINGAN_KEY) {
      return { Function: buildAngkringanEffectList() };
    }

    let effects = this.readJSON(this.effectsPath, { Function: [] });
    if (!effects || typeof effects !== "object" || Array.isArray(effects)) {
      effects = { Function: [] };
    }

    if (!Array.isArray(effects.Function)) {
      effects.Function = [];
    }

    // Jika effects.json kosong, coba pulihkan dari effects.cache.json
    if (effects.Function.length === 0 && existsSync(this.effectsCachePath)) {
      try {
        let cached = this.readJSON(this.effectsCachePath, {});
        let currentProduct = this.getProductCode();
        let productCache =
          cached?.products?.[currentProduct] ||
          (cached?.productKey === currentProduct ? cached : null);
        let cachedFunctions = productCache?.data?.Function || cached?.data?.Function || cached?.Function;
        if (Array.isArray(cachedFunctions) && cachedFunctions.length > 0) {
          effects = { Function: cachedFunctions };
          // Pulihkan kembali ke effects.json
          this.writeJSON(this.effectsPath, effects);
          console.log(`[LocalConfig] Memulihkan ${cachedFunctions.length} efek dari cache lokal (${this.effectsCachePath}).`);
        }
      } catch (err) {
        console.warn("[LocalConfig] Gagal memulihkan efek dari cache:", err.message);
      }
    }

    // Jika masih kosong, coba dari data bawaan aplikasi
    if (effects.Function.length === 0) {
      const bundledEffectsPath = path.join(process.cwd(), "data", "effects.json");
      const bundledCachePath = path.join(process.cwd(), "data", "effects.cache.json");
      if (existsSync(bundledEffectsPath)) {
        try {
          let bundled = this.readJSON(bundledEffectsPath, { Function: [] });
          if (Array.isArray(bundled?.Function) && bundled.Function.length > 0) {
            effects = bundled;
            this.writeJSON(this.effectsPath, effects);
            console.log(`[LocalConfig] Mengisi ${bundled.Function.length} efek dari bundle aplikasi.`);
          }
        } catch (e) {}
      } else if (existsSync(bundledCachePath)) {
        try {
          let bundledCache = this.readJSON(bundledCachePath, {});
          let bundledFunctions = bundledCache?.data?.Function || bundledCache?.Function;
          if (Array.isArray(bundledFunctions) && bundledFunctions.length > 0) {
            effects = { Function: bundledFunctions };
            this.writeJSON(this.effectsPath, effects);
            console.log(`[LocalConfig] Mengisi ${bundledFunctions.length} efek dari bundle cache aplikasi.`);
          }
        } catch (e) {}
      }
    }

    // Pastikan efek "Immune" selalu tersedia di daftar efek
    if (Array.isArray(effects.Function)) {
      const hasImmune = effects.Function.some(
        (e) => String(e?.id || "").toLowerCase() === "immune" || String(e?.name || "").toLowerCase() === "immune"
      );
      if (!hasImmune) {
        effects.Function.unshift({
          category: "Special",
          name: "Immune",
          description: "Immune",
          id: "immune",
          exclusive: false,
        });
      }
    }

    return effects;
  }

  getEffectsList() {
    let effects = this.readEffects();
    let list = Array.isArray(effects.Function) ? effects.Function : [];
    if (!list.some((e) => String(e?.id || "").toLowerCase() === "immune" || String(e?.name || "").toLowerCase() === "immune")) {
      list = [
        {
          category: "Special",
          name: "Immune",
          description: "Immune",
          id: "immune",
          exclusive: false,
        },
        ...list,
      ];
    }
    return list;
  }

  getGiftList(withImages = false) {
    let gifts = this.readJSON(this.giftsPath, []);
    let images = withImages ? this.readJSON(this.giftImgPath, []) : [];

    if (!Array.isArray(gifts)) {
      return [];
    }

    if (!Array.isArray(images)) {
      images = [];
    }

    return gifts.map((item) => {
      let gift = { ...item };
      gift.run_combo = this.normalizeComboList(gift.run_combo);
      gift.custom_label = String(gift.custom_label || "");

      if (withImages) {
        gift.images = images.find((img) => String(img.id) === String(gift.id));
      }

      return gift;
    });
  }

  getDefaultVoteConfig() {
    return {
      settings: {
        enabled: false,
        cooldown: 30000,
        chatVotePoints: 1,
        allowRepeatGifts: true,
        multiplyByStreak: true,
      },
      giftPoints: [
        {
          giftId: 5655,
          giftName: "Rose",
          target: "1",
          points: 5,
          multiplyByCount: true,
        },
        {
          giftId: 5333,
          giftName: "Coffee",
          target: "2",
          points: 5,
          multiplyByCount: true,
        },
        {
          giftId: 6064,
          giftName: "GG",
          target: "3",
          points: 5,
          multiplyByCount: true,
        },
      ],
    };
  }

  getVoteConfig() {
    let raw = this.readJSON(this.voteConfigPath, null);
    if (!raw || typeof raw !== "object" || !Array.isArray(raw.giftPoints)) {
      raw = this.getDefaultVoteConfig();
    }
    const general = this.getConfig();
    if (general?.Tiktok) {
      raw.settings = raw.settings || {};
      if (typeof general.Tiktok.TiktokVoteEnable !== "undefined") {
        raw.settings.enabled = Boolean(general.Tiktok.TiktokVoteEnable);
      }
      if (general.Tiktok.TiktokVoteCooldown) {
        raw.settings.cooldown = general.Tiktok.TiktokVoteCooldown;
      }
    }
    return raw;
  }

  findEffectById(effectList, effectId) {
    let lookup = String(effectId || "")
      .trim()
      .toLowerCase();
    if (lookup === "") {
      return null;
    }

    return (
      effectList.find(
        (item) =>
          String(item.id || "")
            .trim()
            .toLowerCase() === lookup,
      ) || null
    );
  }

  resolveEffectByInput(effectList, effectInput) {
    let lookup = String(effectInput || "")
      .trim()
      .toLowerCase();
    if (lookup === "") {
      return null;
    }

    return (
      effectList.find((item) => {
        return (
          String(item.id || "")
            .trim()
            .toLowerCase() === lookup ||
          String(item.description || "")
            .trim()
            .toLowerCase() === lookup ||
          String(item.name || "")
            .trim()
            .toLowerCase() === lookup
        );
      }) || null
    );
  }

  readJSON(filePath, fallbackValue) {
    if (!existsSync(filePath)) {
      return fallbackValue;
    }

    try {
      return readJson(filePath, fallbackValue);
    } catch (error) {
      return fallbackValue;
    }
  }

  writeJSON(filePath, value) {
    writeJson(filePath, value);
  }

  normalizePayload(value) {
    if (typeof value !== "string") {
      return value;
    }

    let trimmed = value.trim();
    if (trimmed === "") {
      return value;
    }

    if (trimmed === "true") {
      return true;
    }

    if (trimmed === "false") {
      return false;
    }

    if (trimmed === "null") {
      return null;
    }

    if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
      return Number(trimmed);
    }

    if (
      (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]"))
    ) {
      try {
        return JSON.parse(trimmed);
      } catch (error) {
        return value;
      }
    }

    return value;
  }

  normalizeComboList(value) {
    if (value == undefined || value == null) {
      return [];
    }

    let list = [];
    if (Array.isArray(value)) {
      list = value;
    } else {
      let raw = String(value || "").trim();
      if (raw === "") {
        return [];
      }

      if (
        (raw.startsWith("[") && raw.endsWith("]")) ||
        (raw.startsWith("{") && raw.endsWith("}"))
      ) {
        try {
          let parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) {
            list = parsed;
          }
        } catch (error) {
          list = raw.split(/[,+|]/g);
        }
      } else {
        list = raw.split(/[,+|]/g);
      }
    }

    let unique = [];
    let used = new Set();

    list.forEach((item) => {
      let id = String(item || "").trim();
      if (id === "") {
        return;
      }

      let key = id.toLowerCase();
      if (used.has(key)) {
        return;
      }

      used.add(key);
      unique.push(id);
    });

    return unique;
  }

  isSpecialRunEffect(value) {
    let raw = String(value || "").trim();
    if (raw === "") {
      return false;
    }

    let lower = raw.toLowerCase();
    if (["random", "none", "no_effect", "spinwheel", "wheel", "immune"].includes(lower)) {
      return true;
    }

    let prefixes = [
      "spawn_vehicle",
      "spawnveh",
      "vehicle",
      "teleport",
      "tp",
      "tpto",
      "location",
    ];

    return prefixes.some((prefix) => {
      return lower === prefix || lower.startsWith(prefix + ":") || lower.startsWith(prefix + " ");
    });
  }

  deepMerge(target, source) {
    let output = { ...target };

    Object.keys(source).forEach((key) => {
      let sourceValue = this.normalizePayload(source[key]);
      let targetValue = output[key];

      if (
        sourceValue &&
        typeof sourceValue === "object" &&
        !Array.isArray(sourceValue) &&
        targetValue &&
        typeof targetValue === "object" &&
        !Array.isArray(targetValue)
      ) {
        output[key] = this.deepMerge(targetValue, sourceValue);
      } else {
        output[key] = sourceValue;
      }
    });

    return output;
  }

  setByPath(objectRef, pathKey, value) {
    let keys = String(pathKey)
      .split(".")
      .map((item) => item.trim())
      .filter((item) => item.length > 0);

    if (keys.length === 0) {
      return;
    }

    let current = objectRef;
    for (let i = 0; i < keys.length - 1; i++) {
      let key = keys[i];
      if (
        current[key] == undefined ||
        typeof current[key] !== "object" ||
        current[key] == null ||
        Array.isArray(current[key])
      ) {
        current[key] = {};
      }
      current = current[key];
    }

    current[keys[keys.length - 1]] = value;
  }

  findGift(gifts, source) {
    let payload = source || {};
    let giftId = payload.giftId ?? payload.gift_id ?? payload.id ?? payload.gift;
    let giftName = payload.giftName ?? payload.gift_name ?? payload.name;

    let gift = null;
    if (giftId != undefined && String(giftId).trim() !== "") {
      let lookupId = String(giftId).trim();
      gift = gifts.find((item) => String(item.id) === lookupId);
    }

    if (!gift && giftName != undefined && String(giftName).trim() !== "") {
      let lookupName = String(giftName).trim().toLowerCase();
      gift = gifts.find(
        (item) =>
          String(item.name || "")
            .trim()
            .toLowerCase() === lookupName,
      );
    }

    return gift;
  }

  toBoolean(value) {
    if (typeof value === "boolean") {
      return value;
    }
    if (typeof value === "string") {
      return value.trim().toLowerCase() === "true";
    }
    return false;
  }

  toGoalKey(value, fallbackIndex = 1) {
    let normalized = String(value || "")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
    return normalized || `goal-${fallbackIndex}`;
  }

  normalizeGoalConfig(rawGoalConfig) {
    let rawGoals = [];

    if (rawGoalConfig && Array.isArray(rawGoalConfig.goals)) {
      rawGoals = rawGoalConfig.goals;
    } else if (rawGoalConfig && typeof rawGoalConfig === "object" && rawGoalConfig.id) {
      rawGoals = [
        {
          name: rawGoalConfig.name || "Goal 1",
          key: rawGoalConfig.key || "goal-1",
          id: rawGoalConfig.id,
          effect: rawGoalConfig.effect || "",
        },
      ];
    }

    let usedKeys = new Set();
    let normalizedGoals = rawGoals
      .filter((goal) => goal && typeof goal === "object")
      .map((goal, index) => {
        let name = String(goal.name || "").trim() || `Goal ${index + 1}`;
        let id = String(goal.id || goal.effect_id || "").trim();
        let effect = String(goal.effect || goal.run_effect || "").trim();

        if (id === "") {
          return null;
        }

        let keyBase = this.toGoalKey(goal.key || goal.slug || name, index + 1);
        let key = keyBase;
        let suffix = 2;
        while (usedKeys.has(key)) {
          key = `${keyBase}-${suffix}`;
          suffix++;
        }
        usedKeys.add(key);

        return { name, key, id, effect };
      })
      .filter((goal) => goal != null);

    return {
      goals: normalizedGoals,
      id: normalizedGoals[0] ? normalizedGoals[0].id : "",
      effect: normalizedGoals[0] ? normalizedGoals[0].effect : "",
    };
  }

  async syncGtaSerialHwidToApi(hwid, productCode, gtaPath) {
    const cleanHwid = String(hwid || "").trim();
    const accessToken = this.authSession?.accessToken;
    const apiBaseUrl = String(this.authSession?.apiBaseUrl || "https://api.sa-chaos.id").replace(/\/+$/, "");
    if (!cleanHwid || !accessToken) {
      return { synced: false, reason: !accessToken ? "UNAUTHENTICATED" : "EMPTY_HWID" };
    }

    const canonicalKey = toCanonicalGtaProductKey(productCode);
    const res = await axios.post(
      `${apiBaseUrl}/api/auth/hwid`,
      {
        hwid: cleanHwid,
        source: "gta_serial_generator",
        ...(canonicalKey ? { product_key: canonicalKey } : {}),
      },
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        timeout: 15000,
      }
    );

    const payload = res?.data?.data || {};
    const legacyToken = payload.legacy_token || null;
    if (legacyToken && gtaPath && gtaPath !== "empty") {
      try {
        const exeDir = resolveGtaAppDir(gtaPath) || gtaPath;
        const chaosDir = path.join(exeDir, "ChaosMod");
        const tokenFilePath = path.join(chaosDir, "token.txt");
        if (!existsSync(tokenFilePath)) {
          if (!existsSync(chaosDir)) {
            mkdirSync(chaosDir, { recursive: true });
          }
          writeFileSync(tokenFilePath, String(legacyToken).trim(), "utf8");
          console.log(`[LocalConfig] Auto-wrote GTA license token to ${tokenFilePath}`);
        }
      } catch (writeErr) {
        console.warn("[LocalConfig] Failed to auto-write ChaosMod/token.txt:", writeErr?.message || writeErr);
      }
    }

    return {
      synced: true,
      hwid: payload.legacy_hwid || cleanHwid,
      legacyHwid: payload.legacy_hwid || cleanHwid,
      changed: Boolean(payload.changed),
      hwidLocked: Boolean(payload.legacy_hwid_locked || payload.hwid_locked),
      legacyToken,
    };
  }

  async provisionGtaSerialHwid(gtaPath, productCode, { force = false, forceDownload = false } = {}) {
    if (!isGtaProductCode(productCode)) {
      return { ok: false, skipped: true, reason: "NOT_GTA_PRODUCT" };
    }

    const exeDir = resolveGtaAppDir(gtaPath);
    if (!exeDir) {
      return { ok: false, skipped: true, reason: "INVALID_GTA_PATH" };
    }

    if (this._gtaSerialProvisionInFlight) {
      return this._gtaSerialProvisionInFlight;
    }

    const runPromise = (async () => {
      const cfg = this.getConfig();
      cfg.General = cfg.General || {};
      const cachedHwid = String(cfg.General.GtaSerialHwid || "").trim();
      const cachedDir = String(cfg.General.GtaSerialHwidPath || "").trim();

      let hwid = "";
      let downloaded = false;
      let exePath = path.join(exeDir, "SerialKeyGenerator.exe");

      if (!force && !forceDownload && cachedHwid && cachedDir.toLowerCase() === exeDir.toLowerCase()) {
        hwid = cachedHwid;
      } else {
        console.log(`[LocalConfig] Running SerialKeyGenerator.exe in GTA folder: ${exeDir}`);
        const gen = await ensureAndRunGtaSerialGenerator(exeDir, { forceDownload });
        hwid = gen.hwid;
        downloaded = gen.downloaded;
        exePath = gen.exePath;

        const latestCfg = this.getConfig();
        latestCfg.General = latestCfg.General || {};
        latestCfg.General.GtaSerialHwid = hwid;
        latestCfg.General.GtaSerialHwidPath = exeDir;
        this.writeJSON(this.configPath, latestCfg);
        console.log(`[LocalConfig] Captured GTA Serial HWID (${hwid.slice(0, 12)}...${hwid.slice(-12)})`);
      }

      let apiSync = { synced: false, reason: "UNAUTHENTICATED" };
      if (this.authSession?.accessToken) {
        try {
          apiSync = await this.syncGtaSerialHwidToApi(hwid, productCode, gtaPath);
          console.log(`[LocalConfig] Synced GTA Serial HWID to API (synced=${apiSync.synced})`);
        } catch (err) {
          console.warn("[LocalConfig] Failed to sync GTA Serial HWID to API:", err?.message || err);
          apiSync = { synced: false, error: err?.message || "API_SYNC_FAILED" };
        }
      }

      return {
        ok: true,
        hwid,
        exeDir,
        exePath,
        downloaded,
        apiSync,
      };
    })();

    this._gtaSerialProvisionInFlight = runPromise;
    try {
      return await runPromise;
    } finally {
      if (this._gtaSerialProvisionInFlight === runPromise) {
        this._gtaSerialProvisionInFlight = null;
      }
    }
  }
}

export class LocalConfig extends LocalConfigHandler {
  constructor(options = {}) {
    super(options);
  }
}