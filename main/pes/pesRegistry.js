/**
 * SA CHAOS PES Series — Product & Effect Registry (Main Process / ESM)
 * Shared protocol ws://127.0.0.1:8765 across PES 6, PES 13, and PES 21.
 */

export const PES_PRODUCT_IDS = Object.freeze(["pes6", "pes13", "pes21"]);

export const PES_PRODUCTS = Object.freeze({
  pes6: Object.freeze({
    productId: "pes6",
    saChaosKey: "SA-CHAOS-PES6",
    name: "SA CHAOS PES 6",
    shortName: "PES 6",
    processName: "pes6.exe",
    arch: "x86",
    sidecarExe: "SA_CHAOS_PES6.exe",
    sidecarPy: "PES6.py",
    statusGame: "PES6",
    playerIndexing: "1-based", // 1..11 = HOME, 12..22 = AWAY
    badgeColor: "#16a34a",
    icon: "fas fa-futbol",
    description: "Pro Evolution Soccer 6 Chaos Mod (x86)",
    capabilities: Object.freeze({
      controlChaos: false,
      fullRematch: false,
      hasScoreboard: false,
      hasAob: true,
    }),
  }),
  pes13: Object.freeze({
    productId: "pes13",
    saChaosKey: "SA-CHAOS-PES13",
    name: "SA CHAOS PES 13",
    shortName: "PES 13",
    processName: "pes2013.exe",
    arch: "x86",
    sidecarExe: "SA_CHAOS_PES13.exe",
    sidecarPy: "PES_13.py",
    statusGame: "PES13",
    playerIndexing: "1-based", // 1..11 = HOME, 12..22 = AWAY
    badgeColor: "#eab308",
    icon: "fas fa-futbol",
    description: "Pro Evolution Soccer 2013 Chaos Mod + Control Chaos (x86)",
    capabilities: Object.freeze({
      controlChaos: true,
      fullRematch: false,
      hasScoreboard: true,
      hasAob: true,
    }),
  }),
  pes21: Object.freeze({
    productId: "pes21",
    saChaosKey: "SA-CHAOS-PES21",
    name: "SA CHAOS PES 21",
    shortName: "PES 21",
    processName: "PES2021.exe",
    arch: "x64",
    sidecarExe: "SA_CHAOS_PES21.exe",
    sidecarPy: "PES21.py",
    statusGame: "PES2021",
    playerIndexing: "0-based", // 0..10 = HOME, 11..21 = AWAY
    badgeColor: "#2563eb",
    icon: "fas fa-futbol",
    description: "eFootball PES 2021 Season Update Chaos Mod (x64)",
    capabilities: Object.freeze({
      controlChaos: false,
      fullRematch: true,
      hasScoreboard: false,
      hasAob: false,
    }),
  }),
});

export const PES_EFFECT_CATEGORIES = Object.freeze([
  { id: "referee", label: "Wasit & Kartu" },
  { id: "set_piece", label: "Set-Piece" },
  { id: "goal_match", label: "Gol & Match" },
  { id: "stamina", label: "Stamina" },
  { id: "ball_chaos", label: "Ball Chaos" },
  { id: "ball_gravity", label: "Ball Gravity" },
  { id: "visual_scale", label: "Visual Scale 3D" },
  { id: "control_chaos", label: "Control Chaos (PES 13 Only)", pes13Only: true },
  { id: "utility", label: "Utility & Timer" },
]);

/**
 * Complete PES Effect Matrix.
 * `games` omitted or null => supported on all 3 (pes6, pes13, pes21).
 * `games: ["pes13"]` => PES 13 exclusive Control Chaos.
 */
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
  { action: "rematch", name: "Rematch (Penuh di PES 21)", category: "goal_match", note: "Penuh di PES 21" },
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

  // Control Chaos — KHUSUS PES 13
  { action: "shuffle_keys", name: "Acak Tombol (△ ○ × □ L1 R1 L2 R2)", category: "control_chaos", games: ["pes13"], supportsDuration: true, defaultDuration: 20, subGroup: "Input Remap" },
  { action: "keys_normal", name: "Tombol Normal", category: "control_chaos", games: ["pes13"], subGroup: "Input Remap" },
  { action: "mirror_movement", name: "Balik Arah Gerak 360° (Mirror)", category: "control_chaos", games: ["pes13"], supportsDuration: true, defaultDuration: 20, subGroup: "Input Remap" },
  { action: "mirror_normal", name: "Arah Gerak Normal", category: "control_chaos", games: ["pes13"], subGroup: "Input Remap" },
  { action: "controls_normal", name: "Reset Semua Kontrol", category: "control_chaos", games: ["pes13"], subGroup: "Input Remap" },
  { action: "auto_sliding", name: "Auto Sliding (○, 10f)", category: "control_chaos", games: ["pes13"], supportsDuration: true, defaultDuration: 10, subGroup: "Auto Action" },
  { action: "auto_shoot", name: "Auto Shoot (□, 12f)", category: "control_chaos", games: ["pes13"], supportsDuration: true, defaultDuration: 10, subGroup: "Auto Action" },
  { action: "auto_pass", name: "Auto Pass (×, 8f)", category: "control_chaos", games: ["pes13"], supportsDuration: true, defaultDuration: 10, subGroup: "Auto Action" },
  { action: "auto_through", name: "Auto Through (△, 10f)", category: "control_chaos", games: ["pes13"], supportsDuration: true, defaultDuration: 10, subGroup: "Auto Action" },
  { action: "full_power_shoot", name: "Full Power Shoot (□ 100%)", category: "control_chaos", games: ["pes13"], supportsDuration: true, defaultDuration: 10, subGroup: "Full Power" },
  { action: "full_power_pass", name: "Full Power Pass (× 100%)", category: "control_chaos", games: ["pes13"], supportsDuration: true, defaultDuration: 10, subGroup: "Full Power" },
  { action: "full_power_upper_pass", name: "Full Power Upper Pass (○ 100%)", category: "control_chaos", games: ["pes13"], supportsDuration: true, defaultDuration: 10, subGroup: "Full Power" },
  { action: "full_power_through", name: "Full Power Through (△ 100%)", category: "control_chaos", games: ["pes13"], supportsDuration: true, defaultDuration: 10, subGroup: "Full Power" },

  // Utility & Timer
  { action: "random", name: "Random Chaos Effect", category: "utility" },
  { action: "reset_all", name: "Reset Semua Efek", category: "utility" },
  { action: "clear_timers", name: "Hapus Semua Timer", category: "utility", isSystem: true },
]);

const PES_PRODUCT_ALIASES = Object.freeze({
  pes6: "pes6",
  pes06: "pes6",
  pes_6: "pes6",
  "pes-6": "pes6",
  "sa-chaos-pes6": "pes6",
  pes13: "pes13",
  pes2013: "pes13",
  pes_13: "pes13",
  "pes-13": "pes13",
  "sa-chaos-pes13": "pes13",
  pes21: "pes21",
  pes2021: "pes21",
  pes_21: "pes21",
  "pes-21": "pes21",
  "sa-chaos-pes21": "pes21",
});

export function normalizePesProductId(raw) {
  const cleaned = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "");
  return PES_PRODUCT_ALIASES[cleaned] || "";
}

export function isPesProduct(raw) {
  return Boolean(normalizePesProductId(raw));
}

export function getPesProductMeta(raw) {
  const id = normalizePesProductId(raw);
  return id ? PES_PRODUCTS[id] : null;
}

export function isActionAllowedForProduct(productId, action) {
  const normProd = normalizePesProductId(productId);
  const normAction = String(action || "").trim().toLowerCase();
  if (!normProd || !normAction) return false;

  // Protocol control actions always allowed for valid PES product
  if (["status", "cancel_timer", "clear_timers", "set_game_path", "reload_game"].includes(normAction)) {
    return true;
  }

  const def = PES_EFFECTS.find((e) => e.action === normAction);
  if (!def) return false;
  if (Array.isArray(def.games) && def.games.length > 0) {
    return def.games.includes(normProd);
  }
  return true;
}

export function getEffectsForPesProduct(productId, { includeSystem = true } = {}) {
  const normProd = normalizePesProductId(productId);
  if (!normProd) return [];
  return PES_EFFECTS.filter((eff) => {
    if (!includeSystem && eff.isSystem) return false;
    if (Array.isArray(eff.games) && eff.games.length > 0) {
      return eff.games.includes(normProd);
    }
    return true;
  });
}

/**
 * Converts PES product effects into SA-CHAOS standard effects.json format
 * so Gift Config, Donation Config, Goal Config, and Spinwheel Config work natively.
 */
export function buildSaChaosEffectListForPes(productId) {
  const normProd = normalizePesProductId(productId);
  if (!normProd) return [];
  const categoryLabelMap = Object.fromEntries(PES_EFFECT_CATEGORIES.map((c) => [c.id, c.label]));
  return getEffectsForPesProduct(normProd, { includeSystem: false }).map((eff) => ({
    id: eff.action,
    name: eff.name,
    description: eff.action,
    category: categoryLabelMap[eff.category] || eff.category,
    exclusive: false,
    pesAction: eff.action,
    pesProduct: normProd,
    supportsDuration: Boolean(eff.supportsDuration),
    defaultDuration: eff.defaultDuration || 0,
    supportsSide: Boolean(eff.supportsSide),
    supportsTarget: Boolean(eff.supportsTarget),
    supportsCard: Boolean(eff.supportsCard),
    supportsValue: Boolean(eff.supportsValue),
  }));
}

/**
 * Formats player index according to game indexing convention:
 * - PES2021: 0-based (0..10 = HOME, 11..21 = AWAY)
 * - PES6 & PES13: 1-based (1..11 = HOME, 12..22 = AWAY)
 */
export function formatPesPlayerIndex(statusGame, idx) {
  if (idx === null || idx === undefined || Number.isNaN(Number(idx)) || Number(idx) < 0) {
    return { raw: idx, team: null, slot: null, label: "-" };
  }
  const n = Number(idx);
  const gameNorm = String(statusGame || "").toUpperCase();
  if (gameNorm === "PES2021" || gameNorm === "PES21") {
    if (n >= 0 && n <= 10) return { raw: n, team: "HOME", slot: n + 1, label: `HOME #${n + 1} (idx ${n})` };
    if (n >= 11 && n <= 21) return { raw: n, team: "AWAY", slot: n - 10, label: `AWAY #${n - 10} (idx ${n})` };
    return { raw: n, team: null, slot: null, label: `idx ${n}` };
  }
  // PES6 & PES13: 1-based
  if (n >= 1 && n <= 11) return { raw: n, team: "HOME", slot: n, label: `HOME #${n}` };
  if (n >= 12 && n <= 22) return { raw: n, team: "AWAY", slot: n - 11, label: `AWAY #${n - 11}` };
  return { raw: n, team: null, slot: null, label: `#${n}` };
}

export function getRegistrySnapshot() {
  return {
    productIds: [...PES_PRODUCT_IDS],
    products: PES_PRODUCTS,
    categories: PES_EFFECT_CATEGORIES,
    effects: PES_EFFECTS,
  };
}
