import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import {
  verifyConnectTicket,
  requestAndVerifyConnectTicket,
  evaluateLegacyV1LiveAccess,
  setConnectTicketPublicKey,
} from '../main/server/connect-ticket-verifier.js';

function b64url(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function makeTicket(claims, privateKeyPem) {
  const header = b64url(JSON.stringify({ alg: 'EdDSA', typ: 'JWT', kid: 'test-v1' }));
  const payload = b64url(JSON.stringify(claims));
  const input = `${header}.${payload}`;
  const sig = crypto.sign(null, Buffer.from(input, 'utf8'), crypto.createPrivateKey(privateKeyPem));
  return `${input}.${b64url(sig)}`;
}

test('Electron Connect-Ticket Enforcement Suite', async (t) => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  setConnectTicketPublicKey(publicKey);

  // Spin up mock SA-CHAOS Auth API endpoint /api/live/connect-ticket
  let boundUsername = 'streamer_bound';
  const apiServer = http.createServer(async (req, res) => {
    if (req.method === 'POST' && req.url === '/api/live/connect-ticket') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw || '{}');
      const target = String(body.target || '').trim().toLowerCase().replace(/^@+/, '');

      if (!boundUsername) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          success: false,
          error: { code: 'TIKTOK_NOT_BOUND', message: 'Not bound.' },
        }));
      }

      if (target !== boundUsername) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          success: false,
          error: { code: 'TIKTOK_MISMATCH', message: 'Target mismatch.' },
        }));
      }

      const now = Math.floor(Date.now() / 1000);
      const ticket = makeTicket(
        { sub: '1', target: boundUsername, connector: body.connector || 'indofinity', iat: now, exp: now + 180 },
        privateKey
      );
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        success: true,
        data: { ticket, target: boundUsername, expires_at: new Date((now + 180) * 1000).toISOString() },
      }));
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => apiServer.listen(0, '127.0.0.1', resolve));
  const { port } = apiServer.address();
  const apiBaseUrl = `http://127.0.0.1:${port}`;

  t.after(() => new Promise((resolve) => apiServer.close(resolve)));

  await t.test('1. Rejects connection without ticket', () => {
    const res = verifyConnectTicket(null, publicKey, { expectedTarget: 'streamer_bound' });
    assert.equal(res.valid, false);
    assert.equal(res.code, 'TICKET_MISSING');
  });

  await t.test('2. Rejects connection when user has no bound TikTok account', async () => {
    boundUsername = '';
    const res = await requestAndVerifyConnectTicket({
      target: 'anyone',
      connector: 'indofinity',
      accessToken: 'valid-token',
      boundTikTok: '',
      apiBaseUrl,
      publicKeyPem: publicKey,
    });
    assert.equal(res.allowed, false);
    assert.equal(res.code, 'TIKTOK_NOT_BOUND');
    boundUsername = 'streamer_bound';
  });

  await t.test('3. Rejects connection when target username differs from bound TikTok', async () => {
    const res = await requestAndVerifyConnectTicket({
      target: '@someone_else',
      connector: 'indofinity',
      accessToken: 'valid-token',
      boundTikTok: 'streamer_bound',
      apiBaseUrl,
      publicKeyPem: publicKey,
    });
    assert.equal(res.allowed, false);
    assert.equal(res.code, 'TIKTOK_MISMATCH');
  });

  await t.test('4. Rejects expired connect ticket', () => {
    const past = Math.floor(Date.now() / 1000) - 600;
    const expiredTicket = makeTicket({ sub: '1', target: 'streamer_bound', iat: past, exp: past + 120 }, privateKey);
    const res = verifyConnectTicket(expiredTicket, publicKey, { expectedTarget: 'streamer_bound' });
    assert.equal(res.valid, false);
    assert.equal(res.code, 'TICKET_EXPIRED');
  });

  await t.test('5. Rejects forged / tampered connect ticket signature', () => {
    const otherKeys = crypto.generateKeyPairSync('ed25519', {
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    const now = Math.floor(Date.now() / 1000);
    const forgedTicket = makeTicket({ sub: '1', target: 'streamer_bound', iat: now, exp: now + 120 }, otherKeys.privateKey);
    const res = verifyConnectTicket(forgedTicket, publicKey, { expectedTarget: 'streamer_bound' });
    assert.equal(res.valid, false);
    assert.equal(res.code, 'TICKET_INVALID_SIGNATURE');
  });

  await t.test('6. Rejects connection when Server API is unreachable', async () => {
    const res = await requestAndVerifyConnectTicket({
      target: 'streamer_bound',
      connector: 'indofinity',
      accessToken: 'valid-token',
      boundTikTok: 'streamer_bound',
      apiBaseUrl: 'http://127.0.0.1:1',
      publicKeyPem: publicKey,
      fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
    });
    assert.equal(res.allowed, false);
    assert.equal(res.code, 'SERVER_UNREACHABLE');
  });

  await t.test('7. Allows connection with valid EdDSA server-signed ticket matching bound target', async () => {
    const res = await requestAndVerifyConnectTicket({
      target: '@Streamer_Bound',
      connector: 'indofinity',
      accessToken: 'valid-token',
      boundTikTok: 'streamer_bound',
      apiBaseUrl,
      publicKeyPem: publicKey,
    });
    assert.equal(res.allowed, true);
    assert.equal(res.code, 'OK');
    assert.equal(res.target, 'streamer_bound');
  });

  await t.test('8. Pre-V2 release: evaluateLegacyV1LiveAccess allows V1 without V2 session, checks V1 owner mismatch, and defers to V2 when V2 session active', () => {
    // V1 with no V2 session and no owner yet -> allowed
    const v1Open = evaluateLegacyV1LiveAccess({
      target: '@v1_user',
      authSession: { user: null, accessToken: null },
      legacyV1Session: null,
    });
    assert.equal(v1Open?.allowed, true);
    assert.equal(v1Open?.code, 'OK_LEGACY_V1');

    // V1 with known owner and matching target -> allowed
    const v1Match = evaluateLegacyV1LiveAccess({
      target: '@V1_User',
      authSession: { user: null, accessToken: null },
      legacyV1Session: { validated: true, owner: 'v1_user' },
    });
    assert.equal(v1Match?.allowed, true);
    assert.equal(v1Match?.code, 'OK_LEGACY_V1');

    // V1 with known owner and different target -> blocked with TIKTOK_MISMATCH
    const v1Mismatch = evaluateLegacyV1LiveAccess({
      target: '@intruder',
      authSession: { user: null, accessToken: null },
      legacyV1Session: { validated: true, owner: 'v1_user' },
    });
    assert.equal(v1Mismatch?.allowed, false);
    assert.equal(v1Mismatch?.code, 'TIKTOK_MISMATCH');

    // Active V2 session -> returns null (caller must enforce EdDSA connect-ticket)
    const v2Active = evaluateLegacyV1LiveAccess({
      target: '@v1_user',
      authSession: { user: { id: 1 }, accessToken: 'jwt-123' },
      legacyV1Session: { validated: true, owner: 'v1_user' },
    });
    assert.equal(v2Active, null);

    // Explicit strict V2 flag -> returns null even without V2 session
    const v2Strict = evaluateLegacyV1LiveAccess({
      target: '@v1_user',
      authSession: { user: null, accessToken: null },
      legacyV1Session: { validated: true, owner: 'v1_user' },
      requireV2ConnectTicket: true,
    });
    assert.equal(v2Strict, null);
  });
});
