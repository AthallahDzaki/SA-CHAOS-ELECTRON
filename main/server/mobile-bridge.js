import net from "net";

const DEFAULT_MOBILE_PORT = 55993;

// Map common SA-Chaos PC effect IDs to GTA SA Mobile (libSAChaos.so) effect IDs.
const EFFECT_ALIAS_MAP = {
  spawn_rhino: "spawn_tank",
  rhino: "spawn_tank",
  tank: "spawn_tank",
  infernus: "spawn_infernus",
  hydra: "spawn_hydra",
  hunter: "spawn_hunter",
  stunt_plane: "spawn_stuntplane",
  stuntplane: "spawn_stuntplane",
  vortex: "spawn_vortex",
  dozer: "spawn_dozer",
  tanker: "spawn_tanker",
  golfcart: "spawn_golfcart",
  caddy: "spawn_golfcart",
  hearse: "spawn_hearse",
  romero: "spawn_hearse",
  health: "heal",
  health_armor: "heal",
  full_health: "heal",
  give_health: "heal",
  wanted: "wanted_up",
  increase_wanted: "wanted_up",
  add_wanted: "wanted_up",
  clear_wanted: "wanted_clear",
  not_wanted: "wanted_clear",
  remove_wanted: "wanted_clear",
  weapon_set_1: "weapon1",
  weapons_1: "weapon1",
  weapon_set_2: "weapon2",
  weapons_2: "weapon2",
  weapon_set_3: "weapon3",
  weapons_3: "weapon3",
  give_jetpack: "jetpack",
  give_parachute: "parachute",
  blow_up_cars: "blowup_cars",
  explode_cars: "blowup_cars",
  all_cars_explode: "blowup_cars",
  kill_player: "suicide",
  wasted: "suicide",
  weather_storm: "storm",
  weather_sandstorm: "sandstorm",
  weather_midnight: "midnight",
  riot: "mayhem",
  ped_riot: "mayhem",
  fast_motion: "fast_time",
  slow_motion: "slow_time",
  beach_party: "funhouse",
  fun_house: "funhouse",
  elvis_lives: "elvis",
  pink_traffic: "pink_cars",
  black_traffic: "black_cars",
  max_muscle: "muscle",
  reset_all_cheats: "reset_cheats",
};

function normalizeMobileCommand(rawPayload) {
  let obj = rawPayload;
  if (typeof rawPayload === "string") {
    try {
      obj = JSON.parse(rawPayload);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== "object") return null;

  // Already in mobile format: { type: "effect", id: "..." }
  if (typeof obj.id === "string" && obj.id.trim()) {
    const out = { type: obj.type || "effect", id: obj.id.trim(), ts: Date.now() };
    if (obj.model !== undefined) out.model = Number(obj.model);
    return out;
  }

  // Standard SA-Chaos PC format: { type: "effect", data: { effectID: "effect_...", ... } }
  const data = obj.data && typeof obj.data === "object" ? obj.data : obj;
  const rawId = String(data.effectID || data.effectId || "").trim();
  if (!rawId) return null;

  const stripped = rawId.toLowerCase().replace(/^effect_/, "");
  const mappedId = EFFECT_ALIAS_MAP[stripped] || stripped;

  const cmd = { type: "effect", id: mappedId, ts: Date.now() };

  // Handle spawn_vehicle model ID from PC payload variants
  if (mappedId === "spawn_vehicle" || data.vehicleID !== undefined || data.modelID !== undefined || data.model !== undefined) {
    const model = Number(data.model ?? data.modelID ?? data.vehicleID);
    if (Number.isFinite(model) && model >= 400 && model <= 611) {
      cmd.id = "spawn_vehicle";
      cmd.model = model;
    }
  }

  return cmd;
}

export class MobileBridgeServer {
  constructor(port = DEFAULT_MOBILE_PORT) {
    this.port = port;
    this.clients = new Set();
    this.server = null;
    this.listening = false;
    this.lastClientInfo = null;
  }

  start() {
    if (this.server) return this;

    this.server = net.createServer((socket) => {
      const peer = `${socket.remoteAddress}:${socket.remotePort}`;
      this.clients.add(socket);
      console.log(`[Mobile Bridge] Connected: ${peer}`);

      let buffer = "";
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        let idx;
        while ((idx = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (!line) continue;
          try {
            const msg = JSON.parse(line);
            if (msg.type === "hello") {
              this.lastClientInfo = { ...msg, peer, connectedAt: Date.now() };
              console.log(`[Mobile Bridge] Handshake: ${msg.app || "unknown"} (${msg.version || "?"} / ${msg.abi || "?"})`);
            } else if (msg.type === "ack") {
              console.log(`[Mobile Bridge] ACK ok=${msg.ok} status=${msg.status}`);
            }
          } catch {
            // Ignore malformed lines
          }
        }
      });

      socket.on("close", () => {
        this.clients.delete(socket);
        console.log(`[Mobile Bridge] Disconnected: ${peer}`);
      });

      socket.on("error", (err) => {
        console.warn(`[Mobile Bridge] Socket error (${peer}): ${err.message}`);
        this.clients.delete(socket);
      });
    });

    this.server.on("error", (err) => {
      this.listening = false;
      console.warn(`[Mobile Bridge] Failed to bind port ${this.port}: ${err.message}`);
    });

    this.server.listen(this.port, "127.0.0.1", () => {
      this.listening = true;
      console.log(`[Mobile Bridge] Listening on 127.0.0.1:${this.port} (SA-CHAOS GTA SA Mobile)`);
    });

    return this;
  }

  stop() {
    for (const sock of this.clients) {
      try {
        sock.destroy();
      } catch {}
    }
    this.clients.clear();
    if (this.server) {
      try {
        this.server.close();
      } catch {}
      this.server = null;
    }
    this.listening = false;
  }

  setPort(nextPort) {
    const parsed = Number(nextPort);
    if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 65535) {
      this.stop();
      return this;
    }
    if (this.server && this.listening && this.port === parsed) {
      return this;
    }
    this.stop();
    this.port = parsed;
    return this.start();
  }

  sendPayload(rawPayload) {
    if (this.clients.size === 0) return 0;
    const cmd = normalizeMobileCommand(rawPayload);
    if (!cmd) return 0;

    const line = JSON.stringify(cmd) + "\n";
    let sent = 0;
    for (const sock of this.clients) {
      if (!sock.destroyed && sock.writable) {
        try {
          sock.write(line);
          sent++;
        } catch {
          this.clients.delete(sock);
        }
      }
    }
    if (sent > 0) {
      console.log(`[Mobile Bridge] Sent -> ${sent} client(s): ${line.trim()}`);
    }
    return sent;
  }

  getStatus() {
    return {
      listening: this.listening,
      port: this.port,
      connectedClients: this.clients.size,
      lastClientInfo: this.lastClientInfo,
    };
  }
}

export function startMobileBridge(port = DEFAULT_MOBILE_PORT) {
  return new MobileBridgeServer(port).start();
}
