import { dialog, app, safeStorage } from 'electron';
import fs from 'fs';
import path from 'path';
import { launchIndofinityApp } from './server/indofinity.js';
import { captureTikTokCookies } from './server/tiktok-cookie.js';
import { globalTikTokAuthManager } from './server/tiktok-auth-session.js';
import { resolveUpdateChannel, checkAndSyncDesktopApp } from './server/updater.js';
import { GeneralConfig, writeJson, APP_DATA_ROOT } from './server/shared.js';
import { refreshSigningServers, getSigningServersList, resolveSigningServer } from './server/signing-servers-registry.js';
import {
  getGlobalP2PStatus,
  updateGlobalP2PConfig,
  getGlobalP2POrchestrator,
  probeP2PReadiness
} from './server/p2p/index.js';
import { pesLicenseService } from './pes/pesLicenseService.js';
import { pesEngineService } from './pes/pesEngineService.js';
import { getRegistrySnapshot } from './pes/sidecarRegistry.js';

export function setupIpcHandlers(ipcMain, mainWindow, getPort) {
  const resolvePort = () => (typeof getPort === 'function' ? getPort() : (getPort || 9001));

  // Generic bridge proxy for GET requests
  ipcMain.handle('bridge:get', async (event, path) => {
    try {
      const port = resolvePort();
      const response = await fetch(`http://localhost:${port}${path}`);
      if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
      return await response.json();
    } catch (error) {
      console.error(`Error in bridge:get for ${path}:`, error);
      return { error: error.message };
    }
  });

  // Generic bridge proxy for POST Form requests
  ipcMain.handle('bridge:postForm', async (event, { path, data }) => {
    try {
      const port = resolvePort();
      const formParams = new URLSearchParams(data);
      const response = await fetch(`http://localhost:${port}${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        body: formParams
      });
      if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
      return await response.json();
    } catch (error) {
      console.error(`Error in bridge:postForm for ${path}:`, error);
      return { error: error.message };
    }
  });

  ipcMain.handle('dialog:select-file', async (event) => {
    const result = await dialog.showOpenDialog(mainWindow, {
      properties: ['openFile'],
      filters: [{ name: 'Executables', extensions: ['exe'] }]
    });
    if (!result.canceled && result.filePaths.length > 0) {
      return result.filePaths[0];
    }
    return 'empty';
  });

  ipcMain.handle('app:get-version', () => {
    return app.getVersion();
  });

  ipcMain.handle('app:launch-indofinity', async () => {
    return launchIndofinityApp();
  });

  ipcMain.handle('ui:get-version', () => {
    return 'v1';
  });

  ipcMain.handle('ui:set-version', () => {
    return 'v1';
  });

  ipcMain.handle('p2p:get-status', async () => {
    try {
      return { status: 'success', p2p: getGlobalP2PStatus() };
    } catch (error) {
      return { status: 'error', message: error.message };
    }
  });

  ipcMain.handle('p2p:set-config', async (_event, payload) => {
    try {
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new Error('Invalid P2P config payload');
      }
      const allowed = {};
      if (typeof payload.p2pUpdaterConsentAccepted === 'boolean') {
        allowed.p2pUpdaterConsentAccepted = payload.p2pUpdaterConsentAccepted;
      }
      if (typeof payload.p2pUpdaterEnabled === 'boolean') {
        allowed.p2pUpdaterEnabled = payload.p2pUpdaterEnabled;
      }
      if (typeof payload.p2pSeedingEnabled === 'boolean') {
        allowed.p2pSeedingEnabled = payload.p2pSeedingEnabled;
      }
      if (typeof payload.p2pMaxUploadKBps === 'number' && Number.isFinite(payload.p2pMaxUploadKBps)) {
        allowed.p2pMaxUploadKBps = payload.p2pMaxUploadKBps;
      }
      if (typeof payload.p2pMaxCacheMB === 'number' && Number.isFinite(payload.p2pMaxCacheMB)) {
        allowed.p2pMaxCacheMB = payload.p2pMaxCacheMB;
      }
      if (Array.isArray(payload.p2pBootstrapMultiaddrs)) {
        allowed.p2pBootstrapMultiaddrs = payload.p2pBootstrapMultiaddrs.filter((m) => typeof m === 'string');
      }
      const snapshot = await updateGlobalP2PConfig(allowed);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('p2p:status-changed', snapshot);
      }
      return { status: 'success', p2p: snapshot };
    } catch (error) {
      return { status: 'error', message: error.message };
    }
  });

  ipcMain.handle('p2p:cancel-download', async () => {
    try {
      const cancelled = getGlobalP2POrchestrator().cancelP2PAndFallbackToS3();
      const snapshot = getGlobalP2PStatus();
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('p2p:status-changed', snapshot);
      }
      return { status: 'success', cancelled, p2p: snapshot };
    } catch (error) {
      return { status: 'error', message: error.message };
    }
  });

  ipcMain.handle('p2p:check-readiness', async () => {
    try {
      const result = await probeP2PReadiness();
      return { status: 'success', readiness: result };
    } catch (error) {
      return { status: 'error', message: error.message };
    }
  });

  ipcMain.handle('tiktok:capture-cookies', async () => {
    try {
      return await captureTikTokCookies(mainWindow);
    } catch (error) {
      return { status: 'error', message: error.message };
    }
  });

  ipcMain.handle('tiktok:get-provider-status', async () => {
    try {
      if (global.TikTokProviderManager) {
        await global.TikTokProviderManager.refreshSigningServers({ timeoutMs: 2500 }).catch(() => {});
        return { status: 'success', data: global.TikTokProviderManager.getStatus() };
      }
      await refreshSigningServers({ timeoutMs: 2500 }).catch(() => {});
      const srv = resolveSigningServer();
      return {
        status: 'success',
        data: {
          selectedProvider: 'custom_beta',
          defaultProvider: 'custom_beta',
          fallbackProvider: 'indofinity',
          channel: 'SA-CHAOS Signer (Default)',
          signingServer: srv.name,
          signingServerId: srv.id,
          signingServerUrl: srv.url,
          availableSigningServers: getSigningServersList(),
          autoFallbackEnabled: true,
          fallbackActive: false,
        },
      };
    } catch (error) {
      return { status: 'error', message: error.message };
    }
  });

  ipcMain.handle('tiktok:switch-provider', async (_event, provider) => {
    try {
      const clean = String(provider).toLowerCase() === 'indofinity' ? 'indofinity' : 'custom_beta';
      if (global.TikTokProviderManager) {
        await global.TikTokProviderManager.setProvider(clean);
      }
      return {
        status: 'success',
        provider: clean,
        data: global.TikTokProviderManager ? global.TikTokProviderManager.getStatus() : null,
      };
    } catch (error) {
      return { status: 'error', message: error.message };
    }
  });

  ipcMain.handle('tiktok:update-provider-config', async (_event, payload = {}) => {
    try {
      if (global.TikTokProviderManager) {
        if (payload.signingServer !== undefined) {
          const res = global.TikTokProviderManager.setSigningServer(payload.signingServer);
          if (!res.ok) return { status: 'error', message: res.message };
        }
        if (payload.autoFallbackEnabled !== undefined) {
          global.TikTokProviderManager.setAutoFallback(Boolean(payload.autoFallbackEnabled));
        }
        if (payload.provider !== undefined) {
          const clean = String(payload.provider).toLowerCase() === 'indofinity' ? 'indofinity' : 'custom_beta';
          await global.TikTokProviderManager.setProvider(clean);
        }
        return { status: 'success', data: global.TikTokProviderManager.getStatus() };
      }
      return { status: 'error', message: 'TikTokProviderManager is not initialized.' };
    } catch (error) {
      return { status: 'error', message: error.message };
    }
  });

  ipcMain.handle('tiktok:retry-signer', async () => {
    try {
      if (global.TikTokProviderManager) {
        const data = await global.TikTokProviderManager.retryPrimarySigner();
        return { status: 'success', data };
      }
      return { status: 'error', message: 'TikTokProviderManager is not initialized.' };
    } catch (error) {
      return { status: 'error', message: error.message };
    }
  });

  ipcMain.handle('tiktok:logout', async () => {
    try {
      await globalTikTokAuthManager.clearSession();
      if (global.TikTokProviderManager && global.TikTokProviderManager.getProvider() === 'custom_beta') {
        global.TikTokProviderManager.customConnector.disconnect();
      }
      return { status: 'success' };
    } catch (error) {
      return { status: 'error', message: error.message };
    }
  });

  ipcMain.handle('updater:get-channel', async () => {
    try {
      const channel = resolveUpdateChannel(GeneralConfig);
      return {
        status: 'success',
        channel,
        channels: [
          {
            id: 'release',
            name: 'Release (Stable)',
            description: 'Channel rilis resmi stabil, direkomendasikan untuk live streaming sehari-hari.'
          },
          {
            id: 'beta',
            name: 'Beta (Fitur Lebih Awal)',
            description: 'Channel pengujian awal dengan fitur terbaru lebih cepat. Tidak menjamin kestabilan dan mungkin mengandung error.'
          }
        ]
      };
    } catch (error) {
      return { status: 'error', message: error.message };
    }
  });

  ipcMain.handle('updater:set-channel', async (_event, targetChannel) => {
    try {
      const target = String(targetChannel).trim().toLowerCase() === 'beta' ? 'beta' : 'release';
      if (!GeneralConfig.General) GeneralConfig.General = {};
      GeneralConfig.General.UpdateChannel = target;
      writeJson(path.join(APP_DATA_ROOT, 'config.json'), GeneralConfig);

      try {
        const orch = getGlobalP2POrchestrator();
        if (orch && typeof orch.updateConfig === 'function') {
          await orch.updateConfig({ channel: target === 'beta' ? 'beta' : 'win' });
        }
      } catch (err) {
        console.warn('[IPC] Channel update to P2P orchestrator warning:', err.message);
      }

      mainWindow.webContents.send('updater:channel-changed', target);
      // Trigger background check for updates under the newly selected channel
      checkAndSyncDesktopApp(false).catch((err) => {
        console.warn('[IPC] Desktop update check error on channel switch:', err.message);
      });

      return { status: 'success', channel: target };
    } catch (error) {
      return { status: 'error', message: error.message };
    }
  });

  // Repair WinNAT blocked ports (e.g. 55992) via UAC
  ipcMain.handle('system:repair-winnat-ports', async () => {
    try {
      const { repairWinNATAndRetry } = await import('./server/index.js');
      return await repairWinNATAndRetry();
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  // Get currently blocked connector ports
  ipcMain.handle('system:get-failed-ports', async () => {
    return global.failedConnectorPorts || [];
  });

  // ================= SA CHAOS PES SERIES IPC =================
  const sendToRenderer = (channel, payload) => {
    const win = global.mainWindowInstance || mainWindow;
    if (win && !win.isDestroyed() && win.webContents) {
      win.webContents.send(channel, payload);
    }
  };

  pesLicenseService.removeAllListeners('changed');
  pesLicenseService.on('changed', (licenseState) => {
    sendToRenderer('pes:license-changed', licenseState);
  });

  pesEngineService.removeAllListeners('state');
  pesEngineService.removeAllListeners('status');
  pesEngineService.removeAllListeners('timers');
  pesEngineService.removeAllListeners('reload');
  pesEngineService.removeAllListeners('log');

  pesEngineService.on('state', (engineState) => {
    sendToRenderer('pes:engine-state-changed', engineState);
  });
  pesEngineService.on('status', (status) => {
    sendToRenderer('pes:status-changed', status);
  });
  pesEngineService.on('timers', (timers) => {
    sendToRenderer('pes:timers-updated', timers);
  });
  pesEngineService.on('reload', (reloadStatus) => {
    sendToRenderer('pes:reload-status', reloadStatus);
  });
  pesEngineService.on('log', (entry) => {
    sendToRenderer('pes:log', entry);
  });

  ipcMain.handle('pes:get-registry', async () => {
    return { ok: true, registry: getRegistrySnapshot() };
  });

  ipcMain.handle('pes:get-hwid', async (_event, forceRefresh = false) => {
    return { ok: true, ...pesLicenseService.getHwidInfo(Boolean(forceRefresh)) };
  });

  ipcMain.handle('pes:get-license-state', async () => {
    return { ok: true, license: pesLicenseService.getState() };
  });

  ipcMain.handle('pes:verify-login', async (_event, payload) => {
    const owner = typeof payload === 'string' ? payload : payload?.owner;
    const product = typeof payload === 'object' && payload ? (payload.product || payload.productId || '') : '';
    return await pesLicenseService.verifyLogin(owner, product);
  });

  ipcMain.handle('pes:verify-product', async (_event, payload) => {
    return await pesLicenseService.verifyProduct(payload?.productId || payload?.product, payload?.owner);
  });

  ipcMain.handle('pes:logout', async () => {
    await pesEngineService.stopSidecar({ disconnectWs: true, waitRestoreMs: 250 });
    return { ok: true, license: pesLicenseService.logout() };
  });

  ipcMain.handle('pes:get-engine-state', async () => {
    return {
      ok: true,
      engine: pesEngineService.getState(),
      license: pesLicenseService.getState(),
    };
  });

  ipcMain.handle('pes:start-product', async (_event, payload) => {
    const productId = typeof payload === 'string' ? payload : payload?.productId;
    const skipSpawnIfMissing = Boolean(payload?.skipSpawnIfMissing);
    const forceRestart = Boolean(payload?.forceRestart);
    return await pesEngineService.startProduct(productId, { skipSpawnIfMissing, forceRestart });
  });

  ipcMain.handle('pes:stop-sidecar', async () => {
    return await pesEngineService.stopSidecar({ disconnectWs: true, waitRestoreMs: 500 });
  });

  ipcMain.handle('pes:download-sidecar', async (_event, payload) => {
    const productId = typeof payload === 'string' ? payload : payload?.productId;
    const forceDownload = Boolean(payload?.forceDownload);
    return await pesEngineService.ensureSidecarBinary(productId, { forceDownload });
  });

  ipcMain.handle('pes:send-effect', async (_event, payload) => {
    return pesEngineService.sendEffect(payload || {});
  });

  ipcMain.handle('pes:cancel-timer', async (_event, group) => {
    return pesEngineService.cancelTimer(typeof group === 'string' ? group : group?.group);
  });

  ipcMain.handle('pes:clear-timers', async () => {
    return pesEngineService.clearTimers();
  });

  ipcMain.handle('pes:set-game-path', async (_event, payload) => {
    return pesEngineService.setGamePath(payload?.productId, payload?.path);
  });

  ipcMain.handle('pes:reload-game', async (_event, payload) => {
    return pesEngineService.reloadGame(typeof payload === 'string' ? payload : payload?.path);
  });

  ipcMain.handle('pes:launch-game', async (_event, payload) => {
    const productId = typeof payload === 'string' ? payload : payload?.productId;
    return await pesEngineService.launchGame(productId);
  });

  ipcMain.handle('pes:set-sidecar-dir', async (_event, dirPath) => {
    return { ok: true, engine: pesEngineService.setSidecarDir(dirPath) };
  });

  ipcMain.handle('pes:select-sidecar-dir', async () => {
    const win = global.mainWindowInstance || mainWindow;
    const result = await dialog.showOpenDialog(win, {
      title: 'Pilih Folder Sidecar SA CHAOS',
      properties: ['openDirectory'],
    });
    if (!result.canceled && result.filePaths.length > 0) {
      const dir = result.filePaths[0];
      return { ok: true, path: dir, engine: pesEngineService.setSidecarDir(dir) };
    }
    return { ok: false, canceled: true };
  });

  ipcMain.handle('pes:select-game-exe', async (_event, productId) => {
    const win = global.mainWindowInstance || mainWindow;
    const isDownhill = String(productId || '').toLowerCase().includes('downhill');
    const result = await dialog.showOpenDialog(win, {
      title: isDownhill ? 'Pilih Executable Game Downhill Revived (dhd.exe)' : 'Pilih Executable Game',
      properties: ['openFile'],
      filters: [{ name: isDownhill ? 'Downhill Executable' : 'Game Executable', extensions: ['exe'] }],
    });
    if (!result.canceled && result.filePaths.length > 0) {
      const exePath = result.filePaths[0];
      return pesEngineService.setGamePath(productId, exePath);
    }
    return { ok: false, canceled: true };
  });

  // ================= SA-CHAOS AUTH SAFESTORAGE IPC =================
  const authSessionFile = path.join(APP_DATA_ROOT, 'auth-refresh.safe');

  ipcMain.handle('auth:save-refresh-token', async (_event, payload) => {
    try {
      const token = typeof payload === 'string' ? payload : payload?.token;
      if (!token) {
        if (fs.existsSync(authSessionFile)) fs.unlinkSync(authSessionFile);
        return { ok: true, cleared: true };
      }
      if (!fs.existsSync(APP_DATA_ROOT)) {
        fs.mkdirSync(APP_DATA_ROOT, { recursive: true });
      }
      if (safeStorage && typeof safeStorage.isEncryptionAvailable === 'function' && safeStorage.isEncryptionAvailable()) {
        const encrypted = safeStorage.encryptString(String(token));
        fs.writeFileSync(authSessionFile, encrypted);
        return { ok: true, encrypted: true };
      }
      fs.writeFileSync(authSessionFile, Buffer.from(String(token), 'utf8'));
      return { ok: true, encrypted: false };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  });

  ipcMain.handle('auth:get-refresh-token', async () => {
    try {
      if (!fs.existsSync(authSessionFile)) {
        return { ok: true, token: null };
      }
      const raw = fs.readFileSync(authSessionFile);
      if (!raw || raw.length === 0) return { ok: true, token: null };
      if (safeStorage && typeof safeStorage.isEncryptionAvailable === 'function' && safeStorage.isEncryptionAvailable()) {
        const decrypted = safeStorage.decryptString(raw);
        return { ok: true, token: decrypted };
      }
      return { ok: true, token: raw.toString('utf8') };
    } catch {
      return { ok: false, token: null };
    }
  });

  ipcMain.handle('auth:clear-refresh-token', async () => {
    try {
      if (fs.existsSync(authSessionFile)) {
        fs.unlinkSync(authSessionFile);
      }
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  });
}

