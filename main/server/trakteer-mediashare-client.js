import WebSocket from "ws";
import { extractYoutubeInfo } from "./saweria-mediashare-client.js";

const BASE_RECONNECT_MS = 2500;
const MAX_RECONNECT_MS = 30000;
const DEDUPE_TTL_MS = 5 * 60 * 1000;

/**
 * Extracts Trakteer Stream Overlay 2.0 token from either a full widget URL:
 * e.g. https://overlay.trakteer.id/widget/media-share?token=trv2-...
 * or a raw token string: trv2-...
 */
export function extractTrakteerOverlayToken(input) {
  const raw = String(input || "").trim();
  if (!raw) return "";

  if (/^https?:\/\//i.test(raw)) {
    try {
      const parsed = new URL(raw);
      const fromQuery = parsed.searchParams.get("token") || "";
      if (fromQuery.trim()) return fromQuery.trim();
    } catch {
      // Fallback to regex below
    }
  }

  const queryMatch = raw.match(/token=([a-zA-Z0-9_-]+)/i);
  if (queryMatch && queryMatch[1]) {
    return queryMatch[1].trim();
  }

  if (/^[a-zA-Z0-9_-]{12,160}$/.test(raw)) {
    return raw;
  }

  return "";
}

export class TrakteerMediashareClient {
  constructor(options = {}) {
    this.onMediaShare = typeof options.onMediaShare === "function" ? options.onMediaShare : null;
    this.onDonation = typeof options.onDonation === "function" ? options.onDonation : null;
    this.onStatusChange = typeof options.onStatusChange === "function" ? options.onStatusChange : null;

    this.token = "";
    this.ws = null;
    this.reconnectTimer = null;
    this.pingTimer = null;
    this.reconnectAttempts = 0;
    this.stopped = false;

    this.state = "disabled"; // disabled | connecting | connected | disconnected | error
    this.lastError = "";
    this.connectedAt = null;
    this.lastMediaShare = null;
    this.recentIds = new Map();

    if (options.token) {
      this.updateToken(options.token);
    }
  }

  getStatus() {
    return {
      enabled: Boolean(this.token),
      connected: this.state === "connected",
      state: this.state,
      tokenPreview: this.token ? `${this.token.slice(0, 8)}...` : "",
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

  updateToken(rawInput) {
    const nextToken = extractTrakteerOverlayToken(rawInput);
    const changed = nextToken !== this.token;
    this.token = nextToken;

    if (!nextToken) {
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
    if (this.stopped || !this.token) return;

    const wsUrl = `wss://ws.trakteer.id/ws?token=${encodeURIComponent(this.token)}&widget=media-share`;
    this._setState("connecting", "");

    let ws;
    try {
      ws = new WebSocket(wsUrl, {
        headers: {
          Origin: "https://overlay.trakteer.id",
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
      this._clearPing();
      this.pingTimer = setInterval(() => {
        if (this.ws === ws && ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(JSON.stringify({ type: "ping" }));
          } catch {
            // Ignore
          }
        }
      }, 25000);
    });

    ws.on("message", (raw) => {
      if (this.ws !== ws) return;
      let parsed;
      try {
        parsed = JSON.parse(raw.toString("utf8"));
      } catch {
        return;
      }

      if (parsed?.status === "authenticated") {
        this.reconnectAttempts = 0;
        this._setState("connected", "");
        console.log(`[TrakteerMediashare] Authenticated (${this.token.slice(0, 8)}...)`);
        return;
      }

      if (
        parsed?.type === "room:presence" ||
        parsed?.type === "pong" ||
        parsed?.type === "presets:updated"
      ) {
        return;
      }

      this._handleEvent(parsed);
    });

    ws.on("error", (err) => {
      if (this.ws !== ws) return;
      console.warn(`[TrakteerMediashare] WebSocket error: ${err.message}`);
      this._setState("error", err.message);
    });

    ws.on("close", (code) => {
      if (this.ws !== ws) return;
      this._clearPing();
      this.ws = null;
      if (!this.stopped && this.token) {
        this._setState("disconnected", `Closed (${code})`);
        this._scheduleReconnect();
      }
    });
  }

  _handleEvent(parsed) {
    const item =
      parsed?.data && typeof parsed.data === "object" && !Array.isArray(parsed.data)
        ? { ...parsed, ...parsed.data }
        : parsed;

    if (!item || typeof item !== "object") return;

    const id = String(item.transaction_id || item.id || `trkms_${Date.now()}`);
    if (this._isDuplicate(id)) return;

    const donator = String(
      item.supporter_name || item.donator_name || item.name || "Donatur Trakteer"
    );
    const amount = Number(item.price ?? item.amount ?? 0) || 0;
    const message = String(item.supporter_message || item.message || "");

    const mediaObj =
      item.media_payload?.video ||
      item.media?.video ||
      item.media_payload?.voice ||
      item.media?.voice ||
      item.media_payload?.image ||
      item.media?.image ||
      item.media_payload?.gif ||
      item.media?.gif ||
      item.media_payload ||
      item.media ||
      null;

    const yt =
      mediaObj && typeof mediaObj === "object"
        ? extractYoutubeInfo(mediaObj, message)
        : { videoId: "", rawSrc: "", mediaTag: "" };

    const rawMediaUrl = String(
      yt.youtubeUrl ||
        yt.rawSrc ||
        mediaObj?.url ||
        mediaObj?.src ||
        mediaObj?.audio_url ||
        ""
    ).trim();

    if (yt.videoId || rawMediaUrl) {
      const mediaType = yt.videoId
        ? "youtube"
        : String(mediaObj?.type || item.media_type || yt.mediaTag || "media").toLowerCase();
      const start = Number(mediaObj?.start ?? item.start ?? 0) || 0;
      const durationSec = Number(item.media_duration ?? item.duration ?? mediaObj?.duration ?? 0) || 0;
      const end =
        Number(mediaObj?.end ?? item.end ?? 0) || (durationSec > 0 ? start + durationSec : 0);

      const record = {
        platform: "trakteer",
        id,
        donator_name: donator,
        amount,
        message,
        youtubeUrl: yt.youtubeUrl || "",
        youtubeId: yt.videoId || "",
        mediaUrl: rawMediaUrl,
        mediaType,
        start,
        end,
        durationSec,
        isNsfw: Boolean(item.is_nsfw || item.nsfw || mediaObj?.is_nsfw || mediaObj?.nsfw),
        isBlocked: Boolean(mediaObj?.type === "blocked" || item.is_blocked),
        receivedAt: new Date().toISOString(),
      };

      this.lastMediaShare = record;

      console.log(
        `[TrakteerMediashare] Mediashare (${mediaType}) Rp${record.amount} from ${record.donator_name} | ID: ${record.id} | URL: ${record.mediaUrl} (${record.start}s-${record.end}s) | Message: "${record.message}"`
      );

      if (this.onMediaShare) {
        try {
          this.onMediaShare(record);
        } catch (err) {
          console.error("[TrakteerMediashare] Error in onMediaShare handler:", err.message);
        }
      }
      return;
    }

    if (amount > 0) {
      console.log(
        `[TrakteerMediashare] Alert Rp${amount} from ${donator} | ID: ${id} | Message: "${message}" -> Effect only`
      );
      if (this.onDonation) {
        try {
          this.onDonation({
            platform: "trakteer",
            id,
            donator_name: donator,
            nickname: donator,
            uniqueId: donator,
            amount,
            amount_raw: amount,
            message,
          });
        } catch (err) {
          console.error("[TrakteerMediashare] Error in onDonation handler:", err.message);
        }
      }
    }
  }

  _clearPing() {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  _scheduleReconnect() {
    if (this.stopped || !this.token || this.reconnectTimer) return;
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
    this._clearPing();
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
