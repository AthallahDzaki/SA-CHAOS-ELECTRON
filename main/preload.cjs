const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  invoke: (channel, data) => {
    let validChannels = [
      'bridge:get', 
      'bridge:postForm', 
      'product:get', 
      'dialog:select-file',
      'update:check',
      'app:get-version',
      'app:launch-indofinity',
      'ui:get-version',
      'ui:set-version',
      'p2p:get-status',
      'p2p:set-config',
      'p2p:cancel-download',
      'p2p:check-readiness',
      'tiktok:capture-cookies',
      'tiktok:get-provider-status',
      'tiktok:switch-provider',
      'tiktok:update-provider-config',
      'tiktok:retry-signer',
      'tiktok:logout',
      'updater:get-channel',
      'updater:set-channel',
      'pes:get-registry',
      'pes:get-hwid',
      'pes:get-license-state',
      'pes:verify-login',
      'pes:verify-product',
      'pes:logout',
      'pes:get-engine-state',
      'pes:start-product',
      'pes:stop-sidecar',
      'pes:download-sidecar',
      'pes:send-effect',
      'pes:cancel-timer',
      'pes:clear-timers',
      'pes:set-game-path',
      'pes:reload-game',
      'pes:launch-game',
      'pes:set-sidecar-dir',
      'pes:select-sidecar-dir',
      'pes:select-game-exe',
      'auth:save-refresh-token',
      'auth:get-refresh-token',
      'auth:clear-refresh-token'
    ];
    if (validChannels.includes(channel)) {
      return ipcRenderer.invoke(channel, data);
    }
  },
  getUpdateChannel: () => ipcRenderer.invoke('updater:get-channel'),
  setUpdateChannel: (channel) => ipcRenderer.invoke('updater:set-channel', channel),
  onUpdateChannelChanged: (callback) => ipcRenderer.on('updater:channel-changed', (_event, value) => callback(value)),
  captureTikTokCookies: () => ipcRenderer.invoke('tiktok:capture-cookies'),
  getTikTokProviderStatus: () => ipcRenderer.invoke('tiktok:get-provider-status'),
  switchTikTokProvider: (provider) => ipcRenderer.invoke('tiktok:switch-provider', provider),
  updateTikTokProviderConfig: (payload) => ipcRenderer.invoke('tiktok:update-provider-config', payload),
  retryTikTokPrimarySigner: () => ipcRenderer.invoke('tiktok:retry-signer'),
  logoutTikTok: () => ipcRenderer.invoke('tiktok:logout'),
  onTikTokProviderStatusChanged: (callback) => ipcRenderer.on('tiktok:provider-status-changed', (_event, value) => callback(value)),
  onLiveConnectBlocked: (callback) => ipcRenderer.on('tiktok:live-connect-blocked', (_event, value) => callback(value)),
  auth: {
    saveRefreshToken: (token) => ipcRenderer.invoke('auth:save-refresh-token', { token }),
    getRefreshToken: () => ipcRenderer.invoke('auth:get-refresh-token'),
    clearRefreshToken: () => ipcRenderer.invoke('auth:clear-refresh-token'),
  },
  getP2PStatus: () => ipcRenderer.invoke('p2p:get-status'),
  setP2PConfig: (config) => ipcRenderer.invoke('p2p:set-config', config),
  cancelP2PDownload: () => ipcRenderer.invoke('p2p:cancel-download'),
  checkP2PReadiness: () => ipcRenderer.invoke('p2p:check-readiness'),
  onP2PStatusChanged: (callback) => ipcRenderer.on('p2p:status-changed', (_event, value) => callback(value)),
  onConfigChanged: (callback) => ipcRenderer.on('config:changed', (_event, value) => callback(value)),
  onUiVersionChanged: (callback) => ipcRenderer.on('ui:version-changed', (_event, value) => callback(value)),
  pes: {
    getRegistry: () => ipcRenderer.invoke('pes:get-registry'),
    getHwid: (forceRefresh = false) => ipcRenderer.invoke('pes:get-hwid', forceRefresh),
    getLicenseState: () => ipcRenderer.invoke('pes:get-license-state'),
    verifyLogin: (owner, product = '') => ipcRenderer.invoke('pes:verify-login', { owner, product }),
    verifyProduct: (productId, owner) => ipcRenderer.invoke('pes:verify-product', { productId, owner }),
    logout: () => ipcRenderer.invoke('pes:logout'),
    getEngineState: () => ipcRenderer.invoke('pes:get-engine-state'),
    startProduct: (productId, options = {}) => ipcRenderer.invoke('pes:start-product', { productId, ...options }),
    stopSidecar: () => ipcRenderer.invoke('pes:stop-sidecar'),
    downloadSidecar: (productId, forceDownload = false) => ipcRenderer.invoke('pes:download-sidecar', { productId, forceDownload }),
    sendEffect: (payload) => ipcRenderer.invoke('pes:send-effect', payload),
    cancelTimer: (group) => ipcRenderer.invoke('pes:cancel-timer', group),
    clearTimers: () => ipcRenderer.invoke('pes:clear-timers'),
    setGamePath: (productId, exePath) => ipcRenderer.invoke('pes:set-game-path', { productId, path: exePath }),
    reloadGame: (exePath) => ipcRenderer.invoke('pes:reload-game', { path: exePath }),
    launchGame: (productId) => ipcRenderer.invoke('pes:launch-game', { productId }),
    setSidecarDir: (dirPath) => ipcRenderer.invoke('pes:set-sidecar-dir', dirPath),
    selectSidecarDir: () => ipcRenderer.invoke('pes:select-sidecar-dir'),
    selectGameExe: (productId) => ipcRenderer.invoke('pes:select-game-exe', productId),
    onLicenseChanged: (callback) => {
      const handler = (_event, value) => callback(value);
      ipcRenderer.on('pes:license-changed', handler);
      return () => ipcRenderer.removeListener('pes:license-changed', handler);
    },
    onEngineStateChanged: (callback) => {
      const handler = (_event, value) => callback(value);
      ipcRenderer.on('pes:engine-state-changed', handler);
      return () => ipcRenderer.removeListener('pes:engine-state-changed', handler);
    },
    onStatusChanged: (callback) => {
      const handler = (_event, value) => callback(value);
      ipcRenderer.on('pes:status-changed', handler);
      return () => ipcRenderer.removeListener('pes:status-changed', handler);
    },
    onTimersUpdated: (callback) => {
      const handler = (_event, value) => callback(value);
      ipcRenderer.on('pes:timers-updated', handler);
      return () => ipcRenderer.removeListener('pes:timers-updated', handler);
    },
    onReloadStatus: (callback) => {
      const handler = (_event, value) => callback(value);
      ipcRenderer.on('pes:reload-status', handler);
      return () => ipcRenderer.removeListener('pes:reload-status', handler);
    },
    onLog: (callback) => {
      const handler = (_event, value) => callback(value);
      ipcRenderer.on('pes:log', handler);
      return () => ipcRenderer.removeListener('pes:log', handler);
    },
  }
});
