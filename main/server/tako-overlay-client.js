import WebSocket from "ws";
import { extractYoutubeInfo } from "./saweria-mediashare-client.js";

const BASE_RECONNECT_MS = 2500;
const MAX_RECONNECT_MS = 30000;
const DEDUPE_TTL_MS = 5 * 60 * 1000;

/**
 * Extracts Tako overlay_key from either a full overlay URL:
 * e.g. https://tako.id/overlay/alert-mediashare?overlay_key=<OVERLAY_KEY>
 * or a raw overlay_key string.
 */
export function extractTakoOverlayKey(input) {
  const raw = String(input || "").trim();
  if (!raw) return "";

  if (/^https?:\/\//i.test(raw)) {
    try {
      const parsed = new URL(raw);
      const fromQuery = parsed.searchParams.get("overlay_key") || "";
      if (fromQuery.trim()) return fromQuery.trim();
    } catch {
      // Fallback to regex below
    }
  }

  const queryMatch = raw.match(/overlay_key=([a-zA-Z0-9_-]+)/i);
  if (queryMatch && queryMatch[1]) {
    return queryMatch[1].trim();
  }

  if (/^[a-zA-Z0-9_-]{8,128}$/.test(raw)) {
    return raw;
  }

  return "";
}

export class TakoOverlayClient {
  constructor(options = {}) {
    this.onMediaShare = typeof options.onMediaShare === "function" ? options.onMediaShare : null;
    this.onDonation = typeof options.onDonation === "function" ? options.onDonation : null;
    this.onStatusChange = typeof options.onStatusChange === "function" ? options.onStatusChange : null;

    this.overlayKey = "";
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

    if (options.overlayKey) {
      this.updateOverlayKey(options.overlayKey);
    }
  }

  getStatus() {
    return {
      enabled: Boolean(this.overlayKey),
      connected: this.state === "connected",
      state: this.state,
      keyPreview: this.overlayKey ? `${this.overlayKey.slice(0, 6)}...` : "",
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

  updateOverlayKey(rawInput) {
    const nextKey = extractTakoOverlayKey(rawInput);
    const changed = nextKey !== this.overlayKey;
    this.overlayKey = nextKey;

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
    if (this.stopped || !this.overlayKey) return;

    const wsUrl = "wss://relay.tako.id/app/tako?protocol=7&client=js&version=8.4.0&flash=false";
    const channelName = `overlay.${this.overlayKey}`;
    this._setState("connecting", "");

    let ws;
    try {
      ws = new WebSocket(wsUrl, {
        headers: {
          Origin: "https://tako.id",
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
            ws.send(JSON.stringify({ event: "pusher:ping", data: {} }));
          } catch {
            // Ignore
          }
        }
      }, 25000);
    });

    ws.on("message", (raw) => {
      if (this.ws !== ws) return;
      let frame;
      try {
        frame = JSON.parse(raw.toString("utf8"));
      } catch {
        return;
      }

      const event = String(frame?.event || "");
      let data = frame?.data;
      if (typeof data === "string") {
        try {
          data = JSON.parse(data);
        } catch {
          // keep string
        }
      }

      if (event === "pusher:connection_established") {
        try {
          ws.send(
            JSON.stringify({
              event: "pusher:subscribe",
              data: { channel: channelName },
            })
          );
        } catch {
          // Ignore
        }
        return;
      }

      if (event === "pusher_internal:subscription_succeeded") {
        this.reconnectAttempts = 0;
        this._setState("connected", "");
        console.log(`[TakoOverlay] Subscribed to ${channelName.slice(0, 14)}...`);
        return;
      }

      if (event === "pusher:error") {
        const errMsg = data?.message || "Pusher error";
        console.warn(`[TakoOverlay] Error: ${errMsg}`);
        this._setState("error", errMsg);
        return;
      }

      if (event === "messages" && data) {
        this._handleMessage(data);
      }
    });

    ws.on("error", (err) => {
      if (this.ws !== ws) return;
      console.warn(`[TakoOverlay] WebSocket error: ${err.message}`);
      this._setState("error", err.message);
    });

    ws.on("close", (code) => {
      if (this.ws !== ws) return;
      this._clearPing();
      this.ws = null;
      if (!this.stopped && this.overlayKey) {
        this._setState("disconnected", `Closed (${code})`);
        this._scheduleReconnect();
      }
    });
  }

  _handleMessage(payload) {
    const items = Array.isArray(payload) ? payload : [payload];
    for (const item of items) {
      if (!item || typeof item !== "object") continue;

      const id = String(item.id || item.giftId || item.transactionId || `tako_${Date.now()}`);
      if (this._isDuplicate(id)) continue;

      const donator = String(
        item.sender?.name || item.gifter_name || item.donator_name || item.name || "Donatur Tako"
      );
      const amount = Number(item.amount ?? item.price ?? 0) || 0;
      const message = String(item.message || "");
      const media = item.media || null;

      // 1. Check if this Tako event contains ANY Mediashare (YouTube, TikTok, Reels/IG, Voice, etc.)
      const yt = media ? extractYoutubeInfo(media, message) : { videoId: "", rawSrc: "", mediaTag: "" };
      const mediaUrl = String(
        yt.youtubeUrl || yt.rawSrc || media?.url || media?.src || media?.audioUrl || ""
      ).trim();

      if (yt.videoId || mediaUrl) {
        const mediaType = yt.videoId
          ? "youtube"
          : String(media?.type || yt.mediaTag || "media").toLowerCase();
        const start = Number(media?.startTime ?? media?.start ?? 0) || 0;
        const durationSec = Number(media?.duration ?? item.duration ?? 0) || 0;
        const end =
          Number(media?.endTime ?? media?.end ?? 0) || (durationSec > 0 ? start + durationSec : 0);

        const record = {
          platform: "tako",
          id,
          donator_name: donator,
          amount,
          message,
          youtubeUrl: yt.youtubeUrl || "",
          youtubeId: yt.videoId || "",
          mediaUrl,
          mediaType,
          start,
          end,
          durationSec,
          isNsfw: Boolean(item.isNSFW || item.is_nsfw || media?.isNSFW || media?.is_nsfw || media?.nsfw),
          receivedAt: new Date().toISOString(),
        };

        this.lastMediaShare = record;
        console.log(
          `[TakoOverlay] Mediashare (${mediaType}) Rp${record.amount} from ${record.donator_name} | ID: ${record.id} | URL: ${record.mediaUrl} (${record.start}s-${record.end}s) | Message: "${record.message}"`
        );

        if (this.onMediaShare) {
          try {
            this.onMediaShare(record);
          } catch (err) {
            console.error("[TakoOverlay] Error in onMediaShare handler:", err.message);
          }
        }
        continue;
      }

      // 2. Otherwise it's a standard Alert donation -> trigger Chaos Effect only (no TTS from SA-CHAOS)
      if (amount > 0) {
        console.log(
          `[TakoOverlay] Alert Rp${amount} from ${donator} | ID: ${id} | Message: "${message}" -> Effect only`
        );
        if (this.onDonation) {
          try {
            this.onDonation({
              platform: "tako",
              id,
              donator_name: donator,
              nickname: donator,
              uniqueId: donator,
              amount,
              amount_raw: amount,
              message,
            });
          } catch (err) {
            console.error("[TakoOverlay] Error in onDonation handler:", err.message);
          }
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
    if (this.stopped || !this.overlayKey || this.reconnectTimer) return;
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
