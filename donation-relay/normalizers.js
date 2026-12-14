import crypto from "crypto";

export const SUPPORTED_PLATFORMS = [
  "saweria",
  "sociabuzz",
  "trakteer",
  "tako",
  "bagibagi",
  "custom",
];

function parseAmount(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.round(value);
  }
  if (typeof value === "string") {
    const cleaned = value.replace(/[^\d.-]/g, "");
    const num = Number(cleaned);
    if (Number.isFinite(num)) return Math.round(num);
  }
  return 0;
}

function pickString(...values) {
  for (const v of values) {
    if (typeof v === "string" && v.trim().length > 0) {
      return v.trim();
    }
  }
  return "";
}

/**
 * Normalizes incoming webhook payloads from Indonesian donation platforms
 * into a uniform structure compatible with SA-CHAOS-ELECTRON's `onDonation(data)`.
 */
export function normalizeDonationPayload(platform, body) {
  if (!body || typeof body !== "object") {
    return null;
  }

  const normalizedPlatform = String(platform || "").trim().toLowerCase();
  const payload = body.data && typeof body.data === "object" && !Array.isArray(body.data)
    ? { ...body, ...body.data }
    : body;

  switch (normalizedPlatform) {
    case "saweria": {
      const amount = parseAmount(
        payload.amount_raw ?? payload.amount ?? payload.donator_amount ?? 0
      );
      const donator = pickString(
        payload.donator_name,
        payload.donator?.name,
        payload.name,
        "Donatur Saweria"
      );
      return {
        platform: "saweria",
        id: pickString(payload.id, payload.transaction_id) || `saweria_${Date.now()}`,
        donator_name: donator,
        nickname: donator,
        uniqueId: donator,
        donator_email: pickString(payload.donator_email),
        donator_is_user: Boolean(payload.donator_is_user),
        amount,
        amount_raw: amount,
        cut: parseAmount(payload.cut ?? 0),
        message: pickString(payload.message, payload.note),
        created_at: payload.created_at || new Date().toISOString(),
        raw_type: payload.type || "donation",
        etc: payload.etc ?? null,
        media: payload.media ?? payload.etc?.media ?? null,
      };
    }

    case "sociabuzz": {
      const amount = parseAmount(
        payload.amount ?? payload.amount_settled ?? payload.price ?? 0
      );
      const donator = pickString(
        payload.supporter,
        payload.supporter_name,
        payload.donator_name,
        payload.name,
        "Donatur SociaBuzz"
      );
      return {
        platform: "sociabuzz",
        id: pickString(payload.id, payload.transaction_id) || `sociabuzz_${Date.now()}`,
        donator_name: donator,
        nickname: donator,
        uniqueId: donator,
        amount,
        amount_raw: amount,
        message: pickString(payload.message, payload.note),
        created_at: payload.created_at || new Date().toISOString(),
        raw_type: "donation",
      };
    }

    case "trakteer": {
      const amount = parseAmount(
        payload.price ?? payload.amount ?? payload.quantity_price ?? 0
      );
      const donator = pickString(
        payload.supporter_name,
        payload.donator_name,
        payload.name,
        "Donatur Trakteer"
      );
      return {
        platform: "trakteer",
        id: pickString(payload.transaction_id, payload.id) || `trakteer_${Date.now()}`,
        donator_name: donator,
        nickname: donator,
        uniqueId: donator,
        amount,
        amount_raw: amount,
        message: pickString(payload.supporter_message, payload.message),
        created_at: payload.created_at || new Date().toISOString(),
        raw_type: payload.type || "tip",
      };
    }

    case "tako": {
      const amount = parseAmount(
        payload.amount ?? payload.amount_raw ?? payload.price ?? 0
      );
      const donator = pickString(
        payload.gifter_name,
        payload.supporter_name,
        payload.donator_name,
        payload.name,
        "Donatur Tako"
      );
      return {
        platform: "tako",
        id: pickString(payload.id, payload.transaction_id) || `tako_${Date.now()}`,
        donator_name: donator,
        nickname: donator,
        uniqueId: donator,
        amount,
        amount_raw: amount,
        message: pickString(payload.message, payload.note),
        created_at: payload.created_at || new Date().toISOString(),
        raw_type: "donation",
      };
    }

    case "bagibagi": {
      const amount = parseAmount(
        payload.amount ?? payload.nominal ?? payload.price ?? 0
      );
      const donator = pickString(
        payload.name,
        payload.donator_name,
        payload.supporter_name,
        payload.sender,
        "Donatur Bagibagi"
      );
      return {
        platform: "bagibagi",
        id: pickString(payload.id, payload.transaction_id) || `bagibagi_${Date.now()}`,
        donator_name: donator,
        nickname: donator,
        uniqueId: donator,
        amount,
        amount_raw: amount,
        message: pickString(payload.message, payload.note),
        created_at: payload.created_at || new Date().toISOString(),
        raw_type: "donation",
      };
    }

    case "custom":
    case "test": {
      const amount = parseAmount(
        payload.amount ?? payload.amount_raw ?? payload.price ?? payload.nominal ?? 0
      );
      const donator = pickString(
        payload.donator_name,
        payload.nickname,
        payload.supporter_name,
        payload.name,
        payload.sender,
        "Test Donor"
      );
      return {
        platform: normalizedPlatform,
        id: pickString(payload.id, payload.transaction_id) || `${normalizedPlatform}_${Date.now()}`,
        donator_name: donator,
        nickname: donator,
        uniqueId: donator,
        amount,
        amount_raw: amount,
        message: pickString(payload.message, payload.note),
        created_at: payload.created_at || new Date().toISOString(),
        raw_type: "donation",
      };
    }

    default:
      return null;
  }
}

function timingSafeEquals(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Verifies optional per-user webhook secret against query param, platform headers,
 * or HMAC-SHA256 signature (Saweria-Callback-Signature).
 */
export function verifyWebhookSecret(expectedSecret, req, rawBody = "") {
  if (!expectedSecret) {
    return { valid: true, reason: "no-secret-required" };
  }

  const headers = req.headers || {};
  const querySecret = req.query?.secret || req.query?.token || "";

  // 1. Direct query or header token match (Trakteer, SociaBuzz, Tako, custom)
  const candidates = [
    querySecret,
    headers["x-webhook-token"],
    headers["x-sociabuzz-token"],
    headers["x-bagibagi-token"],
    headers["x-tako-token"],
    headers["x-relay-secret"],
    headers["authorization"]?.replace(/^Bearer\s+/i, ""),
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (timingSafeEquals(candidate, expectedSecret)) {
      return { valid: true, reason: "token-match" };
    }
  }

  // 2. HMAC-SHA256 signature match (Saweria-Callback-Signature / X-Saweria-Signature)
  const signatureHeader =
    headers["saweria-callback-signature"] ||
    headers["x-saweria-signature"] ||
    headers["x-hub-signature-256"] ||
    "";

  if (signatureHeader && rawBody) {
    const cleanSig = String(signatureHeader).replace(/^sha256=/i, "").trim();
    const expectedHmac = crypto
      .createHmac("sha256", expectedSecret)
      .update(rawBody, "utf8")
      .digest("hex");

    if (timingSafeEquals(cleanSig.toLowerCase(), expectedHmac.toLowerCase())) {
      return { valid: true, reason: "hmac-match" };
    }
  }

  return { valid: false, reason: "secret-mismatch" };
}
