import test from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import {
  splitPushUrl,
  parseRoomResponse,
  parseEndResponse,
  mergeCatalogJson,
  verifyObsAddonTicket,
  OBS_STREAM_ADDON_KEY,
} from "../main/server/tiktok-obs-stream.js";

function b64url(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), "utf8");
  return buf.toString("base64").replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function signTestTicket(claims, privateKeyPem) {
  const header = b64url(JSON.stringify({ alg: "EdDSA", typ: "JWT", kid: "test" }));
  const payload = b64url(JSON.stringify(claims));
  const input = `${header}.${payload}`;
  const sig = crypto.sign(null, Buffer.from(input, "utf8"), crypto.createPrivateKey(privateKeyPem));
  return `${input}.${b64url(sig)}`;
}

test("splitPushUrl splits TikTok RTMPS push URL keeping ?expire=&sign= on stream key", () => {
  const res = splitPushUrl(
    "rtmps://push-rtmp-l1-va.tiktoklive.com/game/0f1e2d3c4b5a69788796?expire=1796900000&sign=ab12cd34"
  );
  assert.deepEqual(res, {
    server: "rtmps://push-rtmp-l1-va.tiktoklive.com/game",
    key: "0f1e2d3c4b5a69788796?expire=1796900000&sign=ab12cd34",
  });

  const named = splitPushUrl("rtmps://host.example/app?stream_key=k3y-abcdef&x=1");
  assert.deepEqual(named, {
    server: "rtmps://host.example/app?x=1",
    key: "k3y-abcdef",
  });

  assert.equal(splitPushUrl("rtmps://host.example/game"), null);
  assert.equal(splitPushUrl("https://not-rtmp.example/live/123456"), null);
});

test("parseRoomResponse handles success, 20003 session expired, and 4003202 room refused", () => {
  const ok = parseRoomResponse(
    JSON.stringify({
      status_code: 0,
      data: {
        id_str: "7400000000000000000",
        share_url: "https://www.tiktok.com/@streamer/live",
        stream_url: {
          rtmp_push_url:
            "rtmps://push-rtmp-l1-va.tiktoklive.com/game/0f1e2d3c4b5a6978?expire=1796900000&sign=ab12cd34",
        },
      },
    })
  );
  assert.equal(ok.ok, true);
  assert.equal(ok.room.server, "rtmps://push-rtmp-l1-va.tiktoklive.com/game");
  assert.equal(ok.room.key, "0f1e2d3c4b5a6978?expire=1796900000&sign=ab12cd34");
  assert.equal(ok.room.roomId, "7400000000000000000");

  const expired = parseRoomResponse(JSON.stringify({ status_code: 20003, data: { message: "User doesn't login" } }));
  assert.equal(expired.ok, false);
  assert.equal(expired.code, "TIKTOK_SESSION_EXPIRED");

  const refused = parseRoomResponse(
    JSON.stringify({ status_code: 4003202, data: { message: "room creation is not allowed" } })
  );
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "OBS_ROOM_NOT_ALLOWED");
});

test("parseEndResponse accepts status_code 0 and 30001 (already ended)", () => {
  assert.equal(parseEndResponse(JSON.stringify({ status_code: 0, data: {} })).ok, true);
  assert.equal(parseEndResponse(JSON.stringify({ status_code: 30001, status_msg: "room doesn't exist" })).ok, true);
  assert.equal(parseEndResponse(JSON.stringify({ status_code: 20003 })).code, "TIKTOK_SESSION_EXPIRED");
});

test("mergeCatalogJson extracts topics and game tags while ignoring user objects", () => {
  const catalog = { topics: [], games: [] };
  mergeCatalogJson(
    catalog,
    "https://webcast.tiktok.com/webcast/room/hashtag/list/",
    JSON.stringify({
      data: {
        hashtag_list: [
          { id: "5", title: "Gaming" },
          { id: 6, title: "Music" },
          { id: "5", title: "Gaming Duplicate" },
        ],
      },
    })
  );
  mergeCatalogJson(
    catalog,
    "https://webcast.tiktok.com/webcast/room/game_tag/list/",
    JSON.stringify({
      data: {
        items: [
          { game_tag_id: "1001", show_name: "Grand Theft Auto: San Andreas" },
          { id: "9", nickname: "some_user", title: "ignore me" },
        ],
      },
    })
  );
  assert.deepEqual(catalog.topics, [
    { id: "5", title: "Gaming" },
    { id: "6", title: "Music" },
  ]);
  assert.deepEqual(catalog.games, [{ id: "1001", name: "Grand Theft Auto: San Andreas" }]);
});

test("verifyObsAddonTicket rejects missing license, wrong addon claim, and accepts valid signed Ed25519 addon ticket", async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const now = Math.floor(Date.now() / 1000);

  // 1. Server returns 403 ADDON_REQUIRED
  const denied = await verifyObsAddonTicket({
    accessToken: "tok",
    boundTikTok: "streamer_a",
    publicKeyPem: publicKey,
    fetchImpl: async () =>
      new Response(JSON.stringify({ success: false, error: { code: "ADDON_REQUIRED", message: "Buy addon" } }), {
        status: 403,
        headers: { "Content-Type": "application/json" },
      }),
  });
  assert.equal(denied.allowed, false);
  assert.equal(denied.code, "ADDON_REQUIRED");

  // 2. Ticket signed for regular live connect (missing addon claim) -> MUST be rejected!
  const wrongClaimTicket = signTestTicket(
    { iat: now, exp: now + 120, target: "streamer_a", connector: "custom_beta" },
    privateKey
  );
  const wrongRes = await verifyObsAddonTicket({
    accessToken: "tok",
    boundTikTok: "streamer_a",
    publicKeyPem: publicKey,
    nowSec: now,
    fetchImpl: async () =>
      new Response(JSON.stringify({ success: true, data: { ticket: wrongClaimTicket, target: "streamer_a" } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
  });
  assert.equal(wrongRes.allowed, false);
  assert.equal(wrongRes.code, "ADDON_REQUIRED");

  // 3. Valid Ed25519 ticket with addon=SA-CHAOS-OBS-KEY & connector=obs_stream_key -> ALLOWED!
  const validTicket = signTestTicket(
    {
      iat: now,
      exp: now + 120,
      target: "streamer_a",
      connector: "obs_stream_key",
      addon: OBS_STREAM_ADDON_KEY,
    },
    privateKey
  );
  const okRes = await verifyObsAddonTicket({
    accessToken: "tok",
    boundTikTok: "streamer_a",
    publicKeyPem: publicKey,
    nowSec: now,
    fetchImpl: async () =>
      new Response(JSON.stringify({ success: true, data: { ticket: validTicket, target: "streamer_a" } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
  });
  assert.equal(okRes.allowed, true);
  assert.equal(okRes.target, "streamer_a");
});
