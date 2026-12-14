import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { writeBufferWithLockHandling, syncModViaAutoUpdaterOrFallback } from '../main/server/updater.js';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sa-chaos-ebusy-test-'));
}

test('writeBufferWithLockHandling retries transient EBUSY and succeeds without .old fallback', async () => {
  const dir = makeTempDir();
  const target = path.join(dir, 'AutoUpdater.exe');
  fs.writeFileSync(target, 'old-binary');

  let writeCalls = 0;
  const mockFs = {
    ...fs,
    writeFileSync(p, data) {
      if (p === target) {
        writeCalls++;
        if (writeCalls <= 2) {
          throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
        }
      }
      return fs.writeFileSync(p, data);
    }
  };

  try {
    const res = await writeBufferWithLockHandling(target, Buffer.from('new-binary'), {
      maxRetries: 4,
      retryDelayMs: 1,
      fsImpl: mockFs
    });

    assert.equal(res.written, true);
    assert.equal(res.deferred, false);
    assert.equal(writeCalls, 3);
    assert.equal(fs.readFileSync(target, 'utf8'), 'new-binary');
    assert.equal(fs.existsSync(`${target}.old`), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writeBufferWithLockHandling moves persistently EBUSY target to .old and writes new data', async () => {
  const dir = makeTempDir();
  const target = path.join(dir, 'CleoWebSocket64.cleo');
  fs.writeFileSync(target, 'locked-old-cleo');

  const lockActiveTarget = { locked: true };
  const mockFs = {
    ...fs,
    renameSync(src, dst) {
      fs.renameSync(src, dst);
      if (src === target) {
        lockActiveTarget.locked = false;
      }
    },
    writeFileSync(p, data) {
      if (p === target && lockActiveTarget.locked) {
        throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      }
      return fs.writeFileSync(p, data);
    }
  };

  try {
    const res = await writeBufferWithLockHandling(target, Buffer.from('updated-cleo'), {
      maxRetries: 2,
      retryDelayMs: 1,
      fsImpl: mockFs
    });

    assert.equal(res.written, true);
    assert.equal(res.deferred, true);
    assert.equal(fs.readFileSync(target, 'utf8'), 'updated-cleo');
    assert.equal(fs.readFileSync(`${target}.old`, 'utf8'), 'locked-old-cleo');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writeBufferWithLockHandling uses timestamped .old when primary .old is also EBUSY', async () => {
  const dir = makeTempDir();
  const target = path.join(dir, 'AutoUpdater.exe');
  const primaryOld = `${target}.old`;
  fs.writeFileSync(target, 'v2-locked');
  fs.writeFileSync(primaryOld, 'v1-still-locked');

  const lockState = { targetLocked: true };
  const mockFs = {
    ...fs,
    unlinkSync(p) {
      if (p === primaryOld) {
        throw Object.assign(new Error('EBUSY: .old still locked'), { code: 'EBUSY' });
      }
      return fs.unlinkSync(p);
    },
    renameSync(src, dst) {
      if (dst === primaryOld) {
        throw Object.assign(new Error('EPERM: cannot overwrite .old'), { code: 'EPERM' });
      }
      fs.renameSync(src, dst);
      if (src === target) {
        lockState.targetLocked = false;
      }
    },
    writeFileSync(p, data) {
      if (p === target && lockState.targetLocked) {
        throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      }
      return fs.writeFileSync(p, data);
    }
  };

  try {
    const res = await writeBufferWithLockHandling(target, Buffer.from('v3-new'), {
      maxRetries: 2,
      retryDelayMs: 1,
      fsImpl: mockFs
    });

    assert.equal(res.written, true);
    assert.equal(res.deferred, true);
    assert.ok(res.backupPath.endsWith('.old'));
    assert.notEqual(res.backupPath, primaryOld);
    assert.equal(fs.readFileSync(target, 'utf8'), 'v3-new');
    assert.equal(fs.readFileSync(res.backupPath, 'utf8'), 'v2-locked');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writeBufferWithLockHandling cleans .bak before write when removeBeforeWrite is enabled', async () => {
  const dir = makeTempDir();
  const target = path.join(dir, 'sa_unreal.json');
  const bak = `${target}.bak`;
  fs.writeFileSync(target, '{"old":true}');
  fs.writeFileSync(bak, '{"bak":true}');

  try {
    const res = await writeBufferWithLockHandling(target, Buffer.from('{"new":true}'), {
      maxRetries: 2,
      retryDelayMs: 1,
      removeBeforeWrite: true
    });

    assert.equal(res.written, true);
    assert.equal(res.deferred, false);
    assert.equal(fs.existsSync(bak), false);
    assert.equal(fs.readFileSync(target, 'utf8'), '{"new":true}');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writeBufferWithLockHandling returns locked=true instead of crashing when rename also fails with EBUSY', async () => {
  const dir = makeTempDir();
  const target = path.join(dir, 'locked-exclusive.dat');
  fs.writeFileSync(target, 'old');

  const mockFs = {
    ...fs,
    renameSync() {
      throw Object.assign(new Error('EBUSY: exclusive handle'), { code: 'EBUSY' });
    },
    writeFileSync(p, data) {
      if (p === target) {
        throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      }
      return fs.writeFileSync(p, data);
    }
  };

  try {
    const res = await writeBufferWithLockHandling(target, Buffer.from('new'), {
      maxRetries: 2,
      retryDelayMs: 1,
      fsImpl: mockFs
    });

    assert.equal(res.written, false);
    assert.equal(res.locked, true);
    assert.equal(res.error.code, 'EBUSY');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('syncModViaAutoUpdaterOrFallback passes to AutoUpdater.exe when present without falling back to checkAndSyncModFiles', async () => {
  const dir = makeTempDir();
  const exePath = path.join(dir, 'AutoUpdater.exe');
  fs.writeFileSync(exePath, 'dummy-exe');

  let spawnedCmd = null;
  let spawnedArgs = null;
  let spawnedOpts = null;

  const mockSpawn = (cmd, args, opts) => {
    spawnedCmd = cmd;
    spawnedArgs = args;
    spawnedOpts = opts;
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    queueMicrotask(() => {
      child.stdout.emit('data', Buffer.from('[AutoUpdater] Up to date.\n'));
      child.emit('close', 0);
    });
    return child;
  };

  try {
    const res = await syncModViaAutoUpdaterOrFallback(dir, {
      allowPromptOnInvalid: false,
      windowsHide: true,
      spawnFn: mockSpawn,
      logger: () => {}
    });

    assert.equal(res.status, 'success');
    assert.equal(res.code, 0);
    assert.equal(spawnedCmd, exePath);
    assert.deepEqual(spawnedArgs, ['--electron', '--skip-check-sachaos']);
    assert.equal(spawnedOpts.cwd, dir);
    assert.equal(spawnedOpts.windowsHide, true);
    assert.match(res.logs, /\[AutoUpdater\] Up to date\./);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
