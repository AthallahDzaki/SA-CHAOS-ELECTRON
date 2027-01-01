import test from 'node:test';
import assert from 'node:assert/strict';
import {
  detectPesTargetFromSource,
  convertLegacyPesData,
} from '../main/pes/pesMigrator.js';

test('detectPesTargetFromSource detects PES 6, PES 13, and PES 21 from game_exe_path or folder path', () => {
  assert.equal(detectPesTargetFromSource({ game_exe_path: 'D:\\PES 6 Game\\PES6.exe' }, 'D:\\PES 21 CHAOS\\dist'), 'pes6');
  assert.equal(detectPesTargetFromSource({ game_exe_path: 'D:\\PES 13 Game\\pes2013.exe' }, ''), 'pes13');
  assert.equal(detectPesTargetFromSource({ game_exe_path: 'E:\\eFootball\\PES2021.exe' }, ''), 'pes21');
  assert.equal(detectPesTargetFromSource(null, 'D:\\PES 21 CHAOS\\dist'), 'pes21');
});

test('convertLegacyPesData converts gifts.json, gift_images.json, and tiktok_config.json with capability checks', () => {
  const legacyGifts = [
    {
      id: 5333,
      name: 'Coffee',
      diamond_count: 1,
      image: 'https://cdn.example/coffee.webp',
      action: 'foul',
      side: 'home',
      repeat: 2,
      duration: 0,
      enabled: true,
    },
    {
      id: 5655,
      name: 'Rose',
      diamond_count: 1,
      image: 'https://cdn.example/rose.webp',
      action: 'shuffle_keys', // PES 13 Control Chaos only
      side: 'auto',
      repeat: 1,
      duration: 20,
      enabled: true,
    },
    {
      id: 18812,
      name: '2026',
      diamond_count: 1,
      image: 'https://cdn.example/2026.webp',
      action: 'none',
      side: 'auto',
      repeat: 1,
      duration: 0,
      enabled: false,
    },
  ];

  const legacyImages = [
    { id: 5333, name: 'Coffee', image: 'https://cdn.example/coffee.webp' },
    { id: 9999, name: 'Extra', image: 'https://cdn.example/extra.webp' },
  ];

  const legacyTikTokConfig = {
    enabled: true,
    provider: 'indofinity',
    api_token: 'tok_123',
    game_exe_path: 'D:\\PES 6 Game\\PES6.exe',
    username: 'boskuanjay_official',
  };

  // For PES 6: foul is allowed, shuffle_keys is skipped (controlChaos capability is false)
  const pes6Res = convertLegacyPesData({
    targetPesId: 'pes6',
    legacyGifts,
    legacyImages,
    legacyTikTokConfig,
  });
  assert.equal(pes6Res.targetProductKey, 'SA-CHAOS-PES6');
  assert.equal(pes6Res.stats.totalGifts, 3);
  assert.equal(pes6Res.stats.mappedGifts, 1);
  assert.equal(pes6Res.stats.skippedIncompatible, 1);
  assert.deepEqual(pes6Res.stats.incompatibleActions, ['shuffle_keys']);

  const coffee = pes6Res.gifts.find((g) => g.id === 5333);
  assert.equal(coffee.run_effect, 'foul');
  assert.equal(coffee.repeat_count, 2);
  assert.equal(coffee.pes_side, 'home');
  assert.equal(pes6Res.gameExePath, 'D:\\PES 6 Game\\PES6.exe');
  assert.equal(pes6Res.tiktokPatch.provider, 'indofinity');

  // For PES 13: BOTH foul and shuffle_keys are allowed!
  const pes13Res = convertLegacyPesData({
    targetPesId: 'pes13',
    legacyGifts,
    legacyImages,
    legacyTikTokConfig,
  });
  assert.equal(pes13Res.targetProductKey, 'SA-CHAOS-PES13');
  assert.equal(pes13Res.stats.mappedGifts, 2);
  assert.equal(pes13Res.stats.skippedIncompatible, 0);
});
