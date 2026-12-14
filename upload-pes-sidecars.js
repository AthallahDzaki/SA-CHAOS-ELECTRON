import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { uploadFileToS3 } from './upload-s3-artifacts.js';

const SIDECAR_DIR = path.resolve('pes-sidecars');
const S3_PREFIX = 'pes-sidecars';

const TARGETS = [
  { productId: 'pes6', file: 'SA_CHAOS_PES6.exe' },
  { productId: 'pes13', file: 'SA_CHAOS_PES13.exe' },
  { productId: 'pes21', file: 'SA_CHAOS_PES21.exe' },
];

async function main() {
  console.log('=== Uploading SA CHAOS PES Sidecars to CloudHost S3 ===');

  const manifest = {
    updatedAt: new Date().toISOString(),
    files: {},
  };

  let uploadedCount = 0;

  for (const t of TARGETS) {
    const filePath = path.join(SIDECAR_DIR, t.file);
    if (!fs.existsSync(filePath)) {
      console.warn(`[Skip] ${t.file} tidak ditemukan di ${SIDECAR_DIR}`);
      continue;
    }

    const buf = fs.readFileSync(filePath);
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    const size = buf.byteLength;

    console.log(`\nUploading ${t.file} (${(size / 1024 / 1024).toFixed(2)} MB) [private]...`);
    await uploadFileToS3(filePath, `${S3_PREFIX}/${t.file}`, 'application/octet-stream', 'private');

    manifest.files[t.productId] = {
      file: t.file,
      sha256,
      size,
    };
    uploadedCount++;
  }

  if (uploadedCount === 0) {
    console.error('\nTidak ada sidecar EXE ditemukan di pes-sidecars/. Jalankan "npm run build:pes-sidecars" terlebih dahulu.');
    process.exit(1);
  }

  const manifestPath = path.join(SIDECAR_DIR, 'manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  console.log('\nUploading manifest.json [private]...');
  await uploadFileToS3(manifestPath, `${S3_PREFIX}/manifest.json`, 'application/json', 'private');

  console.log('\n=== Selesai! PES Sidecars siap diunduh otomatis dari S3 ===');
  console.log('URL Base: https://is3.cloudhost.id/sa-chaos/pes-sidecars/');
}

main().catch((err) => {
  console.error('[Upload PES Sidecars Error]', err);
  process.exit(1);
});
