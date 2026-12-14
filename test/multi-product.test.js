import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { LocalConfigHandler } from '../main/server/local-config.js';

test('Multi-Product Configuration & Gift Preservation Tests', async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-chaos-multiproduct-test-'));

  t.after(() => {
    try {
      handler.stop();
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });

  const handler = new LocalConfigHandler({
    port: 9099,
    productCode: 'SA-CHAOS-DE',
    enableGithubSync: false,
  });
  // Point rootPath to temp test directory
  handler.rootPath = tempDir;
  handler.configPath = path.resolve(tempDir, 'config.json');
  handler.configExamplePath = path.resolve(tempDir, 'config.json.ex');
  handler.effectsPath = path.resolve(tempDir, 'effects.json');
  handler.effectsCachePath = path.resolve(tempDir, 'effects.cache.json');
  handler.giftsPath = path.resolve(tempDir, 'gifts.json');
  handler.giftImgPath = path.resolve(tempDir, 'gift-img.json');
  handler.goalPath = path.resolve(tempDir, 'gce.json');
  handler.spinwheelPath = path.resolve(tempDir, 'spinwheel-effects.json');
  handler.saweriaPath = path.resolve(tempDir, 'saweria.json');
  handler.voteConfigPath = path.resolve(tempDir, 'vote-config.json');
  handler.productsCachePath = path.resolve(tempDir, 'products.cache.json');

  // Hydrate catalog from API payload (Single Source of Truth)
  handler.syncProductCatalog([
    {
      product_key: 'SA-CHAOS-DE',
      title: 'GTA San Andreas: Definitive Edition',
      short_name: 'SA-DE',
      category: 'gta-trilogy',
      exe_name: 'SanAndreas.exe',
      badge_color: '#3B82F6',
      icon: 'fas fa-car',
      effect_list_url: 'https://raw.githubusercontent.com/AthallahDzaki/SA-CHAOS-EFFECT-LIST/refs/heads/definitive-edition/effects.json',
      metadata: { aliases: ['DE', 'SA', 'SA-DE', 'SA-CHAOS-DE'] },
    },
    {
      product_key: 'SA-CHAOS-VICECITY',
      title: 'GTA Vice City: Definitive Edition',
      short_name: 'VC-DE',
      category: 'gta-trilogy',
      exe_name: 'ViceCity.exe',
      badge_color: '#EC4899',
      icon: 'fas fa-cocktail',
      effect_list_url: 'https://raw.githubusercontent.com/AthallahDzaki/SA-CHAOS-EFFECT-LIST/refs/heads/vicecity/effects.json',
      metadata: { aliases: ['VC', 'VC-DE', 'VICE', 'VICECITY', 'SA-CHAOS-VICECITY'] },
    },
  ]);

  // Initialize config
  handler.writeJSON(handler.configPath, {
    General: {
      Product: 'SA-CHAOS-DE',
      GTA_PATH: 'C:\\Games\\GTA San Andreas DE',
    },
  });

  await t.test('1. Helper methods resolve correct per-product paths', () => {
    assert.equal(
      handler.getProductGiftsPath('SA-CHAOS-DE'),
      path.resolve(tempDir, 'gifts_SA-CHAOS-DE.json')
    );
    assert.equal(
      handler.getProductGiftsPath('SA-CHAOS-VICECITY'),
      path.resolve(tempDir, 'gifts_SA-CHAOS-VICECITY.json')
    );
    assert.equal(
      handler.getProductGiftsPath('VC-DE'),
      path.resolve(tempDir, 'gifts_SA-CHAOS-VICECITY.json')
    );
    assert.equal(
      handler.getProductGiftsPath('SA-DE'),
      path.resolve(tempDir, 'gifts_SA-CHAOS-DE.json')
    );
  });

  await t.test('2. Configure gifts for SA-DE and verify persistence', () => {
    const saGifts = [
      {
        id: 5655,
        name: 'Rose',
        diamond_count: 1,
        run_effect: 'Explode Player',
        run_combo: [],
        custom_label: 'Mawar Maut',
      },
      {
        id: 5656,
        name: 'Heart',
        diamond_count: 10,
        run_effect: 'Spawn Jetpack',
        run_combo: [],
        custom_label: 'Terbang Bebas',
      },
    ];

    handler.saveGifts(saGifts, 'SA-CHAOS-DE');

    // Both gifts.json (active) and gifts_SA-CHAOS-DE.json must contain saGifts
    const readActive = handler.readJSON(handler.giftsPath, []);
    const readProduct = handler.readJSON(handler.getProductGiftsPath('SA-CHAOS-DE'), []);

    assert.equal(readActive.length, 2);
    assert.equal(readActive[0].run_effect, 'Explode Player');
    assert.equal(readProduct.length, 2);
    assert.equal(readProduct[0].run_effect, 'Explode Player');
  });

  await t.test('3. Switch from SA-DE to VC-DE without losing SA gifts', async () => {
    const switchRes = await handler.switchProduct('SA-CHAOS-VICECITY');
    assert.equal(switchRes.status, 'success');
    assert.equal(handler.getProductCode(), 'SA-CHAOS-VICECITY');

    // SA gifts must still exist in gifts_SA-CHAOS-DE.json
    const saGifts = handler.readJSON(handler.getProductGiftsPath('SA-CHAOS-DE'), []);
    assert.equal(saGifts.length, 2);
    assert.equal(saGifts[0].run_effect, 'Explode Player');
    assert.equal(saGifts[1].run_effect, 'Spawn Jetpack');

    // Active gifts in gifts.json must now belong to VC-DE with blank effects template
    const vcGifts = handler.readJSON(handler.giftsPath, []);
    assert.equal(vcGifts.length, 2);
    assert.equal(vcGifts[0].run_effect, '');
    assert.equal(vcGifts[1].run_effect, '');
  });

  await t.test('4. Configure gifts for VC-DE and verify persistence', () => {
    const vcGifts = [
      {
        id: 5655,
        name: 'Rose',
        diamond_count: 1,
        run_effect: 'Vice City Blow Up Cars',
        run_combo: [],
        custom_label: 'Ledakkan Mobil VC',
      },
      {
        id: 5656,
        name: 'Heart',
        diamond_count: 10,
        run_effect: 'Tommy In Hot Dog Suit',
        run_combo: [],
        custom_label: 'Kostum Hotdog VC',
      },
    ];

    handler.saveGifts(vcGifts, 'SA-CHAOS-VICECITY');

    const readActive = handler.readJSON(handler.giftsPath, []);
    const readVc = handler.readJSON(handler.getProductGiftsPath('SA-CHAOS-VICECITY'), []);

    assert.equal(readActive[0].run_effect, 'Vice City Blow Up Cars');
    assert.equal(readVc[0].run_effect, 'Vice City Blow Up Cars');

    // SA gifts must STILL be untouched!
    const readSa = handler.readJSON(handler.getProductGiftsPath('SA-CHAOS-DE'), []);
    assert.equal(readSa[0].run_effect, 'Explode Player');
  });

  await t.test('5. Switch back from VC-DE to SA-DE: SA gifts restored & VC gifts preserved', async () => {
    const switchRes = await handler.switchProduct('SA-CHAOS-DE');
    assert.equal(switchRes.status, 'success');
    assert.equal(handler.getProductCode(), 'SA-CHAOS-DE');

    // Active gifts.json must now have restored SA-DE gifts
    const activeGifts = handler.readJSON(handler.giftsPath, []);
    assert.equal(activeGifts.length, 2);
    assert.equal(activeGifts[0].run_effect, 'Explode Player');
    assert.equal(activeGifts[1].run_effect, 'Spawn Jetpack');

    // VC gifts in gifts_SA-CHAOS-VICECITY.json must STILL be intact!
    const vcGifts = handler.readJSON(handler.getProductGiftsPath('SA-CHAOS-VICECITY'), []);
    assert.equal(vcGifts.length, 2);
    assert.equal(vcGifts[0].run_effect, 'Vice City Blow Up Cars');
    assert.equal(vcGifts[1].run_effect, 'Tommy In Hot Dog Suit');
  });

  await t.test('6. Switch again to VC-DE: VC gifts restored accurately', async () => {
    await handler.switchProduct('SA-CHAOS-VICECITY');
    assert.equal(handler.getProductCode(), 'SA-CHAOS-VICECITY');

    const activeGifts = handler.readJSON(handler.giftsPath, []);
    assert.equal(activeGifts[0].run_effect, 'Vice City Blow Up Cars');
    assert.equal(activeGifts[1].run_effect, 'Tommy In Hot Dog Suit');
  });

  await t.test('7. API Token validation locks product to VICE (edition/version from API)', async () => {
    // Switch to SA-DE first
    await handler.switchProduct('SA-CHAOS-DE', { force: true });
    assert.equal(handler.getProductCode(), 'SA-CHAOS-DE');

    const apiTokenResponse = {
      status: 'success',
      valid: true,
      message: 'Token valid dan aktif.',
      version: 'VICE',
      edition: 'VICE',
      token: 'TPOH-T5RO-ODDU-TLG9-GJF2-M0AN-1X6R-L7IW-67AT-MURX-530W-Q4OA-YCGY-IYOG-BTIT-5JXP-TGJT-01XP-T0QE-WEIM-RLAW-KMFX-TGI0-LMHV-I699-GNEB-89VC-8KVL-3V4T-IDME-N1EQ-GQ88',
      owner: 'a71.pratama',
      hwid: 'e79009a9bf20a559d1033a8a9b8cad31e4a69e4d6a6278d9ba2aac5bb45253f45313e355bae458fa0ba3f80f76bbe002721a9d39f4e7750c534a88b447d72c01|3878018897',
      expired_at: '2099-07-01 12:44:07',
      expired_timestamp: 4086593047,
    };

    const licenseInfo = handler.applyApiLicense(apiTokenResponse);
    assert.equal(licenseInfo.licensedProduct, 'SA-CHAOS-VICECITY');
    assert.equal(licenseInfo.edition, 'VICE');
    assert.equal(licenseInfo.version, 'VICE');
    assert.equal(handler.isLicenseLocked(), true);

    // Auto-switch to authorized product
    await handler.switchProduct(licenseInfo.licensedProduct, { force: true });
    assert.equal(handler.getProductCode(), 'SA-CHAOS-VICECITY');

    // VC gifts are loaded, SA gifts remain safe
    const activeGifts = handler.readJSON(handler.giftsPath, []);
    assert.equal(activeGifts[0].run_effect, 'Vice City Blow Up Cars');

    const saGifts = handler.readJSON(handler.getProductGiftsPath('SA-CHAOS-DE'), []);
    assert.equal(saGifts[0].run_effect, 'Explode Player');
  });

  await t.test('8. Arbitrary manual switch is rejected when locked by token license', async () => {
    // When locked to VICE, manual switch to SA-CHAOS-DE without force must throw
    await assert.rejects(
      async () => {
        await handler.switchProduct('SA-CHAOS-DE');
      },
      (err) => {
        assert.match(err.message, /dikunci sesuai lisensi token aktif/i);
        return true;
      }
    );

    // Active product must still be SA-CHAOS-VICECITY
    assert.equal(handler.getProductCode(), 'SA-CHAOS-VICECITY');
  });

  await t.test('9. New Token validation with SA edition safely auto-switches and restores SA gifts', async () => {
    const saTokenResponse = {
      status: 'success',
      valid: true,
      message: 'Token valid dan aktif.',
      version: 'SA',
      edition: 'SA',
      owner: 'a71.pratama',
    };

    const licenseInfo = handler.applyApiLicense(saTokenResponse);
    assert.equal(licenseInfo.licensedProduct, 'SA-CHAOS-DE');
    assert.equal(licenseInfo.edition, 'SA');

    await handler.switchProduct(licenseInfo.licensedProduct, { force: true });
    assert.equal(handler.getProductCode(), 'SA-CHAOS-DE');

    // SA gifts restored perfectly!
    const activeGifts = handler.readJSON(handler.giftsPath, []);
    assert.equal(activeGifts[0].run_effect, 'Explode Player');
    assert.equal(activeGifts[1].run_effect, 'Spawn Jetpack');

    // VC gifts still safe in storage!
    const vcGifts = handler.readJSON(handler.getProductGiftsPath('SA-CHAOS-VICECITY'), []);
    assert.equal(vcGifts[0].run_effect, 'Vice City Blow Up Cars');
    assert.equal(vcGifts[1].run_effect, 'Tommy In Hot Dog Suit');
  });

  await t.test('10. Multi/ALL license allows switching freely between games', async () => {
    handler.applyApiLicense({ version: 'ALL', edition: 'MULTI' });
    assert.equal(handler.isMultiProductLicense(), true);
    assert.equal(handler.isLicenseLocked(), false);

    // Can switch to VC-DE without force
    await handler.switchProduct('SA-CHAOS-VICECITY');
    assert.equal(handler.getProductCode(), 'SA-CHAOS-VICECITY');

    // Can switch to SA-DE without force
    await handler.switchProduct('SA-CHAOS-DE');
    assert.equal(handler.getProductCode(), 'SA-CHAOS-DE');
  });

  await t.test('11. Dynamic product added via API metadata works with zero code changes', async () => {
    const dynMeta = {
      product_key: 'SA-CHAOS-BULLY',
      title: 'Bully Scholarship Chaos',
      short_name: 'Bully',
      category: 'rockstar',
      exe_name: 'Bully.exe',
      badge_color: '#F59E0B',
      icon: 'fas fa-school',
      effect_list_url: 'https://raw.githubusercontent.com/AthallahDzaki/SA-CHAOS-EFFECT-LIST/refs/heads/bully/effects.json',
      metadata: { aliases: ['BULLY'] },
    };
    const res = await handler.switchProduct('SA-CHAOS-BULLY', { metadata: dynMeta });
    assert.equal(res.status, 'success');
    assert.equal(handler.getProductCode(), 'SA-CHAOS-BULLY');
  });
});
