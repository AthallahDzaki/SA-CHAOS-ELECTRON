import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const s3Client = new S3Client({
  endpoint: "https://is3.cloudhost.id",
  region: "us-east-1",
  credentials: {
    accessKeyId: "64LHGNGM66GNV0GOSXY4",
    secretAccessKey: "E0airrFLcLaHt8qwCHaU1Qvo3R90e9qaAROqNg82",
  },
  forcePathStyle: true,
});

const BUCKET_NAME = "sa-chaos";

const changelogData = {
  appName: "SA-CHAOS Desktop",
  latestVersion: "1.0.94",
  updatedAt: new Date().toISOString(),
  releases: [
    {
      version: "1.0.94",
      date: "2026-12-10",
      title: {
        id: "Versi 1.0.94 (Paling Baru)",
        en: "Version 1.0.94 (Latest)",
      },
      changes: {
        id: [
          "[FITUR] Traffic Density & EntryInfo Pool Patch (GTA SA:DE): Pengaturan kepadatan lalu lintas secara live di General Config (V1 & V2) dengan preset Vanilla, Lively, Max, Extreme, serta slider kustom (5-150), lengkap dengan EntryInfo Pool Patch (600-16384) untuk menjaga stabilitas game.",
          "[PERBAIKAN] Deteksi & Perbaikan Otomatis Port Game (WinNAT): Otomatis mendeteksi port koneksi game yang terhalang sistem Windows (EACCES/WinNAT) tanpa crash dan menyediakan opsi perbaikan otomatis 1-klik via UAC.",
          "[TIKTOK] Kompatibilitas TikTok Live Connector v2.5+: Normalisasi event TikTok Live terbaru (Protobuf v3) agar event chat, gift, like, follow, share, dan member lebih stabil di Custom Connector.",
          "[UPDATER] Penanganan File Terkunci (EBUSY) & Pembersihan Backup: Mekanisme retry otomatis dan penggantian file tertunda (.old) saat file mod terkunci oleh game, serta pembersihan otomatis file backup lawas.",
          "[MOD GAME] Skip Mission V1.0.0 & Perbaikan Efek (GTA SA:DE): Dukungan Skip Mission untuk GTA SA:DE V1.0.0, pemulihan otomatis efek Flood & ActorScale saat durasi selesai, perbaikan stabilitas efek Rocket, dan perbaikan crash saat hot-reload mod.",
          "[UI] Integrasi Random Exclusion di Debug Menu: Tombol Random Effect pada Debug Menu kini menghormati daftar pengecualian efek acak.",
        ],
        en: [
          "[FEATURE] Traffic Density & EntryInfo Pool Patch (GTA SA:DE): Live traffic density controls in General Config (V1 & V2) with Vanilla, Lively, Max, Extreme presets and a custom slider (5-150), paired with EntryInfo Pool Patch (600-16384) to maintain game stability.",
          "[FIX] Automatic Blocked Game Port Detection & WinNAT Repair: Automatically detects Windows-blocked game ports (EACCES/WinNAT) without crashing and offers a 1-click automatic repair prompt via UAC.",
          "[TIKTOK] TikTok Live Connector v2.5+ Compatibility: Upgraded event normalization for Protobuf v3 so chat, gift, like, follow, share, and member events work reliably on the Custom Connector.",
          "[UPDATER] Locked File (EBUSY) Handling & Cleanup: Added automatic retry and deferred .old replacement when mod files are locked by a running game, along with automatic stale backup cleanup.",
          "[GAME MOD] Skip Mission V1.0.0 & Effect Fixes (GTA SA:DE): Added Skip Mission support for GTA SA:DE V1.0.0, auto-restore fixes for expired Flood & ActorScale effects, improved Rocket stability, and hot-reload crash fixes.",
          "[UI] Debug Menu Random Exclusion Support: The Random Effect button in Debug Menu now respects the configured Random Effect Exclusion list.",
        ],
      },
    },
    {
      version: "1.0.88",
      date: "2026-11-19",
      title: {
        id: "Versi 1.0.88",
        en: "Version 1.0.88",
      },
      changes: {
        id: [
          "[PERBAIKAN] Gift Efek Immune & Match NotForPublicRoads: Memperbaiki bug konfigurasi Gift ke efek Immune yang terhapus saat sinkronisasi efek serta mencegah efek tanpa deskripsi (seperti NotForPublicRoads) ikut terpilih ketika run_effect kosong/tidak valid di Gift Config (V1/V2), Overlay Gift, dan eksekutor server.",
          "[PERBAIKAN] Simpan Nama Custom Spinwheel: Memperbaiki bug nama/label kustom pada irisan Spinwheel yang terhapus atau kembali ke nama bawaan saat sinkronisasi efek maupun restart aplikasi, serta menyinkronkan penyimpanan ke profil per-produk.",
          "[PERBAIKAN] Spinwheel Config V2 & Overlay: Memperbaiki endpoint pemuatan konfigurasi Spinwheel V2, menambahkan tombol edit label kustom pada tabel segmen, serta memastikan pratinjau roda dan overlay OBS menampilkan label kustom dengan benar.",
        ],
        en: [
          "[FIX] Gift Immune Mode & NotForPublicRoads Matching: Fixed a bug where gifts configured to Immune were wiped during effect reconciliation and prevented effects missing a description field (such as NotForPublicRoads) from matching empty/undefined run_effect values across Gift Config (V1/V2), Gift Overlay, and server gift execution.",
          "[FIX] Persistent Spinwheel Custom Names: Fixed a bug where custom labels on Spinwheel slices were overwritten or reset to default effect names during effect reconciliation and app restarts, and ensured per-product Spinwheel storage stays synchronized.",
          "[FIX] Spinwheel Config V2 & Overlay: Fixed the V2 Spinwheel config loading endpoint, added inline custom label editing in the segments table, and ensured wheel previews and OBS overlays consistently render custom labels.",
        ],
      },
    },
    {
      version: "1.0.87",
      date: "2026-11-17",
      title: {
        id: "Versi 1.0.87",
        en: "Version 1.0.87",
      },
      changes: {
        id: [
          "[FITUR] Random Effect Exclusion: Halaman baru /random-exclusion untuk mengecualikan efek-efek tertentu agar tidak pernah terpilih saat Random Effect dijalankan (Gift Acak, Donasi Saweria Acak, Voting, dan Chaos Timer).",
          "[FITUR] Preset Cepat & Filter Lengkap: Preset 1-klik untuk mengecualikan efek berisiko crash/suicide, pencarian instan, filter kategori lengkap, filter status (Aktif/Dikecualikan), dan statistik real-time.",
          "[MULTI-GAME] Penyimpanan Pengecualian Terisolasi: Daftar efek yang dikecualikan tersimpan rapi dan independen per game serta otomatis disinkronkan saat berpindah profil game.",
          "[FITUR] Proteksi Stabilitas Game: Pengecualian efek otomatis menjaga kestabilan permainan tanpa risiko game crash atau pemain mati instan dari efek acak.",
        ],
        en: [
          "[FEATURE] Random Effect Exclusion: New /random-exclusion page to configure and exclude specific effects from being chosen by the randomizer (Random Gifts, Saweria Random Donations, Viewer Voting, and Chaos Timers).",
          "[FEATURE] Quick Presets & Advanced Filters: 1-click preset to exclude crash/suicide game-breaking effects, instant search, category filters, status filters (Active/Excluded), and real-time statistics.",
          "[MULTI-GAME] Isolated Multi-Game Storage: Excluded effect configurations are preserved independently per game profile and restored automatically when switching games.",
          "[FEATURE] Game Stability Protection: Automatic effect exclusions protect game stability by preventing sudden crashes or unintended instant player deaths from random effects.",
        ],
      },
    },
    {
      version: "1.0.86",
      date: "2026-11-15",
      title: {
        id: "Versi 1.0.86",
        en: "Version 1.0.86",
      },
      changes: {
        id: [
          "[KEAMANAN] Hardened Security: Peningkatan lapisan proteksi dan keamanan komunikasi data antara aplikasi desktop dan game mod client (Definitive Edition) untuk mencegah manipulasi data serta injeksi payload tidak sah.",
          "[SERVER] Parameter Efek Dinamis (GTA SA:DE): Parameterisasi server-side untuk efek Tornado (kontrol radius hisap, radius inti, tinggi corong) dan Rain of Cars (interval jatuhan, force gravitasi ke bawah, variasi model kendaraan kustom).",
          "[UPDATER] Peningkatan Mesin Update & Streaming Download: Unduhan pembaruan Velopack berbasis streaming Axios dengan speedometer real-time (MB/s), fleksibilitas perpindahan channel Release & Beta, serta resolusi darurat helper installer.",
          "[UPDATER] AutoUpdater Client & Desktop Synchronizer: AutoUpdater mod game kini otomatis memverifikasi dan menyinkronkan aplikasi desktop ke versi terbaru serta membersihkan file mod lama (Chaos-DE.js).",
        ],
        en: [
          "[SECURITY] Hardened Security: Enhanced communication security between the desktop application and Definitive Edition game mod client, preventing unauthorized payload injection and data tampering.",
          "[SERVER] Dynamic Server-Side Effect Parameters (GTA SA:DE): Server-driven parameter configuration for Tornado (suction radius, core radius, funnel height) and Rain of Cars (drop intervals, downward force, randomized vehicle pool).",
          "[UPDATER] Upgraded Update Engine & Streaming Downloads: Axios-based streaming updates with real-time transfer speed (MB/s), flexible Release & Beta channel switching, and fallback updater resolution.",
          "[UPDATER] AutoUpdater Client & Desktop Synchronizer: Game client AutoUpdater now automatically verifies and synchronizes the desktop app to the latest version while cleaning up legacy mod files.",
        ],
      },
    },
    {
      version: "1.0.82",
      date: "2026-11-12",
      title: {
        id: "Versi 1.0.82",
        en: "Version 1.0.82",
      },
      changes: {
        id: [
          "[MULTI-PRODUK] Konfigurasi Multi-Product Terisolasi (Multi-Product Safe Storage): Fitur penyimpanan konfigurasi Gift, Goal, dan Spinwheel independen per game (gifts_SA-CHAOS-DE.json, gifts_SA-CHAOS-VICECITY.json, gifts_SA-CHAOS-CLASSIC.json) sehingga konfigurasi tersimpan aman saat beralih game.",
          "[MULTI-PRODUK] Interactive Multi-Product Game Switcher: Panel pengalih produk instan di halaman Gift Config, Combo Config, dan General Settings dengan konfirmasi SweetAlert2 dan sinkronisasi real-time.",
          "[BRIDGE] Endpoint Bridge /config/switch-product, /config/set-product, dan /config/products: Endpoint baru untuk beralih profil game secara dinamis melalui REST API Bridge.",
        ],
        en: [
          "[MULTI-PRODUCT] Isolated Multi-Product Storage: Independent Gift, Goal, and Spinwheel configuration storage per game (gifts_SA-CHAOS-DE.json, gifts_SA-CHAOS-VICECITY.json, gifts_SA-CHAOS-CLASSIC.json) ensuring configs are safely preserved when switching games.",
          "[MULTI-PRODUCT] Interactive Multi-Product Game Switcher: Instant product switcher panel on Gift Config, Combo Config, and General Settings pages with SweetAlert2 confirmation and real-time sync.",
          "[BRIDGE] Bridge Endpoints /config/switch-product, /config/set-product, and /config/products: New REST API endpoints to dynamically switch game profiles.",
        ],
      },
    },
    {
      version: "1.0.79",
      date: "2026-11-11",
      title: {
        id: "Versi 1.0.79",
        en: "Version 1.0.79",
      },
      changes: {
        id: [
          "[PRODUK BARU] Dukungan Produk GTA Vice City Definitive Edition (SA-CHAOS-VICECITY): Menambahkan lini produk baru khusus GTA Vice City: The Definitive Edition (GTA VC DE) sebagai produk mandiri di ekosistem SA-CHAOS, dilengkapi tema visual neon Vice City, auto-resolver efek GitHub branch vicecity, serta arsitektur pendeteksian produk custom yang dinamis.",
          "[TIKTOK] Custom Connector Beta & Dual Provider: Mode integrasi live TikTok baru via Los Santos Server dengan token otentikasi JWT otomatis, penyimpanan sesi terenkripsi AES-256 (tiktok-auth-session.json), penangkapan cookie live (capture-cookies), dan peralihan mulus dengan IndoFinity Gateway.",
          "[TIKTOK] Smart Live Room Monitor: Pengecekan preflight status LIVE/OFFLINE streamer secara berkala dengan auto-reconnect WebSocket yang tangguh serta eliminasi event duplikat.",
          "[UPDATER] Velopack Dual-Channel (Release & Beta): Kemampuan beralih channel update aplikasi langsung di menu General Settings antara channel Release (Stabil) dan Beta (Fitur Lebih Awal) dengan auto re-check di background.",
          "[DISTRIBUSI] P2P DecentraUpdate & Seeder Integration: Pembaruan hybrid P2P orchestrator dengan sinkronisasi multi-channel, verifikasi kriptografis Ed25519, dan utilitas automasi pemulihan loop updater.",
        ],
        en: [
          "[NEW PRODUCT] GTA Vice City Definitive Edition Product Support (SA-CHAOS-VICECITY): Added dedicated standalone product support for GTA Vice City: The Definitive Edition (GTA VC DE) in the SA-CHAOS ecosystem, featuring custom neon visual styling, dedicated GitHub vicecity branch effect auto-resolution, and dynamic product license detection.",
          "[TIKTOK] Custom Connector Beta & Dual Provider Architecture: High-performance TikTok Live integration powered by Los Santos Server featuring automated JWT token management, AES-256 encrypted session storage (tiktok-auth-session.json), browser cookie capture (capture-cookies), and resilient IndoFinity fallback.",
          "[TIKTOK] Smart Live Room Monitor: Robust streamer LIVE/OFFLINE preflight detection, automatic WebSocket reconnection lifecycle, and event deduplication.",
          "[UPDATER] Velopack Dual-Channel (Release & Beta): In-app update channel selector in General Settings allowing instant switching between Release (Stable) and Beta (Early Access) channels with background checks.",
          "[DISTRIBUTION] P2P DecentraUpdate & Seeder Enhancements: Upgraded hybrid P2P orchestrator with dual-channel Velopack bridge compatibility, Ed25519 publisher verification, and loop recovery fixer tools.",
        ],
      },
    },
    {
      version: "1.0.49",
      date: "2026-09-07",
      title: {
        id: "Versi 1.0.49 (Paling Baru)",
        en: "Version 1.0.49 (Latest)",
      },
      changes: {
        id: [
          "[FITUR] Durasi Kustom Per Efek: Mengatur durasi khusus untuk setiap efek secara individual (override durasi global) langsung di General Settings.",
          "[FITUR] Pengaturan Combo Delay: Pengaturan jeda waktu (delay ms) antar efek dalam combo chain di General Settings.",
          "[UI] Manajemen Durasi Efek: Pilihan efek interaktif, preset durasi cepat (5s - 90s), serta tabel pencarian, edit, dan hapus konfigurasi durasi efek.",
          "[OPTIMASI] Resolusi Durasi Cerdas: Eksekusi efek di game mod secara dinamis mendeteksi durasi kustom dengan toleransi prefix ID dan fallback otomatis ke durasi global.",
        ],
        en: [
          "[FEATURE] Per-Effect Custom Duration: Configure individual duration for each effect (overriding global duration) directly in General Settings.",
          "[FEATURE] Combo Delay Setting: Adjustable delay interval (ms) between combo chain effects in General Settings.",
          "[UI] Effect Duration Management UI: Interactive effect picker, quick duration presets (5s - 90s), with searchable, editable, and removable duration table.",
          "[OPTIMIZATION] Smart Duration Resolution: In-game effect execution dynamically applies custom duration with ID prefix tolerance and automatic global fallback.",
        ],
      },
    },
    {
      version: "1.0.48",
      date: "2026-08-17",
      title: {
        id: "Versi 1.0.48",
        en: "Version 1.0.48",
      },
      changes: {
        id: [
          "[FITUR] Safe Fallback Cache System: Konfigurasi dan eksekusi efek tetap berjalan lancar menggunakan cache lokal device saat GitHub offline / down.",
          "[STABILITAS] Safeguard rekonsiliasi efek agar tidak menghapus konfigurasi gift/goal/saweria saat koneksi GitHub terputus.",
          "[UI] Indikator status sumber efek real-time di UI (Device Cache vs GitHub Online).",
          "[OPTIMASI] Fallback dynamic effect payload builder di TikTok & Goal Webhook.",
        ],
        en: [
          "[FEATURE] Safe Device Cache Fallback: Seamless effect configuration & execution from local device cache when GitHub is offline / down.",
          "[STABILITY] Reconciliation safeguard preventing configuration wipes during network disruptions.",
          "[UI] Real-time effect source status badges (Device Cache Active vs GitHub Online).",
          "[OPTIMIZATION] Dynamic fallback effect payload builder for TikTok & Goal Webhooks.",
        ],
      },
    },
    {
      version: "1.0.47",
      date: "2026-08-15",
      title: {
        id: "Versi 1.0.47",
        en: "Version 1.0.47",
      },
      changes: {
        id: [
          "[UI] Pemisahan fase status 'Downloading Package' dan 'Applying Binary Patch' pada splash screen.",
          "[OPTIMASI] Transparansi progress patching file biner secara lokal.",
        ],
        en: [
          "[UI] Distinct multi-phase status labels for delta download and binary patching stages.",
          "[OPTIMIZATION] Transparent local binary reconstruction progress on splash screen.",
        ],
      },
    },
    {
      version: "1.0.46",
      date: "2026-08-15",
      title: {
        id: "Versi 1.0.46",
        en: "Version 1.0.46",
      },
      changes: {
        id: [
          "[UI] Perbaikan teks judul Catatan Rilis & Riwayat Pembaruan.",
          "[UI] Badge versi terkini disinkronkan otomatis.",
        ],
        en: [
          "[UI] Fixed release notes & changelog title rendering in i18n dictionary.",
          "[UI] Synchronized dynamic latest version badge.",
        ],
      },
    },
    {
      version: "1.0.45",
      date: "2026-08-15",
      title: {
        id: "Versi 1.0.45",
        en: "Version 1.0.45",
      },
      changes: {
        id: [
          "[PERBAIKAN] Kestabilan restart updater.",
          "[PRIVASI] Menyembunyikan log port WebSocket internal.",
          "[FITUR] Tombol Clear pada System Logger.",
        ],
        en: [
          "[FIX] Updater restart reliability.",
          "[PRIVACY] Silenced internal WebSocket port logs.",
          "[FEATURE] System Logger clear functionality.",
        ],
      },
    },
    {
      version: "1.0.42",
      date: "2026-08-15",
      title: {
        id: "Versi 1.0.42",
        en: "Version 1.0.42",
      },
      changes: {
        id: [
          "[BARU] Integrasi Delta Update pada client updater.",
          "[PERBAIKAN] Penyesuaian pemanggilan nama file nupkg ke Velopack.",
        ],
        en: [
          "[NEW] Delta update client-side support.",
          "[FIX] Accurate nupkg package naming dispatch to Velopack engine.",
        ],
      },
    },
    {
      version: "1.0.41",
      date: "2026-08-15",
      title: {
        id: "Versi 1.0.41",
        en: "Version 1.0.41",
      },
      changes: {
        id: [
          "[BARU] 16 Pilihan Model & Desain OBS Overlay (Compact, Modern, Slider UP, Cyberpunk Neon, Horizontal Ticker, Pill Badges).",
          "[BARU] Splash updater bahasa Inggris terstandarisasi.",
          "[BARU] Kartu dan tombol modal Changelog di Dashboard utama.",
        ],
        en: [
          "[NEW] 16 OBS Overlay Models & Layouts (Compact, Modern, Slider UP, Cyberpunk Neon, Horizontal Ticker, Pill Badges).",
          "[NEW] Standardized English splash updater messages.",
          "[NEW] Dashboard Changelog card and modal popup.",
        ],
      },
    },
    {
      version: "1.0.40",
      date: "2026-08-15",
      title: {
        id: "Versi 1.0.40",
        en: "Version 1.0.40",
      },
      changes: {
        id: [
          "[BARU] Indikator progress download (MB/KB) dan persentase (%) real-time di splash screen.",
        ],
        en: [
          "[NEW] Real-time downloaded data progress counter (MB/KB) and percentage (%) on splash screen.",
        ],
      },
    },
    {
      version: "1.0.39",
      date: "2026-08-15",
      title: {
        id: "Versi 1.0.39",
        en: "Version 1.0.39",
      },
      changes: {
        id: [
          "[DESAIN] Tipografi Montserrat & Poppins ExtraBold 800 modern.",
          "[DESAIN] Smooth vector stroke outline tanpa artefak garis bergerigi.",
          "[LAYOUT] Susunan 2 Kolom Stream compact side-by-side.",
        ],
        en: [
          "[DESIGN] Modern Montserrat & Poppins ExtraBold 800 typography.",
          "[DESIGN] Smooth vector-like text stroke eliminating clipping artifacts.",
          "[LAYOUT] Compact side-by-side 2-column stream layout.",
        ],
      },
    },
    {
      version: "1.0.38",
      date: "2026-08-15",
      title: {
        id: "Versi 1.0.38",
        en: "Version 1.0.38",
      },
      changes: {
        id: [
          "[BARU] Custom Overlay Label untuk mengganti teks nama efek di OBS.",
          "[BARU] Efek 'Tanpa Efek (Hanya Overlay)' untuk gift kustom tanpa memicu efek game GTA SA.",
          "[BARU] OBS Overlay Model Selector di halaman Gift Config.",
        ],
        en: [
          "[NEW] Custom Overlay Label to override effect names in OBS.",
          "[NEW] 'No Effect (Overlay Only)' option for overlay-only gifts without triggering game effects.",
          "[NEW] OBS Overlay Model Selector in Gift Config.",
        ],
      },
    },
  ],
};

async function uploadFile(key, content, contentType) {
  console.log(`[S3 Upload] Uploading ${key}...`);
  const command = new PutObjectCommand({
    Bucket: BUCKET_NAME,
    Key: key,
    Body: typeof content === "string" ? Buffer.from(content, "utf8") : content,
    ContentType: contentType,
  });

  await s3Client.send(command);
  console.log(`[S3 Upload] Successfully uploaded: ${key}`);
}

async function main() {
  try {
    // 1. Sync latestVersion from version.txt or package.json
    const versionTxtPath = path.join(__dirname, "version.txt");
    const activeVersion = fs.existsSync(versionTxtPath)
      ? fs.readFileSync(versionTxtPath, "utf8").trim()
      : JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8")).version;

    let payload = changelogData;

    // If Releases/changelog.json exists locally, use it as primary source
    const releasesDir = path.join(__dirname, "Releases");
    const changelogJsonPath = path.join(releasesDir, "changelog.json");
    if (fs.existsSync(changelogJsonPath)) {
      try {
        const fileContent = JSON.parse(fs.readFileSync(changelogJsonPath, "utf8"));
        if (fileContent.releases && fileContent.releases.length > 0) {
          payload = fileContent;
        }
      } catch (err) {
        console.warn("[S3 Upload] Failed parsing Releases/changelog.json, using script data.");
      }
    }

    if (activeVersion) {
      payload.latestVersion = activeVersion;
    }
    payload.updatedAt = new Date().toISOString();

    const jsonStr = JSON.stringify(payload, null, 2);

    // Save locally to Releases folder as well
    if (fs.existsSync(releasesDir)) {
      fs.writeFileSync(changelogJsonPath, jsonStr);
    }

    // Upload to multiple S3 paths for redundancy & direct access
    await uploadFile("desktop/updates/changelog.json", jsonStr, "application/json");
    await uploadFile("desktop/changelog.json", jsonStr, "application/json");

    console.log("\n[S3 Upload] All changelog assets uploaded to S3 successfully!\n");
  } catch (error) {
    console.error("[S3 Upload] Failed to upload changelog to S3:", error);
    process.exit(1);
  }
}

main();
