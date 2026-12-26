import test from "node:test";
import assert from "node:assert/strict";
import { fetchSidecarRuntime, FATAL_LICENSE_CODES } from "../main/pes/pesPayloadService.js";

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

// Build a fetch stub from a map of "METHOD /path" -> response (path without query).
function makeFetch(routes, calls = []) {
  return async (url, opts = {}) => {
    const method = (opts.method || "GET").toUpperCase();
    const u = new URL(url);
    const key = `${method} ${u.pathname}`;
    calls.push({ key, url, opts });
    const r = routes[key];
    if (!r) throw new Error(`unexpected request: ${key}`);
    if (typeof r === "function") return r(opts);
    return r;
  };
}

const okHeartbeat = jsonResponse(200, {
  success: true,
  data: { lease: "LEASE.AAA.BBB", lease_expires_at: "2099-01-01T00:00:00Z", grace_seconds: 21600, license_status: "active", product: "sa-chaos-pes6" },
});
const okPayload = jsonResponse(200, {
  success: true,
  data: { product: "sa-chaos-pes6", payload_version: "v1", payload_sha256: "abc123", payload_b64: "eyJ4IjoxfQ==", envelope: "ENV.AAA.BBB" },
});

test("fails closed with UNAUTHORIZED when there is no access token", async () => {
  const res = await fetchSidecarRuntime({ productKey: "sa-chaos-pes6", hwid: "HW1", accessToken: "", fetchImpl: async () => { throw new Error("must not call"); } });
  assert.equal(res.ok, false);
  assert.equal(res.code, "UNAUTHORIZED");
  assert.ok(FATAL_LICENSE_CODES.has(res.code));
});

test("happy path returns lease + payload and sends Bearer token + hwid", async () => {
  const calls = [];
  const fetchImpl = makeFetch({
    "POST /api/live/heartbeat": okHeartbeat,
    "GET /api/products/sa-chaos-pes6/prs": okPayload,
  }, calls);

  const res = await fetchSidecarRuntime({
    productKey: "sa-chaos-pes6",
    hwid: "HW-123",
    accessToken: "jwt-token",
    apiBaseUrl: "https://api.sa-chaos.id/",
    fetchImpl,
  });

  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.lease, "LEASE.AAA.BBB");
  assert.equal(res.payload.envelope, "ENV.AAA.BBB");
  assert.equal(res.payload.payload_sha256, "abc123");

  const hb = calls.find((c) => c.key === "POST /api/live/heartbeat");
  assert.equal(hb.opts.headers.Authorization, "Bearer jwt-token");
  assert.deepEqual(JSON.parse(hb.opts.body), { product: "sa-chaos-pes6", hwid: "HW-123" });
  const prs = calls.find((c) => c.key === "GET /api/products/sa-chaos-pes6/prs");
  assert.ok(prs.url.includes("hwid=HW-123"));
});

test("leaseOnly skips the payload fetch entirely", async () => {
  const calls = [];
  const fetchImpl = makeFetch({ "POST /api/live/heartbeat": okHeartbeat }, calls);
  const res = await fetchSidecarRuntime({ productKey: "sa-chaos-pes6", hwid: "HW1", accessToken: "t", fetchImpl, leaseOnly: true });
  assert.equal(res.ok, true);
  assert.equal(res.lease, "LEASE.AAA.BBB");
  assert.equal(res.payload, undefined);
  assert.equal(calls.filter((c) => c.key.includes("/prs")).length, 0, "must not fetch payload");
});

test("propagates a server license denial (revoked) and marks it fatal", async () => {
  const fetchImpl = makeFetch({
    "POST /api/live/heartbeat": jsonResponse(403, { success: false, error: { code: "LICENSE_REVOKED", message: "Lisensi dicabut." } }),
  });
  const res = await fetchSidecarRuntime({ productKey: "sa-chaos-pes6", hwid: "HW1", accessToken: "t", fetchImpl });
  assert.equal(res.ok, false);
  assert.equal(res.code, "LICENSE_REVOKED");
  assert.ok(FATAL_LICENSE_CODES.has(res.code));
});

test("reports PAYLOAD_UNAVAILABLE when the heartbeat passes but no blob is configured", async () => {
  const fetchImpl = makeFetch({
    "POST /api/live/heartbeat": okHeartbeat,
    "GET /api/products/sa-chaos-pes6/prs": jsonResponse(503, { success: false, error: { code: "PAYLOAD_UNAVAILABLE", message: "Belum tersedia." } }),
  });
  const res = await fetchSidecarRuntime({ productKey: "sa-chaos-pes6", hwid: "HW1", accessToken: "t", fetchImpl });
  assert.equal(res.ok, false);
  assert.equal(res.code, "PAYLOAD_UNAVAILABLE");
});

test("network error surfaces as SERVER_UNREACHABLE (not fatal — sidecar grace handles it)", async () => {
  const fetchImpl = async () => { throw new Error("ECONNREFUSED"); };
  const res = await fetchSidecarRuntime({ productKey: "sa-chaos-pes6", hwid: "HW1", accessToken: "t", fetchImpl });
  assert.equal(res.ok, false);
  assert.equal(res.code, "SERVER_UNREACHABLE");
  assert.equal(FATAL_LICENSE_CODES.has(res.code), false);
});

test("forwards X-SA-Chaos-Guard-Caps and attestation headers on /prs when provided", async () => {
  const calls = [];
  const fetchImpl = makeFetch({
    "POST /api/live/heartbeat": okHeartbeat,
    "GET /api/products/sa-chaos-pes6/prs": jsonResponse(200, {
      success: true,
      data: {
        product: "sa-chaos-pes6",
        payload_version: "v2",
        payload_sha256: "sha2",
        payload_b64: "Y2lwaGVy",
        enc: "aes-256-gcm",
        key_kdf: "hkdf-sha256-hwid",
        t_scheme: "xor-v1",
        envelope: "ENV.V2.SIG",
      },
    }),
  }, calls);

  const res = await fetchSidecarRuntime({
    productKey: "sa-chaos-pes6",
    hwid: "HW-V2",
    accessToken: "jwt-v2",
    guardCaps: "transform=1,hwidkey=1,attest=1",
    attest: { ts: 1735200000, signature: "a".repeat(64) },
    fetchImpl,
  });

  assert.equal(res.ok, true);
  assert.equal(res.payload.key_kdf, "hkdf-sha256-hwid");
  assert.equal(res.payload.t_scheme, "xor-v1");
  const prs = calls.find((c) => c.key === "GET /api/products/sa-chaos-pes6/prs");
  assert.equal(prs.opts.headers["X-SA-Chaos-Guard-Caps"], "transform=1,hwidkey=1,attest=1");
  assert.equal(prs.opts.headers["X-SA-Chaos-Attest"], "a".repeat(64));
  assert.equal(prs.opts.headers["X-SA-Chaos-Attest-TS"], "1735200000");
});

test("treats server attestation rejection codes as fatal", async () => {
  const fetchImpl = makeFetch({
    "POST /api/live/heartbeat": okHeartbeat,
    "GET /api/products/sa-chaos-pes6/prs": jsonResponse(403, {
      success: false,
      error: { code: "ATTESTATION_INVALID", message: "Guard attestation failed." },
    }),
  });
  const res = await fetchSidecarRuntime({
    productKey: "sa-chaos-pes6",
    hwid: "HW-V2",
    accessToken: "jwt-v2",
    guardCaps: "attest=1",
    attest: { ts: 1735200000, signature: "0".repeat(64) },
    fetchImpl,
  });
  assert.equal(res.ok, false);
  assert.equal(res.code, "ATTESTATION_INVALID");
  assert.ok(FATAL_LICENSE_CODES.has(res.code));
});
