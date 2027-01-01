import { WebSocketServer } from "ws";
import { normalizeTikTokEvent } from "./custom-tiktok-connector.js";

/**
 * Meneruskan event TikTok LIVE ke aplikasi lain di komputer ini (misalnya KotaLive)
 * lewat ws://127.0.0.1:62025/ dengan bentuk {"event": "...", "data": {...}}.
 *
 * - Jangan pakai port 62024: itu milik IndoFinity, yang juga dibaca SA-CHAOS.
 * - Hanya field di buildRelayData yang dikirim. Cookie, JWT, lisensi, dan data donasi tidak pernah lewat sini.
 * - Searah: pesan dari klien diabaikan.
 */
export const DEFAULT_RELAY_PORT = 62025;
const MAX_BUFFERED_BYTES = 1024 * 1024;

const EVENT_NAMES = {
  chat: "chat",
  gift: "gift",
  like: "like",
  follow: "follow",
  share: "share",
  repost: "share",
  member: "member",
  join: "member",
  subscribe: "subscribe",
  sub: "subscribe",
  superFan: "subscribe",
  superFanJoin: "subscribe",
  roomUser: "roomUser",
};
const LIVE_STARTED = new Set(["tiktokConnected", "liveDetected"]);
const LIVE_ENDED = new Set(["streamEnd", "disconnected", "tiktokDisconnected"]);

const toCount = (...values) => {
  const found = values.find((v) => v !== undefined && v !== null && v !== "" && Number.isFinite(Number(v)));
  return found === undefined ? undefined : Number(found);
};
const toId = (value) => (value === undefined || value === null || value === "" ? undefined : String(value));

/** Mengubah data mentah (IndoFinity atau tiktok-live-connector) menjadi field yang boleh dikirim. */
export function buildRelayData(event, raw) {
  if (!raw || typeof raw !== "object") return null;
  if (event === "roomUser") {
    const viewerCount = toCount(raw.viewerCount, raw.total);
    return viewerCount === undefined ? null : { viewerCount };
  }

  const n = normalizeTikTokEvent(event, raw);
  const uniqueId = n.uniqueId || n.userId;
  if (!uniqueId) return null;
  const data = {
    uniqueId,
    nickname: n.nickname || uniqueId,
    profilePictureUrl: n.profilePictureUrl,
    msgId: n.msgId,
  };
  if (event === "chat") {
    data.comment = n.comment;
  } else if (event === "like") {
    data.likeCount = toCount(raw.likeCount, raw.count) ?? 1;
  } else if (event === "gift") {
    data.giftId = toId(n.giftId);
    data.giftName = n.giftName;
    data.diamondCount = n.diamondCount;
    data.giftType = toCount(n.giftType);
    data.groupId = n.groupId || undefined;
    data.repeatEnd = n.repeatEnd || raw.repeatEnd === "1";
    // repeatCount kumulatif; `count` tanpa repeatCount berarti selisihnya sudah dihitung pengirim.
    data.repeatCount = toCount(raw.repeatCount, raw.repeat_count, raw.comboCount);
    if (data.repeatCount === undefined) data.count = toCount(raw.count) ?? 1;
  }
  return data;
}

export class LiveEventRelay {
  constructor(port = DEFAULT_RELAY_PORT) {
    this.port = port;
    this.server = null;
    this.liveUser = null;
    this.subscribers = new Set();
  }

  start() {
    if (this.server) return this;
    this.server = new WebSocketServer({
      host: "127.0.0.1",
      port: this.port,
      maxPayload: 1024,
      // Browser selalu mengirim Origin. Ditolak supaya halaman web tidak bisa ikut membaca event LIVE.
      verifyClient: ({ origin }) => !origin,
    });
    this.server.on("listening", () => {
      this.port = this.server.address().port;
      console.log(`[Live Relay] Siap di ws://127.0.0.1:${this.port}/`);
    });
    this.server.on("error", (err) => {
      console.warn(`[Live Relay] Port ${this.port} tidak bisa dipakai: ${err.message}`);
    });
    this.server.on("connection", (client) => {
      client.on("error", () => {});
      console.log("[Live Relay] Aplikasi tersambung");
      if (this.liveUser !== null) client.send(this._liveMessage());
    });
    return this;
  }

  /** LIVE tersambung. Klien yang baru datang belakangan juga diberi tahu. */
  live(username) {
    const user = String(username || "").replace(/^@/, "");
    if (this.liveUser === user) return;
    this.liveUser = user;
    this.subscribers.clear();
    this._send(this._liveMessage());
  }

  ended() {
    if (this.liveUser === null) return;
    this.liveUser = null;
    this._send(JSON.stringify({ event: "streamEnd", data: {} }));
  }

  /** Tidak pernah melempar error, supaya gangguan di sini tidak mengenai alur utama SA-CHAOS. */
  publish(type, raw) {
    try {
      if (LIVE_STARTED.has(type)) return this.live(raw?.roomInfo?.uniqueId);
      if (LIVE_ENDED.has(type)) return this.ended();
      if (!Object.hasOwn(EVENT_NAMES, type)) return;
      const event = EVENT_NAMES[type];
      if (!this.server?.clients.size) return;
      const data = buildRelayData(event, raw);
      if (!data) return;
      if (event === "subscribe") {
        // superFan dan superFanJoin bisa datang untuk orang yang sama: cukup sekali per LIVE.
        if (this.subscribers.has(data.uniqueId)) return;
        this.subscribers.add(data.uniqueId);
      }
      this._send(JSON.stringify({ event, data }));
    } catch (err) {
      console.warn(`[Live Relay] Event ${type} dilewati: ${err?.message || err}`);
    }
  }

  stop() {
    const server = this.server;
    this.server = null;
    if (!server) return Promise.resolve();
    for (const client of server.clients) client.terminate();
    return new Promise((resolve) => server.close(() => resolve()));
  }

  _liveMessage() {
    return JSON.stringify({ event: "tiktokConnected", data: { roomInfo: { uniqueId: this.liveUser } } });
  }

  _send(message) {
    for (const client of this.server?.clients ?? []) {
      if (client.readyState === client.OPEN && client.bufferedAmount < MAX_BUFFERED_BYTES) client.send(message);
    }
  }
}

export const liveEventRelay = new LiveEventRelay();
