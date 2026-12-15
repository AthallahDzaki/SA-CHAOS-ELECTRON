import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { LocalConfigHandler } from "../main/server/local-config.js";

function createTempLocalConfig(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-chaos-cloud-sync-"));
  const handler = new LocalConfigHandler({
    port: 0,
    rootPath: dir,
    enableGithubSync: false,
  });
  t.after(() => {
    try {
      handler.stop?.();
    } catch {}
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  });
  return { dir, handler };
}

test("Electron Cloud Sync: buildCloudSnapshot strips GTA_PATH & secrets, keeps configured gifts, and forwards AudioVolume to game WS on cloud apply", async (t) => {
  const { handler } = createTempLocalConfig(t);
  const prevWs = global.wsServerInstance;
  const wsPayloads = [];
  global.wsServerInstance = {
    clients: new Set([
      {
        readyState: 1,
        send: (raw) => wsPayloads.push(JSON.parse(raw)),
      },
    ]),
  };

  try {
    // Seed local config with secret/local path + 2 configured gifts + 1 unconfigured catalog gift
    const cfg = handler.getConfig();
    cfg.General.GTA_PATH = "D:\\Games\\GTA_Local_Secret";
    cfg.General.AudioVolume = 85;
    cfg.General.Cooldown = 2000;
    cfg.Tiktok.IndofinityApiToken = "secret-token-should-not-sync";
    cfg.Tiktok.TiktokFollowEnable = true;
    handler.writeJSON(handler.configPath, cfg);

    handler.saveGifts([
      { id: 5655, name: "Rose", diamond_count: 1, run_effect: "Health", custom_label: "DARAH", duration: 0, repeat_count: 1, run_count: 1 },
      { id: 5333, name: "Coffee", diamond_count: 1, run_effect: "Weapon 2", custom_label: "", duration: 0, repeat_count: 1, run_count: 1 },
      { id: 9999, name: "UnconfiguredGift", diamond_count: 5, run_effect: "", custom_label: "", duration: 0, repeat_count: 1, run_count: 1 },
    ]);

    handler.writeJSON(handler.saweriaPath, [{ price: 10000, run_effect: "Meteor", effect_id: "meteor" }]);

    const snap = handler.buildCloudSnapshot();
    assert.equal(snap.general.GTA_PATH, undefined, "GTA_PATH must never be synced to cloud");
    assert.equal(snap.general.AudioVolume, 85);
    assert.equal(snap.tiktok.IndofinityApiToken, undefined, "Local Indofinity secret token must not sync");
    assert.equal(snap.tiktok.TiktokFollowEnable, true);
    assert.equal(snap.gifts.length, 2, "Only configured gifts should be included in snapshot");
    assert.equal(snap.saweria.length, 1);

    // 1) Initial reconcile when cloud lacks gifts must mark 'gifts' in missingLocalSections & preserve local gifts
    const initRes = handler.applyCloudBundleToLocal(
      handler.getProductCode(),
      { general: { Cooldown: 3000 }, gifts: [] },
      { reconcileLocal: true, source: "cloud-pull" }
    );
    assert.ok(initRes.missingLocalSections.includes("gifts"));
    assert.equal(handler.getConfig().General.Cooldown, 3000);
    assert.equal(handler.getConfig().General.GTA_PATH, "D:\\Games\\GTA_Local_Secret");
    const preserved = handler.readJSON(handler.giftsPath, []);
    assert.equal(preserved.find((g) => g.id === 5655).run_effect, "Health");

    // 2) Live SSE update from Web changes AudioVolume -> forwards set_volume via WebSocket to game!
    handler.applyCloudBundleToLocal(
      handler.getProductCode(),
      {
        general: { AudioVolume: 37 },
        gifts: [{ id: 5655, name: "Rose", diamond_count: 1, run_effect: "Spawn Jet", custom_label: "JET", duration: 5000, repeat_count: 2 }],
        saweria: { rules: [{ price: 25000, effect_id: "boom", run_effect: "boom" }] },
      },
      { reconcileLocal: false, source: "cloud-sse" }
    );

    assert.equal(handler.getConfig().General.AudioVolume, 37);
    const setVolMsg = wsPayloads.find((p) => p.type === "set_volume");
    assert.ok(setVolMsg, "Expected set_volume message forwarded to connected game WebSocket");
    assert.equal(setVolMsg.data.audioVolume, 37);

    // Coffee was omitted from live Web gifts update -> trigger cleared while gift catalog item kept
    const afterLive = handler.readJSON(handler.giftsPath, []);
    assert.equal(afterLive.find((g) => g.id === 5655).run_effect, "Spawn Jet");
    assert.equal(afterLive.find((g) => g.id === 5333).run_effect, "");
    const saweriaAfter = handler.readJSON(handler.saweriaPath, []);
    assert.equal(saweriaAfter[0].price, 25000);
  } finally {
    global.wsServerInstance = prevWs;
  }
});
