import crypto from "crypto";

/**
 * Unified Server-Sent Events (SSE) hub for OBS overlays and Dashboard V2.
 * Supports channel filtering via ?channels=donation,goal,subathon,soundboard,tts,youtube,gift_updater
 */
export class OverlaySseHub {
  constructor() {
    this.clients = new Map();
    this.snapshotProviders = new Map();
    this.broadcastListeners = new Set();
    this.heartbeatTimer = setInterval(() => {
      this.sendHeartbeat();
    }, 20000);
    if (this.heartbeatTimer.unref) {
      this.heartbeatTimer.unref();
    }
  }

  registerSnapshotProvider(channel, providerFn) {
    if (!channel || typeof providerFn !== "function") return;
    this.snapshotProviders.set(String(channel).trim().toLowerCase(), providerFn);
  }

  addBroadcastListener(listenerFn) {
    if (typeof listenerFn !== "function") return () => {};
    this.broadcastListeners.add(listenerFn);
    return () => this.broadcastListeners.delete(listenerFn);
  }

  handleSseRequest(req, res) {
    const rawChannels = String(req.query.channels || req.query.channel || "all")
      .split(",")
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean);

    const channels = new Set(rawChannels.length > 0 ? rawChannels : ["all"]);
    const clientId = crypto.randomUUID ? crypto.randomUUID() : `sse_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.setHeader("Access-Control-Allow-Origin", "*");
    if (typeof res.flushHeaders === "function") {
      res.flushHeaders();
    }

    const client = {
      id: clientId,
      res,
      channels,
      connectedAt: Date.now(),
    };
    this.clients.set(clientId, client);

    this.writeEvent(res, "connected", {
      clientId,
      channels: Array.from(channels),
      serverTime: Date.now(),
    });

    // Send initial snapshots for subscribed channels
    for (const [channelName, provider] of this.snapshotProviders.entries()) {
      if (channels.has("all") || channels.has(channelName)) {
        try {
          const snapshot = provider();
          if (snapshot !== undefined) {
            this.writeEvent(res, `${channelName}:snapshot`, snapshot);
          }
        } catch (err) {
          console.warn(`[OverlaySseHub] Snapshot error for ${channelName}:`, err?.message || err);
        }
      }
    }

    req.on("close", () => {
      this.clients.delete(clientId);
    });
  }

  writeEvent(res, eventName, payload) {
    try {
      const serialized = JSON.stringify(payload ?? {});
      res.write(`event: ${eventName}\n`);
      res.write(`data: ${serialized}\n\n`);
      return true;
    } catch {
      return false;
    }
  }

  broadcast(channel, eventType, payload) {
    const normalizedChannel = String(channel || "all").trim().toLowerCase();
    const fullEventName = eventType ? `${normalizedChannel}:${eventType}` : normalizedChannel;
    const envelope = {
      channel: normalizedChannel,
      type: eventType || "update",
      timestamp: Date.now(),
      data: payload,
    };

    for (const [clientId, client] of this.clients.entries()) {
      if (!client.channels.has("all") && !client.channels.has(normalizedChannel)) {
        continue;
      }
      const ok = this.writeEvent(client.res, fullEventName, payload);
      if (!ok) {
        this.clients.delete(clientId);
      } else {
        // Also emit generic "message" for listeners that prefer onmessage
        this.writeEvent(client.res, "message", envelope);
      }
    }

    for (const listener of this.broadcastListeners) {
      try {
        listener(normalizedChannel, eventType, payload);
      } catch {}
    }
  }

  sendHeartbeat() {
    const now = Date.now();
    for (const [clientId, client] of this.clients.entries()) {
      try {
        client.res.write(`: ping ${now}\n\n`);
      } catch {
        this.clients.delete(clientId);
      }
    }
  }

  getStats() {
    return {
      connectedClients: this.clients.size,
      channels: Array.from(this.snapshotProviders.keys()),
    };
  }

  destroy() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const client of this.clients.values()) {
      try {
        client.res.end();
      } catch {}
    }
    this.clients.clear();
  }
}
