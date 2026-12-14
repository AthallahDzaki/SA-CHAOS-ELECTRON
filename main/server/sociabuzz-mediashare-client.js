import WebSocket from "ws";
import axios from "axios";
import { extractYoutubeInfo } from "./saweria-mediashare-client.js";

const BASE_RECONNECT_MS = 3000;
const MAX_RECONNECT_MS = 30000;
const DEDUPE_TTL_MS = 5 * 60 * 1000;

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/**
 * Extracts numeric channel ID from either a full SociaBuzz Mediashare overlay URL:
 * e.g. https://sociabuzz.com/pro/tribe/mediashare/v2/<CHANNEL_ID>?...
 * or a raw numeric channel ID
 */
export function extractSociaBuzzChannelId(input) {
  const raw = String(input || "").trim();
  if (!raw) return "";

  const urlMatch = raw.match(/mediashare\/(?:v\d+\/)?(\d{5,20})/i);
  if (urlMatch && urlMatch[1]) {
    return urlMatch[1];
  }

  const digitsOnly = raw.match(/^(\d{5,20})$/);
  if (digitsOnly && digitsOnly[1]) {
    return digitsOnly[1];
  }

  return "";
}

async function fetchAblyAccessToken(channelId) {
  const clientId = `${channelId}_mediashare`;
  const authRes = await axios.get("https://sociabuzz.com/pro/ably/auth", {
    params: { clientId },
    headers: {
      "User-Agent": BROWSER_UA,
      Referer: `https://sociabuzz.com/pro/tribe/mediashare/v2/${channelId}`,
    },
    timeout: 10000,
  });

  const tokenRequest = authRes.data;
  if (!tokenRequest || !tokenRequest.keyName || !tokenRequest.mac) {
    throw new Error("SociaBuzz Ably auth did not return a valid TokenRequest.");
  }

  const tokenRes = await axios.post(
    `https://rest.ably.io/keys/${encodeURIComponent(tokenRequest.keyName)}/requestToken`,
    tokenRequest,
    {
      headers: {
        "Content-Type": "application/json",
        "User-Agent": BROWSER_UA,
      },
      timeout: 10000,
    }
  );

  const tokenDetails = tokenRes.data;
  if (!tokenDetails || !tokenDetails.token) {
    throw new Error("Ably requestToken did not return an access token.");
  }

  return tokenDetails;
}

export class SociaBuzzMediashareClient {
  constructor(options = {}) {
    this.onMediaShare = typeof options.onMediaShare === "function" ? options.onMediaShare : null;
    this.onDonation = typeof options.onDonation === "function" ? options.onDonation : null;
    this.onStatusChange = typeof options.onStatusChange === "function" ? options.onStatusChange : null;

    this.channelId = "";
    this.ws = null;
    this.reconnectTimer = null;
    this.reconnectAttempts = 0;
    this.stopped = false;

    this.state = "disabled"; // disabled | connecting | connected | disconnected | error
    this.lastError = "";
    this.connectedAt = null;
    this.lastMediaShare = null;
    this.recentIds = new Map();

    if (options.channelId) {
      this.updateChannelId(options.channelId);
    }
  }

  getStatus() {
    return {
      enabled: Boolean(this.channelId),
      connected: this.state === "connected",
      state: this.state,
      channelId: this.channelId,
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

  updateChannelId(rawInput) {
    const nextId = extractSociaBuzzChannelId(rawInput);
    const changed = nextId !== this.channelId;
    this.channelId = nextId;

    if (!nextId) {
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

  async connect() {
    if (this.stopped || !this.channelId) return;

    this._setState("connecting", "");

    let tokenDetails;
    try {
      tokenDetails = await fetchAblyAccessToken(this.channelId);
    } catch (err) {
      if (this.stopped) return;
      const msg = `Gagal auth Ably SociaBuzz: ${err.message}`;
      console.warn(`[SociaBuzzMediashare] ${msg}`);
      this._setState("error", msg);
      this._scheduleReconnect();
      return;
    }

    if (this.stopped) return;

    const wsUrl = `wss://realtime.ably.io/?accessToken=${encodeURIComponent(
      tokenDetails.token
    )}&format=json&v=2`;

    let ws;
    try {
      ws = new WebSocket(wsUrl, {
        headers: {
          Origin: "https://sociabuzz.com",
          "User-Agent": BROWSER_UA,
        },
      });
    } catch (err) {
      this._setState("error", err.message);
      this._scheduleReconnect();
      return;
    }

    this.ws = ws;

    ws.on("message", (raw) => {
      if (this.ws !== ws) return;
      let frame;
      try {
        frame = JSON.parse(raw.toString("utf8"));
      } catch {
        return;
      }

      // Ably Protocol Actions:
      // 0=HEARTBEAT, 4=CONNECTED, 6=DISCONNECTED, 7=CLOSE, 9=ERROR, 10=ATTACH, 11=ATTACHED, 15=MESSAGE
      if (frame.action === 4) {
        // Connected to Ably -> attach to channel
        try {
          ws.send(JSON.stringify({ action: 10, channel: this.channelId }));
        } catch {
          // Ignore
        }
        return;
      }

      if (frame.action === 11) {
        // Channel attached!
        this.reconnectAttempts = 0;
        this._setState("connected", "");
        console.log(`[SociaBuzzMediashare] Attached to Ably channel ${this.channelId}`);
        return;
      }

      if (frame.action === 9) {
        const errMsg = frame.error?.message || "Ably protocol error";
        console.warn(`[SociaBuzzMediashare] Ably error: ${errMsg}`);
        this._setState("error", errMsg);
        return;
      }

      if (frame.action === 15 && Array.isArray(frame.messages)) {
        for (const msg of frame.messages) {
          this._handleAblyMessage(msg);
        }
      }
    });

    ws.on("error", (err) => {
      if (this.ws !== ws) return;
      console.warn(`[SociaBuzzMediashare] WebSocket error: ${err.message}`);
      this._setState("error", err.message);
    });

    ws.on("close", (code) => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (!this.stopped && this.channelId) {
        this._setState("disconnected", `Closed (${code})`);
        this._scheduleReconnect();
      }
    });
  }

  _handleAblyMessage(msg) {
    const name = String(msg?.name || "");
    if (name.startsWith("mediashare_control.")) {
      return;
    }

    let data = msg?.data;
    if (typeof data === "string") {
      try {
        data = JSON.parse(data);
      } catch {
        return;
      }
    }
    if (!data || typeof data !== "object") return;

    const id = String(data.uuid || msg.id || `sbms_${Date.now()}`);
    if (this._isDuplicate(id)) return;

    const donator = String(data.name || data.supporter || data.sender || "Donatur SociaBuzz");
    const amount = Number(data.amount ?? data.amount_raw ?? data.price ?? 0) || 0;
    const message = String(data.note || data.message_note || "");
    const mediaShareStr = String(
      data.media_share ||
        data.tiktok ||
        data.instagram ||
        data.tiktok_url ||
        data.ig_url ||
        data.instagram_url ||
        data.voice_url ||
        data.audio_url ||
        data.media_url ||
        (typeof data.media === "string" ? data.media : data.media?.url || data.media?.src || "")
    ).trim();
    const yt = mediaShareStr ? extractYoutubeInfo({ url: mediaShareStr }, message) : { videoId: "" };

    const mediaUrl = yt.youtubeUrl || mediaShareStr;
    if (mediaUrl) {
      let mediaType = "media";
      if (yt.videoId) mediaType = "youtube";
      else if (/instagram|cdninstagram|fbcdn|\/ig[/_-]/i.test(mediaUrl) || data.instagram || data.ig_url || data.instagram_url) mediaType = "instagram";
      else if (/tiktok/i.test(mediaUrl) || data.tiktok || data.tiktok_url) mediaType = "tiktok";
      else if (data.voice_url || data.audio_url || /\.(mp3|wav|ogg|m4a|webm)(\?|$)/i.test(mediaUrl)) mediaType = "voice";

      const start = Number(data.start_at ?? data.time_start ?? data.start ?? 0) || 0;
      const durationSec = Number(data.duration ?? data.media_duration ?? 0) || 0;
      const end =
        Number(data.end_at ?? data.end ?? 0) || (durationSec > 0 ? start + durationSec : 0);

      const record = {
        platform: "sociabuzz",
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
        isNsfw: Boolean(data.is_nsfw || data.nsfw || data.media_nsfw || data.isNSFW),
        receivedAt: new Date().toISOString(),
      };

      this.lastMediaShare = record;

      console.log(
        `[SociaBuzzMediashare] Mediashare (${mediaType}) Rp${record.amount} from ${record.donator_name} | ID: ${record.id} | URL: ${record.mediaUrl} (${record.start}s-${record.end}s) | Message: "${record.message}"`
      );

      if (this.onMediaShare) {
        try {
          this.onMediaShare(record);
        } catch (err) {
          console.error("[SociaBuzzMediashare] Error in onMediaShare handler:", err.message);
        }
      }
      return;
    }

    if (amount > 0) {
      console.log(
        `[SociaBuzzMediashare] Alert Rp${amount} from ${donator} | ID: ${id} | Message: "${message}" -> Effect only`
      );
      if (this.onDonation) {
        try {
          this.onDonation({
            platform: "sociabuzz",
            id,
            donator_name: donator,
            nickname: donator,
            uniqueId: donator,
            amount,
            amount_raw: amount,
            message,
          });
        } catch (err) {
          console.error("[SociaBuzzMediashare] Error in onDonation handler:", err.message);
        }
      }
    }
  }

  _scheduleReconnect() {
    if (this.stopped || !this.channelId || this.reconnectTimer) return;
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
