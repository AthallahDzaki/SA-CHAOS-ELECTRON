import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isGtaProductCode,
  toCanonicalGtaProductKey,
  resolveGtaAppDir,
  parseSerialGeneratorOutput,
} from '../main/server/gta-serial-key.js';

test('parseSerialGeneratorOutput extracts 139-char hex|digits token from SerialKeyGenerator stdout', () => {
  const sample = `
=== SERIAL GENERATOR ===
Token: da8472373db9e674b851aa7947e05928b8efeeaee0370d664cbafaa082fcb8e457646215be371ec9ce7599177798a1bf30b8081c01135600f843a5c702722588|2418959508
Press any key to continue . . .
`;
  const parsed = parseSerialGeneratorOutput(sample);
  assert.equal(
    parsed,
    'da8472373db9e674b851aa7947e05928b8efeeaee0370d664cbafaa082fcb8e457646215be371ec9ce7599177798a1bf30b8081c01135600f843a5c702722588|2418959508'
  );
  assert.equal(parseSerialGeneratorOutput('no token here'), '');
});

test('isGtaProductCode & toCanonicalGtaProductKey match Classic, DE, VC and reject PES', () => {
  assert.equal(isGtaProductCode('CLASSIC'), true);
  assert.equal(isGtaProductCode('DE'), true);
  assert.equal(isGtaProductCode('VICECITY'), true);
  assert.equal(isGtaProductCode('SA-CHAOS-DE'), true);
  assert.equal(isGtaProductCode('PES6'), false);
  assert.equal(isGtaProductCode('SA-CHAOS-PES21'), false);
  assert.equal(toCanonicalGtaProductKey('CLASSIC'), 'SA-CHAOS-CLASSIC');
  assert.equal(toCanonicalGtaProductKey('DE'), 'SA-CHAOS-DE');
  assert.equal(toCanonicalGtaProductKey('VICECITY'), 'SA-CHAOS-VICECITY');
});

test('resolveGtaAppDir places SerialKeyGenerator in the exact folder containing the GTA exe', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-chaos-gta-'));
  try {
    // Case 1: Classic GTA SA folder with gta_sa.exe directly inside
    const classicDir = path.join(tmpRoot, 'classic');
    fs.mkdirSync(classicDir, { recursive: true });
    fs.writeFileSync(path.join(classicDir, 'gta_sa.exe'), '');
    assert.equal(resolveGtaAppDir(classicDir), classicDir);
    assert.equal(resolveGtaAppDir(path.join(classicDir, 'gta_sa.exe')), classicDir);

    // Case 2: Trilogy root folder where SanAndreas.exe is inside Gameface/Binaries/Win64
    const trilogyRoot = path.join(tmpRoot, 'trilogy');
    const win64Dir = path.join(trilogyRoot, 'Gameface', 'Binaries', 'Win64');
    fs.mkdirSync(win64Dir, { recursive: true });
    fs.writeFileSync(path.join(win64Dir, 'SanAndreas.exe'), '');
    assert.equal(resolveGtaAppDir(trilogyRoot), win64Dir);
    assert.equal(resolveGtaAppDir(win64Dir), win64Dir);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
