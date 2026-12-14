import WebSocket from "ws";

const DEDUPE_TTL_MS = 5 * 60 * 1000;
const BASE_RECONNECT_MS = 2000;
const MAX_RECONNECT_MS = 30000;

function normalizeWsUrl(rawUrl) {
  const trimmed = String(rawUrl || "").trim().replace(/\/+$/, "");
  if (!trimmed) return "";

  if (/^wss?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  if (/^https:\/\//i.test(trimmed)) {
    return trimmed.replace(/^https:\/\//i, "wss://");
  }
  if (/^http:\/\//i.test(trimmed)) {
    return trimmed.replace(/^http:\/\//i, "ws://");
  }
  return `wss://${trimmed}`;
}

export class DonationRelayClient {
  constructor(options = {}) {
    this.onDonation = typeof options.onDonation === "function" ? options.onDonation : null;
    this.onStatusChange = typeof options.onStatusChange === "function" ? options.onStatusChange : null;

    this.config = {
      Enabled: false,
      RelayUrl: "",
      UserKey: "",
      WebhookSecret: "",
      ServerSecret: "",
      SaweriaStreamKey: "",
      IndofinityReforward: null,
    };

    this.ws = null;
    this.reconnectTimer = null;
    this.pingTimer = null;
    this.reconnectAttempts = 0;
    this.stopped = false;

    this.state = "disabled"; // disabled | connecting | connected | disconnected | error
    this.lastError = "";
    this.connectedAt = null;
    this.lastDonation = null;
    this.recentIds = new Map();

    if (options.config) {
      this.updateConfig(options.config);
    }
  }

  getStatus() {
    return {
      enabled: Boolean(this.config.Enabled),
      connected: this.state === "connected",
      state: this.state,
      relayUrl: this.config.RelayUrl || "",
      userKey: this.config.UserKey || "",
      hasWebhookSecret: Boolean(this.config.WebhookSecret),
      lastError: this.lastError,
      connectedAt: this.connectedAt,
      lastDonation: this.lastDonation,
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
        // Ignore callback errors
      }
    }
  }

  _isDuplicate(donation) {
    const id = String(donation?.id || "");
    const platform = donation?.platform || "relay";
    if (!id) return false;

    // Never deduplicate repeated dashboard Test webhooks
    if (
      /^test[-_]/i.test(id) ||
      id === "00000000-0000-0000-0000-000000000000" ||
      /this is a fake message|ini hanya test notifikasi|stream test/i.test(
        `${donation?.message || ""} ${donation?.donator_name || ""}`
      )
    ) {
      return false;
    }

    const now = Date.now();
    for (const [k, exp] of this.recentIds.entries()) {
      if (exp <= now) this.recentIds.delete(k);
    }

    const key = `${platform}:${id}`;
    if (this.recentIds.has(key)) return true;
    this.recentIds.set(key, now + DEDUPE_TTL_MS);
    return false;
  }

  _buildEffectiveReforward() {
    const raw = this.config.IndofinityReforward;
    if (!raw || typeof raw !== "object") {
      return { enabled: false };
    }
    const saweria = raw.saweria && typeof raw.saweria === "object" ? raw.saweria : {};
    return {
      enabled: Boolean(raw.enabled),
      saweria: {
        url: String(saweria.url || "").trim(),
        secret: String(saweria.secret || this.config.SaweriaStreamKey || "").trim(),
      },
      sociabuzz: {
        url: String(raw.sociabuzz?.url || "").trim(),
        secret: String(raw.sociabuzz?.secret || "").trim(),
      },
      trakteer: {
        url: String(raw.trakteer?.url || "").trim(),
        secret: String(raw.trakteer?.secret || "").trim(),
      },
      bagibagi: {
        url: String(raw.bagibagi?.url || "").trim(),
        secret: String(raw.bagibagi?.secret || "").trim(),
      },
      tako: {
        url: String(raw.tako?.url || "").trim(),
        secret: String(raw.tako?.secret || "").trim(),
      },
    };
  }

  _sendReforwardConfig() {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(
          JSON.stringify({
            type: "setReforwardConfig",
            reforward: this._buildEffectiveReforward(),
          })
        );
      } catch {
        // Ignore send errors
      }
    }
  }

  updateConfig(nextConfig = {}) {
    const normalized = {
      Enabled: Boolean(nextConfig.Enabled),
      RelayUrl: String(nextConfig.RelayUrl || "").trim(),
      UserKey: String(nextConfig.UserKey || "").trim(),
      WebhookSecret: String(nextConfig.WebhookSecret || "").trim(),
      ServerSecret: String(nextConfig.ServerSecret || "").trim(),
      SaweriaStreamKey: String(nextConfig.SaweriaStreamKey || "").trim(),
      IndofinityReforward: nextConfig.IndofinityReforward || null,
    };

    const connectionChanged =
      normalized.Enabled !== this.config.Enabled ||
      normalized.RelayUrl !== this.config.RelayUrl ||
      normalized.UserKey !== this.config.UserKey ||
      normalized.WebhookSecret !== this.config.WebhookSecret ||
      normalized.ServerSecret !== this.config.ServerSecret;

    const reforwardChanged =
      JSON.stringify(normalized.IndofinityReforward) !==
        JSON.stringify(this.config.IndofinityReforward) ||
      normalized.SaweriaStreamKey !== this.config.SaweriaStreamKey;

    this.config = normalized;

    if (!normalized.Enabled) {
      this.disconnect();
      this._setState("disabled", "");
      return;
    }

    if (!normalized.RelayUrl || !normalized.UserKey) {
      this.disconnect();
      this._setState("error", "Relay URL atau User Key belum diisi.");
      return;
    }

    if (connectionChanged || !this.ws || this.ws.readyState === WebSocket.CLOSED) {
      this.disconnect();
      this.stopped = false;
      this.reconnectAttempts = 0;
      this.connect();
    } else if (reforwardChanged) {
      this._sendReforwardConfig();
    }
  }

  connect() {
    if (this.stopped || !this.config.Enabled) return;

    const wsBase = normalizeWsUrl(this.config.RelayUrl);
    if (!wsBase || !this.config.UserKey) {
      this._setState("error", "Relay URL atau User Key tidak valid.");
      return;
    }

    let wsUrl;
    try {
      const parsed = new URL(wsBase.endsWith("/ws") ? wsBase : `${wsBase}/ws`);
      parsed.searchParams.set("key", this.config.UserKey);
      if (this.config.WebhookSecret) {
        parsed.searchParams.set("webhookSecret", this.config.WebhookSecret);
      }
      if (this.config.ServerSecret) {
        parsed.searchParams.set("serverSecret", this.config.ServerSecret);
      }
      wsUrl = parsed.toString();
    } catch (err) {
      this._setState("error", `URL Relay tidak valid: ${err.message}`);
      return;
    }

    this._setState("connecting", "");

    let ws;
    try {
      ws = new WebSocket(wsUrl);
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
      console.log(`[DonationRelay] Connected to ${wsBase}`);
      this._sendReforwardConfig();

      this._clearPing();
      this.pingTimer = setInterval(() => {
        if (this.ws === ws && ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(JSON.stringify({ type: "ping", ts: Date.now() }));
          } catch {
            // Ignore send errors
          }
        }
      }, 25000);
    });

    ws.on("message", (raw) => {
      if (this.ws !== ws) return;
      let msg;
      try {
        msg = JSON.parse(raw.toString("utf8"));
      } catch {
        return;
      }

      if (msg?.type === "donation" && msg.data) {
        const donation = msg.data;
        if (this._isDuplicate(donation)) {
          return;
        }
        this.lastDonation = {
          id: donation.id || "",
          platform: donation.platform || "relay",
          raw_type: donation.raw_type || "donation",
          donator_name: donation.donator_name || donation.nickname || "Anonim",
          amount: Number(donation.amount || donation.amount_raw || 0),
          message: donation.message || "",
          etc: donation.etc ?? null,
          media: donation.media ?? null,
          receivedAt: new Date().toISOString(),
        };
        const extraLog = this.lastDonation.etc ? ` | Etc: ${JSON.stringify(this.lastDonation.etc)}` : "";
        const mediaLog = this.lastDonation.media ? ` | Media: ${JSON.stringify(this.lastDonation.media)}` : "";
        console.log(
          `[DonationRelay] Received ${this.lastDonation.platform.toUpperCase()} Rp${this.lastDonation.amount} from ${this.lastDonation.donator_name} | ID: ${this.lastDonation.id} | Type: ${this.lastDonation.raw_type} | Message: "${this.lastDonation.message}"${extraLog}${mediaLog}`
        );
        if (this.onDonation) {
          try {
            this.onDonation(donation);
          } catch (err) {
            console.error("[DonationRelay] Error handling donation:", err.message);
          }
        }
      }
    });

    ws.on("error", (err) => {
      if (this.ws !== ws) return;
      console.warn(`[DonationRelay] WebSocket error: ${err.message}`);
      this._setState("error", err.message);
    });

    ws.on("close", (code, reasonBuf) => {
      if (this.ws !== ws) return;
      this._clearPing();
      this.ws = null;
      const reason = reasonBuf ? reasonBuf.toString("utf8") : "";
      if (!this.stopped && this.config.Enabled) {
        this._setState("disconnected", reason || `Connection closed (${code})`);
        this._scheduleReconnect();
      }
    });
  }

  _clearPing() {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  _scheduleReconnect() {
    if (this.stopped || !this.config.Enabled || this.reconnectTimer) return;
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
        // Ignore close error
      }
    }
  }
}
