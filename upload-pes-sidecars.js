import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { uploadFileToS3 } from './upload-s3-artifacts.js';

export const TARGETS = [
  { productId: 'pes6', file: 'SA_CHAOS_PES6.exe', dir: 'pes-sidecars', s3Prefix: 'pes-sidecars' },
  { productId: 'pes13', file: 'SA_CHAOS_PES13.exe', dir: 'pes-sidecars', s3Prefix: 'pes-sidecars' },
  { productId: 'pes21', file: 'SA_CHAOS_PES21.exe', dir: 'pes-sidecars', s3Prefix: 'pes-sidecars' },
  { productId: 'downhill', file: 'SA_CHAOS_DOWNHILL.exe', dir: 'downhill-sidecars', s3Prefix: 'downhill-sidecars' },
];

const TEST_BUILD_MARKERS = [
  Buffer.from('--tanpa-token', 'utf16le'),
  Buffer.from('--tanpa-token', 'utf8'),
];

export function assertReleaseSidecarBinary(filePath, buf) {
  const baseName = path.basename(String(filePath || ''));
  if (!baseName) {
    throw new Error('Path sidecar kosong.');
  }
  if (/(?:^|[_-])uji(?:\.exe)?$/i.test(baseName) || baseName.toLowerCase().includes('downhill_uji')) {
    throw new Error(`DITOLAK: "${baseName}" adalah EXE uji (tanpa pemeriksaan lisensi) dan tidak boleh diunggah.`);
  }
  if (Buffer.isBuffer(buf)) {
    for (const marker of TEST_BUILD_MARKERS) {
      if (buf.includes(marker)) {
        throw new Error(
          `DITOLAK: "${baseName}" mengandung flag build uji (--tanpa-token / SIDECAR_UJI) dan tidak boleh diunggah.`
        );
      }
    }
  }
}

export function assertCleanReleaseDir(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return;
  const entries = fs.readdirSync(dirPath);
  for (const name of entries) {
    if (/(?:^|[_-])uji(?:\.exe)?$/i.test(name) || name.toLowerCase().includes('downhill_uji')) {
      throw new Error(
        `DITOLAK: File uji "${name}" ditemukan di "${dirPath}". Hapus EXE uji sebelum mengunggah rilis.`
      );
    }
  }
}

export async function uploadSidecars({
  onlyProducts = null,
  baseDir = process.cwd(),
  uploadImpl = uploadFileToS3,
} = {}) {
  console.log('=== Uploading SA CHAOS Sidecars to CloudHost S3 ===');

  const filterSet =
    Array.isArray(onlyProducts) && onlyProducts.length > 0
      ? new Set(onlyProducts.map((p) => String(p).trim().toLowerCase()).filter(Boolean))
      : null;

  const selectedTargets = filterSet
    ? TARGETS.filter((t) => filterSet.has(t.productId))
    : TARGETS;

  const groups = new Map();
  for (const t of selectedTargets) {
    const key = `${t.dir}::${t.s3Prefix}`;
    if (!groups.has(key)) {
      groups.set(key, { dir: path.resolve(baseDir, t.dir), s3Prefix: t.s3Prefix, targets: [] });
    }
    groups.get(key).targets.push(t);
  }

  let totalUploaded = 0;
  const manifests = {};

  for (const group of groups.values()) {
    assertCleanReleaseDir(group.dir);

    const manifest = {
      updatedAt: new Date().toISOString(),
      files: {},
    };
    let groupUploaded = 0;

    for (const t of group.targets) {
      const filePath = path.join(group.dir, t.file);
      if (!fs.existsSync(filePath)) {
        console.warn(`[Skip] ${t.file} tidak ditemukan di ${group.dir}`);
        continue;
      }

      const buf = fs.readFileSync(filePath);
      assertReleaseSidecarBinary(filePath, buf);

      const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
      const size = buf.byteLength;

      console.log(`\nUploading ${group.s3Prefix}/${t.file} (${(size / 1024 / 1024).toFixed(2)} MB) [private]...`);
      await uploadImpl(filePath, `${group.s3Prefix}/${t.file}`, 'application/octet-stream', 'private');

      manifest.files[t.productId] = {
        file: t.file,
        sha256,
        size,
      };
      groupUploaded++;
      totalUploaded++;
    }

    if (groupUploaded > 0) {
      const manifestPath = path.join(group.dir, 'manifest.json');
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
      console.log(`\nUploading ${group.s3Prefix}/manifest.json [private]...`);
      await uploadImpl(manifestPath, `${group.s3Prefix}/manifest.json`, 'application/json', 'private');
      manifests[group.s3Prefix] = manifest;
    }
  }

  if (totalUploaded === 0) {
    throw new Error(
      'Tidak ada sidecar EXE ditemukan di pes-sidecars/ atau downhill-sidecars/. Jalankan build/stage terlebih dahulu.'
    );
  }

  console.log('\n=== Selesai! Sidecars siap diunduh otomatis dari S3 ===');
  for (const prefix of Object.keys(manifests)) {
    console.log(`URL Base (${prefix}): https://is3.cloudhost.id/sa-chaos/${prefix}/`);
  }
  return { totalUploaded, manifests };
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  const args = process.argv.slice(2);
  let onlyProducts = null;
  const prodIdx = args.indexOf('--product');
  if (prodIdx >= 0 && args[prodIdx + 1]) {
    onlyProducts = args[prodIdx + 1].split(',');
  }
  uploadSidecars({ onlyProducts }).catch((err) => {
    console.error('[Upload Sidecars Error]', err);
    process.exit(1);
  });
}
