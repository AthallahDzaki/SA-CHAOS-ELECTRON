/**
 * SA CHAOS Sidecar Series (PES 6/13/21, Downhill Revived, dll.) — Dynamic Product & Effect Registry (Main Process / ESM)
 * Product catalog entries are hydrated dynamically from the MySQL Products API
 * read-through cache via hydrateSidecarProductsFromCatalog() / hydratePesProductsFromCatalog().
 * Zero hardcoded product catalogs live here.
 */

export const PES_PRODUCT_IDS = [];
export const PES_PRODUCTS = {};

export const SIDECAR_PRODUCT_IDS = PES_PRODUCT_IDS;
export const SIDECAR_PRODUCTS = PES_PRODUCTS;

export function hydratePesProductsFromCatalog(products = []) {
  if (!Array.isArray(products)) return;
  const nextIds = [];
  const nextMap = {};

  for (const raw of products) {
    const meta = raw?.metadata || raw?.metadata_json || {};
    const category = String(raw?.category || "").toLowerCase();
    const isSidecar = Boolean(meta?.isPes || category === "pes" || category === "downhill" || meta?.pesProductId);
    if (!isSidecar) continue;

    const pid =
      String(meta.pesProductId || "")
        .trim()
        .toLowerCase() || normalizePesProductId(raw.product_key || raw.key);
    if (!pid) continue;

    nextIds.push(pid);
    const isDownhill = pid === "downhill";
    const rawPort = Number(
      raw.running_port ?? raw.runningPort ?? meta.runningPort ?? meta.running_port ?? meta.defaultWsPort ?? 0
    );
    const runningPort = Number.isInteger(rawPort) && rawPort >= 1024 && rawPort <= 65535 ? rawPort : 8765;
    nextMap[pid] = {
      productId: pid,
      gameKind: meta.gameKind || (isDownhill ? "downhill" : "pes"),
      saChaosKey: raw.product_key || raw.key,
      name: raw.title || raw.name || raw.product_key,
      shortName: raw.short_name || raw.shortName || (isDownhill ? "Downhill" : pid.toUpperCase()),
      processName: raw.exe_name || raw.exeName || raw.exe || (isDownhill ? "dhd.exe" : ""),
      runningPort,
      arch: meta.arch || (isDownhill ? "x64" : "x86"),
      sidecarExe: meta.sidecarExe || (isDownhill ? "SA_CHAOS_DOWNHILL.exe" : ""),
      sidecarPy: meta.sidecarPy || "",
      statusGame: meta.statusGame || (isDownhill ? "Downhill Revived" : pid.toUpperCase()),
      playerIndexing: meta.playerIndexing ?? (isDownhill ? "" : "1-based"),
      badgeColor: raw.badge_color || raw.badgeColor || (isDownhill ? "#F97316" : "#16a34a"),
      icon: raw.icon || (isDownhill ? "fas fa-bicycle" : "fas fa-futbol"),
      description: raw.description || "",
      capabilities: meta.capabilities || {},
    };
  }

  PES_PRODUCT_IDS.splice(0, PES_PRODUCT_IDS.length, ...nextIds);
  for (const key of Object.keys(PES_PRODUCTS)) {
    delete PES_PRODUCTS[key];
  }
  Object.assign(PES_PRODUCTS, nextMap);
}

export const hydrateSidecarProductsFromCatalog = hydratePesProductsFromCatalog;

export const PES_EFFECT_CATEGORIES = Object.freeze([
  { id: "referee", label: "Wasit & Kartu" },
  { id: "set_piece", label: "Set-Piece" },
  { id: "goal_match", label: "Gol & Match" },
  { id: "stamina", label: "Stamina" },
  { id: "ball_chaos", label: "Ball Chaos" },
  { id: "ball_gravity", label: "Ball Gravity" },
  { id: "visual_scale", label: "Visual Scale 3D" },
  { id: "control_chaos", label: "Control Chaos", pes13Only: true },
  { id: "utility", label: "Utility & Timer" },
]);

export const PES_EFFECTS = Object.freeze([
  // Wasit & Kartu
  { action: "foul", name: "Foul (Pelanggaran)", category: "referee", supportsSide: true, supportsTarget: true },
  { action: "yellow_card", name: "Kartu Kuning", category: "referee", supportsSide: true, supportsTarget: true },
  { action: "red_card", name: "Kartu Merah", category: "referee", supportsSide: true, supportsTarget: true },
  { action: "penalty", name: "Penalti (Lawan)", category: "referee", supportsSide: true, supportsTarget: true, supportsCard: true },
  { action: "penalty_for", name: "Penalti (Untuk Tim)", category: "referee", supportsSide: true, supportsTarget: true, supportsCard: true },

  // Set-Piece
  { action: "offside", name: "Offside", category: "set_piece", supportsSide: true },
  { action: "corner", name: "Tendangan Sudut (Home)", category: "set_piece", supportsSide: true },
  { action: "corner_away", name: "Tendangan Sudut (Away)", category: "set_piece", supportsSide: true },
  { action: "free_kick", name: "Tendangan Bebas", category: "set_piece", supportsSide: true },

  // Gol & Match
  { action: "goal", name: "Gol (Auto)", category: "goal_match", supportsSide: true },
  { action: "own_goal", name: "Gol Bunuh Diri", category: "goal_match", supportsSide: true },
  { action: "goal_home", name: "Gol Home", category: "goal_match" },
  { action: "goal_away", name: "Gol Away", category: "goal_match" },
  { action: "sub_best_to_worst", name: "Ganti Pemain Terbaik → Terburuk", category: "goal_match", supportsSide: true },
  { action: "sub_worst_to_best", name: "Ganti Pemain Terburuk → Terbaik", category: "goal_match", supportsSide: true },
  { action: "end_match", name: "Akhiri Pertandingan", category: "goal_match" },
  { action: "rematch", name: "Rematch", category: "goal_match" },
  { action: "reload_game", name: "Reload Game", category: "goal_match", isSystem: true },

  // Stamina
  { action: "drain_stamina", name: "Kuras Stamina", category: "stamina", supportsSide: true, supportsDuration: true, defaultDuration: 15 },
  { action: "full_stamina", name: "Stamina Penuh", category: "stamina", supportsSide: true },

  // Ball Chaos
  { action: "ball_launch", name: "Bola Terbang (Launch)", category: "ball_chaos", supportsDuration: true, defaultDuration: 0 },
  { action: "ball_runaway", name: "Bola Kabur (Runaway)", category: "ball_chaos", supportsDuration: true, defaultDuration: 10 },
  { action: "ball_teleport", name: "Bola Teleport", category: "ball_chaos", supportsDuration: true, defaultDuration: 0 },

  // Ball Gravity
  { action: "ball_heavy", name: "Bola Berat (3.2x)", category: "ball_gravity", supportsDuration: true, defaultDuration: 20, supportsValue: true, defaultValue: 3.2 },
  { action: "ball_light", name: "Bola Ringan / Bulan (0.22x)", category: "ball_gravity", supportsDuration: true, defaultDuration: 20, supportsValue: true, defaultValue: 0.22 },
  { action: "ball_normal", name: "Gravitasi Bola Normal (1.0x)", category: "ball_gravity", supportsValue: true, defaultValue: 1.0 },

  // Visual Scale 3D
  { action: "ball_big", name: "Bola Raksasa", category: "visual_scale", supportsDuration: true, defaultDuration: 20, supportsValue: true },
  { action: "ball_small", name: "Bola Mini", category: "visual_scale", supportsDuration: true, defaultDuration: 20, supportsValue: true },
  { action: "ball_size_normal", name: "Ukuran Bola Normal", category: "visual_scale" },
  { action: "players_big", name: "Pemain Raksasa", category: "visual_scale", supportsDuration: true, defaultDuration: 20, supportsValue: true },
  { action: "players_small", name: "Pemain Mini", category: "visual_scale", supportsDuration: true, defaultDuration: 20, supportsValue: true },
  { action: "players_size_normal", name: "Ukuran Pemain Normal", category: "visual_scale" },
  { action: "referee_big", name: "Wasit Raksasa", category: "visual_scale", supportsDuration: true, defaultDuration: 20, supportsValue: true },
  { action: "referee_small", name: "Wasit Mini", category: "visual_scale", supportsDuration: true, defaultDuration: 20, supportsValue: true },
  { action: "referee_size_normal", name: "Ukuran Wasit Normal", category: "visual_scale" },

  // Control Chaos — capability-gated
  { action: "shuffle_keys", name: "Acak Tombol (△ ○ × □ L1 R1 L2 R2)", category: "control_chaos", requiresCapability: "controlChaos", supportsDuration: true, defaultDuration: 20, subGroup: "Input Remap" },
  { action: "keys_normal", name: "Tombol Normal", category: "control_chaos", requiresCapability: "controlChaos", subGroup: "Input Remap" },
  { action: "mirror_movement", name: "Balik Arah Gerak 360° (Mirror)", category: "control_chaos", requiresCapability: "controlChaos", supportsDuration: true, defaultDuration: 20, subGroup: "Input Remap" },
  { action: "mirror_normal", name: "Arah Gerak Normal", category: "control_chaos", requiresCapability: "controlChaos", subGroup: "Input Remap" },
  { action: "controls_normal", name: "Reset Semua Kontrol", category: "control_chaos", requiresCapability: "controlChaos", subGroup: "Input Remap" },
  { action: "auto_sliding", name: "Auto Sliding (○, 10f)", category: "control_chaos", requiresCapability: "controlChaos", supportsDuration: true, defaultDuration: 10, subGroup: "Auto Action" },
  { action: "auto_shoot", name: "Auto Shoot (□, 12f)", category: "control_chaos", requiresCapability: "controlChaos", supportsDuration: true, defaultDuration: 10, subGroup: "Auto Action" },
  { action: "auto_pass", name: "Auto Pass (×, 8f)", category: "control_chaos", requiresCapability: "controlChaos", supportsDuration: true, defaultDuration: 10, subGroup: "Auto Action" },
  { action: "auto_through", name: "Auto Through (△, 10f)", category: "control_chaos", requiresCapability: "controlChaos", supportsDuration: true, defaultDuration: 10, subGroup: "Auto Action" },
  { action: "full_power_shoot", name: "Full Power Shoot (□ 100%)", category: "control_chaos", requiresCapability: "controlChaos", supportsDuration: true, defaultDuration: 10, subGroup: "Full Power" },
  { action: "full_power_pass", name: "Full Power Pass (× 100%)", category: "control_chaos", requiresCapability: "controlChaos", supportsDuration: true, defaultDuration: 10, subGroup: "Full Power" },
  { action: "full_power_upper_pass", name: "Full Power Upper Pass (○ 100%)", category: "control_chaos", requiresCapability: "controlChaos", supportsDuration: true, defaultDuration: 10, subGroup: "Full Power" },
  { action: "full_power_through", name: "Full Power Through (△ 100%)", category: "control_chaos", requiresCapability: "controlChaos", supportsDuration: true, defaultDuration: 10, subGroup: "Full Power" },

  // Utility & Timer
  { action: "random", name: "Random Chaos Effect", category: "utility" },
  { action: "reset_all", name: "Reset Semua Efek", category: "utility" },
  { action: "clear_timers", name: "Hapus Semua Timer", category: "utility", isSystem: true },
]);

export const DOWNHILL_EFFECT_CATEGORIES = Object.freeze([
  { id: "bantu", label: "Bantu Pemain" },
  { id: "ganggu", label: "Ganggu Pemain" },
  { id: "rival", label: "Rival" },
  { id: "utility", label: "Utility & Timer" },
]);

// Static copy of Downhill Revived effects (duration stored in seconds; 0 = instant / effect default).
export const DOWNHILL_EFFECTS = Object.freeze([
  // Bantu Pemain
  { action: "nitro", name: "Nitro", icon: "🚀", category: "bantu", supportsDuration: true, defaultDuration: 2.5, defaultDurationMs: 2500 },
  { action: "ngebut", name: "Speed Freak", icon: "⚡", category: "bantu", supportsDuration: true, defaultDuration: 12, defaultDurationMs: 12000 },
  { action: "energi", name: "Energi Penuh", icon: "🔋", category: "bantu", supportsDuration: false, defaultDuration: 0, defaultDurationMs: 0 },
  { action: "senjata", name: "Upgrade Senjata", icon: "🥊", category: "bantu", supportsDuration: false, defaultDuration: 0, defaultDurationMs: 0 },
  { action: "botol", name: "Botol Tanpa Batas", icon: "🍾", category: "bantu", supportsDuration: true, defaultDuration: 20, defaultDurationMs: 20000 },
  { action: "supersmack", name: "Super Smack", icon: "💥", category: "bantu", supportsDuration: true, defaultDuration: 20, defaultDurationMs: 20000 },
  { action: "kebal", name: "Kebal Pukulan", icon: "🛡️", category: "bantu", supportsDuration: true, defaultDuration: 20, defaultDurationMs: 20000 },
  { action: "stoked", name: "Always Stoked", icon: "🔥", category: "bantu", supportsDuration: true, defaultDuration: 15, defaultDurationMs: 15000 },
  { action: "finis", name: "Langsung Finish", icon: "🏁", category: "bantu", supportsDuration: false, defaultDuration: 0, defaultDurationMs: 0 },

  // Ganggu Pemain
  { action: "lompat", name: "Terbang!", icon: "🎈", category: "ganggu", supportsDuration: false, defaultDuration: 0, defaultDurationMs: 0 },
  { action: "rem", name: "Rem Mendadak", icon: "🛑", category: "ganggu", supportsDuration: true, defaultDuration: 0.7, defaultDurationMs: 700 },
  { action: "kiri", name: "Dorong Kiri", icon: "⬅️", category: "ganggu", supportsDuration: true, defaultDuration: 0.22, defaultDurationMs: 220 },
  { action: "kanan", name: "Dorong Kanan", icon: "➡️", category: "ganggu", supportsDuration: true, defaultDuration: 0.22, defaultDurationMs: 220 },
  { action: "mundur", name: "Tarik Mundur", icon: "🪝", category: "ganggu", supportsDuration: true, defaultDuration: 1, defaultDurationMs: 1000 },
  { action: "putar", name: "Gasing", icon: "🌀", category: "ganggu", supportsDuration: true, defaultDuration: 0.9, defaultDurationMs: 900 },
  { action: "lemas", name: "Kaki Lemas", icon: "🥵", category: "ganggu", supportsDuration: true, defaultDuration: 10, defaultDurationMs: 10000 },
  { action: "kuras", name: "Kuras Energi", icon: "🪫", category: "ganggu", supportsDuration: false, defaultDuration: 0, defaultDurationMs: 0 },
  { action: "lucuti", name: "Lucuti Senjata", icon: "🚫", category: "ganggu", supportsDuration: false, defaultDuration: 0, defaultDurationMs: 0 },
  { action: "bunnyhop", name: "Super Bunny Hop", icon: "🐰", category: "ganggu", supportsDuration: true, defaultDuration: 15, defaultDurationMs: 15000 },
  { action: "bulan", name: "Gravitasi Bulan", icon: "🌙", category: "ganggu", supportsDuration: true, defaultDuration: 12, defaultDurationMs: 12000 },
  { action: "mantul", name: "Super Bounce", icon: "🏀", category: "ganggu", supportsDuration: true, defaultDuration: 15, defaultDurationMs: 15000 },
  { action: "megaflip", name: "Mega Flip", icon: "🤸", category: "ganggu", supportsDuration: true, defaultDuration: 15, defaultDurationMs: 15000 },
  { action: "beku", name: "Beku", icon: "🧊", category: "ganggu", supportsDuration: true, defaultDuration: 5, defaultDurationMs: 5000 },
  { action: "jatuh", name: "Auto Jatuh", icon: "🤕", category: "ganggu", supportsDuration: true, defaultDuration: 2.5, defaultDurationMs: 2500 },
  { action: "kestart", name: "Balik ke Start", icon: "⏪", category: "ganggu", supportsDuration: false, defaultDuration: 0, defaultDurationMs: 0 },
  { action: "restart", name: "Restart Match", icon: "🔄", category: "ganggu", supportsDuration: false, defaultDuration: 0, defaultDurationMs: 0 },
  { action: "pemainbesar", name: "Pemain Besar", icon: "🦍", category: "ganggu", supportsDuration: true, defaultDuration: 15, defaultDurationMs: 15000 },
  { action: "pemainkecil", name: "Pemain Kecil", icon: "🐭", category: "ganggu", supportsDuration: true, defaultDuration: 15, defaultDurationMs: 15000 },
  { action: "sepedabesar", name: "Sepeda Besar", icon: "🚲", category: "ganggu", supportsDuration: true, defaultDuration: 15, defaultDurationMs: 15000 },
  { action: "sepedakecil", name: "Sepeda Kecil", icon: "🛴", category: "ganggu", supportsDuration: true, defaultDuration: 15, defaultDurationMs: 15000 },

  // Rival
  { action: "rivalngebut", name: "Rival Ngebut", icon: "😈", category: "rival", supportsDuration: true, defaultDuration: 5, defaultDurationMs: 5000 },
  { action: "rivalbeku", name: "Rival Membeku", icon: "🧊", category: "rival", supportsDuration: true, defaultDuration: 4, defaultDurationMs: 4000 },
  { action: "rivalterbang", name: "Rival Terbang", icon: "🎆", category: "rival", supportsDuration: false, defaultDuration: 0, defaultDurationMs: 0 },

  // Utility & Timer
  { action: "random", name: "Efek Acak (Random)", icon: "🎲", category: "utility" },
  { action: "reset_all", name: "Reset Semua Efek", icon: "🧹", category: "utility" },
  { action: "clear_timers", name: "Hapus Semua Timer", category: "utility", isSystem: true },
  { action: "reload_game", name: "Reload Game", category: "utility", isSystem: true },
  { action: "reload_mod", name: "Reload Mod DLL", category: "utility", isSystem: true },
]);

export const EFFECTS_BY_PRODUCT = Object.freeze({
  pes6: PES_EFFECTS,
  pes13: PES_EFFECTS,
  pes21: PES_EFFECTS,
  downhill: DOWNHILL_EFFECTS,
});

export const CATEGORIES_BY_PRODUCT = Object.freeze({
  pes6: PES_EFFECT_CATEGORIES,
  pes13: PES_EFFECT_CATEGORIES,
  pes21: PES_EFFECT_CATEGORIES,
  downhill: DOWNHILL_EFFECT_CATEGORIES,
});

const COMMON_SIDECAR_CONTROL_ACTIONS = new Set([
  "status",
  "cancel_timer",
  "clear_timers",
  "set_game_path",
  "reload_game",
]);

const DOWNHILL_EXTRA_CONTROL_ACTIONS = new Set([
  "reload_mod",
  "effects",
]);

export function normalizePesProductId(raw) {
  const cleaned = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, "");
  if (!cleaned) return "";

  for (const [pid, meta] of Object.entries(PES_PRODUCTS)) {
    const keyNorm = String(meta?.saChaosKey || "").toLowerCase().replace(/[\s_-]+/g, "");
    if (cleaned === pid || cleaned === keyNorm) return pid;
  }

  if (cleaned === "downhill" || cleaned === "sachaosdownhill" || cleaned === "downhillrevived") {
    return "downhill";
  }

  const match = cleaned.match(/^(?:sachaos)?pes(?:20|0)?(\d{1,2})$/);
  if (match) {
    return `pes${Number(match[1])}`;
  }
  return "";
}

export const normalizeSidecarProductId = normalizePesProductId;

export function isPesProduct(raw) {
  return Boolean(normalizePesProductId(raw));
}

export const isSidecarProduct = isPesProduct;

export function isDownhillProduct(raw) {
  return normalizePesProductId(raw) === "downhill";
}

export function getPesProductMeta(raw) {
  const id = normalizePesProductId(raw);
  return id ? PES_PRODUCTS[id] || null : null;
}

export const getSidecarProductMeta = getPesProductMeta;

export function getSidecarRunningPort(raw, fallbackPort = 8765) {
  const meta = getPesProductMeta(raw);
  const p = Number(meta?.runningPort || 0);
  if (Number.isInteger(p) && p >= 1024 && p <= 65535) return p;
  return fallbackPort;
}

function resolveEffectTableForProduct(normProd) {
  if (!normProd) return [];
  if (normProd === "downhill") return DOWNHILL_EFFECTS;
  if (EFFECTS_BY_PRODUCT[normProd]) return EFFECTS_BY_PRODUCT[normProd];
  return PES_EFFECTS;
}

export function getCategoriesForPesProduct(productId) {
  const normProd = normalizePesProductId(productId);
  if (!normProd) return [];
  if (normProd === "downhill") return DOWNHILL_EFFECT_CATEGORIES;
  if (CATEGORIES_BY_PRODUCT[normProd]) return CATEGORIES_BY_PRODUCT[normProd];
  return PES_EFFECT_CATEGORIES;
}

export const getCategoriesForSidecarProduct = getCategoriesForPesProduct;

export function isActionAllowedForProduct(productId, action) {
  const normProd = normalizePesProductId(productId);
  const normAction = String(action || "").trim().toLowerCase();
  if (!normProd || !normAction) return false;

  if (COMMON_SIDECAR_CONTROL_ACTIONS.has(normAction)) {
    return true;
  }
  if (normProd === "downhill" && DOWNHILL_EXTRA_CONTROL_ACTIONS.has(normAction)) {
    return true;
  }

  const table = resolveEffectTableForProduct(normProd);
  const def = table.find((e) => e.action === normAction);
  if (!def) return false;
  if (def.requiresCapability) {
    const meta = PES_PRODUCTS[normProd];
    return Boolean(meta?.capabilities?.[def.requiresCapability]);
  }
  return true;
}

export function getEffectsForPesProduct(productId, { includeSystem = true } = {}) {
  const normProd = normalizePesProductId(productId);
  if (!normProd) return [];
  const meta = PES_PRODUCTS[normProd];
  const table = resolveEffectTableForProduct(normProd);
  return table.filter((eff) => {
    if (!includeSystem && eff.isSystem) return false;
    if (eff.requiresCapability) {
      return Boolean(meta?.capabilities?.[eff.requiresCapability]);
    }
    return true;
  });
}

export const getEffectsForSidecarProduct = getEffectsForPesProduct;

export function buildSaChaosEffectListForPes(productId) {
  const normProd = normalizePesProductId(productId);
  if (!normProd) return [];
  const categories = getCategoriesForPesProduct(normProd);
  const categoryLabelMap = Object.fromEntries(categories.map((c) => [c.id, c.label]));
  return getEffectsForPesProduct(normProd, { includeSystem: false }).map((eff) => ({
    id: eff.action,
    name: eff.name,
    description: eff.action,
    category: categoryLabelMap[eff.category] || eff.category,
    exclusive: false,
    ...(eff.icon ? { icon: eff.icon } : {}),
    pesAction: eff.action,
    pesProduct: normProd,
    supportsDuration: Boolean(eff.supportsDuration),
    defaultDuration: eff.defaultDuration || 0,
    ...(eff.defaultDurationMs !== undefined ? { defaultDurationMs: eff.defaultDurationMs } : {}),
    supportsSide: Boolean(eff.supportsSide),
    supportsTarget: Boolean(eff.supportsTarget),
    supportsCard: Boolean(eff.supportsCard),
    supportsValue: Boolean(eff.supportsValue),
  }));
}

export const buildSaChaosEffectListForSidecar = buildSaChaosEffectListForPes;

export function formatPesPlayerIndex(statusGame, idx) {
  if (idx === null || idx === undefined || Number.isNaN(Number(idx)) || Number(idx) < 0) {
    return { raw: idx, team: null, slot: null, label: "-" };
  }
  const n = Number(idx);
  const gameNorm = String(statusGame || "").toUpperCase();
  const matchedMeta = Object.values(PES_PRODUCTS).find(
    (p) => String(p.statusGame || "").toUpperCase() === gameNorm || String(p.productId || "").toUpperCase() === gameNorm
  );
  const isZeroBased = matchedMeta ? matchedMeta.playerIndexing === "0-based" : gameNorm.endsWith("21");
  if (isZeroBased) {
    if (n >= 0 && n <= 10) return { raw: n, team: "HOME", slot: n + 1, label: `HOME #${n + 1} (idx ${n})` };
    if (n >= 11 && n <= 21) return { raw: n, team: "AWAY", slot: n - 10, label: `AWAY #${n - 10} (idx ${n})` };
    return { raw: n, team: null, slot: null, label: `idx ${n}` };
  }
  if (n >= 1 && n <= 11) return { raw: n, team: "HOME", slot: n, label: `HOME #${n}` };
  if (n >= 12 && n <= 22) return { raw: n, team: "AWAY", slot: n - 11, label: `AWAY #${n - 11}` };
  return { raw: n, team: null, slot: null, label: `#${n}` };
}

export function getRegistrySnapshot() {
  const categoriesByProduct = {
    pes6: PES_EFFECT_CATEGORIES,
    pes13: PES_EFFECT_CATEGORIES,
    pes21: PES_EFFECT_CATEGORIES,
    downhill: DOWNHILL_EFFECT_CATEGORIES,
  };
  const effectsByProduct = {
    pes6: getEffectsForPesProduct("pes6"),
    pes13: getEffectsForPesProduct("pes13"),
    pes21: getEffectsForPesProduct("pes21"),
    downhill: getEffectsForPesProduct("downhill"),
  };
  for (const pid of PES_PRODUCT_IDS) {
    if (!categoriesByProduct[pid]) {
      categoriesByProduct[pid] = getCategoriesForPesProduct(pid);
    }
    if (!effectsByProduct[pid]) {
      effectsByProduct[pid] = getEffectsForPesProduct(pid);
    }
  }
  return {
    productIds: [...PES_PRODUCT_IDS],
    products: PES_PRODUCTS,
    categories: PES_EFFECT_CATEGORIES,
    effects: PES_EFFECTS,
    categoriesByProduct,
    effectsByProduct,
  };
}
