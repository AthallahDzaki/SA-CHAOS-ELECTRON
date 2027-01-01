/**
 * Angkringan Tengah Malam: runtime efek & SSE bridge untuk produk `SA-CHAOS-ANGKRINGAN`.
 * Produk ini didaftarkan dan diatur aksesnya melalui Admin Page (/api/products), bukan di-hardcode.
 * Game mendengarkan efek lewat SSE: GET /config/overlay/stream?channels=tiktok,angkringan,goal
 */
export const ANGKRINGAN_KEY = "SA-CHAOS-ANGKRINGAN";

const SIDES = {
  help: { prefix: "Pahlawan", category: "Pahlawan (membantu)" },
  harm: { prefix: "Penjahat", category: "Penjahat (mengganggu)" },
  event: { prefix: "Kejadian", category: "Kejadian Besar" },
};

/** `seconds` hanya ada pada efek yang lamanya bisa diatur. Nilainya sama dengan bawaan di game. */
const EFFECTS = [
  { id: "angkringan_money", side: "help", label: "Tip Uang" },
  { id: "angkringan_patience", side: "help", label: "Lebih Sabar", seconds: 10 },
  { id: "angkringan_nerve", side: "help", label: "Tambah Nyali" },
  { id: "angkringan_repair", side: "help", label: "Perbaiki Alat" },
  { id: "angkringan_rush", side: "harm", label: "Buru-buru", seconds: 5 },
  { id: "angkringan_lamp", side: "harm", label: "Tiup Lampu" },
  { id: "angkringan_scare", side: "harm", label: "Takuti" },
  { id: "angkringan_steal", side: "harm", label: "Copet Uang" },
  { id: "angkringan_ghost", side: "harm", label: "Muncul Hantu", seconds: 2 },
  { id: "angkringan_fog", side: "harm", label: "Berembun", seconds: 8 },
  { id: "angkringan_flip", side: "harm", label: "Terbalik", seconds: 8 },
  { id: "angkringan_quake", side: "harm", label: "Gempa", seconds: 6 },
  { id: "angkringan_kliwon", side: "event", label: "Malam Jumat Kliwon" },
];

/** Gift awal saat game ini pertama kali dipilih, supaya langsung bisa dimainkan. Semuanya bisa diganti. */
const DEFAULT_GIFTS = {
  5655: "angkringan_money", // Rose
  5487: "angkringan_patience", // Finger Heart
  5879: "angkringan_nerve", // Doughnut
  5660: "angkringan_repair", // Hand Hearts
  6064: "angkringan_rush", // GG
  5269: "angkringan_fog", // TikTok
  5827: "angkringan_quake", // Ice Cream Cone
  5658: "angkringan_lamp", // Perfume
  6104: "angkringan_ghost", // Cap
  6427: "angkringan_steal", // Hat and Mustache
  5659: "angkringan_flip", // Paper Crane
  6007: "angkringan_scare", // Boxing Gloves
  5585: "angkringan_kliwon", // Confetti
};

const effectName = (effect) => `${SIDES[effect.side].prefix}: ${effect.label}`;

/** Daftar untuk Gift Config, Goal, Spinwheel, dan Debug Menu. */
export function buildAngkringanEffectList() {
  return EFFECTS.map((effect) => ({
    id: effect.id,
    name: effectName(effect),
    description: effectName(effect),
    category: SIDES[effect.side].category,
    exclusive: false,
    supportsDuration: Boolean(effect.seconds),
    defaultDuration: (effect.seconds || 0) * 1000,
  }));
}

export function withDefaultAngkringanGifts(gifts) {
  const names = new Map(EFFECTS.map((effect) => [effect.id, effectName(effect)]));
  return gifts.map((gift) => ({ ...gift, run_effect: names.get(DEFAULT_GIFTS[gift.id]) || gift.run_effect }));
}

function findEffect(value) {
  const key = String(value || "").trim().replace(/^effect_/i, "").toLowerCase();
  if (!key) return null;
  return EFFECTS.find((effect) => effect.id === key || effectName(effect).toLowerCase() === key) || null;
}

/** Gift Config menyimpan milidetik, tetapi angka di bawah 1000 dibaca sebagai detik. Null berarti bawaan game. */
function toSeconds(duration) {
  const value = Number(duration);
  if (!Number.isFinite(value) || value <= 0) return null;
  return Math.min(600, Math.max(1, Math.round(value >= 1000 ? value / 1000 : value)));
}

/** Satu efek yang dikirim ke game. Null jika efek itu bukan milik angkringan. */
export function toAngkringanEvent(effect) {
  const found = findEffect(effect?.id) || findEffect(effect?.description);
  if (!found) return null;
  return {
    effect: found.id.replace("angkringan_", ""),
    side: found.side,
    label: found.label,
    seconds: found.seconds ? toSeconds(effect.duration) || found.seconds : null,
    name: String(effect.nickname || effect.username || effect.uniqueId || effect.sender || "Penonton"),
    gift: String(effect.sourceGift?.name || ""),
    image: String(effect.sourceGift?.image || ""),
  };
}

/** Papan Pahlawan dan Penjahat: semua gift dan goal yang memicu efek angkringan. */
export function buildAngkringanBoard(gifts = [], goals = []) {
  const board = [];
  const add = (effect, duration, source) => {
    board.push({
      effect: effect.id.replace("angkringan_", ""),
      side: effect.side,
      label: effect.label,
      seconds: effect.seconds ? toSeconds(duration) || effect.seconds : null,
      ...source,
    });
  };
  // Game mencocokkan `goal` dengan kanal goal untuk menggambar kemajuannya.
  for (const goal of goals) {
    const effect = goal.enabled && goal.actionType === "effect" ? findEffect(goal.actionValue) : null;
    if (effect) add(effect, 0, { goal: goal.id, trigger: goal.metric, amount: Number(goal.target) || 1, name: goal.title, image: "" });
  }
  const priced = [...gifts].sort((a, b) => (Number(a.diamond_count) || 0) - (Number(b.diamond_count) || 0));
  for (const gift of priced) {
    const effect = findEffect(gift.run_effect);
    if (!effect) continue;
    add(effect, gift.duration, {
      trigger: "gift",
      amount: Number(gift.diamond_count) || 0,
      name: String(gift.name || ""),
      image: String(gift.images?.image || ""),
    });
  }
  return board;
}
