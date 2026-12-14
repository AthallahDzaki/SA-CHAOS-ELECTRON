# Changelog - SA-CHAOS Desktop

All notable changes and release notes for **SA-CHAOS Desktop** are documented in this file.

---

## [1.0.94] - 2026-12-10

### Added
- **Traffic Density & EntryInfo Pool Patch (GTA SA:DE)**:
  - Pengaturan kepadatan lalu lintas (*Traffic Density*) secara live di halaman **General Config** (V1 & V2) dengan preset cepat (*Vanilla Default*, *Lively / Ramai*, *Max Traffic*, *Extreme Jam / Macet*) serta slider kustom (`5 - 150`) yang tersinkronisasi langsung ke game dan `ChaosMod/config.ini`.
  - Pengaturan **EntryInfo Pool Patch** (`600 - 16384`) lengkap dengan peringatan performa & stabilitas untuk mencegah crash saat kepadatan kendaraan tinggi.
- **Deteksi & Perbaikan Otomatis Port Game (WinNAT Auto-Repair)**:
  - Deteksi otomatis apabila port koneksi game terhalang oleh Windows (`EACCES` / WinNAT) tanpa menyebabkan aplikasi crash, disertai dialog perbaikan otomatis 1-klik melalui izin Administrator (UAC).
- **Dukungan Skip Mission GTA SA:DE V1.0.0**:
  - Menambahkan dukungan *Skip Mission* khusus untuk GTA San Andreas: Definitive Edition versi V1.0.0 (`1.0.0.14718`).

### Fixed & Improved
- **Kompatibilitas TikTok Live Connector v2.5+**:
  - Normalisasi event *TikTok Live Connector* (Protobuf v3) agar event chat, gift, like, follow, share, dan member berjalan lebih stabil dan konsisten di Custom Connector.
- **Penanganan File Terkunci pada Updater (`EBUSY` Lock Handling)**:
  - Mekanisme retry otomatis dan penggantian file tertunda (`.old`) saat memperbarui file mod yang sedang terkunci oleh game, pembaruan paksa file konfigurasi CLEO, serta pembersihan otomatis file backup lawas.
- **Perbaikan Efek & Stabilitas Mod Game (GTA SA:DE)**:
  - Memperbaiki pemulihan status otomatis untuk efek *Flood* dan *ActorScale* saat durasi efek berakhir.
  - Peningkatan stabilitas efek *Rocket* serta perbaikan crash saat melakukan *hot-reload* mod.
- **Debug Menu Random Exclusion**:
  - Tombol *Random Effect* di halaman Debug Menu kini turut menghormati daftar pengecualian (*Random Effect Exclusion*).

---

## [1.0.88] - 2026-11-19

### Fixed
- **Gift Immune Mode & NotForPublicRoads Matching**:
  - Menambahkan `"immune"` ke `isSpecialRunEffect` di `local-config.js` (serta dukungan penuh di `/setgift`, `/handle-saweria-config`, `tiktok.js`, dan `replacement.js`) agar konfigurasi gift ke `Immune` tidak terhapus oleh `reconcileWithEffects`.
  - Memperbaiki pencocokan efek di `gift-config` (V1 & V2), `overlay/gift`, `combo-config`, `tiktok.js`, dan `replacement.js` agar tidak mencocokkan `description === undefined` ke efek tanpa deskripsi (`NotForPublicRoads`), serta merapikan sinkronisasi opsi Select2 pada Gift Config.
- **Spinwheel Custom Label Persistence**:
  - Memperbaiki bug di `reconcileWithEffects` yang menimpa `custom_label` dan mengembalikan `name` irisan Spinwheel ke nama bawaan efek saat sinkronisasi efek atau restart aplikasi.
  - Memperbarui `/handle-spinwheel-config` agar menormalisasi `custom_label`, menyimpan ke file per-produk (`saveSpinwheelConfig`), dan tidak membuang irisan jika cache efek lokal masih kosong.
  - Memperbaiki halaman `/v2/spinwheel-config` (endpoint pemuatan `/config/spinwheel-effects`, tombol ubah label kustom, serta pembaruan state dari respons server) dan memastikan pratinjau roda serta overlay OBS memprioritaskan `custom_label`.

---

## [1.0.87] - 2026-11-17

### Added
- **Random Effect Exclusion Configuration Page**:
  - Halaman baru `/random-exclusion` pada antarmuka konfigurasi untuk mengatur daftar efek Chaos yang dikecualikan (*blacklist/exclusion*) dari sistem pemilihan acak.
  - Efek yang dikecualikan tidak akan pernah terpilih saat penonton mengirim TikTok Gift dengan aksi **"Random Effect"**, donasi Saweria acak, polling voting live penonton, maupun siklus timer Chaos berkala.
  - Dilengkapi statistik real-time (*Total Efek, Efek Aktif/Eligible, Efek Dikecualikan*), pencarian instan, filter kategori, dan status acak.
  - Fitur **Preset Cepat**: 1-klik mengecualikan efek berisiko *Game-Breaking / Crash / Suicide*, bulk pengecualian/perizinan hasil filter, dan tombol reset.
  - **Dukungan Multi-Game**: Konfigurasi pengecualian otomatis tersimpan secara mandiri dan aman saat berpindah profil game (GTA SA:DE, GTA SA Classic, GTA VC:DE).

---

## [1.0.86] - 2026-11-15

### Added
- **Hardened Security**:
  - Peningkatan lapisan proteksi dan keamanan komunikasi data antara aplikasi desktop dan game mod client (Definitive Edition) untuk mencegah manipulasi data serta injeksi payload tidak sah.
- **Server-Side Dynamic Parameters (GTA SA Definitive Edition)**:
  - Dukungan parameter dinamis dari server untuk efek khusus GTA San Andreas: Definitive Edition (seperti Tornado dan Hujan Mobil / Rain of Cars) dengan pengaturan radius hisap, kekuatan gravitasi jatuh, interval drop, dan variasi model kendaraan langsung dari server.
- **Peningkatan Mesin Updater (Streaming Download & Channel Switch)**:
  - Unduhan pembaruan Velopack kini menggunakan mekanisme streaming Axios dengan kalkulasi kecepatan transfer data real-time (MB/s) dan visualisasi progres yang lebih presisi.
  - Peningkatan fleksibilitas peralihan channel update (Release & Beta) dengan deteksi versi cerdas dan fallback otomatis.
  - Penambahan mekanisme resolusi dan ekstraksi darurat installer helper (`Update.exe` / `Squirrel.exe`).
- **AutoUpdater Client & Desktop Synchronizer**:
  - AutoUpdater mod kini otomatis mengecek dan menyinkronkan aplikasi desktop SA-CHAOS ke versi terbaru sebelum game dijalankan.
  - Pembersihan otomatis file mod lawas (`Chaos-DE.js`) guna menjaga kompatibilitas runtime game.

---

## [1.0.82] - 2026-11-12

### Added
- **Konfigurasi Multi-Product Terisolasi (Multi-Product Safe Storage)**:
  - Fitur penyimpanan konfigurasi Gift, Goal, dan Spinwheel independen per game (`gifts_SA-CHAOS-DE.json`, `gifts_SA-CHAOS-VICECITY.json`, `gifts_SA-CHAOS-CLASSIC.json`).
  - Saat beralih antara GTA San Andreas Definitive Edition (`SA-DE`), GTA Vice City Definitive Edition (`VC-DE`), atau GTA San Andreas Classic (`SA Classic`), seluruh mapping Gift yang sudah diatur di game sebelumnya disimpan secara otomatis dan tidak akan terhapus ataupun hilang.
  - Saat berpindah game kembali, seluruh konfigurasi Gift game tersebut dimuat dan dipulihkan secara instan ke `gifts.json` dan antarmuka konfigurasi.
- **Interactive Multi-Product Game Switcher**:
  - Panel pengalih produk instan di halaman **Gift Config**, **Combo Config**, dan **General Settings** dengan konfirmasi aman SweetAlert2 dan sinkronisasi real-time.
  - Profil game aktif kini ditampilkan di header aplikasi (`LegacyShell`) dengan status profil produk.
  - Deteksi otomatis executable `ViceCity.exe` pada file dialog pemilihan direktori game (`select-gta-path` & `change-gta-path`).
- **Endpoint Bridge `/config/switch-product`, `/config/set-product`, dan `/config/products`**:
  - Endpoint baru untuk beralih profil game secara dinamis melalui REST API Bridge.

---

## [1.0.79] - 2026-11-11

### Added
- **GTA Vice City Definitive Edition Standalone Product Support (`SA-CHAOS-VICECITY`)**:
  - Full standalone product support for GTA Vice City: The Definitive Edition (GTA VC DE) in the SA-CHAOS ecosystem, featuring custom neon/magenta UI accents.
  - Dedicated effect endpoint resolver linking to GitHub branch `vicecity` and dynamic custom product license handling.
- **TikTok Custom Connector Beta & Dual Provider Architecture**:
  - High-performance WebSocket live integration connected to custom backend (Los Santos Server).
  - Secure AES-256 encrypted session storage (`tiktok-auth-session.json`) with automated JWT token acquisition and management.
  - In-app TikTok live cookie capture tool (`capture-cookies`) with seamless IndoFinity fallback mechanism.
- **Smart Live Room Status Monitor**:
  - Real-time preflight detection of streamer LIVE / OFFLINE states with automatic WebSocket reconnection and event deduplication.
- **Velopack Dual-Channel (Release & Beta)**:
  - In-app update channel selector in General Settings allowing instant switching between `Release` (Stable) and `Beta` (Early Features) feeds with background sync.
- **P2P DecentraUpdate Integration**:
  - Multi-channel Velopack bridge support, cryptographic Ed25519 index verification, and automated updater loop recovery tools (`fixer-script.ps1`, `patch-updater.bat`).

---

## [1.0.67] - 2026-11-07

### Added
- **P2P Updater Health Check & Live Readiness**:
  - Real-time P2P status monitor and interactive "Test P2P Readiness" tool in General Config to test IPv6 Dual-Stack, IPv4, and VPS Seeder reachability.
- **Fast Delta Update Engine**:
  - Fixed slow ~200 KB/s download bottleneck by prioritizing lightweight Delta packages (~791 KB) over full 169 MB downloads, speeding up updates by 99.5%.
- **Dual Seeding P2P (Full & Delta)**:
  - DecentraUpdate seeder daemon now seeds both Delta and Full packages simultaneously across IPv6/IPv4 nodes.
- **Integrated In-App Changelog**:
  - Interactive release notes card and modal dialog inside the desktop application dashboard.

---

## [1.0.61] - 2026-10-07

### Added
- **New Vote Config Page (`/vote-config`)**:
  - Dedicated desktop UI page to configure and monitor TikTok Live Voting.
  - Real-time live vote monitor with countdown timers, vote percentage bars, and quick test controls (*Start Voting Now* & *Reset Vote Round*).
  - OBS Browser Source overlay integration (`http://localhost:9001/overlay/vote` or official HTTPS URLs), configurable display styles (*Bars* or *Cards*), cooldown auto-hide, chime/fanfare audio effects, and scaling.
- **Configurable Gift Vote Points (+X Points)**:
  - **Quick Preset Slots 1, 2, 3**: Map gifts directly to Option #1 (Rose), Option #2 (Coffee), and Option #3 (GG) with custom bonus (+X) points.
  - **Custom Gift Point Rules Table**: Add point rules for any TikTok gift (Whale, Lion, Doughnut, etc.) with targeted options:
    - *Option #1*, *Option #2*, or *Option #3*.
    - *Follow Viewer's Chat Vote (User's Pick)*: Gift automatically boosts the option previously chosen by the viewer in chat.
    - *Distribute to All Options*.
  - Streak Combo Multiplier: Option to multiply points by the gift streak/count.
  - Basic vote settings: Vote On/Off toggle, vote duration & cooldown (seconds), chat vote points (#1, #2, #3), and repeat gift allowance.
- **Debug Menu (In-Game Effect Debugger)**:
  - New `/debug-menu` page to execute any Chaos Mod effect directly into GTA San Andreas.
  - Custom duration slider, randomizer trigger, and 6 one-click preset buttons (*Fly Away*, *Explosions*, *Rainbow Car*, *Super Speed*, *Low Gravity*, *Mega Punch*).
  - Live execution history log.
  - Positioned at the **very bottom** of the sidebar menu.
- **Tutorial Page Updates**:
  - Comprehensive guide updates for new features: Spinning Wheel, Game Mod AutoUpdater, TikTok Live Voting & Gift Points (+X Pts), Gift Combo Streaks, IndoFinity Gateway, and Debug Menu.

### Fixed
- **Safe Legacy Mod Cleanup in AutoUpdater**:
  - Automatic removal of obsolete `Chaos-DE.js` in GTA SA Definitive Edition game folder during update/install.
  - Strict preservation of active `Chaos-DE[mem].js` to prevent accidental deletion or overwrite.
- **Vote Round Reset Bug**:
  - Fixed voter ID reset (`votePickerUID` & `votePickerExclusiveUID`) at the end of each round so viewers can participate in subsequent rounds without lockouts.

---

## [1.0.59] - 2026-09-24

### Added
- **Discord Rich Presence (Classic & Definitive Edition)**:
  - Discord Rich Presence integration on SA-Chaos Classic (`TrilogyChaosMod.SA.asi`) and Definitive Edition (`CleoWebSocket64.cleo`).
  - Playtime elapsed tracking and mod artwork.
  - Dynamic **"Live Now!"** button linking directly to the streamer's TikTok profile.
  - **"Want to Buy?"** button directing to the official mod website.
- **TOS & Revenue Tracking Info Updates**:
  - First-time installation detection displaying an interactive modal for Terms of Service (TOS) and TikTok Diamond/Coin revenue tracking transparency, with a quick-access "TOS & Revenue" button on the Dashboard.
- **Spinning Wheel Platform Selector & Custom Labels**:
  - Support for OBS Studio vs TikTok LIVE Studio platform selection with setup guides and custom label naming for individual wheel effect slices.

### Improved
- **System Stability Improvements**:
  - Improved background communication reliability and game client synchronization optimizations.

---

## [1.0.56] - 2026-09-08

### Added
- **Native Mod Hash Checker**:
  - Direct integrity and version verification of game mod files (Classic / DE) in Electron using SHA-256 and MD5 hashing.
- **Auto Sync & Safe Extraction**:
  - Dashboard Auto Updater now updates game mod files natively via Electron while preserving existing audio and token files.

### Fixed
- **AutoUpdater JSON Redirection Error**:
  - Migrated all updater communication endpoints to HTTPS to eliminate Cloudflare 301 HTML redirect parsing errors.

---

## [1.0.52] - 2026-09-07

### Added
- **Modern Spinning Wheel OBS Overlay**:
  - Transparent Browser Source overlay (`/overlay/spinwheel`) with smooth canvas animation, Web Audio SFX (ticking & fanfare), confetti particles, and real-time winner announcement.
- **Multi-Trigger Wheel of Fortune**:
  - Wheel can be spun via TikTok Gifts (Spinning Wheel effect), chat commands (`!spin`, `!putar`, `!dospin`), Saweria donations, or manual Test Spin button in the app.
- **Live Canvas Preview & Wheel Management**:
  - Interactive preview canvas in Spinwheel Config, spin duration & audio controls, auto-hide mode, per-row table delete, and OBS link generator.
- **Per-Gift Custom Duration**:
  - Configure individual duration for each TikTok gift in Gift Config, with automatic fallback to global duration.
- **Combo Delay Setting**:
  - Adjustable delay interval (Chain Delay ms) between combo chain effects in General Settings.
- **Full Internationalization (i18n) Support**:
  - Complete Indonesian & English localization for Spinwheel Config, slice tables, and overlay winner announcements.
