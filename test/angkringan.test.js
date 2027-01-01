import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";

// Data aplikasi diarahkan ke folder sementara sebelum modulnya dimuat, supaya data pengguna tidak tersentuh.
const appData = mkdtempSync(path.join(os.tmpdir(), "sa-chaos-angkringan-"));
process.env.APPDATA = appData;
for (const file of ["gifts.json", "gift-img.json", "config.json", "effects.json"]) {
  cpSync(path.join("data", file), path.join(appData, "SA-CHAOS", "data", file));
}
const { LocalConfigHandler } = await import("../main/server/local-config.js");
const { TikTok } = await import("../main/server/tiktok.js");
const { GeneralConfig } = await import("../main/server/shared.js");
const { buildAngkringanEffectList, toAngkringanEvent } = await import("../main/games/angkringan.js");

const KEY = "SA-CHAOS-ANGKRINGAN";
const PORT = 9187;
GeneralConfig.Tiktok.TiktokForceEffect = true;
GeneralConfig.Tiktok.TikfinityHTTPServer = false;
GeneralConfig.Tiktok.InteractionMode = "effect";

let tiktok = null;
const local = new LocalConfigHandler({
  port: PORT,
  productCode: "SA-CHAOS-DE",
  enableGithubSync: false,
  onEffectsChanged: ({ effects }) => tiktok.updateEffectDataBase(JSON.stringify(effects)),
  onExecuteEffect: (effect, sender) => tiktok.sendEffectToClients({ ...effect, ...sender }),
});
tiktok = new TikTok({ clients: new Set() }, JSON.stringify({ Function: [] }));
tiktok.sendDiamondTrackingData = () => {};
await new Promise((done) => (local.server.listening ? done() : local.server.once("listening", done)));

const url = (route) => `http://127.0.0.1:${PORT}/config${route}`;
const get = async (route) => (await fetch(url(route))).json();
const post = async (route, body) => {
  const res = await fetch(url(route), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.json();
};
const received = [];
const stream = new AbortController();
function listen() {
  void (async () => {
    let text = "";
    const decoder = new TextDecoder();
    const res = await fetch(url("/overlay/stream?channels=angkringan"), { signal: stream.signal });
    for await (const chunk of res.body) {
      text += decoder.decode(chunk, { stream: true });
      const parts = text.split("\n\n");
      text = parts.pop();
      for (const part of parts) {
        const found = /^event: angkringan:(\w+)\ndata: (.*)$/s.exec(part);
        if (found) received.push({ type: found[1], ...JSON.parse(found[2]) });
      }
    }
  })().catch(() => {});
}
async function wait(match) {
  for (let i = 0; i < 100; i++) {
    const index = received.findIndex(match);
    if (index >= 0) return received.splice(0, index + 1).at(-1);
    await new Promise((done) => setTimeout(done, 30));
  }
  assert.fail(`event tidak datang. Yang ada: ${JSON.stringify(received).slice(0, 500)}`);
}

after(() => {
  stream.abort();
  clearInterval(tiktok.indofinityPollTimer);
  local.featureHub.destroy();
  local.stop();
  rmSync(appData, { recursive: true, force: true });
  setTimeout(() => process.exit(), 200).unref();
});

test("angkringan tidak di-hardcode saat tidak ada di katalog server/admin", async () => {
  await post("/products/sync", { products: [{ product_key: "SA-CHAOS-DE", title: "SA DE" }] });
  const { products } = await get("/products");
  assert.deepEqual(products.map((p) => p.product_key), ["SA-CHAOS-DE"]);
});

test("angkringan muncul hanya jika didaftarkan lewat Admin Page / katalog server", async () => {
  await post("/products/sync", {
    products: [
      { product_key: "SA-CHAOS-DE", title: "SA DE" },
      { product_key: KEY, title: "Angkringan Tengah Malam", short_name: "Angkringan", exe_name: "angkringan.exe" },
    ],
  });
  const { products } = await get("/products");
  assert.deepEqual(products.map((p) => p.product_key), ["SA-CHAOS-DE", KEY]);
  assert.equal(products[1].title, "Angkringan Tengah Malam");
});

test("game lain tidak mengirim apa pun ke angkringan", async () => {
  listen();
  const first = await wait((e) => e.type === "snapshot");
  assert.deepEqual([first.active, first.board], [false, []]);
  tiktok.sendEffectToClients({ id: "angkringan_money", name: "x" });
  await new Promise((done) => setTimeout(done, 100));
  assert.deepEqual(received, []);
});

test("memilih angkringan memuat efeknya dan gift awal", async () => {
  const res = await post("/switch-product", { product: KEY });
  assert.equal(res.product, KEY, JSON.stringify(res));
  const { Function: list } = await get("/effects");
  for (const effect of buildAngkringanEffectList()) assert.ok(list.some((e) => e.id === effect.id));
  const state = await wait((e) => e.type === "snapshot" && e.active && e.board.length === 13);
  assert.equal(state.board.filter((b) => b.side === "help").length, 4);
  assert.deepEqual(state.board.filter((b) => b.side === "event").map((b) => b.effect), ["kliwon"]);
  assert.ok(state.board.every((b) => b.image.startsWith("https://")));
});

test("gift TikTok menjalankan efek yang diatur di Gift Config", async () => {
  const saved = await post("/handle-gift-config", {
    gift: "5655",
    "run-effect": "angkringan_flip",
    duration: "15000",
    repeat_count: "1",
  });
  assert.equal(saved.status, "success", JSON.stringify(saved));
  const state = await wait((e) => e.type === "snapshot" && e.board.some((b) => b.name === "Rose" && b.effect === "flip"));
  assert.equal(state.board.find((b) => b.name === "Rose").seconds, 15);
  tiktok.onGift({
    giftId: 5655, giftName: "Rose", diamondCount: 1, repeatCount: 2, repeatEnd: true, giftType: 2,
    uniqueId: "sari", nickname: "Sari",
  });
  const event = await wait((e) => e.type === "effect");
  assert.deepEqual(
    [event.effect, event.side, event.seconds, event.name, event.gift],
    ["flip", "harm", 15, "Sari", "Rose"]
  );
  assert.ok(event.image.startsWith("https://"));
  await wait((e) => e.type === "effect" && e.effect === "flip");
});

test("goal Follow menjalankan efek dan tampil di papan", async () => {
  const { goals } = await get("/goals-live/state");
  const follow = goals.find((g) => g.metric === "follow");
  await fetch(url(`/goals-live/items/${follow.id}`), {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ target: 1, actionType: "effect", actionValue: "angkringan_patience" }),
  });
  const state = await wait((e) => e.type === "snapshot" && e.board.some((b) => b.trigger === "follow"));
  assert.deepEqual([state.board[0].amount, state.board[0].goal], [1, follow.id]);
  local.featureHub.onTikTokFollow({ uniqueId: "wati", nickname: "Wati" });
  const event = await wait((e) => e.type === "effect");
  assert.deepEqual([event.effect, event.name], ["patience", "Wati"]);
});

test("efek asing ditolak dan durasi dibatasi", () => {
  assert.equal(toAngkringanEvent({ id: "tornado", description: "Tornado" }), null);
  assert.equal(toAngkringanEvent({ id: "effect_angkringan_fog", duration: 9e9 }).seconds, 600);
  assert.equal(toAngkringanEvent({ id: "angkringan_fog", duration: 12 }).seconds, 12);
  assert.equal(toAngkringanEvent({ id: "angkringan_money", duration: 5000 }).seconds, null);
});

test("Immune terlihat di game dan menahan efek berikutnya", async () => {
  tiktok.sendEffectToClients({ id: "immune", name: "Immune", duration: 5000, nickname: "Budi" });
  const event = await wait((e) => e.type === "effect");
  assert.deepEqual([event.effect, event.seconds, event.name], ["immune", 5, "Budi"]);
  tiktok.sendEffectToClients({ id: "angkringan_fog", name: "x" });
  await new Promise((done) => setTimeout(done, 100));
  assert.deepEqual(received, []);
  global.immuneUntil = 0;
});
