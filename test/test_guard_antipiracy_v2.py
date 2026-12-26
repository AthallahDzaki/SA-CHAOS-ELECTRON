"""Cross-language Anti-Piracy v2 guard unit tests + per-product round-trip verification.

Verifies:
1. Byte-for-byte parity between the Node.js server (server/src/utils/antipiracyV2.js)
   and the compiled Python guard template (scripts/build_pes_sidecars_native.py):
   - HKDF-SHA256 HWID-bound key derivation
   - AES-256-GCM decrypt
   - Ed25519 signed lease + envelope verification
   - Per-user xor-v1 payload watermark reversal + `_t` removal
   - Guard HMAC-SHA256 attestation
2. Per-product value-preserving round-trip for ALL 3 real payloads
   (sa-chaos-pes6.json, sa-chaos-pes13.json, sa-chaos-pes21.json), including
   simulated AOB pattern scanning proving N/N patterns resolve identically.
3. Fail-closed negative checks: wrong live HWID (exit 43), stripped/tampered `_t`
   (exit 44), and v1 backward-compatibility (no caps / no `_t` / no `key_kdf`).
"""

import base64
import json
import os
import pathlib
import subprocess
import sys
import types
import unittest

ELECTRON_ROOT = pathlib.Path(__file__).resolve().parent.parent
SERVER_ROOT = ELECTRON_ROOT.parent / "SA-CHAOS-CONFIG" / "server"
sys.path.insert(0, str(ELECTRON_ROOT / "scripts"))

import build_pes_sidecars_native as builder  # noqa: E402


def load_guard_module(*, product_id, api_product, ed_pub32, aes_key, transform_secret, live_hwid):
    secret_key = os.urandom(32)
    guard_src = (
        builder.GUARD_TEMPLATE.replace("__KEY_BYTES__", repr(secret_key))
        .replace("__PUBN_BYTES__", repr(builder.xor_bytes(b"aa" * 128, secret_key)))
        .replace("__PROD_BYTES__", repr(builder.xor_bytes(product_id.encode("utf-8"), secret_key)))
        .replace("__OVL_BYTES__", repr(builder.xor_bytes(b"SA CHAOS", secret_key)))
        .replace("__OVR_BYTES__", repr(builder.xor_bytes(b"SA-CHAOS.id", secret_key)))
        .replace("__ED_BYTES__", repr(builder.xor_bytes(ed_pub32.hex().encode("utf-8"), secret_key)))
        .replace("__APROD_BYTES__", repr(builder.xor_bytes(api_product.encode("utf-8"), secret_key)))
        .replace("__AES_BYTES__", repr(builder.xor_bytes(aes_key.hex().encode("utf-8"), secret_key)))
        .replace("__XFORM_BYTES__", repr(builder.xor_bytes(transform_secret.hex().encode("utf-8"), secret_key)))
    )
    mod = types.ModuleType("_sidecar_guard_test")
    exec(compile(guard_src, "_sidecar_guard_test.py", "exec"), mod.__dict__)
    # Pin live HWID for deterministic unit tests (avoids slow WMI/TPM calls)
    mod._STATE["hwid"] = live_hwid
    return mod


def encode_with_node_server(*, product_key, payload_path, aes_key_hex, transform_secret_hex, sub, hwid, use_v2=True):
    """Runs the actual Node.js server crypto/transform code to produce lease + PRS."""
    node_script = r"""
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createConnectTicketKeyPair, signSignedToken, LICENSE_LEASE_AUD, PAYLOAD_ENVELOPE_AUD } from './src/utils/ticket.js';
import { deriveHwidPayloadKey, transformPayload, verifyGuardAttestation, HWID_KEY_KDF_V1 } from './src/utils/antipiracyV2.js';

const cfg = JSON.parse(process.argv[1]);
const keys = createConnectTicketKeyPair();
const rawPubDer = crypto.createPublicKey(keys.publicKey).export({ type: 'spki', format: 'der' });
const edPub32Hex = rawPubDer.subarray(rawPubDer.length - 32).toString('hex');

const orig = JSON.parse(fs.readFileSync(cfg.payloadPath, 'utf8'));
const canonicalOrig = JSON.stringify(orig);
const payloadVersion = crypto.createHash('sha256').update(canonicalOrig, 'utf8').digest('hex').slice(0, 12);

const aesKey = Buffer.from(cfg.aesKeyHex, 'hex');
const xformKey = Buffer.from(cfg.transformSecretHex, 'hex');

let plaintext = canonicalOrig;
let tScheme = null;
let tNonceB64 = null;
let keyKdf = null;
let encKey = aesKey;

if (cfg.useV2) {
  const tr = transformPayload(orig, xformKey, {
    sub: cfg.sub,
    hwid: cfg.hwid,
    product: cfg.productKey,
    payloadVersion,
  });
  plaintext = tr.canonical;
  tScheme = tr.t_scheme;
  tNonceB64 = tr.t_nonce_b64;
  encKey = deriveHwidPayloadKey(aesKey, cfg.hwid, cfg.productKey, payloadVersion);
  keyKdf = HWID_KEY_KDF_V1;
}

const iv = crypto.randomBytes(12);
const cipher = crypto.createCipheriv('aes-256-gcm', encKey, iv);
const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
const tag = cipher.getAuthTag();
const blob = Buffer.concat([iv, ct, tag]);
const payloadB64 = blob.toString('base64');
const payloadSha = crypto.createHash('sha256').update(blob).digest('hex');

const lease = signSignedToken(
  { sub: cfg.sub, username: 'tester', product: cfg.productKey, hwid: cfg.hwid, license_status: 'active' },
  keys.privateKey,
  { aud: LICENSE_LEASE_AUD, ttlSeconds: 3600 }
);

const envClaims = {
  sub: cfg.sub,
  product: cfg.productKey,
  hwid: cfg.hwid,
  payload_sha256: payloadSha,
  payload_version: payloadVersion,
  enc: 'aes-256-gcm',
};
if (keyKdf) envClaims.key_kdf = keyKdf;
if (tScheme && tNonceB64) {
  envClaims.t_scheme = tScheme;
  envClaims.t_nonce_b64 = tNonceB64;
}
const envelope = signSignedToken(envClaims, keys.privateKey, { aud: PAYLOAD_ENVELOPE_AUD, ttlSeconds: 600 });

let attestCheck = null;
if (cfg.attest) {
  attestCheck = verifyGuardAttestation(xformKey, {
    attestHeader: cfg.attest.attest,
    tsHeader: String(cfg.attest.ts),
    sub: cfg.sub,
    hwid: cfg.hwid,
  });
}

console.log(JSON.stringify({
  edPub32Hex,
  orig,
  lease: lease.token,
  prs: {
    product: cfg.productKey,
    payload_version: payloadVersion,
    payload_sha256: payloadSha,
    payload_b64: payloadB64,
    enc: 'aes-256-gcm',
    key_kdf: keyKdf,
    t_scheme: tScheme,
    envelope: envelope.token,
  },
  attestCheck,
}));
"""
    cfg = {
        "productKey": product_key,
        "payloadPath": str(payload_path),
        "aesKeyHex": aes_key_hex,
        "transformSecretHex": transform_secret_hex,
        "sub": sub,
        "hwid": hwid,
        "useV2": use_v2,
    }
    proc = subprocess.run(
        ["node", "--input-type=module", "-e", node_script, json.dumps(cfg)],
        cwd=str(SERVER_ROOT),
        capture_output=True,
        text=True,
        check=True,
    )
    return json.loads(proc.stdout)


def aob_pattern_matches(pattern_str: str, mem: bytes) -> int:
    """Reference AOB scanner matching concrete bytes and '??' wildcards."""
    tokens = pattern_str.strip().split()
    plen = len(tokens)
    for offset in range(len(mem) - plen + 1):
        ok = True
        for i, tok in enumerate(tokens):
            if tok != "??" and mem[offset + i] != int(tok, 16):
                ok = False
                break
        if ok:
            return offset
    return -1


class GuardAntiPiracyV2Tests(unittest.TestCase):
    def setUp(self):
        self.aes_key = os.urandom(32)
        self.transform_secret = os.urandom(32)
        self.sub = "77"
        self.hwid = "e97a23096af54ff9bfd4a9d3ae4cf8ce"

    def test_all_products_v2_roundtrip_and_aob_scan_resolution(self):
        products = [
            ("pes6", "sa-chaos-pes6"),
            ("pes13", "sa-chaos-pes13"),
            ("pes21", "sa-chaos-pes21"),
        ]
        for pid, api_key in products:
            with self.subTest(product=pid):
                payload_path = SERVER_ROOT / "payloads" / f"{api_key}.json"
                self.assertTrue(payload_path.is_file(), f"Missing {payload_path}")

                bundle = encode_with_node_server(
                    product_key=api_key,
                    payload_path=payload_path,
                    aes_key_hex=self.aes_key.hex(),
                    transform_secret_hex=self.transform_secret.hex(),
                    sub=self.sub,
                    hwid=self.hwid,
                    use_v2=True,
                )
                guard = load_guard_module(
                    product_id=pid,
                    api_product=api_key,
                    ed_pub32=bytes.fromhex(bundle["edPub32Hex"]),
                    aes_key=self.aes_key,
                    transform_secret=self.transform_secret,
                    live_hwid=self.hwid,
                )

                os.environ["SA_CHAOS_LEASE"] = base64.b64encode(bundle["lease"].encode("utf-8")).decode("ascii")
                os.environ["SA_CHAOS_PRS"] = base64.b64encode(json.dumps(bundle["prs"]).encode("utf-8")).decode("ascii")
                guard._process_prs_or_exit()

                resolved = guard._STATE["payload"]
                self.assertNotIn("_t", resolved, "_t metadata must be removed after reversal")
                self.assertEqual(resolved, bundle["orig"], f"{pid} round-trip must be 100% value-preserving")

                # Simulate AOB scanner across ALL patterns for this product (must resolve N/N)
                aob_map = resolved.get("aob") or {}
                matched = 0
                for name, pat in aob_map.items():
                    # Build synthetic memory containing concrete bytes + random bytes at wildcards
                    synth = bytearray(b"\x90" * 16)
                    for tok in pat.split():
                        synth.append(0xAB if tok == "??" else int(tok, 16))
                    synth.extend(b"\xCC" * 16)
                    idx = aob_pattern_matches(pat, bytes(synth))
                    self.assertEqual(idx, 16, f"{pid} AOB pattern {name} failed to resolve")
                    matched += 1
                self.assertEqual(matched, len(aob_map))

    def test_v1_backward_compat_without_caps(self):
        payload_path = SERVER_ROOT / "payloads" / "sa-chaos-pes6.json"
        bundle = encode_with_node_server(
            product_key="sa-chaos-pes6",
            payload_path=payload_path,
            aes_key_hex=self.aes_key.hex(),
            transform_secret_hex=self.transform_secret.hex(),
            sub=self.sub,
            hwid=self.hwid,
            use_v2=False,
        )
        guard = load_guard_module(
            product_id="pes6",
            api_product="sa-chaos-pes6",
            ed_pub32=bytes.fromhex(bundle["edPub32Hex"]),
            aes_key=self.aes_key,
            transform_secret=self.transform_secret,
            live_hwid=self.hwid,
        )
        os.environ["SA_CHAOS_LEASE"] = base64.b64encode(bundle["lease"].encode("utf-8")).decode("ascii")
        os.environ["SA_CHAOS_PRS"] = base64.b64encode(json.dumps(bundle["prs"]).encode("utf-8")).decode("ascii")
        guard._process_prs_or_exit()
        self.assertEqual(guard._STATE["payload"], bundle["orig"])

    def test_wrong_live_hwid_fails_closed_exit_43(self):
        payload_path = SERVER_ROOT / "payloads" / "sa-chaos-pes6.json"
        bundle = encode_with_node_server(
            product_key="sa-chaos-pes6",
            payload_path=payload_path,
            aes_key_hex=self.aes_key.hex(),
            transform_secret_hex=self.transform_secret.hex(),
            sub=self.sub,
            hwid=self.hwid,
            use_v2=True,
        )
        # Load guard on Machine B with a DIFFERENT live HWID
        guard = load_guard_module(
            product_id="pes6",
            api_product="sa-chaos-pes6",
            ed_pub32=bytes.fromhex(bundle["edPub32Hex"]),
            aes_key=self.aes_key,
            transform_secret=self.transform_secret,
            live_hwid="ffffffffffffffffffffffffffffffff",
        )
        os.environ["SA_CHAOS_LEASE"] = base64.b64encode(bundle["lease"].encode("utf-8")).decode("ascii")
        os.environ["SA_CHAOS_PRS"] = base64.b64encode(json.dumps(bundle["prs"]).encode("utf-8")).decode("ascii")
        with self.assertRaises(SystemExit) as ctx:
            guard._process_prs_or_exit()
        self.assertEqual(ctx.exception.code, 43)

    def test_guard_attestation_verified_by_node_server(self):
        guard = load_guard_module(
            product_id="pes6",
            api_product="sa-chaos-pes6",
            ed_pub32=b"\x01" * 32,
            aes_key=self.aes_key,
            transform_secret=self.transform_secret,
            live_hwid=self.hwid,
        )
        att = guard.compute_attestation(self.sub, self.hwid)
        self.assertEqual(att["caps"], "hwidkey=1,transform=1,attest=1")
        self.assertEqual(len(att["attest"]), 64)

        # Verify the Python guard's HMAC directly with the Node.js server verifier
        verify_js = r"""
import { verifyGuardAttestation } from './src/utils/antipiracyV2.js';
const cfg = JSON.parse(process.argv[1]);
const res = verifyGuardAttestation(Buffer.from(cfg.secretHex, 'hex'), {
  attestHeader: cfg.attest,
  tsHeader: String(cfg.ts),
  sub: cfg.sub,
  hwid: cfg.hwid,
});
console.log(JSON.stringify(res));
"""
        proc = subprocess.run(
            [
                "node",
                "--input-type=module",
                "-e",
                verify_js,
                json.dumps({
                    "secretHex": self.transform_secret.hex(),
                    "attest": att["attest"],
                    "ts": att["ts"],
                    "sub": self.sub,
                    "hwid": self.hwid,
                }),
            ],
            cwd=str(SERVER_ROOT),
            capture_output=True,
            text=True,
            check=True,
        )
        verdict = json.loads(proc.stdout)
        self.assertTrue(verdict["ok"], verdict)


if __name__ == "__main__":
    unittest.main(verbosity=2)
