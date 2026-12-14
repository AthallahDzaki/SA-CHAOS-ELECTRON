import assert from "assert";
import crypto from "crypto";
import { spawn } from "child_process";
import path from "path";
import { fileURLToPath } from "url";
import axios from "axios";
import { DonationRelayClient } from "../main/server/donation-relay-client.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RELAY_SERVER_PATH = path.resolve(__dirname, "..", "donation-relay", "server.js");
const TEST_PORT = 18787;
const BASE_URL = `http://127.0.0.1:${TEST_PORT}`;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForHealth(timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await axios.get(`${BASE_URL}/health`, { timeout: 1000 });
      if (res.data?.ok) return res.data;
    } catch {
      await sleep(150);
    }
  }
  throw new Error("Relay server did not become healthy in time");
}

async function run() {
  const serverProc = spawn(process.execPath, [RELAY_SERVER_PATH], {
    env: { ...process.env, PORT: String(TEST_PORT), HOST: "127.0.0.1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let serverStderr = "";
  serverProc.stderr.on("data", (d) => {
    serverStderr += d.toString("utf8");
  });

  const received = [];
  let client = null;

  try {
    await waitForHealth().catch((err) => {
      throw new Error(`${err.message}\nServer stderr:\n${serverStderr}`);
    });

    const userKey = "testuserkey12345678";
    const secret = "super-secret-token";

    client = new DonationRelayClient({
      config: {
        Enabled: true,
        RelayUrl: BASE_URL,
        UserKey: userKey,
        WebhookSecret: secret,
      },
      onDonation: (donation) => {
        received.push(donation);
      },
    });

    // Wait for WS connection
    const connDeadline = Date.now() + 5000;
    while (!client.getStatus().connected && Date.now() < connDeadline) {
      await sleep(100);
    }
    assert.strictEqual(client.getStatus().connected, true, "Relay client should connect");

    // 1. Saweria with HMAC signature
    const saweriaPayload = JSON.stringify({
      id: "saw-001",
      donator_name: "Budi",
      amount_raw: 15000,
      message: "Gas chaos!",
    });
    const saweriaSig = crypto
      .createHmac("sha256", secret)
      .update(saweriaPayload, "utf8")
      .digest("hex");

    const r1 = await axios.post(`${BASE_URL}/webhook/saweria/${userKey}`, saweriaPayload, {
      headers: {
        "Content-Type": "application/json",
        "Saweria-Callback-Signature": saweriaSig,
      },
    });
    assert.strictEqual(r1.status, 200);
    assert.strictEqual(r1.data.delivered, 1);

    // 2. Duplicate Saweria should be ignored
    const r2 = await axios.post(`${BASE_URL}/webhook/saweria/${userKey}`, saweriaPayload, {
      headers: {
        "Content-Type": "application/json",
        "Saweria-Callback-Signature": saweriaSig,
      },
    });
    assert.strictEqual(r2.status, 200);
    assert.strictEqual(r2.data.duplicate, true);

    // 3. Trakteer with X-Webhook-Token header
    const r3 = await axios.post(
      `${BASE_URL}/webhook/trakteer/${userKey}`,
      {
        transaction_id: "trk-002",
        supporter_name: "Siti",
        price: 25000,
        supporter_message: "Semangat bang",
      },
      {
        headers: { "X-Webhook-Token": secret },
      }
    );
    assert.strictEqual(r3.status, 200);
    assert.strictEqual(r3.data.delivered, 1);

    // 4. SociaBuzz with query ?secret=
    const r4 = await axios.post(
      `${BASE_URL}/webhook/sociabuzz/${userKey}?secret=${encodeURIComponent(secret)}`,
      {
        id: "sb-003",
        supporter: "Andi",
        amount: 10000,
        message: "Spin dong",
      }
    );
    assert.strictEqual(r4.status, 200);
    assert.strictEqual(r4.data.delivered, 1);

    // 5. Unauthorized request must be rejected with 401
    let unauthorizedStatus = 0;
    try {
      await axios.post(`${BASE_URL}/webhook/saweria/${userKey}`, {
        id: "bad-004",
        donator_name: "Hacker",
        amount_raw: 999999,
      });
    } catch (err) {
      unauthorizedStatus = err.response?.status || 0;
    }
    assert.strictEqual(unauthorizedStatus, 401, "Missing/wrong secret must return 401");

    // Wait briefly for all WS frames to arrive
    await sleep(300);

    assert.strictEqual(received.length, 3, `Expected 3 unique donations, got ${received.length}`);
    assert.strictEqual(received[0].platform, "saweria");
    assert.strictEqual(received[0].donator_name, "Budi");
    assert.strictEqual(received[0].amount, 15000);

    assert.strictEqual(received[1].platform, "trakteer");
    assert.strictEqual(received[1].donator_name, "Siti");
    assert.strictEqual(received[1].amount, 25000);

    assert.strictEqual(received[2].platform, "sociabuzz");
    assert.strictEqual(received[2].donator_name, "Andi");
    assert.strictEqual(received[2].amount, 10000);

    console.log("PASS: Donation Relay end-to-end test succeeded (Saweria HMAC, dedupe, Trakteer, SociaBuzz, 401 auth).");
  } finally {
    if (client) client.disconnect();
    serverProc.kill();
  }
}

run().catch((err) => {
  console.error("FAIL:", err);
  process.exit(1);
});
