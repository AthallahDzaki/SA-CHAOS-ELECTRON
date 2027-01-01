import { app, BrowserWindow, ipcMain, Tray, Menu, nativeImage, shell, dialog } from 'electron';
import { VelopackApp } from 'velopack';

VelopackApp.build().run();

process.on('uncaughtException', (error) => {
  if (error && (error.code === 'EACCES' || error.code === 'EADDRINUSE') && error.syscall === 'listen') {
    console.warn(`[Main] Warning: Could not bind to port ${error.port || ''} (${error.message}). Continuing on other ports.`);
    return;
  }
  console.error('[Main] Uncaught Exception:', error);
});

import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { StartServer } from './server/index.js';
import { setupIpcHandlers } from './ipc-handlers.js';
import { GeneralConfig } from './server/shared.js';
import { pesEngineService } from './pes/pesEngineService.js';
import { initElectronTamperMonitor, stopElectronTamperMonitor } from './security/tamperReporter.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let mainWindow;
let tray;
let activePort = 9001;

function getActivePort() {
  return activePort;
}

function createWindow() {
  const iconPath = path.join(__dirname, '..', 'favicon', 'favicon.ico');
  let buildTimeTitle = "";
  try {
    buildTimeTitle = " | Build: " + fs.readFileSync(path.join(__dirname, 'build-time.txt'), 'utf8').trim();
  } catch (e) {
    buildTimeTitle = " | Dev";
  }

  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    title: "SA-CHAOS Dashboard" + buildTimeTitle,
    icon: iconPath,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true
    }
  });

  global.mainWindowInstance = mainWindow;

  mainWindow.on('closed', () => {
    if (global.mainWindowInstance === mainWindow) {
      global.mainWindowInstance = null;
    }
  });

  const appMenu = Menu.buildFromTemplate([
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' }
      ]
    }
  ]);
  Menu.setApplicationMenu(appMenu);

  // URL loading is now handled after StartServer resolves in app.whenReady()

  const isLocalUrl = (targetUrl) => {
    if (!targetUrl || typeof targetUrl !== 'string') return false;
    return targetUrl.startsWith(`http://localhost:${activePort}`) ||
           targetUrl.startsWith(`http://127.0.0.1:${activePort}`) ||
           targetUrl.startsWith('file://');
  };

  // Intercept external links to open in default browser
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http') && !isLocalUrl(url)) {
      shell.openExternal(url);
      return { action: 'deny' };
    }
    return { action: 'allow' };
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (url.startsWith('http') && !isLocalUrl(url)) {
      event.preventDefault();
      shell.openExternal(url);
    }
  });

  mainWindow.on('close', (event) => {
    if (!app.isQuitting) {
      if (GeneralConfig.General.MinimizeToTray) {
        event.preventDefault();
        mainWindow.hide();
      } else {
        app.quit();
      }
    }
    return false;
  });
}

function createTray() {
  const trayIconPath = path.join(__dirname, '..', 'favicon', 'favicon-32x32.png');
  const icon = nativeImage.createFromPath(trayIconPath);
  tray = new Tray(icon);
  const contextMenu = Menu.buildFromTemplate([
    { label: 'Show App', click: () => { if (mainWindow) mainWindow.show(); } },
    { type: 'separator' },
    { label: 'Quit', click: () => { app.isQuitting = true; app.quit(); } }
  ]);
  tray.setToolTip('SA-CHAOS Server');
  tray.setContextMenu(contextMenu);
  
  tray.on('click', () => {
    mainWindow.isVisible() ? mainWindow.hide() : mainWindow.show();
  });
}

async function checkBlockedPorts(win) {
  if (process.platform !== 'win32') return;
  setTimeout(async () => {
    if (global.failedConnectorPorts && global.failedConnectorPorts.length > 0) {
      const blocked = global.failedConnectorPorts.filter(p => p.code === 'EACCES');
      if (blocked.length > 0 && win && !win.isDestroyed()) {
        const portNames = blocked.map(b => `${b.mapping.name} (Port ${b.mapping.port})`).join(', ');
        try {
          const choice = await dialog.showMessageBox(win, {
            type: 'warning',
            title: 'Port Game Terhalang (Windows)',
            message: `Koneksi game untuk ${portNames} sedang terhalang oleh sistem Windows (WinNAT).`,
            detail: 'Apakah Anda ingin memperbaikinya secara otomatis sekarang?\n\nCatatan: Windows akan memunculkan konfirmasi izin Administrator (UAC). Klik "Yes" pada jendela tersebut untuk membuka kembali port.',
            buttons: ['Perbaiki Otomatis', 'Nanti Saja'],
            defaultId: 0,
            cancelId: 1
          });
          if (choice.response === 0) {
            const { repairWinNATAndRetry } = await import('./server/index.js');
            await repairWinNATAndRetry();
          }
        } catch (e) {
          console.warn('[Main] Error showing blocked port dialog:', e.message);
        }
      }
    }
  }, 2500);
}

const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      if (!mainWindow.isVisible()) mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    // 1. Show splash screen first
    const splash = new BrowserWindow({
      width: 400,
      height: 450,
      frame: false,
      transparent: true,
      alwaysOnTop: true,
      backgroundColor: '#00000000',
      icon: path.join(__dirname, '..', 'favicon', 'favicon.ico'),
      webPreferences: {
        nodeIntegration: true,
        contextIsolation: false
      }
    });
    
    await splash.loadFile(path.join(__dirname, 'splash.html'));

    // 2. Run auto-updater (skip when running from local win-unpacked build)
    const { runVelopackUpdater, isRunningFromWinUnpacked } = await import('./server/updater.js');
    if (!isRunningFromWinUnpacked()) {
      await new Promise((resolve) => {
        // runVelopackUpdater(serverVersion, productCode, onProgress, onComplete)
        runVelopackUpdater(app.getVersion(), "SA-CHAOS", 
          (progress) => {
            if (!splash.isDestroyed()) splash.webContents.send('updater-message', progress);
          },
          (applied) => {
            resolve(); // Resolves if no update or if error (if updated, app will restart automatically)
          }
        );
      });
    } else {
      console.log('[Updater] Detected win-unpacked build — skipping startup auto-updater.');
    }

    if (!splash.isDestroyed()) {
      splash.close();
    }

    // 3. Normal startup continues
    setupIpcHandlers(ipcMain, mainWindow, getActivePort);
    createWindow();
    createTray();
    initElectronTamperMonitor(mainWindow);
    
    // Start the SA-CHAOS background server
    StartServer().then((port) => {
      activePort = port;
      // Load the React app from the local express server only after server is fully started
      if (mainWindow) {
        mainWindow.loadURL(`http://localhost:${port}/v2`);
        checkBlockedPorts(mainWindow);
      }
    }).catch(console.error);
    
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });
}

let pesCleanupStarted = false;
let pesCleanupDone = false;
app.on('before-quit', (event) => {
  stopElectronTamperMonitor();
  if (global.TikTokProviderManager && typeof global.TikTokProviderManager.dispose === 'function') {
    global.TikTokProviderManager.dispose();
  }
  // Cleanup already finished (this is the re-triggered quit) → let it proceed.
  if (pesCleanupDone) return;
  // Hold the quit until the sidecar (and its PyInstaller child) is actually killed;
  // otherwise the process exits before taskkill runs and the sidecar is orphaned.
  event.preventDefault();
  if (pesCleanupStarted) return;
  pesCleanupStarted = true;
  const forceExit = setTimeout(() => {
    pesCleanupDone = true;
    app.exit(0);
  }, 4000);
  pesEngineService.dispose()
    .catch((err) => {
      console.warn('[Main] Error disposing PES engine service on quit:', err?.message || err);
    })
    .finally(() => {
      clearTimeout(forceExit);
      pesCleanupDone = true;
      app.quit();
    });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
