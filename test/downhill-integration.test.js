import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';

const tempAppData = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-chaos-downhill-test-'));
process.env.APPDATA = tempAppData;

const registry = await import('../main/pes/sidecarRegistry.js');
const legacyRegistryShim = await import('../main/pes/pesRegistry.js');
const rendererRegistry = await import('../../SA-CHAOS-CONFIG/src/lib/sidecarRegistry.js');
const rendererLegacyShim = await import('../../SA-CHAOS-CONFIG/src/lib/pesRegistry.js');
const { pesEngineService, getDownloadEndpointForProduct } = await import('../main/pes/pesEngineService.js');
const { pesLicenseService, buildSigBaseV2, resolveLicenseEndpointForProduct } = await import('../main/pes/pesLicenseService.js');
const { convertLegacyPesData, detectPesTargetFromSource } = await import('../main/pes/pesMigrator.js');
const { resolveSidecarDurationSeconds, TikTok } = await import('../main/server/tiktok.js');
const { GeneralConfig, APP_DATA_ROOT, writeJson } = await import('../main/server/shared.js');
const uploader = await import('../upload-pes-sidecars.js');

const DOWNHILL_CATALOG_ENTRY = {
  product_key: 'SA-CHAOS-DOWNHILL',
  title: 'SA CHAOS Downhill Revived',
  short_name: 'Downhill',
  category: 'downhill',
  exe_name: 'dhd.exe',
  badge_color: '#F97316',
  icon: 'fas fa-bicycle',
  metadata: {
    isPes: true,
    pesProductId: 'downhill',
    gameKind: 'downhill',
    arch: 'x64',
    sidecarExe: 'SA_CHAOS_DOWNHILL.exe',
    sidecarPy: '',
    sidecarDir: 'downhill-sidecars',
    statusGame: 'Downhill Revived',
  },
};

const PES_CATALOG_ENTRIES = [
  {
    product_key: 'SA-CHAOS-PES6',
    title: 'SA CHAOS PES 6',
    short_name: 'PES 6',
    category: 'pes',
    exe_name: 'pes6.exe',
    metadata: { isPes: true, pesProductId: 'pes6', arch: 'x86', sidecarExe: 'SA_CHAOS_PES6.exe', capabilities: { controlChaos: false } },
  },
  {
    product_key: 'SA-CHAOS-PES13',
    title: 'SA CHAOS PES 13',
    short_name: 'PES 13',
    category: 'pes',
    exe_name: 'pes2013.exe',
    metadata: { isPes: true, pesProductId: 'pes13', arch: 'x86', sidecarExe: 'SA_CHAOS_PES13.exe', capabilities: { controlChaos: true } },
  },
  {
    product_key: 'SA-CHAOS-PES21',
    title: 'SA CHAOS PES 21',
    short_name: 'PES 21',
    category: 'pes',
    exe_name: 'PES2021.exe',
    metadata: { isPes: true, pesProductId: 'pes21', arch: 'x64', sidecarExe: 'SA_CHAOS_PES21.exe', capabilities: { controlChaos: false } },
  },
];

test.after(() => {
  try {
    fs.rmSync(tempAppData, { recursive: true, force: true });
  } catch {}
});

test('ID normalization recognizes downhill and sa-chaos-downhill even before catalog hydration', () => {
  registry.hydratePesProductsFromCatalog([]);
  rendererRegistry.hydratePesProductsFromCatalog([]);

  for (const mod of [registry, rendererRegistry]) {
    assert.equal(mod.normalizePesProductId('downhill'), 'downhill');
    assert.equal(mod.normalizePesProductId('DOWNHILL'), 'downhill');
    assert.equal(mod.normalizePesProductId('sa-chaos-downhill'), 'downhill');
    assert.equal(mod.normalizePesProductId('SA-CHAOS-DOWNHILL'), 'downhill');
    assert.equal(mod.normalizePesProductId('sa_chaos_downhill'), 'downhill');
    assert.equal(mod.normalizePesProductId('downhill-revived'), 'downhill');
    assert.equal(mod.normalizePesProductId('pes6'), 'pes6');
    assert.equal(mod.normalizePesProductId('SA-CHAOS-PES13'), 'pes13');
    assert.equal(mod.normalizePesProductId('SA-CHAOS-PES21'), 'pes21');
    assert.equal(mod.normalizePesProductId('SA-CHAOS-DE'), '');
    assert.equal(mod.normalizeSidecarProductId('SA-CHAOS-DOWNHILL'), 'downhill');
  }

  // Verify pesRegistry.js shim re-exports the exact same live objects & functions
  assert.equal(legacyRegistryShim.PES_PRODUCTS, registry.SIDECAR_PRODUCTS);
  assert.equal(legacyRegistryShim.normalizePesProductId, registry.normalizeSidecarProductId);
  assert.equal(rendererLegacyShim.PES_PRODUCTS, rendererRegistry.SIDECAR_PRODUCTS);
  assert.equal(rendererLegacyShim.normalizePesProductId, rendererRegistry.normalizeSidecarProductId);
});

test('Per-product effect lists isolate Downhill and PES effects (33 Downhill effects + common actions)', () => {
  const fullCatalog = [...PES_CATALOG_ENTRIES, DOWNHILL_CATALOG_ENTRY];
  registry.hydratePesProductsFromCatalog(fullCatalog);
  rendererRegistry.hydratePesProductsFromCatalog(fullCatalog);

  for (const mod of [registry, rendererRegistry]) {
    const downhillEffects = mod.getEffectsForPesProduct('downhill', { includeSystem: false });
    const downhillIds = new Set(downhillEffects.map((e) => e.action));
    // 33 Downhill game effects + random + reset_all = 35 non-system effects
    assert.equal(downhillEffects.length, 35);
    assert.ok(downhillIds.has('beku'));
    assert.ok(downhillIds.has('nitro'));
    assert.ok(downhillIds.has('kebal'));
    assert.ok(downhillIds.has('rivalbeku'));
    assert.ok(downhillIds.has('random'));
    assert.ok(downhillIds.has('reset_all'));
    assert.ok(!downhillIds.has('foul'));
    assert.ok(!downhillIds.has('goal'));
    assert.ok(!downhillIds.has('shuffle_keys'));

    const pes6Effects = mod.getEffectsForPesProduct('pes6', { includeSystem: false });
    const pes6Ids = new Set(pes6Effects.map((e) => e.action));
    assert.ok(pes6Ids.has('foul'));
    assert.ok(pes6Ids.has('goal'));
    assert.ok(!pes6Ids.has('shuffle_keys'));
    assert.ok(!pes6Ids.has('beku'));
    assert.ok(!pes6Ids.has('nitro'));

    const pes13Effects = mod.getEffectsForPesProduct('pes13', { includeSystem: false });
    const pes13Ids = new Set(pes13Effects.map((e) => e.action));
    assert.ok(pes13Ids.has('shuffle_keys'));
    assert.ok(!pes13Ids.has('beku'));

    // Cross-product action rejection
    assert.equal(mod.isActionAllowedForProduct('downhill', 'beku'), true);
    assert.equal(mod.isActionAllowedForProduct('downhill', 'reload_mod'), true);
    assert.equal(mod.isActionAllowedForProduct('downhill', 'effects'), true);
    assert.equal(mod.isActionAllowedForProduct('downhill', 'status'), true);
    assert.equal(mod.isActionAllowedForProduct('downhill', 'foul'), false);
    assert.equal(mod.isActionAllowedForProduct('downhill', 'yellow_card'), false);
    assert.equal(mod.isActionAllowedForProduct('downhill', 'shuffle_keys'), false);

    assert.equal(mod.isActionAllowedForProduct('pes6', 'foul'), true);
    assert.equal(mod.isActionAllowedForProduct('pes6', 'beku'), false);
    assert.equal(mod.isActionAllowedForProduct('pes6', 'nitro'), false);
    assert.equal(mod.isActionAllowedForProduct('pes6', 'reload_mod'), false);
    assert.equal(mod.isActionAllowedForProduct('pes13', 'beku'), false);
    assert.equal(mod.isActionAllowedForProduct('pes21', 'rivalterbang'), false);

    // Categories and snapshot
    const dhCats = mod.getCategoriesForPesProduct('downhill').map((c) => c.id);
    assert.deepEqual(dhCats, ['bantu', 'ganggu', 'rival', 'utility']);
    const snap = mod.getRegistrySnapshot();
    assert.ok(Array.isArray(snap.effectsByProduct.downhill));
    assert.ok(Array.isArray(snap.categoriesByProduct.downhill));
    assert.equal(snap.effects.some((e) => e.action === 'beku'), false, 'PES_EFFECTS must stay PES-only');

    // SA-CHAOS effect list builder
    const dhList = mod.buildSaChaosEffectListForPes('SA-CHAOS-DOWNHILL');
    const bekuEntry = dhList.find((e) => e.id === 'beku');
    assert.ok(bekuEntry);
    assert.equal(bekuEntry.defaultDuration, 5);
    assert.equal(bekuEntry.supportsDuration, true);
    const kiriEntry = dhList.find((e) => e.id === 'kiri');
    assert.equal(kiriEntry.defaultDuration, 0.22);
  }
});

test('Duration unit conversion handles Downhill sub-second/ms/60s cap while keeping PES behavior intact', () => {
  // Downhill
  assert.equal(resolveSidecarDurationSeconds(0, 'downhill'), 0);
  assert.equal(resolveSidecarDurationSeconds(5, 'downhill'), 5);
  assert.equal(resolveSidecarDurationSeconds(0.7, 'downhill'), 0.7);
  assert.equal(resolveSidecarDurationSeconds(220, 'downhill'), 0.22);
  assert.equal(resolveSidecarDurationSeconds(700, 'downhill'), 0.7);
  assert.equal(resolveSidecarDurationSeconds(2500, 'downhill'), 2.5);
  assert.equal(resolveSidecarDurationSeconds(5000, 'downhill'), 5);
  assert.equal(resolveSidecarDurationSeconds(120000, 'downhill'), 60);
  assert.equal(resolveSidecarDurationSeconds(60, 'downhill'), 60);

  // PES unchanged
  assert.equal(resolveSidecarDurationSeconds(0, 'pes6'), 0);
  assert.equal(resolveSidecarDurationSeconds(15, 'pes6'), 15);
  assert.equal(resolveSidecarDurationSeconds(15000, 'pes6'), 15);
  assert.equal(resolveSidecarDurationSeconds(2500, 'pes13'), 3);
});

test('Full flow: gift -> tiktok.js -> pesEngineService.sendEffect -> Downhill Sidecar WS (including kebal & cross-product block)', async () => {
  registry.hydratePesProductsFromCatalog([...PES_CATALOG_ENTRIES, DOWNHILL_CATALOG_ENTRY]);

  const received = [];
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((resolve) => wss.once('listening', resolve));
  const port = wss.address().port;

  wss.on('connection', (sock) => {
    sock.on('message', (raw) => {
      received.push(JSON.parse(raw.toString('utf8')));
    });
  });

  const clientWs = new WebSocket(`ws://127.0.0.1:${port}`);
  await new Promise((resolve) => clientWs.once('open', resolve));

  // Backup and stub state for isolated test (no license checks relaxed — uses valid cloud entitlement)
  const prevProduct = GeneralConfig.General.Product;
  const prevForceEffect = GeneralConfig.Tiktok.TiktokForceEffect;
  const prevTikfinityHttp = GeneralConfig.Tiktok.TikfinityHTTPServer;
  const prevActiveProduct = pesEngineService.activeProduct;
  const prevWs = pesEngineService.ws;
  const prevWsConnected = pesEngineService.wsConnected;
  const prevAuthToken = pesEngineService._wsAuthToken;
  const prevLiveUser = global.currentLiveUser;

  try {
    GeneralConfig.General.Product = 'SA-CHAOS-DOWNHILL';
    GeneralConfig.Tiktok.TiktokForceEffect = true;
    GeneralConfig.Tiktok.TikfinityHTTPServer = false;
    GeneralConfig.Tiktok.TiktokEnable = false;
    GeneralConfig.Tiktok.TiktokUseIndofinity = false;
    global.currentLiveUser = 'rider_tester';
    global.immuneUntil = 0;

    pesEngineService.activeProduct = 'downhill';
    pesEngineService.ws = clientWs;
    pesEngineService.wsConnected = true;
    pesEngineService._wsAuthToken = 'test-downhill-ws-token-1234567890';

    pesLicenseService.syncCloudEntitlements({
      owner: 'rider_tester',
      products: [
        { product_key: 'SA-CHAOS-DOWNHILL', license_status: 'active', has_access: true },
      ],
    });

    // Write gift rules mapping Rose -> beku (5000ms) and Coffee -> kebal (20000ms)
    writeJson(path.join(APP_DATA_ROOT, 'gifts.json'), [
      { id: 5655, name: 'Rose', run_effect: 'beku', duration: 5000, repeat_count: 1 },
      { id: 5333, name: 'Coffee', run_effect: 'kebal', duration: 20000, repeat_count: 1 },
    ]);

    const fakeGameWsServer = { clients: new Set() };
    const effectDb = JSON.stringify({ Function: registry.buildSaChaosEffectListForPes('downhill') });
    const handler = new TikTok(fakeGameWsServer, effectDb);
    handler.giftQueueDelayMs = 10;

    // 1. Gift Rose -> beku (5000ms -> 5s)
    handler.onGift({
      giftId: 5655,
      giftName: 'Rose',
      repeatCount: 1,
      repeatEnd: true,
      user: { uniqueId: 'viewer1', nickname: 'Budi' },
      common: { msgId: 'msg-dh-1' },
    });

    // 2. Gift Coffee -> kebal (must NOT trigger GTA immune; must reach Downhill sidecar!)
    handler.onGift({
      giftId: 5333,
      giftName: 'Coffee',
      repeatCount: 1,
      repeatEnd: true,
      user: { uniqueId: 'viewer2', nickname: 'Siti' },
      common: { msgId: 'msg-dh-2' },
    });

    // Wait briefly for queue + loopback WS delivery
    await new Promise((resolve) => setTimeout(resolve, 150));

    assert.equal(global.isImmuneActive(), false, 'Downhill kebal gift must NOT activate GTA Immune');
    const bekuCmd = received.find((m) => m.action === 'beku');
    assert.ok(bekuCmd, 'beku command must be sent to Downhill sidecar');
    assert.equal(bekuCmd.duration, 5);
    assert.equal(bekuCmd.sender, 'Budi');
    assert.equal(bekuCmd.gift_name, 'Rose');
    assert.equal(bekuCmd._auth, 'test-downhill-ws-token-1234567890');

    const kebalCmd = received.find((m) => m.action === 'kebal');
    assert.ok(kebalCmd, 'kebal command must be sent to Downhill sidecar');
    assert.equal(kebalCmd.duration, 20);
    assert.equal(kebalCmd.sender, 'Siti');

    // 3. Cross-product PES effect rejected when active product is downhill
    const crossRes = pesEngineService.sendEffect({ productId: 'downhill', action: 'foul' });
    assert.equal(crossRes.ok, false);
    assert.equal(crossRes.code, 'ACTION_NOT_SUPPORTED');
    assert.ok(!crossRes.message.includes('PES'), 'Downhill error message should not mention PES');
  } finally {
    GeneralConfig.General.Product = prevProduct;
    GeneralConfig.Tiktok.TiktokForceEffect = prevForceEffect;
    GeneralConfig.Tiktok.TikfinityHTTPServer = prevTikfinityHttp;
    pesEngineService.activeProduct = prevActiveProduct;
    pesEngineService.ws = prevWs;
    pesEngineService.wsConnected = prevWsConnected;
    pesEngineService._wsAuthToken = prevAuthToken;
    global.currentLiveUser = prevLiveUser;
    pesLicenseService.clearCloudEntitlements();
    clientWs.close();
    wss.close();
  }
});

test('PES license does NOT unlock Downhill in Electron license service, and ALL sidecar endpoints point to API V2', () => {
  registry.hydratePesProductsFromCatalog([...PES_CATALOG_ENTRIES, DOWNHILL_CATALOG_ENTRY]);

  assert.match(getDownloadEndpointForProduct('downhill', 'https://api.sa-chaos.id'), /\/api\/products\/SA-CHAOS-DOWNHILL\/sidecar-download$/);
  assert.match(getDownloadEndpointForProduct('pes6', 'https://api.sa-chaos.id'), /\/api\/products\/SA-CHAOS-PES6\/sidecar-download$/);
  assert.match(getDownloadEndpointForProduct('pes13', 'https://api.sa-chaos.id'), /\/api\/products\/SA-CHAOS-PES13\/sidecar-download$/);
  assert.match(getDownloadEndpointForProduct('pes21', 'https://api.sa-chaos.id'), /\/api\/products\/SA-CHAOS-PES21\/sidecar-download$/);
  assert.match(resolveLicenseEndpointForProduct('downhill', 'https://api.sa-chaos.id'), /\/api\/products\/SA-CHAOS-DOWNHILL\/license$/);
  assert.match(resolveLicenseEndpointForProduct('pes21', 'https://api.sa-chaos.id'), /\/api\/products\/SA-CHAOS-PES21\/license$/);
  assert.match(resolveLicenseEndpointForProduct('', 'https://api.sa-chaos.id'), /\/api\/sidecar\/license$/);

  pesLicenseService.logout();
  pesLicenseService.syncCloudEntitlements({
    owner: 'pes_only_user',
    products: [
      { product_key: 'SA-CHAOS-PES6', license_status: 'active', has_access: true },
      { product_key: 'SA-CHAOS-PES13', license_status: 'active', has_access: true },
      { product_key: 'SA-CHAOS-PES21', license_status: 'active', has_access: true },
    ],
  });

  assert.equal(pesLicenseService.isProductVerified('pes6'), true);
  assert.equal(pesLicenseService.isProductVerified('pes13'), true);
  assert.equal(pesLicenseService.isProductVerified('pes21'), true);
  assert.equal(pesLicenseService.isProductVerified('downhill'), false);

  // Even if a generic PES ticket is cached, getSignedTicket('downhill') must not return it
  pesLicenseService._signedTickets.set('', {
    ok: true,
    owner: 'pes_only_user',
    products: ['pes13', 'pes21', 'pes6'],
    product: '',
    sig_v2: 'fake',
  });
  assert.equal(pesLicenseService.getSignedTicket('downhill'), null);
  assert.ok(pesLicenseService.getSignedTicket('pes6'));

  pesLicenseService.clearCloudEntitlements();
  pesLicenseService.logout();
});

test('pesMigrator rejects downhill target and does not silently fall back to pes6', () => {
  assert.equal(detectPesTargetFromSource({ game_exe_path: 'C:\\Games\\Downhill\\dhd.exe' }, ''), '');
  assert.throws(
    () => convertLegacyPesData({ targetPesId: 'downhill', legacyGifts: [] }),
    /Target PES tidak valid/i
  );
});

test('Uploader targets downhill-sidecars/ and strictly rejects SA_CHAOS_DOWNHILL_UJI.exe or test-build markers', () => {
  const dhTarget = uploader.TARGETS.find((t) => t.productId === 'downhill');
  assert.ok(dhTarget);
  assert.equal(dhTarget.file, 'SA_CHAOS_DOWNHILL.exe');
  assert.equal(dhTarget.dir, 'downhill-sidecars');
  assert.equal(dhTarget.s3Prefix, 'downhill-sidecars');

  assert.throws(
    () => uploader.assertReleaseSidecarBinary('C:\\x\\SA_CHAOS_DOWNHILL_UJI.exe', Buffer.from('MZ')),
    /EXE uji/i
  );
  assert.throws(
    () =>
      uploader.assertReleaseSidecarBinary(
        'C:\\x\\SA_CHAOS_DOWNHILL.exe',
        Buffer.concat([Buffer.from('MZ'), Buffer.from('--tanpa-token', 'utf16le')])
      ),
    /build uji/i
  );

  // Verify the staged release EXE passes the check
  const stagedExe = path.resolve('downhill-sidecars', 'SA_CHAOS_DOWNHILL.exe');
  if (fs.existsSync(stagedExe)) {
    const buf = fs.readFileSync(stagedExe);
    assert.doesNotThrow(() => uploader.assertReleaseSidecarBinary(stagedExe, buf));
  }
});

test('Electron verifies Downhill AND PES 6/13/21 licenses & pre-signed S3 downloads via API V2 (no verify.php/download.php)', async () => {
  registry.hydratePesProductsFromCatalog([...PES_CATALOG_ENTRIES, DOWNHILL_CATALOG_ENTRY]);
  pesLicenseService.logout();

  const { privateKey: rsaPriv, publicKey: rsaPub } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  const calledUrls = [];
  const nowSec = Math.floor(Date.now() / 1000);

  const signTicket = (ticket) => {
    const baseV2 = buildSigBaseV2(ticket);
    return {
      ...ticket,
      sig_v2: crypto.sign('sha256', Buffer.from(baseV2, 'utf8'), rsaPriv).toString('base64'),
    };
  };

  const mockFetch = async (url, opts = {}) => {
    const u = String(url);
    calledUrls.push(u);
    assert.ok(!u.includes('verify.php'), 'must not call legacy verify.php');
    assert.ok(!u.includes('download.php'), 'must not call legacy download.php');
    assert.equal(opts.headers?.Authorization, 'Bearer test-jwt-v2');

    const reqBody = opts.body ? JSON.parse(opts.body) : {};

    if (u.endsWith('/api/products/SA-CHAOS-DOWNHILL/license')) {
      const ticket = signTicket({
        ok: true,
        code: 'VALID',
        owner: 'rider_api',
        product: 'downhill',
        products: ['downhill'],
        expires_at: nowSec + 86400,
        server_ts: nowSec,
        nonce: reqBody.nonce,
        hwid: reqBody.hwid,
        message: 'Lisensi aktif.',
      });
      return { ok: true, status: 200, json: async () => ({ success: true, data: ticket }) };
    }

    const pesLicMatch = u.match(/\/api\/products\/SA-CHAOS-(PES6|PES13|PES21)\/license$/);
    if (pesLicMatch) {
      const pid = pesLicMatch[1].toLowerCase();
      const ticket = signTicket({
        ok: true,
        code: 'VALID',
        owner: 'pes_api_user',
        product: pid,
        products: ['pes13', 'pes21', 'pes6'],
        expires_at: nowSec + 86400,
        server_ts: nowSec,
        nonce: reqBody.nonce,
        hwid: reqBody.hwid,
        message: 'Lisensi aktif.',
      });
      return { ok: true, status: 200, json: async () => ({ success: true, data: ticket }) };
    }

    if (u.endsWith('/api/sidecar/license')) {
      const ticket = signTicket({
        ok: true,
        code: 'VALID',
        owner: 'pes_api_user',
        product: '',
        products: ['pes13', 'pes21', 'pes6'],
        expires_at: nowSec + 86400,
        server_ts: nowSec,
        nonce: reqBody.nonce,
        hwid: reqBody.hwid,
        message: 'Lisensi aktif.',
      });
      return { ok: true, status: 200, json: async () => ({ success: true, data: ticket }) };
    }

    if (u.endsWith('/api/products/SA-CHAOS-DOWNHILL/sidecar-download')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          data: {
            ok: true,
            product: 'downhill',
            file: 'SA_CHAOS_DOWNHILL.exe',
            s3_prefix: 'downhill-sidecars',
            download_url: 'https://is3.cloudhost.id/sa-chaos/downhill-sidecars/SA_CHAOS_DOWNHILL.exe?X-Amz-Signature=abc',
            manifest_url: 'https://is3.cloudhost.id/sa-chaos/downhill-sidecars/manifest.json?X-Amz-Signature=def',
            expires_in: 60,
          },
        }),
      };
    }

    const pesDlMatch = u.match(/\/api\/products\/SA-CHAOS-(PES6|PES13|PES21)\/sidecar-download$/);
    if (pesDlMatch) {
      const tag = pesDlMatch[1];
      const exe = `SA_CHAOS_${tag}.exe`;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          data: {
            ok: true,
            product: tag.toLowerCase(),
            file: exe,
            s3_prefix: 'pes-sidecars',
            download_url: `https://is3.cloudhost.id/sa-chaos/pes-sidecars/${exe}?X-Amz-Signature=pes123`,
            manifest_url: 'https://is3.cloudhost.id/sa-chaos/pes-sidecars/manifest.json?X-Amz-Signature=pes456',
            expires_in: 60,
          },
        }),
      };
    }

    throw new Error(`Unexpected URL: ${url}`);
  };

  const verifyWithTestPubKey = (data) => {
    const baseV2 = buildSigBaseV2(data);
    return crypto.verify('sha256', Buffer.from(baseV2, 'utf8'), rsaPub, Buffer.from(String(data.sig_v2 || ''), 'base64'));
  };

  // Prevent auto-start sidecar listener during isolated test
  const prevActive = pesEngineService.activeProduct;
  const prevConnected = pesEngineService.wsConnected;
  const prevAuthSession = global.saChaosAuthSession;
  pesEngineService.activeProduct = 'downhill';
  pesEngineService.wsConnected = true;

  try {
    // 0. Fail-closed UNAUTHORIZED when no SA-CHAOS API V2 token is present
    global.saChaosAuthSession = null;
    const unauthLic = await pesLicenseService.verifyProduct('pes21', '', {
      accessToken: '',
      apiBaseUrl: 'https://api.sa-chaos.id',
      fetchImpl: mockFetch,
    });
    assert.equal(unauthLic.ok, false);
    assert.equal(unauthLic.code, 'UNAUTHORIZED');

    const unauthDl = await pesEngineService._requestPresignedDownload('pes21', {
      accessToken: '',
      apiBaseUrl: 'https://api.sa-chaos.id',
      fetchImpl: mockFetch,
    });
    assert.equal(unauthDl.ok, false);
    assert.equal(unauthDl.code, 'UNAUTHORIZED');

    // 1. Happy path Downhill via API V2
    const verRes = await pesLicenseService.verifyProduct('downhill', '', {
      accessToken: 'test-jwt-v2',
      apiBaseUrl: 'https://api.sa-chaos.id',
      fetchImpl: mockFetch,
      verifySigImpl: verifyWithTestPubKey,
      clockImpl: async () => ({ ok: true, nowSec, source: 'test-clock' }),
    });
    assert.equal(verRes.ok, true, JSON.stringify(verRes));
    assert.equal(verRes.source, 'api_v2');
    assert.equal(pesLicenseService.isProductVerified('downhill'), true);
    const savedTicket = pesLicenseService.getSignedTicket('downhill');
    assert.ok(savedTicket && savedTicket.sig_v2 && savedTicket.products.includes('downhill'));

    // 2. Forged signature MUST be rejected even over API V2
    const badSigRes = await pesLicenseService.verifyProduct('downhill', '', {
      accessToken: 'test-jwt-v2',
      apiBaseUrl: 'https://api.sa-chaos.id',
      fetchImpl: mockFetch,
      verifySigImpl: () => false,
      clockImpl: async () => ({ ok: true, nowSec, source: 'test-clock' }),
    });
    assert.equal(badSigRes.ok, false);
    assert.equal(badSigRes.code, 'SIGNATURE_INVALID');

    // 3. Downhill Pre-signed download via API V2
    const dlRes = await pesEngineService._requestPresignedDownload('downhill', {
      accessToken: 'test-jwt-v2',
      apiBaseUrl: 'https://api.sa-chaos.id',
      fetchImpl: mockFetch,
    });
    assert.equal(dlRes.ok, true, JSON.stringify(dlRes));
    assert.match(dlRes.download_url, /\/downhill-sidecars\/SA_CHAOS_DOWNHILL\.exe\?/);

    // 4. PES 6, PES 13, PES 21 verify + pre-signed download via API V2 (also product-less verifyLogin)
    pesLicenseService.logout();
    pesEngineService.activeProduct = 'pes13';
    for (const [pid, key, exe] of [
      ['pes6', 'SA-CHAOS-PES6', 'SA_CHAOS_PES6.exe'],
      ['pes13', 'SA-CHAOS-PES13', 'SA_CHAOS_PES13.exe'],
      ['pes21', 'SA-CHAOS-PES21', 'SA_CHAOS_PES21.exe'],
    ]) {
      const pVer = await pesLicenseService.verifyProduct(pid, '', {
        accessToken: 'test-jwt-v2',
        apiBaseUrl: 'https://api.sa-chaos.id',
        fetchImpl: mockFetch,
        verifySigImpl: verifyWithTestPubKey,
        clockImpl: async () => ({ ok: true, nowSec, source: 'test-clock' }),
      });
      assert.equal(pVer.ok, true, JSON.stringify(pVer));
      assert.equal(pVer.source, 'api_v2');
      assert.equal(pesLicenseService.isProductVerified(pid), true);
      assert.equal(pesLicenseService.isProductVerified('downhill'), false);

      const pDl = await pesEngineService._requestPresignedDownload(pid, {
        accessToken: 'test-jwt-v2',
        apiBaseUrl: 'https://api.sa-chaos.id',
        fetchImpl: mockFetch,
      });
      assert.equal(pDl.ok, true, JSON.stringify(pDl));
      assert.match(pDl.download_url, new RegExp(`/pes-sidecars/${exe}\\?`));
      assert.ok(calledUrls.some((u) => u.endsWith(`/api/products/${key}/license`)));
      assert.ok(calledUrls.some((u) => u.endsWith(`/api/products/${key}/sidecar-download`)));
    }

    const multiLogin = await pesLicenseService.verifyLogin('', '', {
      accessToken: 'test-jwt-v2',
      apiBaseUrl: 'https://api.sa-chaos.id',
      fetchImpl: mockFetch,
      verifySigImpl: verifyWithTestPubKey,
      clockImpl: async () => ({ ok: true, nowSec, source: 'test-clock' }),
    });
    assert.equal(multiLogin.ok, true, JSON.stringify(multiLogin));
    assert.ok(calledUrls.some((u) => u.endsWith('/api/sidecar/license')));
    assert.ok(calledUrls.some((u) => u.endsWith('/api/products/SA-CHAOS-DOWNHILL/license')));
    assert.ok(calledUrls.some((u) => u.endsWith('/api/products/SA-CHAOS-DOWNHILL/sidecar-download')));
  } finally {
    global.saChaosAuthSession = prevAuthSession;
    pesEngineService.activeProduct = prevActive;
    pesEngineService.wsConnected = prevConnected;
    pesLicenseService.logout();
  }
});
