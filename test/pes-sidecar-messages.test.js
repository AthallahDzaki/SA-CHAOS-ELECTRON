import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// APP_DATA_ROOT is derived from APPDATA at import time, so isolate it before importing the service.
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-chaos-pes-messages-test-'));
process.env.APPDATA = tempDir;
const { pesEngineService: svc } = await import('../main/pes/pesEngineService.js');

const send = (obj) => svc._handleWsMessage(Buffer.from(JSON.stringify(obj)));
const lastLog = () => svc.logs[svc.logs.length - 1];

test.after(() => {
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
});

test('logs failures reported in the `error` field', () => {
  send({ ok: false, action: 'goal', error: 'PES 6 belum merespon' });
  assert.equal(lastLog().message, 'Sidecar reply: [goal] PES 6 belum merespon');
});

test('logs the reload stage and reload errors', () => {
  send({ event: 'game_reload_status', stage: 'launching' });
  assert.equal(lastLog().message, 'Game reload status: launching');
  send({ event: 'game_reload_status', stage: 'error', ok: false, error: 'gagal' });
  assert.equal(lastLog().level, 'error');
  assert.equal(lastLog().message, 'Game reload status: gagal');
});

test('accepts the active_timers broadcast sent by the sidecar', () => {
  send({ event: 'active_timers', timers: [{ group: 'ball_scale', remaining_s: 5 }] });
  assert.equal(svc.activeTimers[0].group, 'ball_scale');
});

test('UNAUTHORIZED replies trigger one throttled ticket refresh', () => {
  let calls = 0;
  const original = svc._recheckLicense;
  svc._recheckLicense = async () => { calls += 1; };
  const before = svc.logs.length;
  for (let i = 0; i < 5; i++) send({ ok: false, code: 'UNAUTHORIZED', message: 'Unauthorized command' });
  svc._recheckLicense = original;
  assert.equal(calls, 1);
  assert.equal(svc.logs.length, before + 1);
});
