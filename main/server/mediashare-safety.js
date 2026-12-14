const TRUSTED_MEDIA_DOMAINS = [
  "youtube.com",
  "youtu.be",
  "tiktok.com",
  "tiktokcdn.com",
  "tiktokcdn-us.com",
  "tiktokv.com",
  "instagram.com",
  "cdninstagram.com",
  "fbcdn.net",
  "saweria.co",
  "sociabuzz.com",
  "trakteer.id",
  "tako.id",
  "bagibagi.co",
  "digitaloceanspaces.com",
  "cloudfront.net",
  "storage.googleapis.com",
];

// Built-in NSFW / adult domain & keyword list (EN + ID)
const DEFAULT_NSFW_KEYWORDS = [
  "porn",
  "pornhub",
  "xvideos",
  "xnxx",
  "xhamster",
  "redtube",
  "youporn",
  "brazzers",
  "onlyfans",
  "chaturbate",
  "stripchat",
  "cam4",
  "hentai",
  "nhentai",
  "rule34",
  "e621",
  "gelbooru",
  "danbooru",
  "nsfw",
  "bokep",
  "colmek",
  "ngentot",
  "ngewe",
  "memek",
  "kontol",
  "bugil",
  "telanjang",
  "desah",
  "javhd",
  "missav",
  "spankbang",
  "eporner",
  "tnaflix",
  "xxx",
  "nude",
  "boobs",
  "pussy",
  "blowjob",
  "handjob",
  "milf",
  "stepmom",
  "stepsis",
  "onlyfan",
];

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseList(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw.map((s) => String(s || "").trim().toLowerCase()).filter(Boolean);
  }
  return String(raw)
    .split(/[\n,;]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

export function isTrustedMediaUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || "").trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { ok: false, host: "", reason: "Protocol URL bukan http/https" };
    }
    const host = parsed.hostname.toLowerCase();
    const matched = TRUSTED_MEDIA_DOMAINS.some(
      (domain) => host === domain || host.endsWith(`.${domain}`)
    );
    if (!matched) {
      return { ok: false, host, reason: `Domain tidak ada di whitelist (${host})` };
    }
    return { ok: true, host, reason: "" };
  } catch {
    return { ok: false, host: "", reason: "Format URL tidak valid" };
  }
}

export function findMatchedKeyword(text, extraKeywords = []) {
  const haystack = String(text || "").toLowerCase();
  if (!haystack) return "";

  const allKeywords = [...DEFAULT_NSFW_KEYWORDS, ...parseList(extraKeywords)];
  for (const kw of allKeywords) {
    if (!kw || kw.length < 2) continue;
    // Use word-boundary matching for short/alphanumeric words to reduce false positives
    const re =
      kw.length <= 4 && /^[a-z0-9]+$/.test(kw)
        ? new RegExp(`\\b${escapeRegex(kw)}\\b`, "i")
        : new RegExp(escapeRegex(kw), "i");
    if (re.test(haystack)) {
      return kw;
    }
  }
  return "";
}

/**
 * Evaluates whether a MediaShare item is safe to display in-game.
 * @returns {{ allowed: boolean, reason: string }}
 */
export function evaluateMediaShareSafety(record, mediaShareConfig = {}) {
  const cfg = mediaShareConfig && typeof mediaShareConfig === "object" ? mediaShareConfig : {};
  const antiNsfwEnabled = cfg.antiNsfwEnabled !== false; // default ON
  const youtubeOnly = Boolean(cfg.youtubeOnly);

  if (!antiNsfwEnabled && !youtubeOnly) {
    return { allowed: true, reason: "filter-disabled" };
  }

  // 1. Platform-reported NSFW or Blocked flags (always honored when antiNsfwEnabled)
  if (antiNsfwEnabled) {
    if (
      record?.isNsfw === true ||
      record?.isBlocked === true ||
      record?.mediaType === "blocked" ||
      record?.media?.isNSFW === true ||
      record?.media?.is_nsfw === true ||
      record?.media?.nsfw === true ||
      record?.media?.type === "blocked"
    ) {
      return { allowed: false, reason: "Ditandai NSFW / Blocked oleh platform donasi" };
    }
  }

  const targetUrl = String(record?.mediaUrl || record?.youtubeUrl || "").trim();
  const effectiveType = String(
    record?.mediaType || (record?.youtubeId ? "youtube" : "media")
  ).toLowerCase();

  // 2. Safe Mode: YouTube Only
  if (youtubeOnly && effectiveType !== "youtube") {
    return {
      allowed: false,
      reason: `Safe Mode (YouTube Only) aktif — tipe '${effectiveType}' diblokir`,
    };
  }

  if (!antiNsfwEnabled) {
    return { allowed: true, reason: "ok" };
  }

  // 3. Domain Whitelist check
  if (targetUrl) {
    const domainCheck = isTrustedMediaUrl(targetUrl);
    if (!domainCheck.ok) {
      return { allowed: false, reason: domainCheck.reason };
    }
  }

  // 4. Custom Blocked URLs / Video IDs
  const blockedUrls = parseList(cfg.blockedUrls);
  if (blockedUrls.length > 0) {
    const lowerUrl = targetUrl.toLowerCase();
    const lowerId = String(record?.youtubeId || "").toLowerCase();
    for (const blocked of blockedUrls) {
      if ((lowerUrl && lowerUrl.includes(blocked)) || (lowerId && lowerId === blocked)) {
        return { allowed: false, reason: `URL/Video masuk daftar blacklist (${blocked})` };
      }
    }
  }

  // 5. NSFW Keyword check on URL, message, and sender name
  const extraKeywords = parseList(cfg.blockedKeywords);
  const fieldsToScan = [
    { label: "URL", value: targetUrl },
    { label: "Pesan", value: record?.message || "" },
    { label: "Nama Donatur", value: record?.donator_name || "" },
  ];

  for (const field of fieldsToScan) {
    const hit = findMatchedKeyword(field.value, extraKeywords);
    if (hit) {
      return {
        allowed: false,
        reason: `Terdeteksi kata terlarang/NSFW pada ${field.label} ("${hit}")`,
      };
    }
  }

  return { allowed: true, reason: "ok" };
}
