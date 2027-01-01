import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { WebSocket } from "ws";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// APP_DATA_ROOT dibaca saat import: pisahkan dulu supaya config dan sesi TikTok asli tidak tersentuh.
const appData = mkdtempSync(path.join(tmpdir(), "live-event-relay-"));
process.env.APPDATA = appData;
test.after(() => rmSync(appData, { recursive: true, force: true }));

const { LiveEventRelay, buildRelayData, liveEventRelay } = await import("../main/server/live-event-relay.js");
const { CustomTikTokConnector } = await import("../main/server/custom-tiktok-connector.js");
const { TikTokProviderManager } = await import("../main/server/tiktok-provider-manager.js");
const { TIKTOK_PROVIDERS } = await import("../main/server/tiktok-constants.js");

const started = async (relay) => {
  relay.start();
  await new Promise((resolve, reject) => relay.server.once("listening", resolve).once("error", reject));
  return relay;
};
const join = async (relay, options) => {
  const ws = new WebSocket(`ws://127.0.0.1:${relay.port}/`, options);
  const messages = [];
  ws.on("message", (m) => messages.push(JSON.parse(m)));
  await new Promise((resolve, reject) => ws.once("open", resolve).once("error", reject));
  const until = async (n) => {
    for (let i = 0; i < 200 && messages.length < n; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(messages.length, n, JSON.stringify(messages));
  };
  return { ws, messages, until };
};

test("Field rahasia dan data yang tidak dikenal tidak ikut terkirim", () => {
  const data = buildRelayData("chat", {
    uniqueId: "budi", nickname: "Budi", comment: "gabung", cookie: "RAHASIA", token: "RAHASIA",
    user: { uniqueId: "budi", sessionid: "RAHASIA" },
  });
  assert.deepEqual(JSON.parse(JSON.stringify(data)), { uniqueId: "budi", nickname: "Budi", profilePictureUrl: "", comment: "gabung" });
});

test("Bentuk IndoFinity dan tiktok-live-connector v3 sama-sama terbaca", () => {
  const v3 = { common: { msgId: "77" }, user: { displayId: "ani", nickname: "Ani", avatarThumb: { urlList: ["https://x/a.jpg"] } } };
  assert.equal(buildRelayData("like", { ...v3, count: 15, total: "900" }).likeCount, 15);
  assert.equal(buildRelayData("like", { uniqueId: "ani", likeCount: 7 }).likeCount, 7);
  assert.equal(buildRelayData("roomUser", { total: "321" }).viewerCount, 321);
  const gift = buildRelayData("gift", { ...v3, giftId: 5655n, gift: { name: "Rose", type: 1, diamondCount: 1 }, repeatCount: 4, repeatEnd: 1, groupId: 9n });
  assert.deepEqual({ ...gift }, {
    uniqueId: "ani", nickname: "Ani", profilePictureUrl: "https://x/a.jpg", msgId: "77", giftId: "5655", giftName: "Rose",
    diamondCount: 1, giftType: 1, groupId: "9", repeatEnd: true, repeatCount: 4,
  });
  const selisih = buildRelayData("gift", { uniqueId: "ani", giftName: "Rose", diamondCount: 1, count: 3 });
  assert.equal(selisih.count, 3);
  assert.equal(selisih.repeatCount, undefined);
  assert.equal(buildRelayData("follow", {}), null);
});

test("Klien menerima status LIVE dan event; donasi dan event asing tidak", async (t) => {
  const relay = await started(new LiveEventRelay(0));
  t.after(() => relay.stop());
  assert.equal(relay.server.address().address, "127.0.0.1");
  relay.live("@streamer");
  const a = await join(relay);
  await a.until(1);
  relay.publish("saweria", { uniqueId: "x", amount: 5000 });
  relay.publish("constructor", { uniqueId: "x" });
  relay.publish("chat", null);
  relay.publish("repost", { uniqueId: "ani" });
  relay.publish("superFanJoin", { user: { uniqueId: "ani" } });
  relay.publish("superFan", { user: { uniqueId: "ani" } });
  relay.publish("streamEnd");
  await a.until(4);
  assert.deepEqual(a.messages.map((m) => m.event), ["tiktokConnected", "share", "subscribe", "streamEnd"]);
  assert.equal(a.messages[0].data.roomInfo.uniqueId, "streamer");
});

test("Halaman web (punya Origin) ditolak", async (t) => {
  const relay = await started(new LiveEventRelay(0));
  t.after(() => relay.stop());
  await assert.rejects(join(relay, { origin: "https://contoh.com" }), /401/);
});

test("Port sedang dipakai tidak menjatuhkan aplikasi", async (t) => {
  const first = await started(new LiveEventRelay(0));
  t.after(() => first.stop());
  const second = new LiveEventRelay(first.port).start();
  await new Promise((resolve) => second.server.once("error", resolve));
  second.publish("chat", { uniqueId: "a", comment: "x" });
  await second.stop();
});

test("Live Signer: follow, share, dan member sampai ke klien tanpa masuk pipeline SA-CHAOS", async (t) => {
  liveEventRelay.port = 0;
  await started(liveEventRelay);
  t.after(() => liveEventRelay.stop());
  const calls = [];
  const manager = new TikTokProviderManager({
    initialProvider: TIKTOK_PROVIDERS.CUSTOM_BETA,
    autoRefreshSigningServers: false,
    handler: { onMessage: (d) => calls.push(["chat", d.comment]), onGift: (d) => calls.push(["gift", d.giftName]) },
  });
  t.after(() => { manager.customConnector.dispose(); manager.liveMonitor.dispose(); });
  assert.ok(manager.customConnector instanceof CustomTikTokConnector);
  const conn = new EventEmitter();
  manager.customConnector._wireConnectionEvents(conn, manager.customConnector._generationId);
  const a = await join(liveEventRelay);
  const user = { uniqueId: "ani" };
  conn.emit("chat", { user, comment: "gabung" });
  conn.emit("gift", { user, gift: { name: "Rose", diamondCount: 1, type: 1 }, repeatCount: 1 });
  for (const e of ["follow", "share", "member"]) conn.emit(e, { user });
  await a.until(5);
  assert.deepEqual(a.messages.map((m) => m.event), ["chat", "gift", "follow", "share", "member"]);
  assert.deepEqual(calls, [["chat", "gabung"], ["gift", "Rose"]]);

  // Pindah ke IndoFinity (generasi lama): event terlambat tidak diteruskan.
  manager.activeProvider = TIKTOK_PROVIDERS.INDOFINITY;
  conn.emit("follow", { user });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(a.messages.length, 5);
});
