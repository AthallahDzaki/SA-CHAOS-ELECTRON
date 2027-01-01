import { existsSync, readFileSync } from "fs";
import path from "path";
import {
  PES_PRODUCTS,
  PES_EFFECTS,
  normalizePesProductId,
} from "./sidecarRegistry.js";

const LEGACY_PES_PRODUCT_IDS = new Set(["pes6", "pes13", "pes21"]);

const FALLBACK_PES_META = {
  pes6: { saChaosKey: "SA-CHAOS-PES6", name: "SA CHAOS PES 6", capabilities: { controlChaos: false } },
  pes13: { saChaosKey: "SA-CHAOS-PES13", name: "SA CHAOS PES 13", capabilities: { controlChaos: true } },
  pes21: { saChaosKey: "SA-CHAOS-PES21", name: "SA CHAOS PES 21", capabilities: { controlChaos: false } },
};

function resolvePesMeta(pesId) {
  const norm = normalizePesProductId(pesId);
  if (!norm || !LEGACY_PES_PRODUCT_IDS.has(norm)) return null;
  return PES_PRODUCTS[norm] || FALLBACK_PES_META[norm] || null;
}

function isActionAllowedWithMeta(meta, action) {
  const normAction = String(action || "").trim().toLowerCase();
  if (!normAction || !meta) return false;
  const def = PES_EFFECTS.find((e) => e.action === normAction);
  if (!def) return false;
  if (def.requiresCapability) {
    return Boolean(meta.capabilities?.[def.requiresCapability]);
  }
  return true;
}

export function resolvePesLegacyFolder(inputPath) {
  const raw = String(inputPath || "").trim().replace(/^"+|"+$/g, "");
  if (!raw) return null;

  const candidates = [raw, path.join(raw, "dist")];
  for (const dir of candidates) {
    if (!existsSync(dir)) continue;
    const hasGifts = existsSync(path.join(dir, "gifts.json"));
    const hasImages = existsSync(path.join(dir, "gift_images.json"));
    const hasTikTok = existsSync(path.join(dir, "tiktok_config.json"));
    if (hasGifts || hasImages || hasTikTok) {
      return {
        dir,
        files: {
          gifts: hasGifts ? path.join(dir, "gifts.json") : null,
          giftImages: hasImages ? path.join(dir, "gift_images.json") : null,
          tiktokConfig: hasTikTok ? path.join(dir, "tiktok_config.json") : null,
        },
      };
    }
  }
  return null;
}

export function detectPesTargetFromSource(tiktokConfig = null, sourcePath = "") {
  const exePath = String(tiktokConfig?.game_exe_path || "").toLowerCase();
  const folderHint = String(sourcePath || "").toLowerCase();

  for (const candidate of [exePath, folderHint]) {
    if (!candidate) continue;
    if (candidate.includes("dhd.exe") || candidate.includes("downhill")) return "";
    if (candidate.includes("pes6") || candidate.includes("pes 6")) return "pes6";
    if (candidate.includes("pes2013") || candidate.includes("pes13") || candidate.includes("pes 13")) return "pes13";
    if (candidate.includes("pes2021") || candidate.includes("pes21") || candidate.includes("pes 21")) return "pes21";
  }
  return "pes6";
}

function safeReadJson(filePath, fallback) {
  if (!filePath || !existsSync(filePath)) return fallback;
  const raw = readFileSync(filePath, "utf8");
  return JSON.parse(raw);
}

export function convertLegacyPesData({
  targetPesId,
  legacyGifts = [],
  legacyImages = [],
  legacyTikTokConfig = null,
  existingGiftImages = [],
}) {
  const normPesId = normalizePesProductId(targetPesId);
  const productMeta = resolvePesMeta(normPesId);
  if (!normPesId || !productMeta) {
    throw new Error(`Target PES tidak valid: ${targetPesId}. Gunakan pes6, pes13, atau pes21.`);
  }

  const targetProductKey = productMeta.saChaosKey;

  // Build image lookup map (existing -> legacy gift_images.json -> legacy gifts.json)
  const imageMap = new Map();
  for (const img of Array.isArray(existingGiftImages) ? existingGiftImages : []) {
    if (img && img.id !== undefined && img.id !== null) {
      imageMap.set(String(img.id), {
        id: Number(img.id),
        name: String(img.name || ""),
        image: String(img.image || ""),
      });
    }
  }

  let imagesMerged = 0;
  for (const img of Array.isArray(legacyImages) ? legacyImages : []) {
    if (!img || img.id === undefined || img.id === null) continue;
    const key = String(img.id);
    const prev = imageMap.get(key);
    const nextUrl = String(img.image || prev?.image || "");
    imageMap.set(key, {
      id: Number(img.id),
      name: String(img.name || prev?.name || ""),
      image: nextUrl,
    });
    imagesMerged++;
  }

  const convertedGifts = [];
  let mappedGifts = 0;
  let skippedIncompatible = 0;
  const incompatibleActions = new Set();

  for (const item of Array.isArray(legacyGifts) ? legacyGifts : []) {
    if (!item || item.id === undefined || item.id === null) continue;
    const idNum = Number(item.id);
    const name = String(item.name || "").trim();
    const diamondCount = Math.max(0, Number(item.diamond_count || 0));
    const rawAction = String(item.action || "").trim().toLowerCase();
    const enabled = item.enabled !== undefined ? Boolean(item.enabled) : (rawAction !== "" && rawAction !== "none");
    const duration = Math.max(0, Number(item.duration || 0));
    const repeatCount = Math.max(1, Number(item.repeat || item.repeat_count || 1));
    const pesSide = String(item.side || "auto").trim().toLowerCase() || "auto";

    if (item.image) {
      const key = String(idNum);
      const prev = imageMap.get(key);
      if (!prev || !prev.image) {
        imageMap.set(key, {
          id: idNum,
          name: name || prev?.name || "",
          image: String(item.image),
        });
        imagesMerged++;
      }
    }

    let runEffect = "";
    if (enabled && rawAction && rawAction !== "none") {
      if (isActionAllowedWithMeta(productMeta, rawAction)) {
        runEffect = rawAction;
        mappedGifts++;
      } else {
        skippedIncompatible++;
        incompatibleActions.add(rawAction);
      }
    }

    convertedGifts.push({
      id: idNum,
      name,
      diamond_count: diamondCount,
      run_effect: runEffect,
      run_combo: [],
      custom_label: "",
      duration,
      repeat_count: repeatCount,
      run_count: repeatCount,
      pes_side: pesSide,
    });
  }

  convertedGifts.sort((a, b) => Number(a.diamond_count || 0) - Number(b.diamond_count || 0));

  const mergedImages = Array.from(imageMap.values());

  const gameExePath = String(legacyTikTokConfig?.game_exe_path || "").trim();
  const providerRaw = String(legacyTikTokConfig?.provider || "").trim().toLowerCase();
  const tiktokPatch = legacyTikTokConfig && typeof legacyTikTokConfig === "object"
    ? {
        enabled: legacyTikTokConfig.enabled !== undefined ? Boolean(legacyTikTokConfig.enabled) : undefined,
        provider: providerRaw || undefined,
        api_token: String(legacyTikTokConfig.api_token || "").trim(),
        username: String(legacyTikTokConfig.username || "").trim().replace(/^@+/, ""),
        default_side: String(legacyTikTokConfig.default_side || "auto").trim().toLowerCase(),
        queue_delay_ms: Number(legacyTikTokConfig.queue_delay_ms || 0),
        game_exe_path: gameExePath,
      }
    : null;

  return {
    targetPesId: normPesId,
    targetProductKey,
    targetProductName: productMeta.name,
    gifts: convertedGifts,
    giftImages: mergedImages,
    tiktokPatch,
    gameExePath,
    stats: {
      totalGifts: convertedGifts.length,
      mappedGifts,
      skippedIncompatible,
      incompatibleActions: Array.from(incompatibleActions),
      imagesMerged,
    },
  };
}

export function loadAndConvertPesLegacyFolder({ sourcePath, targetProduct = "auto", existingGiftImages = [] }) {
  const resolved = resolvePesLegacyFolder(sourcePath);
  if (!resolved) {
    throw new Error(
      "Folder PES Chaos tidak valid. Pastikan folder berisi gifts.json, gift_images.json, atau tiktok_config.json (atau subfolder dist/)."
    );
  }

  const legacyTikTokConfig = safeReadJson(resolved.files.tiktokConfig, null);
  const legacyGifts = safeReadJson(resolved.files.gifts, []);
  const legacyImages = safeReadJson(resolved.files.giftImages, []);

  const detectedPesId = detectPesTargetFromSource(legacyTikTokConfig, resolved.dir);
  const requested = String(targetProduct || "auto").trim().toLowerCase();
  if (requested === "auto" && !detectedPesId) {
    throw new Error("Folder ini terdeteksi sebagai Downhill Revived, bukan folder PES Chaos legacy (PES 6/13/21).");
  }
  const finalPesId = requested === "auto" || !requested ? detectedPesId : normalizePesProductId(requested);

  if (!finalPesId || !resolvePesMeta(finalPesId)) {
    throw new Error(`Target migrasi PES tidak didukung: ${targetProduct}. Migrator ini khusus untuk PES 6, PES 13, atau PES 21.`);
  }

  const converted = convertLegacyPesData({
    targetPesId: finalPesId,
    legacyGifts: Array.isArray(legacyGifts) ? legacyGifts : [],
    legacyImages: Array.isArray(legacyImages) ? legacyImages : [],
    legacyTikTokConfig,
    existingGiftImages,
  });

  return {
    ...converted,
    detectedPesId,
    resolvedDir: resolved.dir,
    foundFiles: {
      gifts: Boolean(resolved.files.gifts),
      giftImages: Boolean(resolved.files.giftImages),
      tiktokConfig: Boolean(resolved.files.tiktokConfig),
    },
  };
}
