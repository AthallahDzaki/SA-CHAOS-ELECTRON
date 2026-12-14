import WebSocket from "ws";

const BASE_RECONNECT_MS = 2500;
const MAX_RECONNECT_MS = 30000;
const DEDUPE_TTL_MS = 5 * 60 * 1000;

/**
 * Extracts streamKey from either a raw key string or a full Saweria widget URL:
 * e.g. https://saweria.co/widgets/mediashare?streamKey=<STREAM_KEY>
 */
export function extractSaweriaStreamKey(input) {
  const raw = String(input || "").trim();
  if (!raw) return "";

  if (/^https?:\/\//i.test(raw)) {
    try {
      const parsed = new URL(raw);
      const fromQuery =
        parsed.searchParams.get("streamKey") ||
        parsed.searchParams.get("stream_key") ||
        parsed.searchParams.get("key") ||
        "";
      if (fromQuery.trim()) return fromQuery.trim();
    } catch {
      // Fallback to regex below
    }
  }

  const match = raw.match(/streamKey=([a-zA-Z0-9_-]+)/i);
  if (match && match[1]) return match[1].trim();

  if (/^[a-zA-Z0-9_-]{8,128}$/.test(raw)) {
    return raw;
  }

  return "";
}

/**
 * Extracts YouTube video ID and canonical URL from Saweria media object or message text.
 */
export function extractYoutubeInfo(media, message = "") {
  const extractIdFromUrl = (str) => {
    if (!str || typeof str !== "string") return "";
    const patterns = [
      /(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/embed\/|youtube\.com\/shorts\/)([a-zA-Z0-9_-]{11})/i,
      /^([a-zA-Z0-9_-]{11})$/,
    ];
    for (const re of patterns) {
      const m = str.trim().match(re);
      if (m && m[1]) return m[1];
    }
    return "";
  };

  let videoId = "";
  let mediaTag = "";
  let start = 0;
  let end = 0;
  let rawSrc = "";

  if (media && typeof media === "object") {
    mediaTag = String(media.tag || media.type || "").toLowerCase();
    start = Number(media.start ?? media.startTime ?? 0) || 0;
    end = Number(media.end ?? media.endTime ?? 0) || 0;
    rawSrc = String(media.src || media.url || media.link || "").trim();

    if (media.id) {
      videoId = extractIdFromUrl(String(media.id));
    }
    if (!videoId && media.videoId) {
      videoId = extractIdFromUrl(String(media.videoId));
    }
    if (!videoId && rawSrc) {
      videoId = extractIdFromUrl(rawSrc);
    }
  }

  if (!videoId && message) {
    videoId = extractIdFromUrl(String(message));
  }

  const youtubeUrl = videoId ? `https://www.youtube.com/watch?v=${videoId}` : "";

  return {
    videoId,
    youtubeUrl,
    mediaTag,
    start,
    end,
    rawSrc,
  };
}

export class SaweriaMediashareClient {
  constructor(options = {}) {
    this.onMediaShare = typeof options.onMediaShare === "function" ? options.onMediaShare : null;
    this.onDonation = typeof options.onDonation === "function" ? options.onDonation : null;
    this.onStatusChange = typeof options.onStatusChange === "function" ? options.onStatusChange : null;

    this.streamKey = "";
    this.ws = null;
    this.reconnectTimer = null;
    this.reconnectAttempts = 0;
    this.stopped = false;

    this.state = "disabled"; // disabled | connecting | connected | disconnected | error
    this.lastError = "";
    this.connectedAt = null;
    this.lastMediaShare = null;
    this.recentIds = new Map();

    if (options.streamKey) {
      this.updateStreamKey(options.streamKey);
    }
  }

  getStatus() {
    return {
      enabled: Boolean(this.streamKey),
      connected: this.state === "connected",
      state: this.state,
      streamKeyPreview: this.streamKey ? `${this.streamKey.slice(0, 6)}...` : "",
      lastError: this.lastError,
      connectedAt: this.connectedAt,
      lastMediaShare: this.lastMediaShare,
    };
  }

  _setState(nextState, errorMessage = "") {
    this.state = nextState;
    this.lastError = errorMessage || "";
    if (nextState === "connected") {
      this.connectedAt = new Date().toISOString();
    } else if (nextState !== "connecting") {
      this.connectedAt = null;
    }
    if (this.onStatusChange) {
      try {
        this.onStatusChange(this.getStatus());
      } catch {
        // Ignore
      }
    }
  }

  _isDuplicate(id) {
    if (!id) return false;
    const now = Date.now();
    for (const [k, exp] of this.recentIds.entries()) {
      if (exp <= now) this.recentIds.delete(k);
    }
    if (this.recentIds.has(id)) return true;
    this.recentIds.set(id, now + DEDUPE_TTL_MS);
    return false;
  }

  updateStreamKey(rawInput) {
    const nextKey = extractSaweriaStreamKey(rawInput);
    const changed = nextKey !== this.streamKey;
    this.streamKey = nextKey;

    if (!nextKey) {
      this.disconnect();
      this._setState("disabled", "");
      return;
    }

    if (changed || !this.ws || this.ws.readyState === WebSocket.CLOSED) {
      this.disconnect();
      this.stopped = false;
      this.reconnectAttempts = 0;
      this.connect();
    }
  }

  connect() {
    if (this.stopped || !this.streamKey) return;

    const wsUrl = `wss://events.saweria.co/stream?streamKey=${encodeURIComponent(this.streamKey)}`;
    this._setState("connecting", "");

    let ws;
    try {
      ws = new WebSocket(wsUrl, {
        headers: {
          Origin: "https://saweria.co",
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        },
      });
    } catch (err) {
      this._setState("error", err.message);
      this._scheduleReconnect();
      return;
    }

    this.ws = ws;

    ws.on("open", () => {
      if (this.ws !== ws) return;
      this.reconnectAttempts = 0;
      this._setState("connected", "");
      console.log(`[SaweriaMediashare] Connected (streamKey: ${this.streamKey.slice(0, 6)}...)`);
    });

    ws.on("message", (raw) => {
      if (this.ws !== ws) return;
      const text = raw.toString("utf8");
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        console.log(`[SaweriaMediashare] Non-JSON frame: ${text.slice(0, 200)}`);
        return;
      }

      const items = Array.isArray(parsed?.data)
        ? parsed.data
        : parsed?.data && typeof parsed.data === "object"
        ? [parsed.data]
        : parsed && typeof parsed === "object" && (parsed.donator || parsed.media || parsed.amount)
        ? [parsed]
        : [];

      if (items.length === 0) {
        return;
      }

      for (const item of items) {
        const id = String(item.id || item.transaction_id || `ms_${Date.now()}`);
        if (this._isDuplicate(id)) continue;

        const donator = String(item.donator || item.donator_name || item.name || "Anonim");
        const amount = Number(item.amount ?? item.amount_raw ?? 0) || 0;
        const message = String(item.message || "");
        const media = item.media || item.etc?.media || null;
        const yt = extractYoutubeInfo(media, message);

        const mediaUrl = yt.youtubeUrl || yt.rawSrc || "";
        const mediaType = yt.videoId
          ? "youtube"
          : yt.mediaTag || (mediaUrl ? "media" : "");

        const record = {
          platform: "saweria",
          id,
          donator_name: donator,
          amount,
          message,
          youtubeUrl: yt.youtubeUrl,
          youtubeId: yt.videoId,
          mediaUrl,
          mediaType,
          start: yt.start,
          end: yt.end,
          mediaTag: yt.mediaTag,
          mediaSrc: yt.rawSrc,
          media,
          isNsfw: Boolean(item.is_nsfw || item.nsfw || media?.is_nsfw || media?.nsfw || media?.isNSFW),
          receivedAt: new Date().toISOString(),
        };

        if (record.youtubeId || record.mediaUrl) {
          this.lastMediaShare = record;
          console.log(
            `[SaweriaMediashare] Mediashare (${record.mediaType}) Rp${record.amount} from ${record.donator_name} | ID: ${record.id} | URL: ${record.mediaUrl} (${record.start}s-${record.end}s) | Message: "${record.message}"`
          );
          if (this.onMediaShare) {
            try {
              this.onMediaShare(record);
            } catch (err) {
              console.error("[SaweriaMediashare] Error in onMediaShare handler:", err.message);
            }
          }
        } else if (record.amount > 0) {
          console.log(
            `[SaweriaMediashare] Alert Rp${record.amount} from ${record.donator_name} | ID: ${record.id} | Message: "${record.message}" -> Effect only`
          );
          if (this.onDonation) {
            try {
              this.onDonation({
                platform: "saweria",
                id: record.id,
                donator_name: record.donator_name,
                nickname: record.donator_name,
                uniqueId: record.donator_name,
                amount: record.amount,
                amount_raw: record.amount,
                message: record.message,
              });
            } catch (err) {
              console.error("[SaweriaMediashare] Error in onDonation handler:", err.message);
            }
          }
        }
      }
    });

    ws.on("unexpected-response", (_req, res) => {
      if (this.ws !== ws) return;
      const msg = `Saweria stream rejected connection (HTTP ${res.statusCode})`;
      console.warn(`[SaweriaMediashare] ${msg}`);
      this._setState("error", msg);
      this._scheduleReconnect();
    });

    ws.on("error", (err) => {
      if (this.ws !== ws) return;
      console.warn(`[SaweriaMediashare] WebSocket error: ${err.message}`);
      this._setState("error", err.message);
    });

    ws.on("close", (code) => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (!this.stopped && this.streamKey) {
        this._setState("disconnected", `Closed (${code})`);
        this._scheduleReconnect();
      }
    });
  }

  _scheduleReconnect() {
    if (this.stopped || !this.streamKey || this.reconnectTimer) return;
    const delay = Math.min(
      BASE_RECONNECT_MS * Math.pow(1.6, this.reconnectAttempts),
      MAX_RECONNECT_MS
    );
    this.reconnectAttempts++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  disconnect() {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      const oldWs = this.ws;
      this.ws = null;
      try {
        oldWs.close();
      } catch {
        // Ignore
      }
    }
  }
}
