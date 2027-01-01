import "./logger.js";
import http from "http";
import crypto from "crypto";
import { WebSocketServer } from "ws";
import { Convert } from "./convert.js";
import { argv, exit } from "process";
import { readFileSync, writeFileSync, existsSync } from "fs";
import path from "path";
import { xoroshiro128plus } from "pure-rand";
import { GenerateRandom, GenerateSeed, SendTheEffect } from "./random.js";

import { TikTok } from "./tiktok.js";
import { Goal } from "./goal.js";
import { DonationRelayClient } from "./donation-relay-client.js";
import { SaweriaMediashareClient, extractYoutubeInfo } from "./saweria-mediashare-client.js";
import { SociaBuzzMediashareClient } from "./sociabuzz-mediashare-client.js";
import { TrakteerMediashareClient } from "./trakteer-mediashare-client.js";
import { TakoOverlayClient } from "./tako-overlay-client.js";
import { evaluateMediaShareSafety } from "./mediashare-safety.js";
import {
  LocalConfig,
  PRODUCT_KEYS,
  normalizeProductKey,
  detectProductFromGamePath,
  resolveProductRunningPort,
  isMobileProduct,
  normalizeTrafficDensityValue,
  normalizeAudioVolume,
  normalizeMediaShareConfig,
  syncChaosModIni,
} from "./local-config.js";
import { isPesProduct } from "../pes/sidecarRegistry.js";
import { verifyTokenOwner } from "./indofinity.js";
import { startHeartbeat, getLatestHeartbeatData } from "./heartbeat.js";
import { MobileBridgeServer, startMobileBridge } from "./mobile-bridge.js";
import { liveEventRelay } from "./live-event-relay.js";

import {
  sleep,
  findRunningProcess,
  SelectGTASA,
  killProcess,
  runProcessAndWaitToExit,
  findAvailablePort,
} from "./utils.js";

import { GeneralConfig, readJson, writeJson, readJsonText, APP_DATA_ROOT } from "./shared.js";
import { sendSigned } from "./security.js";
import { API } from "./api.js";
import { runVelopackUpdater, syncModViaAutoUpdaterOrFallback, checkAndSyncDesktopApp } from "./updater.js";

let wsServer;


let g_sVersion = "SA CHAOS V1.6.2c";
let g_Version = -1;
let g_VersionString = "";

console.log("Welcome to " + g_sVersion + " by Athallah Dzaki");

let TiktokHandler, apiHandler, goalHandler, localConfigHandler, donationRelayClient, saweriaMediashareClient, sociabuzzMediashareClient, trakteerMediashareClient, takoOverlayClient;

let runtimeState = {
  effectDataBase: "",
  goalConfig: { goals: [], id: "", effect: "" },
};

class MultiWebSocketServer {
  constructor(portMappings = []) {
    this.servers = [];
    this.httpServers = [];
    this.activePortMap = new Map();
    this.failedMappings = new Map();
    this._eventListeners = [];
    this.portMappings = Array.isArray(portMappings) ? [...portMappings] : [];

    this.portMappings.forEach((mapping) => {
      this.initPort(mapping);
    });

    Object.defineProperty(this, "clients", {
      get: function () {
        let allClients = new Set();
        this.servers.forEach((server) => {
          if (server.clients) {
            server.clients.forEach((client) => allClients.add(client));
          }
        });
        return allClients;
      },
    });
  }

  closeAllPorts() {
    for (const server of this.servers) {
      try {
        if (server.clients) {
          for (const client of server.clients) {
            try {
              client.terminate();
            } catch {}
          }
        }
        server.close();
      } catch {}
    }
    for (const httpServer of this.httpServers) {
      try {
        httpServer.close();
      } catch {}
    }
    this.servers = [];
    this.httpServers = [];
    this.activePortMap.clear();
    this.failedMappings.clear();
    this.portMappings = [];
    global.failedConnectorPorts = [];
  }

  setActivePort(port, name = "Game Server") {
    const parsed = Number(port);
    if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 65535) {
      if (this.activePortMap.size > 0 || this.servers.length > 0) {
        console.log(`[Connector Socket] Stopping Electron WS server (${name}: delegated to sidecar/external transport)`);
        this.closeAllPorts();
      }
      return { activePorts: [] };
    }

    if (this.activePortMap.size === 1 && this.activePortMap.has(parsed) && !this.failedMappings.has(parsed)) {
      const entry = this.activePortMap.get(parsed);
      if (entry?.mapping) entry.mapping.name = name;
      return { activePorts: [parsed] };
    }

    this.closeAllPorts();
    const mapping = { name, port: parsed };
    this.portMappings = [mapping];
    this.initPort(mapping);
    return { activePorts: [parsed] };
  }

  getActivePorts() {
    return Array.from(this.activePortMap.keys());
  }

  initPort(mapping) {
    try {
      const httpServer = http.createServer((req, res) => {
        if (req.url && req.url.startsWith("/credentials")) {
          res.setHeader("Content-Type", "application/json");
          res.setHeader("Access-Control-Allow-Origin", "*");
          res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
          res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");

          if (req.method === "OPTIONS") {
            res.writeHead(200);
            return res.end();
          }

          const currentLiveUser = global.currentLiveUser || global.TiktokHandler?.indofinityStatus?.uniqueId || "";
          const isLive = Boolean(global.isLive !== undefined ? global.isLive : global.TiktokHandler?.isLive);
          const tokenOwner = global.tokenOwner || global.gameClientOwner || GeneralConfig?.Tiktok?.owner || "";
          const verification = verifyTokenOwner(tokenOwner, currentLiveUser);

          let userToken = "";
          let gtaPath = GeneralConfig.General?.GTA_PATH || "";
          if (gtaPath && existsSync(path.join(gtaPath, "ChaosMod", "token.txt"))) {
            try {
              userToken = readFileSync(path.join(gtaPath, "ChaosMod", "token.txt"), "utf8").trim();
            } catch (e) {}
          }

          const payload = {
            type: "credentials",
            status: verification.match ? "success" : "error",
            matched: verification.match,
            owner: tokenOwner,
            currentLiveUser,
            live: isLive,
            token: userToken,
            message: verification.message,
            heartbeat: getLatestHeartbeatData()
          };

          res.writeHead(verification.match ? 200 : 403);
          return res.end(JSON.stringify(payload));
        }

        res.writeHead(404);
        res.end("Not Found");
      });

      httpServer.on("error", (e) => {
        console.warn(`[Connector Socket] Failed to bind HTTP server on port ${mapping.port} (${mapping.name}): ${e.message}`);
        this.failedMappings.set(mapping.port, { mapping, code: e.code, message: e.message });
        global.failedConnectorPorts = Array.from(this.failedMappings.values());
      });

      let server = new WebSocketServer({ server: httpServer });
      server.connectorMapping = mapping;

      server.on("error", (e) => {
        console.warn(`[Connector Socket] WebSocketServer error on port ${mapping.port} (${mapping.name}): ${e.message}`);
      });

      server.on("connection", (client) => {
        client.connectorMapping = mapping;
      });
      for (const { event, callback } of this._eventListeners) {
        server.on(event, callback);
      }
      this.servers.push(server);
      this.httpServers.push(httpServer);
      this.activePortMap.set(mapping.port, { server, httpServer, mapping });

      httpServer.listen(mapping.port, () => {
        console.log(`[Connector Socket] Listening on port ${mapping.port} (${mapping.name})`);
        this.failedMappings.delete(mapping.port);
        global.failedConnectorPorts = Array.from(this.failedMappings.values());
      });
    } catch (e) {
      console.warn(`[Connector Socket] Exception setting up port ${mapping.port} (${mapping.name}): ${e.message}`);
      this.failedMappings.set(mapping.port, { mapping, code: e.code || 'UNKNOWN', message: e.message });
      global.failedConnectorPorts = Array.from(this.failedMappings.values());
    }
  }

  retryFailedPorts() {
    if (this.failedMappings.size === 0) return;
    console.log(`[Connector Socket] Retrying ${this.failedMappings.size} failed port(s)...`);
    const toRetry = Array.from(this.failedMappings.values());
    toRetry.forEach(({ mapping }) => {
      this.initPort(mapping);
    });
  }

  on(event, callback) {
    this._eventListeners.push({ event, callback });
    this.servers.forEach((server) => server.on(event, callback));
  }
}

export async function repairWinNATAndRetry() {
  const { exec } = await import("child_process");
  return new Promise((resolve) => {
    const cmd = `powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process cmd -ArgumentList '/c net stop winnat && net start winnat' -Verb RunAs -WindowStyle Hidden"`;
    exec(cmd, (error) => {
      if (error) {
        console.warn(`[Connector Socket] WinNAT restart cancelled or failed:`, error.message);
        resolve({ success: false, error: error.message });
      } else {
        console.log(`[Connector Socket] WinNAT restart triggered via UAC. Retrying failed ports in 3.5s...`);
        setTimeout(() => {
          if (global.wsServerInstance && typeof global.wsServerInstance.retryFailedPorts === "function") {
            global.wsServerInstance.retryFailedPorts();
          }
          resolve({ success: true });
        }, 3500);
      }
    });
  });
}

async function StartServer() {
  console.log("Starting Server...");
  const initialProduct = normalizeProductKey(GeneralConfig?.General?.Product || PRODUCT_KEYS.DE);
  const initialPort = resolveProductRunningPort(initialProduct, null, GeneralConfig?.General?.GUIWebsocketPort);

  if (isPesProduct(initialProduct)) {
    wsServer = new MultiWebSocketServer([]);
    global.mobileBridge = new MobileBridgeServer(55993);
  } else if (isMobileProduct(initialProduct)) {
    wsServer = new MultiWebSocketServer([]);
    global.mobileBridge = startMobileBridge(initialPort || 55993);
  } else {
    const startPort = initialPort || 55992;
    wsServer = new MultiWebSocketServer([{ name: initialProduct || "Game Server", port: startPort }]);
    global.mobileBridge = new MobileBridgeServer(55993);
  }
  global.wsServerInstance = wsServer;

  // Teruskan event TikTok LIVE ke aplikasi lokal seperti KotaLive (ws://127.0.0.1:62025/)
  liveEventRelay.start();

  // Initialize the 30-second heartbeat to check IndoFinity / TikTok live status & owner
  startHeartbeat({ wsServer, intervalMs: 30000 });

  if (argv[2] == "--convert") {
    console.log("Converting...");
    let _convertData = await Convert(readFileSync(path.join(APP_DATA_ROOT, "effects.txt"), "utf8"));
    if (_convertData != "Error") {
      writeJson(path.join(APP_DATA_ROOT, "effects.json"), _convertData);
      console.log("Converted Successfully!");
    } else console.log("Failed to convert!");
    exit(); // Exit the process
  } else if (argv[2] == "--check") {
    let effect = readJson(path.join(APP_DATA_ROOT, "effects.json"), {})["Function"];
    console.log("Checking effects...");
    effect.forEach((element) => {
      if (typeof element.category == "undefined") {
        console.log("Error: Category is not defined! for " + element.name);
      }
      if (typeof element.name == "undefined") {
        console.log("Error: Effect is not defined! for " + element.name);
      }

      if (typeof element.description == "undefined") {
        console.log("Error: Description is not defined! for " + element.name);
      }

      if (typeof element.id == "undefined") {
        console.log("Error: ID is not defined! for " + element.name);
      }

      if (typeof element.exclusive == "undefined") {
        console.log("Error: Exclusive is not defined! for " + element.name);
      }

      console.log("Checked Successfully!");
      exit();
    });
  }

  if (GeneralConfig.General?.GTA_PATH == "" || GeneralConfig.General?.GTA_PATH == null) {
    let gtaPath = await SelectGTASA();
    if (gtaPath == "empty") {
      GeneralConfig.General.GTA_PATH = "empty";
    } else {
      const { product: detected, cleanPath } = detectProductFromGamePath(gtaPath);
      GeneralConfig.General.Product =
        detected !== PRODUCT_KEYS.UNKNOWN ? detected : PRODUCT_KEYS.CLASSIC;
      GeneralConfig.General.GTA_PATH = cleanPath;
    }
    writeJson(path.join(APP_DATA_ROOT, "config.json"), GeneralConfig);
    console.log("Game Path Has Been set to: " + GeneralConfig.General.GTA_PATH);
  }

  if (GeneralConfig.General?.GTA_PATH && GeneralConfig.General.GTA_PATH !== "empty") {
    if (normalizeProductKey(GeneralConfig.General?.Product) === PRODUCT_KEYS.DE) {
      syncChaosModIni(GeneralConfig.General.GTA_PATH, {
        trafficDensity: GeneralConfig.General.TrafficDensity,
      });
    }
    syncModViaAutoUpdaterOrFallback(GeneralConfig.General.GTA_PATH, {
      allowPromptOnInvalid: true,
      windowsHide: true
    }).catch((err) => {
      console.error("[StartServer] Mod/AutoUpdater sync error:", err);
    });
  }

  // Backup sync check untuk aplikasi desktop (Direct S3 / Failsafe)
  checkAndSyncDesktopApp().catch((err) => {
    console.error("[StartServer] Desktop app sync error:", err);
  });

  runtimeState.effectDataBase = loadEffectDataBaseFromDisk();

  global.userSeed = GeneralConfig.General.Seed || GenerateSeed();
  global.rngInstance = xoroshiro128plus(global.userSeed);

  let remaining = GeneralConfig.General.Cooldown || 30000;

  ValidateConfig(GeneralConfig);
  if (GeneralConfig.Tiktok.TiktokEnable)
    if (GeneralConfig.Tiktok.TikfinityHTTPServer)
      apiHandler = new API(runtimeState.effectDataBase, wsServer);

//   let loading = ora("Waiting GTA SA to Start"),
//     loadingDone = false;
//   loading.spinner.interval = 100;
//   loading.start();

//   while (true) {
//     if (!findRunningProcess("gta_sa.exe")) {
//       await sleep(1000);
//       continue; // Skip the rest of the loop
//     }

//     if (loadingDone == false) {
//       loading.succeed("GTA SA Found!");
//       loadingDone = true;
//       break;
//     }
//   }

  wsServer.on("connection", (ws, req) => {
    let reqUrl = req ? (req.url || "") : "";
    console.log(`[Connector Socket] New connection from game client (${reqUrl})`);

    ws.send(
      JSON.stringify({
        type: "version",
      }),
    );

    // If connection URL contains credentials parameter (e.g. ws://localhost:42069/credentials?owner=...)
    if (reqUrl.includes("credentials")) {
      try {
        const parsedUrl = new URL(reqUrl, "http://localhost");
        const clientOwner = parsedUrl.searchParams.get("owner") || parsedUrl.searchParams.get("username") || "";
        if (clientOwner) {
          global.gameClientOwner = clientOwner;
          if (global.TiktokHandler) {
            global.TiktokHandler.setTokenOwner(clientOwner);
          }
        }

        const effectiveOwner = clientOwner || global.tokenOwner || global.gameClientOwner || GeneralConfig?.Tiktok?.owner || "";
        const currentLiveUser = global.currentLiveUser || global.TiktokHandler?.indofinityStatus?.uniqueId || "";
        const isLive = Boolean(global.isLive !== undefined ? global.isLive : global.TiktokHandler?.isLive);
        const verification = verifyTokenOwner(effectiveOwner, currentLiveUser);

        if (!verification.match && global.TiktokHandler) {
          global.TiktokHandler.setOwnerMismatch(true, verification.message);
        }

        ws.send(JSON.stringify({
          type: "credentials",
          status: verification.match ? "success" : "error",
          matched: verification.match,
          owner: effectiveOwner,
          currentLiveUser,
          live: isLive,
          message: verification.message,
          heartbeat: getLatestHeartbeatData()
        }));

        if (verification.match && normalizeProductKey(GeneralConfig?.General?.Product) === PRODUCT_KEYS.DE) {
          const mediaShareCfg = {
            ...normalizeMediaShareConfig(GeneralConfig?.MediaShare),
            bagibagiAlertboxUrl: String(GeneralConfig?.DonationRelay?.BagiBagiAlertboxUrl || "").trim(),
          };
          sendSigned(ws, {
            type: "set_config",
            data: {
              trafficDensity: normalizeTrafficDensityValue(GeneralConfig?.General?.TrafficDensity),
              audioVolume: normalizeAudioVolume(GeneralConfig?.General?.AudioVolume, 100),
              mediashare: mediaShareCfg,
            },
          });
          sendSigned(ws, {
            type: "mediashare_config",
            data: mediaShareCfg,
          });
        }
      } catch (e) {
        // Silently ignore URL parsing errors
      }
    }

    ws.on("message", (message) => {
      let data = {};
      let isJson = false;
      try {
        data = JSON.parse(message);
        isJson = true;
      } catch (e) {
        data = {};
      }

      let msgStr = String(message).trim();

      // Check for /credentials parameter / message
      if (
        msgStr === "/credentials" ||
        msgStr.startsWith("/credentials ") ||
        data.type === "credentials" ||
        data.type === "/credentials" ||
        data.name === "credentials" ||
        data.name === "/credentials" ||
        data.path === "/credentials" ||
        data.credentials != undefined
      ) {
        const clientOwner = data.owner || data.username || data.uniqueId || (data.credentials && (data.credentials.owner || data.credentials.username)) || "";
        if (clientOwner) {
          global.gameClientOwner = clientOwner;
          if (global.TiktokHandler) {
            global.TiktokHandler.setTokenOwner(clientOwner);
          }
        }

        const effectiveOwner = clientOwner || global.tokenOwner || global.gameClientOwner || GeneralConfig?.Tiktok?.owner || "";
        const currentLiveUser = global.currentLiveUser || global.TiktokHandler?.indofinityStatus?.uniqueId || "";
        const isLive = Boolean(global.isLive !== undefined ? global.isLive : global.TiktokHandler?.isLive);
        const verification = verifyTokenOwner(effectiveOwner, currentLiveUser);

        console.log(`[Game Socket] /credentials processed: owner='${effectiveOwner}', liveUser='${currentLiveUser}', matched=${verification.match}`);

        if (!verification.match && global.TiktokHandler) {
          global.TiktokHandler.setOwnerMismatch(true, verification.message);
        }

        ws.send(JSON.stringify({
          type: "credentials",
          status: verification.match ? "success" : "error",
          matched: verification.match,
          owner: effectiveOwner,
          currentLiveUser,
          live: isLive,
          message: verification.message,
          heartbeat: getLatestHeartbeatData()
        }));

        if (verification.match && normalizeProductKey(GeneralConfig?.General?.Product) === PRODUCT_KEYS.DE) {
          const mediaShareCfg = {
            ...normalizeMediaShareConfig(GeneralConfig?.MediaShare),
            bagibagiAlertboxUrl: String(GeneralConfig?.DonationRelay?.BagiBagiAlertboxUrl || "").trim(),
          };
          sendSigned(ws, {
            type: "set_config",
            data: {
              trafficDensity: normalizeTrafficDensityValue(GeneralConfig?.General?.TrafficDensity),
              audioVolume: normalizeAudioVolume(GeneralConfig?.General?.AudioVolume, 100),
              mediashare: mediaShareCfg,
            },
          });
          sendSigned(ws, {
            type: "mediashare_config",
            data: mediaShareCfg,
          });
        }
        return;
      }

      if (data.silentpatch == "true")
        console.log(
          "Silent Patch Detected, It's Mean Chaos time not same with Game Time. But, it's okay! Dont Delete Silent Patch!",
        );
      if (data.version != undefined) {
        g_VersionString = data.version;
        if (g_VersionString == g_sVersion) {
          g_Version = true;
        } else {
          g_Version = false;
        }
      } else if (data.name != undefined) {
        if (data.name == "effect") {
          let effect = JSON.parse(effectDataBase)["Function"].find((x) => x.id == data.data.id);
          if (effect == undefined) return; // How this possible?
          if (TiktokHandler && typeof TiktokHandler.sendEffectToClients === "function") {
            TiktokHandler.sendEffectToClients(effect);
          } else {
            wsServer.clients.forEach((clients) => {
              let data = SendTheEffect(effect, global.userSeed, global.rngInstance);
              sendSigned(clients, data);
            });
          }
        }
      }
    });
  });

//   setTimeout(() => {
//     if (g_Version == -1) {
//       console.log("Failed to check the version!");
//       console.log("Please check the client version!");
//       console.log("Client Version: " + g_VersionString);
//       console.log("Server Version: " + g_sVersion);
//       exit();
//     }
//   }, 60000);

//   let versionCheck = ora("Checking Version");
//   versionCheck.spinner.interval = 100;
//   versionCheck.start();

//   while (true) {
//     if (g_Version == -1) {
//       await sleep(1000);
//       continue;
//     }

//     if (g_Version == true) {
//       versionCheck.succeed("Version Matched!");
//       console.log("Client Version: " + g_VersionString);
//       console.log("Server Version: " + g_sVersion);
//       break;
//     } else {
//       versionCheck.fail("Version Mismatched!");
//       console.log("Please update the client or server!");
//       console.log("Client Version: " + g_VersionString);
//       console.log("Server Version: " + g_sVersion);
//       if (
//         GeneralConfig.General.GTA_PATH != "empty" &&
//         GeneralConfig.General.GTA_PATH != null &&
//         GeneralConfig.General.GTA_PATH != ""
//       ) {
//         await killProcess("gta_sa.exe");
//         let returnDir = process.cwd();
//         process.chdir(GeneralConfig.General.GTA_PATH);
//         await runProcessAndWaitToExit(GeneralConfig.General.GTA_PATH + "\\AutoUpdater.exe", () => {
//           process.chdir(returnDir);
//           StartServer();
//         });
//       } else {
//         console.log("Please update the client manually!");
//         exit();
//       }
//       return;
//     }
//   }

  setInterval(() => {
    if (!GeneralConfig?.General?.Seed) {
      global.userSeed = GenerateSeed();
      global.rngInstance = xoroshiro128plus(global.userSeed);
    }
  }, 1000); // Make Seed Random every 1 second if not explicitly configured

  runtimeState.goalConfig = loadGoalConfigFromDisk();

//   setInterval(() => {
//     console.log("Seed: " + global.userSeed);
//   }, 1000); // Print Seed every 10 seconds

  if (GeneralConfig.Tiktok.TiktokEnable) {
    if (GeneralConfig.Tiktok.TiktokForceEffect && GeneralConfig.Tiktok.TikfinityHTTPServer) {
      console.log(
        "Tiktok Force Effect and Tikfinity HTTP Server cannot be enabled at the same time!",
      );
      exit();
    }
    if (!GeneralConfig.Tiktok.TikfinityHTTPServer) {
      TiktokHandler = new TikTok(wsServer, runtimeState.effectDataBase);
      if (localConfigHandler && typeof TiktokHandler.setLocalConfigHandler === "function") {
        TiktokHandler.setLocalConfigHandler(localConfigHandler);
      }
    }
  }

  let relayConfigDirty = false;
  if (!GeneralConfig.DonationRelay || typeof GeneralConfig.DonationRelay !== "object") {
    GeneralConfig.DonationRelay = {
      Enabled: true,
      RelayUrl: "https://relay.sa-chaos.id",
      UserKey: "",
      WebhookSecret: "",
      ServerSecret: "",
    };
    relayConfigDirty = true;
  }
  if (!GeneralConfig.DonationRelay.RelayUrl) {
    GeneralConfig.DonationRelay.RelayUrl = "https://relay.sa-chaos.id";
    relayConfigDirty = true;
  }
  if (!GeneralConfig.DonationRelay.UserKey || String(GeneralConfig.DonationRelay.UserKey).trim().length < 8) {
    GeneralConfig.DonationRelay.UserKey = crypto.randomBytes(12).toString("hex");
    relayConfigDirty = true;
  }
  if (relayConfigDirty) {
    try {
      const cfgPath = path.join(APP_DATA_ROOT, "config.json");
      const diskCfg = readJson(cfgPath, {});
      diskCfg.DonationRelay = { ...GeneralConfig.DonationRelay };
      writeJson(cfgPath, diskCfg);
    } catch (err) {
      console.warn("[DonationRelay] Failed to persist default config:", err.message);
    }
  }

  const recentDonationEffects = new Map();
  const recentMediaShares = new Map();

  // Exposed globally so IndoFinity WS echo (after reforwarding) never double-triggers the same donation
  global.claimDonationEffectOnce = (donation) => {
    if (!donation) return false;
    const amount = Number(donation.amount ?? donation.amount_raw ?? 0) || 0;
    if (amount <= 0) return false;
    const now = Date.now();
    for (const [k, exp] of recentDonationEffects.entries()) {
      if (exp <= now) recentDonationEffects.delete(k);
    }
    const platform = String(donation.platform || donation.source || "donation").toLowerCase();
    const donor = String(
      donation.donator_name || donation.nickname || donation.uniqueId || donation.name || donation.sender || ""
    )
      .trim()
      .toLowerCase();
    const isTestPayload =
      /^test[-_]/i.test(String(donation.id || "")) ||
      String(donation.id || "") === "00000000-0000-0000-0000-000000000000" ||
      /this is a fake message|ini hanya test notifikasi|stream test/i.test(
        `${donation.message || ""} ${donor}`
      );
    const idKey = !isTestPayload && donation.id ? `id:${platform}:${donation.id}` : "";
    const sigKey = `sig:${donor}:${amount}`;
    if ((idKey && recentDonationEffects.has(idKey)) || recentDonationEffects.has(sigKey)) {
      return false;
    }
    if (idKey) recentDonationEffects.set(idKey, now + 5 * 60 * 1000);
    // Test payloads only use a short 3s window (blocks IndoFinity echo, allows repeated Test clicks)
    recentDonationEffects.set(sigKey, now + (isTestPayload ? 3000 : 15 * 1000));
    return true;
  };

  const triggerDonationEffectOnly = (sourceLabel, donation) => {
    if (!donation) return;
    if (!global.claimDonationEffectOnce(donation)) return;

    if (global.featureHub && typeof global.featureHub.onDonation === "function") {
      try {
        global.featureHub.onDonation({ ...donation, source: donation.source || sourceLabel });
      } catch (err) {
        console.warn(`[FeatureHub] onDonation error:`, err?.message || err);
      }
    }

    if (TiktokHandler && typeof TiktokHandler.onDonation === "function") {
      TiktokHandler.onDonation(donation);
    } else {
      console.warn(`[${sourceLabel}] Donation received, but TiktokHandler is not initialized.`);
    }
  };

  const dispatchYouTubeMediaShareToDE = (sourceLabel, record) => {
    const targetUrl = String(record?.mediaUrl || record?.youtubeUrl || "").trim();
    if (!record || (!record.youtubeId && !targetUrl)) return;

    // Deduplicate MediaShare across sources
    const now = Date.now();
    for (const [k, exp] of recentMediaShares.entries()) {
      if (exp <= now) recentMediaShares.delete(k);
    }
    const msKey = `${String(record.platform || sourceLabel).toLowerCase()}:${record.id || record.youtubeId || targetUrl}`;
    if (recentMediaShares.has(msKey)) return;
    recentMediaShares.set(msKey, now + 5 * 60 * 1000);

    const activeProduct = normalizeProductKey(GeneralConfig?.General?.Product);
    if (activeProduct !== PRODUCT_KEYS.DE) {
      console.log(
        `[${sourceLabel}] MediaShare (${record.mediaType || "media"}) diterima, tetapi MediaShare hanya aktif untuk Definitive Edition (produk aktif: ${activeProduct}).`
      );
      return;
    }

    if (typeof global.isImmuneActive === "function" && global.isImmuneActive()) {
      console.log(`[${sourceLabel}] Diabaikan karena mode Immune sedang aktif.`);
      return;
    }

    const mediaShareCfg = normalizeMediaShareConfig(GeneralConfig?.MediaShare);
    const safety = evaluateMediaShareSafety(record, mediaShareCfg);
    if (!safety.allowed) {
      console.warn(
        `[Anti-NSFW BLOCKED] [${sourceLabel}] MediaShare diblokir: ${safety.reason} | Donatur: ${record.donator_name || "Anonim"} | URL: ${targetUrl}`
      );
      return;
    }

    const clipDurationMs =
      record.end > record.start
        ? Math.max(5000, (record.end - record.start) * 1000)
        : record.durationSec > 0
        ? Math.max(5000, record.durationSec * 1000)
        : 60000;

    const finalUrl = record.youtubeId
      ? record.start > 0
        ? `https://www.youtube.com/watch?v=${record.youtubeId}&t=${Math.floor(record.start)}s`
        : record.youtubeUrl || `https://www.youtube.com/watch?v=${record.youtubeId}`
      : targetUrl;

    const mediaSharePayload = {
      type: "mediashare_control",
      data: {
        action: "test",
        url: finalUrl,
        mediaType: record.mediaType || (record.youtubeId ? "youtube" : "media"),
        sender: record.donator_name || "Donatur",
        title: record.amount > 0 ? `Rp ${Number(record.amount).toLocaleString("id-ID")}` : sourceLabel,
        message: record.message || "",
        durationMs: clipDurationMs,
      },
    };

    if (wsServer && wsServer.clients) {
      wsServer.clients.forEach((client) => {
        try {
          sendSigned(client, mediaSharePayload);
        } catch (e) {}
      });
    }
    console.log(
      `[${sourceLabel}] Mengirim MediaShare (${mediaSharePayload.data.mediaType}) ke DE: ${finalUrl} dari ${record.donator_name} (${Math.round(clipDurationMs / 1000)}s)`
    );
  };

  // Flow: Alert -> Langsung Efek | Mediashare -> Efek -> Show Mediashare
  const dispatchMediaShareWithEffect = (sourceLabel, record) => {
    if (!record) return;
    const donationPayload = {
      platform: record.platform || sourceLabel.toLowerCase(),
      id: record.id,
      donator_name: record.donator_name || "Donatur",
      nickname: record.donator_name || "Donatur",
      uniqueId: record.donator_name || "Donatur",
      amount: Number(record.amount || 0),
      amount_raw: Number(record.amount || 0),
      message: record.message || "",
      youtubeId: record.youtubeId || "",
      youtubeUrl: record.youtubeUrl || record.mediaUrl || "",
      media: {
        id: record.youtubeId || "",
        url: record.youtubeUrl || record.mediaUrl || "",
        start: Number(record.start || 0),
        end: Number(record.end || 0),
        type: record.mediaType || "youtube",
      },
    };
    const claimed = global.claimDonationEffectOnce(donationPayload);
    if (claimed) {
      global.featureHub?.onDonation?.({ ...donationPayload, source: sourceLabel });
      if (TiktokHandler && typeof TiktokHandler.onDonation === "function") {
        TiktokHandler.onDonation(donationPayload);
      }
    } else if (donationPayload.youtubeId || donationPayload.youtubeUrl) {
      // Even if Alert WSS already claimed the effect (or mediashare payload has amount=0),
      // still forward the MediaShare video directly to HTTP Donation Overlay (/overlay/donation)
      global.featureHub?.donationOverlay?.enqueueDonation(donationPayload, { isTest: false });
    }
    dispatchYouTubeMediaShareToDE(sourceLabel, record);
  };

  const dispatchDonationAlertEffect = (sourceLabel, donation) => {
    if (!donation) return;
    triggerDonationEffectOnly(sourceLabel, donation);

    // If incoming webhook relay payload also carries media (YouTube, TikTok, IG, Voice, etc.), show MediaShare right after Effect
    const mediaObj = donation.media || donation.etc?.media || null;
    if (mediaObj) {
      const yt = extractYoutubeInfo(mediaObj, donation.message || "");
      const mediaUrl = String(
        yt.youtubeUrl ||
          yt.rawSrc ||
          (typeof mediaObj === "string" ? mediaObj : mediaObj?.url || mediaObj?.src || "")
      ).trim();
      if (yt.videoId || mediaUrl) {
        dispatchYouTubeMediaShareToDE(sourceLabel, {
          platform: donation.platform || sourceLabel.toLowerCase(),
          id: donation.id || `ms_${Date.now()}`,
          donator_name: donation.donator_name || donation.nickname || "Donatur",
          amount: Number(donation.amount ?? donation.amount_raw ?? 0) || 0,
          message: donation.message || "",
          youtubeUrl: yt.youtubeUrl || "",
          youtubeId: yt.videoId || "",
          mediaUrl,
          mediaType: yt.videoId ? "youtube" : String(mediaObj?.type || yt.mediaTag || "media").toLowerCase(),
          start: yt.start,
          end: yt.end,
        });
      }
    }
  };

  donationRelayClient = new DonationRelayClient({
    config: GeneralConfig.DonationRelay,
    onDonation: (donation) => dispatchDonationAlertEffect("DonationRelay", donation),
  });
  global.donationRelayClient = donationRelayClient;

  saweriaMediashareClient = new SaweriaMediashareClient({
    streamKey: GeneralConfig.DonationRelay?.SaweriaStreamKey || "",
    onMediaShare: (record) => dispatchMediaShareWithEffect("SaweriaMediashare", record),
    onDonation: (donation) => dispatchDonationAlertEffect("SaweriaOverlay", donation),
  });
  global.saweriaMediashareClient = saweriaMediashareClient;

  sociabuzzMediashareClient = new SociaBuzzMediashareClient({
    channelId: GeneralConfig.DonationRelay?.SociaBuzzChannelId || "",
    onMediaShare: (record) => dispatchMediaShareWithEffect("SociaBuzzMediashare", record),
    onDonation: (donation) => dispatchDonationAlertEffect("SociaBuzzOverlay", donation),
  });
  global.sociabuzzMediashareClient = sociabuzzMediashareClient;

  trakteerMediashareClient = new TrakteerMediashareClient({
    token: GeneralConfig.DonationRelay?.TrakteerOverlayToken || "",
    onMediaShare: (record) => dispatchMediaShareWithEffect("TrakteerMediashare", record),
    onDonation: (donation) => dispatchDonationAlertEffect("TrakteerOverlay", donation),
  });
  global.trakteerMediashareClient = trakteerMediashareClient;

  takoOverlayClient = new TakoOverlayClient({
    overlayKey: GeneralConfig.DonationRelay?.TakoOverlayKey || "",
    onMediaShare: (record) => dispatchMediaShareWithEffect("TakoMediashare", record),
    onDonation: (donation) => dispatchDonationAlertEffect("TakoOverlay", donation),
  });
  global.takoOverlayClient = takoOverlayClient;

  console.log("Server Started!");

  runtimeState.goalConfig = loadGoalConfigFromDisk();

  let hasGoalConfig = false;
  if (Array.isArray(runtimeState.goalConfig.goals)) {
    hasGoalConfig = runtimeState.goalConfig.goals.some((goal) => goal && goal.id);
  } else {
    hasGoalConfig = runtimeState.goalConfig.id != "";
  }

  if (hasGoalConfig) {
    goalHandler = new Goal(runtimeState.effectDataBase, wsServer, runtimeState.goalConfig);
  }

  if (!GeneralConfig.Tiktok.TikfinityHTTPServer) {
    // Remove this interval when use HTTPServer
    setInterval(async () => {
      let cooldown = GeneralConfig.General.Cooldown || 30000;
      if (remaining > cooldown) {
        remaining = cooldown;
      }

      if (GeneralConfig.Tiktok.TiktokEnable && !GeneralConfig.Tiktok.TiktokUseBuiltInChaos) {
        // If Tiktok is enabled and not using built-in chaos
        if (TiktokHandler) {
          TiktokHandler.HandleTheTimer();
        }
      } else {
        if (remaining <= 0) {
          remaining = cooldown;
          let effect = GenerateRandom(
            runtimeState.effectDataBase,
            global.rngInstance,
            GeneralConfig.EffectForceEffect.ForceSpecificEffect,
            GeneralConfig.EffectForceEffect.EffectName,
            GeneralConfig.EffectForceCategory.ForceSpecificCategory,
            GeneralConfig.EffectForceCategory.CategoryName,
          );
          if (TiktokHandler && typeof TiktokHandler.sendEffectToClients === "function") {
            TiktokHandler.sendEffectToClients(effect);
          } else {
            wsServer.clients.forEach((clients) => {
              let data = SendTheEffect(effect, global.userSeed, global.rngInstance);
              sendSigned(clients, data);
            });
          }
        } else {
          remaining -= 1000 / 24;
          wsServer.clients.forEach((clients) => {
            clients.send(
              JSON.stringify({
                type: "time",
                data: {
                  remaining: remaining,
                  cooldown: cooldown,
                  mode: "",
                },
              }),
            );
          });
        }
      }
    }, 1000 / 24);
  }
    let port = await setupLocalConfigBridge();
    
    // Velopack Auto-Updater & Desktop Backup Sync
    // Initial check is now handled in main/index.js with Splash Screen
    setInterval(() => {
      runVelopackUpdater(g_sVersion);
      checkAndSyncDesktopApp();
    }, 3600000); // Check every 1 hour

    return port;
}

export { StartServer };

function loadEffectDataBaseFromDisk() {
  return readJsonText(path.join(APP_DATA_ROOT, "effects.json"), JSON.stringify({ Function: [] }, null, 4));
}

function loadGoalConfigFromDisk() {
  try {
    let parsed = readJson(path.join(APP_DATA_ROOT, "gce.json"), {});
    if (parsed && typeof parsed === "object") {
      return parsed;
    }
  } catch (error) {
    // Keep default below.
  }
  return { goals: [], id: "", effect: "" };
}

function deepReplaceInPlace(target, source) {
  if (!target || typeof target !== "object" || Array.isArray(target)) {
    return;
  }

  if (!source || typeof source !== "object" || Array.isArray(source)) {
    return;
  }

  Object.keys(target).forEach((key) => {
    if (!(key in source)) {
      delete target[key];
    }
  });

  Object.keys(source).forEach((key) => {
    let sourceValue = source[key];
    let targetValue = target[key];

    if (Array.isArray(sourceValue)) {
      target[key] = sourceValue.map((item) => {
        if (item && typeof item === "object") {
          return JSON.parse(JSON.stringify(item));
        }
        return item;
      });
      return;
    }

    if (sourceValue && typeof sourceValue === "object") {
      if (!targetValue || typeof targetValue !== "object" || Array.isArray(targetValue)) {
        target[key] = {};
      }
      deepReplaceInPlace(target[key], sourceValue);
      return;
    }

    target[key] = sourceValue;
  });
}

function applyRuntimeConfig(nextConfig, source = "") {
  if (!nextConfig || typeof nextConfig !== "object" || Array.isArray(nextConfig)) {
    return;
  }

  deepReplaceInPlace(GeneralConfig, nextConfig);
  ValidateConfig(GeneralConfig);

  const isRelayOnlyUpdate = String(source || "").startsWith("donation-relay-");
  if (!isRelayOnlyUpdate && TiktokHandler && typeof TiktokHandler.reloadConfigFromGeneral === "function") {
    TiktokHandler.reloadConfigFromGeneral();
  }

  if (donationRelayClient && typeof donationRelayClient.updateConfig === "function") {
    donationRelayClient.updateConfig(GeneralConfig.DonationRelay || {});
  }

  if (saweriaMediashareClient && typeof saweriaMediashareClient.updateStreamKey === "function") {
    saweriaMediashareClient.updateStreamKey(GeneralConfig.DonationRelay?.SaweriaStreamKey || "");
  }

  if (sociabuzzMediashareClient && typeof sociabuzzMediashareClient.updateChannelId === "function") {
    sociabuzzMediashareClient.updateChannelId(GeneralConfig.DonationRelay?.SociaBuzzChannelId || "");
  }

  if (trakteerMediashareClient && typeof trakteerMediashareClient.updateToken === "function") {
    trakteerMediashareClient.updateToken(GeneralConfig.DonationRelay?.TrakteerOverlayToken || "");
  }

  if (takoOverlayClient && typeof takoOverlayClient.updateOverlayKey === "function") {
    takoOverlayClient.updateOverlayKey(GeneralConfig.DonationRelay?.TakoOverlayKey || "");
  }
}

function applyRuntimeEffects(nextEffects) {
  if (nextEffects && typeof nextEffects === "object" && !Array.isArray(nextEffects)) {
    runtimeState.effectDataBase = JSON.stringify(nextEffects, null, 4);
  } else {
    runtimeState.effectDataBase = loadEffectDataBaseFromDisk();
  }


  if (TiktokHandler && typeof TiktokHandler.updateEffectDataBase === "function") {
    TiktokHandler.updateEffectDataBase(runtimeState.effectDataBase);
  }

  if (goalHandler && typeof goalHandler.updateEffectDataBase === "function") {
    goalHandler.updateEffectDataBase(runtimeState.effectDataBase);
  }

  if (apiHandler && typeof apiHandler.updateEffectDataBase === "function") {
    apiHandler.updateEffectDataBase(runtimeState.effectDataBase);
  }
}

function applyRuntimeGoal(nextGoal) {
  if (nextGoal && typeof nextGoal === "object" && !Array.isArray(nextGoal)) {
    runtimeState.goalConfig = nextGoal;
  } else {
    runtimeState.goalConfig = loadGoalConfigFromDisk();
  }

  let hasGoalConfig = false;
  if (Array.isArray(runtimeState.goalConfig.goals)) {
    hasGoalConfig = runtimeState.goalConfig.goals.some((goal) => goal && goal.id);
  } else {
    hasGoalConfig = runtimeState.goalConfig.id != "";
  }

  if (!goalHandler && hasGoalConfig) {
    goalHandler = new Goal(runtimeState.effectDataBase, wsServer, runtimeState.goalConfig);
    return;
  }

  if (goalHandler && typeof goalHandler.updateGoalConfig === "function") {
    goalHandler.updateGoalConfig(runtimeState.goalConfig);
  }
}

async function setupLocalConfigBridge() {
  if (localConfigHandler) {
    return localConfigHandler.port;
  }

  const availablePort = await findAvailablePort(9001);

  localConfigHandler = new LocalConfig({
    version: g_sVersion,
    port: availablePort,
    productCode: GeneralConfig.General.Product || "SA-CHAOS-CLASSIC",
    rootPath: process.cwd(),
    serverVersion: "1.0.3",
    onConfigChanged: (payload) => {
      if (payload && payload.config) {
        applyRuntimeConfig(payload.config, payload.source);
      }
    },
    onEffectsChanged: (payload) => {
      if (payload && payload.effects) {
        applyRuntimeEffects(payload.effects);
        return;
      }

      applyRuntimeEffects(null);
    },
    onGoalChanged: (payload) => {
      if (payload && payload.goal) {
        applyRuntimeGoal(payload.goal);
        return;
      }

      applyRuntimeGoal(null);
    },
    onExecuteEffect: (effect, senderInfo) => {
      if (TiktokHandler && typeof TiktokHandler.sendEffectToClients === "function") {
        TiktokHandler.sendEffectToClients({ ...effect, ...senderInfo });
      } else if (wsServer && wsServer.clients) {
        wsServer.clients.forEach((client) => {
          let data = SendTheEffect(effect, global.userSeed, global.rngInstance);
          sendSigned(client, data);
        });
      }
    },
  });

  global.localConfigHandler = localConfigHandler;
  if (TiktokHandler && typeof TiktokHandler.setLocalConfigHandler === "function") {
    TiktokHandler.setLocalConfigHandler(localConfigHandler);
  }

  return availablePort;
}

function ValidateConfig(config) {
  let isThisNumber = (value) => {
    return value instanceof Number || typeof value === "number";
  };

  if (!isThisNumber(config.General.GUIWebsocketPort)) {
    console.log("GUI Websocket Port is not a number!");
    console.log("Please reconfigure at the website!");
    exit();
  }

  if (!isThisNumber(config.General.Seed) && config.General.Seed != null) {
    console.log("Seed is not a number!");
    console.log("Please reconfigure at the website!");
    exit();
  }

  if (!isThisNumber(config.General.Cooldown)) {
    console.log("Cooldown is not a number!");
    console.log("Please reconfigure at the website!");
    exit();
  }

  if (!isThisNumber(config.General.EffectDuration)) {
    console.log("Effect Duration is not a number!");
    console.log("Please reconfigure at the website!");
    exit();
  }


  if (!isThisNumber(config.Tiktok.TiktokVoteCooldown)) {
    console.log("Tiktok Vote Cooldown is not a number!");
    console.log("Please reconfigure at the website!");
    exit();
  }

  config.General.Seed = null; // Force It To Be Null (For Now)
}
