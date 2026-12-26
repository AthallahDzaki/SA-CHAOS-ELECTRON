r"""
build_pes_sidecars_native.py — Hardened Native C (Cython + MSVC /O2) Sidecar Builder
====================================================================================
Compiles pure WebSocket PES engines (PES6, PES_13, PES21 + chaos_core + overlays +
_sidecar_guard) into TRUE NATIVE x64 MACHINE CODE (.pyd DLLs via Cython + MSVC /O2 —
ZERO .pyc bytecode!).

Multi-Layer Protection (Compiled Inside Native Cython .pyd Modules):
  1. NO reliance on _native_entry.pyc: `verify_or_exit()` is injected directly inside
     compiled Cython `PES6.main()` / `PES_13.main()` / `PES21.main()` AND inside
     `chaos_core.ChaosWebSocketServer.run()`.
  2. Per-Command Guard inside compiled `chaos_core.ChaosWebSocketServer.handle_client_command()`:
     every WebSocket command must pass `verify_command(obj)` (verifies per-launch 256-bit
     `SA_CHAOS_WS_TOKEN` via constant-time HMAC compare, active RSA-2048 verified state,
     expiry timestamp, and anti-debugger check).
  3. RSA-2048 PKCS#1 v1.5 SHA-256 `sig_v2` + Hybrid TPM HWID (`SA-CHAOS-HWID-v2`) +
     fresh `server_ts` (<= 600s) + XOR-obfuscated Public Key & overlay labels.
  4. String-leak audit on the module constants and on the unpacked contents of every output EXE.
"""

import argparse
import ast
import base64
import hashlib
import json
import os
import pathlib
import shutil
import subprocess
import sys

TARGETS = {
    "pes6": {
        "exe_name": "SA_CHAOS_PES6",
        "entry_mod": "PES6",
        "sachaos_key": "sa-chaos-pes6",
        "overlay_left": "SA CHAOS PES 6",
        "overlay_right": "SA-CHAOS.id",
        "modules": ["chaos_core", "pes6_overlay", "PES6", "_sidecar_guard"],
    },
    "pes13": {
        "exe_name": "SA_CHAOS_PES13",
        "entry_mod": "PES_13",
        "sachaos_key": "sa-chaos-pes13",
        "overlay_left": "SA CHAOS PES 13",
        "overlay_right": "SA-CHAOS.id",
        "modules": ["chaos_core", "pes13_overlay", "PES_13", "_sidecar_guard"],
    },
    "pes21": {
        "exe_name": "SA_CHAOS_PES21",
        "entry_mod": "PES21",
        "sachaos_key": "sa-chaos-pes21",
        "overlay_left": "SA CHAOS PES 21",
        "overlay_right": "SA-CHAOS.id",
        "modules": ["chaos_core", "PES21", "_sidecar_guard"],
    },
}

# ----------------------------------------------------------------------------
# Server-delivered payload (step 9b): per-game memory offsets + AOB signatures
# are pulled OUT of the entry module at build time into a JSON payload served by
# api.sa-chaos.id, and the literals are replaced with get_payload() loaders so
# they are never compiled into the shipped .pyd. A pirated exe therefore has no
# offsets, no AOB patterns, and no shellcode addresses — it is inert.
#   - "dict": a module-level {name: int} offset table  -> payload[into]
#   - "scalar_prefix": module-level NAME = <const> whose name starts with prefix
#   - "tuple_list_field": a list of tuples; take elt[value_index] keyed by
#     elt[key_index] (the AOB pattern, leaving its extractor lambda in place)
# ----------------------------------------------------------------------------
PAYLOAD_SPECS = {
    "pes6": [
        {"kind": "dict", "name": "DEFAULT_PES6_ADDRS", "into": "addrs"},
        {"kind": "scalar_prefix", "prefix": "AOB_", "type": "str", "into": "aob"},
    ],
    "pes13": [
        {"kind": "dict", "name": "DEFAULT_PES13_ADDRS", "into": "addrs"},
        {"kind": "tuple_list_field", "name": "AOB_SPECS", "key_index": 0, "value_index": 1, "into": "aob"},
    ],
    "pes21": [
        {"kind": "scalar_prefix", "prefix": "RVA_", "type": "int", "into": "addrs"},
    ],
}

_PAYLOAD_LOADER = '__import__("_sidecar_guard").get_payload()'


def extract_payload_literals(src_text: str, specs: list):
    """
    Pull sensitive literals (offsets + AOB signatures) out of an entry module's
    source. Returns (payload, new_src): `payload` is the JSON-able dict served by
    api.sa-chaos.id; `new_src` has every extracted literal replaced by a
    get_payload() loader, so nothing sensitive is compiled into the .pyd.
    Raises ValueError if a declared literal is missing (fail the build loudly).
    """
    tree = ast.parse(src_text)
    line_starts = [0]
    for line in src_text.splitlines(keepends=True):
        line_starts.append(line_starts[-1] + len(line))

    def span(node):
        return (
            line_starts[node.lineno - 1] + node.col_offset,
            line_starts[node.end_lineno - 1] + node.end_col_offset,
        )

    def module_assign(name):
        for node in tree.body:
            if (isinstance(node, ast.Assign) and len(node.targets) == 1
                    and isinstance(node.targets[0], ast.Name)
                    and node.targets[0].id == name):
                return node
        return None

    payload = {}
    edits = []  # (start, end, new_text)

    for spec in specs:
        kind = spec["kind"]
        into = spec["into"]
        group = payload.setdefault(into, {})

        if kind == "dict":
            node = module_assign(spec["name"])
            if node is None or not isinstance(node.value, ast.Dict):
                raise ValueError(f"dict literal {spec['name']!r} not found at module level")
            value = ast.literal_eval(node.value)
            if not isinstance(value, dict) or not value:
                raise ValueError(f"{spec['name']!r} is not a non-empty dict literal")
            group.update(value)
            s, e = span(node.value)
            edits.append((s, e, f'{_PAYLOAD_LOADER}["{into}"]'))

        elif kind == "scalar_prefix":
            want = str if spec["type"] == "str" else int
            found = 0
            for node in tree.body:
                if not (isinstance(node, ast.Assign) and len(node.targets) == 1
                        and isinstance(node.targets[0], ast.Name)):
                    continue
                name = node.targets[0].id
                if not name.startswith(spec["prefix"]):
                    continue
                try:
                    val = ast.literal_eval(node.value)
                except Exception:
                    continue
                if isinstance(val, bool) or not isinstance(val, want):
                    continue
                group[name] = val
                s, e = span(node.value)
                edits.append((s, e, f'{_PAYLOAD_LOADER}["{into}"]["{name}"]'))
                found += 1
            if found == 0:
                raise ValueError(f"no module-level {spec['prefix']}* {spec['type']} constants found")

        elif kind == "tuple_list_field":
            node = module_assign(spec["name"])
            if node is None or not isinstance(node.value, ast.List):
                raise ValueError(f"list literal {spec['name']!r} not found at module level")
            ki, vi = spec["key_index"], spec["value_index"]
            found = 0
            for elt in node.value.elts:
                if not isinstance(elt, ast.Tuple) or len(elt.elts) <= max(ki, vi):
                    continue
                key = ast.literal_eval(elt.elts[ki])
                val = ast.literal_eval(elt.elts[vi])
                if not isinstance(key, str) or not isinstance(val, str):
                    continue
                if key in group:
                    raise ValueError(f"duplicate AOB key {key!r} in {spec['name']!r}")
                group[key] = val
                s, e = span(elt.elts[vi])
                edits.append((s, e, f'{_PAYLOAD_LOADER}["{into}"]["{key}"]'))
                found += 1
            if found == 0:
                raise ValueError(f"no extractable tuples in {spec['name']!r}")

        else:
            raise ValueError(f"unknown payload spec kind {kind!r}")

        if not group:
            payload.pop(into, None)

    # Apply right-to-left so earlier byte offsets stay valid.
    out = src_text
    for s, e, new_text in sorted(edits, key=lambda x: x[0], reverse=True):
        out = out[:s] + new_text + out[e:]
    return payload, out


def payload_audit_needles(payload: dict) -> list:
    """ASCII literals that must NOT survive into the compiled module: AOB pattern
    strings (marshaled as str). Integer offsets are not ASCII in bytecode, so the
    guarantee for those is source-level (the literal is replaced by a loader)."""
    needles = []
    for group in payload.values():
        for value in group.values():
            if isinstance(value, str) and len(value) >= 8:
                needles.append(value)
    return needles

AUDIT_NEEDLES = [
    b"updater.sa-chaos.my.id",
    b"verify.php",
    b"download.php",
    b"SA CHAOS PES 6",
    b"SA CHAOS PES 13",
    b"SA-CHAOS.id",
    b"Masa Percobaan",
    b"Athallah Dzaki",
]

GUARD_TEMPLATE = r'''
import base64
import ctypes
import hashlib
import hmac
import json
import os
import re
import struct
import subprocess
import sys
import time

_K = __KEY_BYTES__
_E_PUBN = __PUBN_BYTES__
_E_PROD = __PROD_BYTES__
_E_OVL = __OVL_BYTES__
_E_OVR = __OVR_BYTES__
_E_ED = __ED_BYTES__
_E_APROD = __APROD_BYTES__
_E_AES = __AES_BYTES__
_E_XFORM = __XFORM_BYTES__
_SHA256_DER_PREFIX = bytes.fromhex("3031300d060960864801650304020105000420")

_LEASE_AUD = "sa-chaos-license-lease"
_PAYLOAD_AUD = "sa-chaos-sidecar-payload"
_TRANSFORM_SCHEME_V1 = "xor-v1"
_HWID_KEY_KDF_V1 = "hkdf-sha256-hwid"

# Ed25519 (RFC 8032) constants for pure-Python verification of server-signed
# license leases and payload envelopes (same curve/scheme as api.sa-chaos.id).
_ED_P = 2 ** 255 - 19
_ED_L = 2 ** 252 + 27742317777372353535851937790883648493
_ED_D = (-121665 * pow(121666, _ED_P - 2, _ED_P)) % _ED_P
_ED_I = pow(2, (_ED_P - 1) // 4, _ED_P)

_BAD_UUIDS = {
    "",
    "00000000-0000-0000-0000-000000000000",
    "FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF",
    "03000200-0400-0500-0006-000700080009",
}
_BAD_SERIALS = {
    "", "NONE", "DEFAULT STRING", "TO BE FILLED BY O.E.M.",
    "NOT SPECIFIED", "N/A", "0", "00000000", "123456789", "SYSTEM SERIAL NUMBER",
}

_STATE = {
    "verified": False,
    "owner": "",
    "expires_at": 0,
    "verified_at": 0,
    "ws_token": "",
    "hwid": "",
    "payload": None,
    "lease_expires_at": 0,
}


def _dx(blob: bytes) -> str:
    kl = len(_K)
    return bytes(b ^ _K[i % kl] for i, b in enumerate(blob)).decode("utf-8", errors="ignore")


def overlay_left() -> str:
    return _dx(_E_OVL)


def overlay_right() -> str:
    return _dx(_E_OVR)


def _is_debugger_attached() -> bool:
    try:
        if ctypes.windll.kernel32.IsDebuggerPresent():
            return True
    except Exception:
        pass
    return False


def _verify_rsa_sha256(message: bytes, sig_b64: str, n_hex: str, e: int = 65537) -> bool:
    try:
        n = int(n_hex, 16)
        k_len = (n.bit_length() + 7) // 8
        sig_bytes = base64.b64decode(sig_b64, validate=True)
        if len(sig_bytes) != k_len:
            return False
        s_int = int.from_bytes(sig_bytes, "big")
        if s_int >= n:
            return False
        em = pow(s_int, e, n).to_bytes(k_len, "big")
        digest = hashlib.sha256(message).digest()
        t = _SHA256_DER_PREFIX + digest
        ps_len = k_len - len(t) - 3
        if ps_len < 8:
            return False
        expected = b"\x00\x01" + (b"\xff" * ps_len) + b"\x00" + t
        if len(em) != len(expected):
            return False
        diff = 0
        for a, b in zip(em, expected):
            diff |= (a ^ b)
        return diff == 0
    except Exception:
        return False


def _ed_inv(x):
    return pow(x, _ED_P - 2, _ED_P)


def _ed_xrecover(y):
    xx = (y * y - 1) * _ed_inv(_ED_D * y * y + 1)
    x = pow(xx, (_ED_P + 3) // 8, _ED_P)
    if (x * x - xx) % _ED_P != 0:
        x = (x * _ED_I) % _ED_P
    if x % 2 != 0:
        x = _ED_P - x
    return x


_ED_BY = (4 * _ed_inv(5)) % _ED_P
_ED_B = (_ed_xrecover(_ED_BY) % _ED_P, _ED_BY % _ED_P)


def _ed_add(P, Q):
    x1, y1 = P
    x2, y2 = Q
    denom = _ED_D * x1 * x2 * y1 * y2
    x3 = (x1 * y2 + x2 * y1) * _ed_inv(1 + denom) % _ED_P
    y3 = (y1 * y2 + x1 * x2) * _ed_inv(1 - denom) % _ED_P
    return (x3 % _ED_P, y3 % _ED_P)


def _ed_scalarmult(P, e):
    result = (0, 1)
    addend = P
    while e > 0:
        if e & 1:
            result = _ed_add(result, addend)
        addend = _ed_add(addend, addend)
        e >>= 1
    return result


def _ed_isoncurve(P):
    x, y = P
    return (-x * x + y * y - 1 - _ED_D * x * x * y * y) % _ED_P == 0


def _ed_decodepoint(s):
    y = int.from_bytes(s, "little") & ((1 << 255) - 1)
    x = _ed_xrecover(y)
    if (x & 1) != ((s[31] >> 7) & 1):
        x = _ED_P - x
    P = (x, y)
    if not _ed_isoncurve(P):
        raise ValueError("point not on curve")
    return P


def _verify_ed25519(public_key: bytes, message: bytes, signature: bytes) -> bool:
    try:
        if len(signature) != 64 or len(public_key) != 32:
            return False
        R = _ed_decodepoint(signature[:32])
        A = _ed_decodepoint(public_key)
        S = int.from_bytes(signature[32:], "little")
        if S >= _ED_L:
            return False
        h = int.from_bytes(hashlib.sha512(signature[:32] + public_key + message).digest(), "little") % _ED_L
        return _ed_scalarmult(_ED_B, S) == _ed_add(R, _ed_scalarmult(A, h))
    except Exception:
        return False


def _b64url_dec(seg: str) -> bytes:
    raw = seg.encode("ascii") if isinstance(seg, str) else seg
    pad = b"=" * ((4 - len(raw) % 4) % 4)
    return base64.urlsafe_b64decode(raw + pad)


def _verify_signed_token(token: str, pub32: bytes, aud: str, now_sec: int):
    try:
        parts = token.split(".")
        if len(parts) != 3:
            return None
        header = json.loads(_b64url_dec(parts[0]))
        claims = json.loads(_b64url_dec(parts[1]))
        sig = _b64url_dec(parts[2])
    except Exception:
        return None
    if not isinstance(header, dict) or header.get("alg") != "EdDSA":
        return None
    signing_input = (parts[0] + "." + parts[1]).encode("ascii")
    if not _verify_ed25519(pub32, signing_input, sig):
        return None
    if not isinstance(claims, dict):
        return None
    exp = claims.get("exp")
    if not isinstance(exp, int) or exp <= now_sec:
        return None
    if aud and claims.get("aud") != aud:
        return None
    return claims


def _ed_pub() -> bytes:
    try:
        return bytes.fromhex(_dx(_E_ED).strip())
    except Exception:
        return b""


def get_payload():
    # Lazily trigger lease+payload verification on first access. The entry
    # module pulls its offsets/AOB from here at import time, before verify_or_exit
    # runs, so a pirated/offline exe fails closed the moment it imports anything.
    if _STATE.get("payload") is None:
        _process_prs_or_exit()
    p = _STATE.get("payload")
    if p is None:
        sys.exit(39)
    return p


# --- Pure-Python AES-256-GCM decrypt (NIST SP 800-38D), no crypto library -----
# The server (api.sa-chaos.id) encrypts the payload with the key embedded here as
# _E_AES, so the offsets/AOB are never plaintext in transit or in the SA_CHAOS_PRS
# env var. Decrypt-only; one-shot on a few KB, so performance is irrelevant.
_AES_SBOX = bytes.fromhex(
    "637c777bf26b6fc53001672bfed7ab76ca82c97dfa5947f0add4a2af9ca472c0"
    "b7fd9326363ff7cc34a5e5f171d8311504c723c31896059a071280e2eb27b275"
    "09832c1a1b6e5aa0523bd6b329e32f8453d100ed20fcb15b6acbbe394a4c58cf"
    "d0efaafb434d338545f9027f503c9fa851a3408f929d38f5bcb6da2110fff3d2"
    "cd0c13ec5f974417c4a77e3d645d197360814fdc222a908846eeb814de5e0bdb"
    "e0323a0a4906245cc2d3ac629195e479e7c8376d8dd54ea96c56f4ea657aae08"
    "ba78252e1ca6b4c6e8dd741f4bbd8b8a703eb5664803f60e613557b986c11d9e"
    "e1f8981169d98e949b1e87e9ce5528df8ca1890dbfe6426841992d0fb054bb16"
)


def _aes_xtime(a):
    a <<= 1
    if a & 0x100:
        a ^= 0x11B
    return a & 0xFF


def _aes_expand_key_256(key):
    Nk, Nr = 8, 14
    w = [bytearray(key[4 * i:4 * i + 4]) for i in range(Nk)]
    rcon = 1
    for i in range(Nk, 4 * (Nr + 1)):
        temp = bytearray(w[i - 1])
        if i % Nk == 0:
            temp = temp[1:] + temp[:1]
            temp = bytearray(_AES_SBOX[b] for b in temp)
            temp[0] ^= rcon
            rcon = _aes_xtime(rcon)
        elif i % Nk == 4:
            temp = bytearray(_AES_SBOX[b] for b in temp)
        w.append(bytearray(a ^ b for a, b in zip(w[i - Nk], temp)))
    return [bytes(b for word in w[4 * r:4 * r + 4] for b in word) for r in range(Nr + 1)]


def _aes_encrypt_block(block, rk):
    Nr = 14
    s = bytearray(a ^ b for a, b in zip(block, rk[0]))
    for rnd in range(1, Nr):
        s = bytearray(_AES_SBOX[b] for b in s)
        s = bytearray([
            s[0], s[5], s[10], s[15], s[4], s[9], s[14], s[3],
            s[8], s[13], s[2], s[7], s[12], s[1], s[6], s[11],
        ])
        t = bytearray(16)
        for c in range(4):
            col = s[4 * c:4 * c + 4]
            t[4 * c + 0] = _aes_xtime(col[0]) ^ (_aes_xtime(col[1]) ^ col[1]) ^ col[2] ^ col[3]
            t[4 * c + 1] = col[0] ^ _aes_xtime(col[1]) ^ (_aes_xtime(col[2]) ^ col[2]) ^ col[3]
            t[4 * c + 2] = col[0] ^ col[1] ^ _aes_xtime(col[2]) ^ (_aes_xtime(col[3]) ^ col[3])
            t[4 * c + 3] = (_aes_xtime(col[0]) ^ col[0]) ^ col[1] ^ col[2] ^ _aes_xtime(col[3])
        s = bytearray(a ^ b for a, b in zip(t, rk[rnd]))
    s = bytearray(_AES_SBOX[b] for b in s)
    s = bytearray([
        s[0], s[5], s[10], s[15], s[4], s[9], s[14], s[3],
        s[8], s[13], s[2], s[7], s[12], s[1], s[6], s[11],
    ])
    return bytes(a ^ b for a, b in zip(s, rk[Nr]))


def _aes_gf_mult(x, y):
    R = 0xE1000000000000000000000000000000
    z = 0
    v = x
    for i in range(127, -1, -1):
        if (y >> i) & 1:
            z ^= v
        if v & 1:
            v = (v >> 1) ^ R
        else:
            v >>= 1
    return z


def _aes_ghash(h, data):
    y = 0
    for i in range(0, len(data), 16):
        blk = data[i:i + 16]
        blk = blk + b"\x00" * (16 - len(blk))
        y ^= int.from_bytes(blk, "big")
        y = _aes_gf_mult(y, h)
    return y


def _aes_inc32(block):
    ctr = (int.from_bytes(block[12:], "big") + 1) & 0xFFFFFFFF
    return block[:12] + ctr.to_bytes(4, "big")


def _aes256_gcm_decrypt(key, iv, ct, tag):
    if len(key) != 32 or len(iv) != 12 or len(tag) != 16:
        return None
    rk = _aes_expand_key_256(key)
    h = int.from_bytes(_aes_encrypt_block(b"\x00" * 16, rk), "big")
    j0 = iv + b"\x00\x00\x00\x01"
    padded = bytearray(ct)
    if len(ct) % 16:
        padded += b"\x00" * (16 - len(ct) % 16)
    padded += ((0 << 64) | (len(ct) * 8)).to_bytes(16, "big")
    s = _aes_ghash(h, bytes(padded))
    ej0 = int.from_bytes(_aes_encrypt_block(j0, rk), "big")
    expected = (s ^ ej0).to_bytes(16, "big")
    diff = 0
    for a, b in zip(expected, tag):
        diff |= a ^ b
    if diff != 0:
        return None
    out = bytearray()
    ctr = _aes_inc32(j0)
    for i in range(0, len(ct), 16):
        ks = _aes_encrypt_block(ctr, rk)
        out += bytes(a ^ b for a, b in zip(ct[i:i + 16], ks))
        ctr = _aes_inc32(ctr)
    return bytes(out)


def _aes_key():
    try:
        raw = _dx(_E_AES).strip()
        key = bytes.fromhex(raw) if raw else b""
        return key if len(key) in (0, 32) else b""
    except Exception:
        return b""


def _aes_open(key, blob):
    # blob = iv(12) || ciphertext || tag(16)
    if len(blob) < 28:
        return None
    return _aes256_gcm_decrypt(key, blob[:12], blob[12:-16], blob[-16:])


def _xform_key() -> bytes:
    try:
        raw = _dx(_E_XFORM).strip()
        key = bytes.fromhex(raw) if raw else b""
        return key if len(key) in (0, 32) else b""
    except Exception:
        return b""


def _hkdf_sha256(ikm: bytes, salt: bytes, info: bytes, length: int = 32) -> bytes:
    # RFC 5869 HKDF-SHA256 (matches Node.js crypto.hkdfSync('sha256', ...))
    prk = hmac.new(salt if salt else (b"\x00" * 32), ikm, hashlib.sha256).digest()
    okm = bytearray()
    t = b""
    counter = 1
    while len(okm) < length:
        t = hmac.new(prk, t + info + bytes([counter]), hashlib.sha256).digest()
        okm.extend(t)
        counter += 1
    return bytes(okm[:length])


def _derive_transform_seed(secret: bytes, sub: str, hwid: str, product: str, payload_version: str, nonce_b64: str) -> bytes:
    msg = f"{sub}:{hwid}:{product.lower()}:{payload_version}:{nonce_b64}".encode("utf-8")
    return hmac.new(secret, msg, hashlib.sha256).digest()


def _keystream_bytes(seed: bytes, count: int) -> bytes:
    if count <= 0:
        return b""
    out = bytearray()
    counter = 0
    while len(out) < count:
        out.extend(hashlib.sha256(seed + struct.pack(">I", counter)).digest())
        counter += 1
    return bytes(out[:count])


def _derive_field_seed(seed: bytes, field_path: str) -> bytes:
    return hmac.new(seed, str(field_path).encode("utf-8"), hashlib.sha256).digest()


def _xor_aob_string(aob_str: str, field_seed: bytes) -> str:
    # Exact wildcard advancement rule (matches server antipiracyV2.js):
    # keystream byte ks[i] is aligned 1:1 with whitespace token index i;
    # "??" / "?" tokens pass through unchanged (consuming position i).
    tokens = [t for t in str(aob_str or "").strip().split() if t]
    if not tokens:
        return ""
    ks = _keystream_bytes(field_seed, len(tokens))
    out = []
    for i, tok in enumerate(tokens):
        if tok in ("??", "?"):
            out.append("??")
        else:
            b = int(tok, 16)
            out.append(f"{(b ^ ks[i]) & 0xFF:02X}")
    return " ".join(out)


def _xor_shellcode_value(val, field_seed: bytes):
    if isinstance(val, str):
        raw = base64.b64decode(val)
        ks = _keystream_bytes(field_seed, len(raw))
        return base64.b64encode(bytes(b ^ ks[i] for i, b in enumerate(raw))).decode("ascii")
    if isinstance(val, list):
        ks = _keystream_bytes(field_seed, len(val))
        return [((int(b) & 0xFF) ^ ks[i]) & 0xFF for i, b in enumerate(val)]
    return val


def _reverse_transform_payload(payload: dict, secret: bytes, sub: str, hwid: str, product: str, payload_version: str) -> dict:
    # Reverses per-user xor-v1 watermark back to universal offsets/AOB and strips `_t`.
    # Honesty note: the traceable artifact is the transformed transit/env blob,
    # NOT the resolved addresses (which are identical for all users once reversed).
    meta = payload.get("_t")
    if not isinstance(meta, dict):
        return payload
    if meta.get("scheme") != _TRANSFORM_SCHEME_V1:
        raise ValueError("Unsupported transform scheme")
    nonce_b64 = str(meta.get("nonce_b64") or "")
    if not nonce_b64:
        raise ValueError("Missing transform nonce_b64")
    seed = _derive_transform_seed(secret, sub, hwid, product, payload_version, nonce_b64)
    fields = meta.get("fields") or []
    for fpath in fields:
        if "." not in str(fpath):
            continue
        section, key = str(fpath).split(".", 1)
        bucket = payload.get(section)
        if not isinstance(bucket, dict) or key not in bucket:
            continue
        f_seed = _derive_field_seed(seed, fpath)
        if section == "addrs":
            raw = bucket[key]
            int_val = int(raw, 16) if isinstance(raw, str) else int(raw)
            mask32 = struct.unpack(">I", _keystream_bytes(f_seed, 4))[0]
            bucket[key] = (int_val ^ mask32) & 0xFFFFFFFF
        elif section == "aob":
            bucket[key] = _xor_aob_string(bucket[key], f_seed)
        elif section == "shellcode":
            bucket[key] = _xor_shellcode_value(bucket[key], f_seed)
    payload.pop("_t", None)
    return payload


def compute_attestation(sub: str, hwid: str = "", ts: int = 0) -> dict:
    # Computes X-SA-Chaos-Attest = HMAC-SHA256(TRANSFORM_SECRET, f"{ts}:{sub}:{hwid}").
    # Shared-secret model: raises the bar vs stolen JWT/cookie callers.
    caps_list = []
    if _aes_key():
        caps_list.append("hwidkey=1")
    xform = _xform_key()
    if xform:
        caps_list.append("transform=1")
        caps_list.append("attest=1")
    live_hwid = str(hwid or _get_hybrid_hwid()).strip()
    now_ts = int(ts) if int(ts or 0) > 0 else int(time.time())
    sig = ""
    if xform and sub and live_hwid:
        msg = f"{now_ts}:{sub}:{live_hwid}".encode("utf-8")
        sig = hmac.new(xform, msg, hashlib.sha256).hexdigest()
    return {
        "caps": ",".join(caps_list),
        "ts": now_ts,
        "hwid": live_hwid,
        "attest": sig,
    }


def _read_tpm_ek_hash() -> str:
    try:
        out = subprocess.check_output(
            ["reg", "query", r"HKLM\SYSTEM\CurrentControlSet\Services\TPM\WMI\Endorsement", "/v", "EkPub"],
            stderr=subprocess.DEVNULL,
            timeout=3,
            creationflags=0x08000000,
        ).decode("utf-8", errors="ignore")
        m = re.search(r"REG_BINARY\s+([0-9A-Fa-f]+)", out)
        if not m:
            return ""
        buf = bytes.fromhex(m.group(1))
        if len(buf) > 24 and buf[:4] == b"RSA1":
            cb_exp = struct.unpack_from("<I", buf, 8)[0]
            cb_mod = struct.unpack_from("<I", buf, 12)[0]
            if cb_mod >= 128 and 24 + cb_exp + cb_mod <= len(buf):
                mod = buf[24 + cb_exp : 24 + cb_exp + cb_mod]
                return hashlib.sha256(mod).hexdigest()
    except Exception:
        pass
    return ""


def _read_smbios() -> tuple:
    try:
        ps = (
            "$u=(Get-CimInstance Win32_ComputerSystemProduct).UUID;"
            "$s=(Get-CimInstance Win32_BaseBoard).SerialNumber;"
            "Write-Output ($u+'|'+$s)"
        )
        out = subprocess.check_output(
            ["powershell", "-NoProfile", "-Command", ps],
            stderr=subprocess.DEVNULL,
            timeout=5,
            creationflags=0x08000000,
        ).decode("utf-8", errors="ignore").strip()
        parts = out.split("|", 1)
        u = parts[0].strip().upper() if len(parts) > 0 else ""
        s = parts[1].strip().upper() if len(parts) > 1 else ""
        return ("" if u in _BAD_UUIDS else u, "" if s in _BAD_SERIALS else s)
    except Exception:
        return ("", "")


def _get_hybrid_hwid() -> str:
    if _STATE["hwid"]:
        return _STATE["hwid"]
    tpm_h = _read_tpm_ek_hash()
    if tpm_h:
        res = hashlib.sha256(f"TPM2:{tpm_h}".encode("utf-8")).hexdigest()[:32]
        _STATE["hwid"] = res
        return res
    u, s = _read_smbios()
    if u or s:
        res = hashlib.sha256(f"SMBIOS:{u}|{s}".encode("utf-8")).hexdigest()[:32]
        _STATE["hwid"] = res
        return res
    pc = (os.environ.get("COMPUTERNAME") or "PC").strip().upper()
    mguid = ""
    try:
        out = subprocess.check_output(
            ["reg", "query", r"HKLM\SOFTWARE\Microsoft\Cryptography", "/v", "MachineGuid"],
            stderr=subprocess.DEVNULL,
            timeout=3,
            creationflags=0x08000000,
        ).decode("utf-8", errors="ignore")
        m = re.search(r"REG_SZ\s+(.+)", out)
        if m:
            mguid = m.group(1).strip().upper()
    except Exception:
        pass
    res = hashlib.sha256(f"OS:{pc}|{mguid}".encode("utf-8")).hexdigest()[:32]
    _STATE["hwid"] = res
    return res


def _validate_ticket_dict(ticket: dict) -> tuple:
    if not isinstance(ticket, dict) or ticket.get("ok") is not True:
        return (False, 13)

    expected_prod = _dx(_E_PROD).strip().lower()
    pub_n_hex = _dx(_E_PUBN).strip()
    if not expected_prod or not pub_n_hex:
        return (False, 14)

    raw_prods = ticket.get("products")
    if not isinstance(raw_prods, list):
        return (False, 15)
    norm_prods = sorted({str(p).strip().lower() for p in raw_prods if str(p).strip()})
    resp_prod = str(ticket.get("product") or "").strip().lower()

    if expected_prod not in norm_prods:
        return (False, 16)
    if resp_prod and resp_prod != expected_prod:
        return (False, 17)

    owner = str(ticket.get("owner") or "")
    expires_at = int(ticket.get("expires_at") or 0)
    server_ts = int(ticket.get("server_ts") or 0)
    nonce = str(ticket.get("nonce") or "")
    sig_v2 = str(ticket.get("sig_v2") or "").strip()

    sig_base_v2 = "|".join([
        "1",
        owner,
        str(expires_at),
        str(server_ts),
        nonce,
        ",".join(norm_prods),
        resp_prod,
    ]).encode("utf-8")

    if not _verify_rsa_sha256(sig_base_v2, sig_v2, pub_n_hex):
        return (False, 18)

    now_sec = int(time.time())
    if expires_at > 0 and now_sec > expires_at:
        return (False, 19)
    if server_ts <= 0 or abs(now_sec - server_ts) > 600:
        return (False, 20)

    ticket_hwid = str(ticket.get("hwid") or "").strip().lower()
    if not ticket_hwid or ticket_hwid != _get_hybrid_hwid():
        return (False, 21)

    _STATE["verified"] = True
    _STATE["owner"] = owner
    _STATE["expires_at"] = expires_at
    _STATE["verified_at"] = now_sec
    return (True, 0)


def _process_prs_or_exit() -> None:
    # Online license lease + server-delivered runtime payload (api.sa-chaos.id),
    # both EdDSA-signed. Without a valid lease AND a hash-matched payload bound to
    # this product, the sidecar refuses to run — a pirated/patched .exe has neither.
    if _STATE.get("payload") is not None:
        return  # already verified+loaded (idempotent across lazy get_payload / verify_or_exit)
    pub = _ed_pub()
    api_prod = _dx(_E_APROD).strip().lower()
    if len(pub) != 32 or not api_prod:
        sys.exit(30)

    lease_b64 = os.environ.pop("SA_CHAOS_LEASE", "").strip()
    prs_b64 = os.environ.pop("SA_CHAOS_PRS", "").strip()
    if not lease_b64 or not prs_b64:
        sys.exit(31)

    now_sec = int(time.time())
    try:
        lease = base64.b64decode(lease_b64).decode("utf-8")
    except Exception:
        sys.exit(32)
    lease_claims = _verify_signed_token(lease, pub, _LEASE_AUD, now_sec)
    if not lease_claims or str(lease_claims.get("product") or "").strip().lower() != api_prod:
        sys.exit(33)

    try:
        prs = json.loads(base64.b64decode(prs_b64).decode("utf-8"))
    except Exception:
        sys.exit(34)
    if not isinstance(prs, dict):
        sys.exit(34)

    envelope = str(prs.get("envelope") or "")
    payload_b64 = str(prs.get("payload_b64") or "")
    env_claims = _verify_signed_token(envelope, pub, _PAYLOAD_AUD, now_sec)
    if not env_claims or str(env_claims.get("product") or "").strip().lower() != api_prod:
        sys.exit(35)

    try:
        payload_bytes = base64.b64decode(payload_b64)
    except Exception:
        sys.exit(36)
    if hashlib.sha256(payload_bytes).hexdigest() != str(env_claims.get("payload_sha256") or ""):
        sys.exit(37)

    # Decrypt the delivered bytes when the envelope says they are encrypted. `enc`
    # and `key_kdf` are read from the SIGNED envelope, so a tampered response cannot
    # downgrade an AES or HWID-bound build.
    enc = str(env_claims.get("enc") or "none").strip().lower()
    key_kdf = str(env_claims.get("key_kdf") or "").strip().lower()
    env_hwid = str(env_claims.get("hwid") or "").strip()
    env_sub = str(env_claims.get("sub") or "").strip()
    payload_version = str(env_claims.get("payload_version") or "").strip()

    aes_key = _aes_key()
    if aes_key:
        if enc != "aes-256-gcm":
            sys.exit(40)
        decrypt_key = aes_key
        if key_kdf == _HWID_KEY_KDF_V1:
            live_hwid = _get_hybrid_hwid().strip()
            if not live_hwid or not env_hwid or live_hwid.lower() != env_hwid.lower():
                sys.exit(43)
            # Use env_hwid (matching live_hwid) so HKDF salt matches server byte-for-byte
            decrypt_key = _hkdf_sha256(
                aes_key,
                env_hwid.encode("utf-8"),
                f"{api_prod}:{payload_version}".encode("utf-8"),
                32,
            )
        elif key_kdf:
            sys.exit(43)
        canonical_bytes = _aes_open(decrypt_key, payload_bytes)
        if canonical_bytes is None:
            sys.exit(41)
    else:
        if enc != "none":
            sys.exit(42)
        canonical_bytes = payload_bytes

    try:
        payload = json.loads(canonical_bytes.decode("utf-8"))
    except Exception:
        sys.exit(38)

    # Reverse per-user payload watermark when signed envelope binds t_scheme/t_nonce_b64.
    # Reject stripped or unauthenticated `_t` blocks (fail closed).
    env_t_scheme = str(env_claims.get("t_scheme") or "").strip()
    env_t_nonce = str(env_claims.get("t_nonce_b64") or "").strip()
    if env_t_scheme:
        meta = payload.get("_t") if isinstance(payload, dict) else None
        if (
            not isinstance(meta, dict)
            or str(meta.get("scheme") or "") != env_t_scheme
            or str(meta.get("nonce_b64") or "") != env_t_nonce
        ):
            sys.exit(44)
        xform = _xform_key()
        if not xform:
            sys.exit(45)
        try:
            payload = _reverse_transform_payload(payload, xform, env_sub, env_hwid, api_prod, payload_version)
        except Exception:
            sys.exit(44)
    elif isinstance(payload, dict) and "_t" in payload:
        sys.exit(44)

    _STATE["payload"] = payload
    _STATE["lease_expires_at"] = int(lease_claims.get("exp") or 0)


def verify_or_exit() -> None:
    if _is_debugger_attached():
        sys.exit(22)

    if _STATE["verified"]:
        now_sec = int(time.time())
        if _STATE["expires_at"] > 0 and now_sec > _STATE["expires_at"]:
            sys.exit(19)
        return

    raw_b64 = os.environ.pop("SA_CHAOS_TICKET", "").strip()
    ws_tok = os.environ.pop("SA_CHAOS_WS_TOKEN", "").strip()
    if not raw_b64:
        sys.exit(11)
    if len(ws_tok) < 16:
        sys.exit(23)

    try:
        ticket = json.loads(base64.b64decode(raw_b64).decode("utf-8"))
    except Exception:
        sys.exit(12)

    ok, err_code = _validate_ticket_dict(ticket)
    if not ok:
        sys.exit(err_code)

    _STATE["ws_token"] = ws_tok
    _process_prs_or_exit()


def verify_command(obj: dict) -> bool:
    if _is_debugger_attached():
        sys.exit(22)
    if not _STATE["verified"] or not _STATE["ws_token"]:
        return False
    if not isinstance(obj, dict):
        return False

    sent_tok = str(obj.get("_auth") or "")
    if not sent_tok or not hmac.compare_digest(sent_tok, _STATE["ws_token"]):
        return False

    # Authenticated live ticket refresh from Electron. Must run before the age checks below, otherwise
    # a sidecar whose ticket went stale (e.g. PC sleep) could never accept a new, fully verified ticket.
    if str(obj.get("action") or "").strip().lower() == "_refresh_ticket":
        new_ticket = obj.get("ticket")
        if isinstance(new_ticket, dict):
            ok, _ = _validate_ticket_dict(new_ticket)
            return ok
        return False

    # Authenticated online license-lease refresh from Electron. Keeps the sidecar
    # alive across the lease window; a revoked account simply stops being refreshed.
    if str(obj.get("action") or "").strip().lower() == "_refresh_lease":
        new_lease = obj.get("lease")
        if not isinstance(new_lease, str) or not new_lease:
            return False
        claims = _verify_signed_token(new_lease, _ed_pub(), _LEASE_AUD, int(time.time()))
        if not claims or str(claims.get("product") or "").strip().lower() != _dx(_E_APROD).strip().lower():
            return False
        _STATE["lease_expires_at"] = int(claims.get("exp") or 0)
        return True

    now_sec = int(time.time())
    if _STATE["expires_at"] > 0 and now_sec > _STATE["expires_at"]:
        return False
    # Require fresh ticket refresh every 45 minutes max
    if _STATE["verified_at"] > 0 and (now_sec - _STATE["verified_at"]) > 2700:
        return False
    # Fail closed once the online license lease lapses (Electron refreshes it ~15 min).
    if _STATE["lease_expires_at"] > 0 and now_sec > _STATE["lease_expires_at"]:
        return False

    return True
'''


def xor_bytes(data: bytes, key: bytes) -> bytes:
    kl = len(key)
    return bytes(b ^ key[i % kl] for i, b in enumerate(data))


def inject_cython_guards(mod_name: str, code: str) -> str:
    """Injects compiled-in-Cython guard calls into PES*.py main() and chaos_core.py."""
    if mod_name == "chaos_core":
        # 1. Inject guard check at top of ChaosWebSocketServer.run()
        run_sig = "    async def run(self):\n"
        assert run_sig in code, "Could not find ChaosWebSocketServer.run() in chaos_core.py"
        code = code.replace(
            run_sig,
            run_sig + '        __import__("_sidecar_guard").verify_or_exit()\n',
            1,
        )

        # 2. Inject per-command WS session token + RSA state check for every client command
        anchor = "        return await self.handle_command(text)\n"
        assert code.count(anchor) == 1, "Could not find handle_client_command() anchor in chaos_core.py"
        assert "result = await self.handle_client_command(msg)" in code, "WebSocket loop bypasses handle_client_command()"
        assert "_internal_timer" not in code, "Client-controlled _internal_timer flag must not exist"
        guard_snippet = (
            '        try:\n'
            '            obj = json.loads(text)\n'
            '        except ValueError:\n'
            '            obj = None\n'
            '        if not isinstance(obj, dict) or not __import__("_sidecar_guard").verify_command(obj):\n'
            '            return {"ok": False, "code": "UNAUTHORIZED", "message": "Unauthorized command"}\n'
            '        if str(obj.get("action") or "").strip().lower() in ("_refresh_ticket", "_refresh_lease"):\n'
            '            return {"ok": True, "action": str(obj.get("action") or "").strip().lower()}\n'
        )
        code = code.replace(anchor, guard_snippet + anchor, 1)

        # 3. The EXE is only driven by the Electron main process, so refuse every browser page
        origin_flag = "ALLOW_LOCAL_BROWSER_ORIGINS = True\n"
        assert code.count(origin_flag) == 1, "Could not find ALLOW_LOCAL_BROWSER_ORIGINS in chaos_core.py"
        code = code.replace(origin_flag, "ALLOW_LOCAL_BROWSER_ORIGINS = False\n", 1)

    elif mod_name in ("PES6", "PES_13", "PES21"):
        # Inject verify_or_exit() directly inside compiled Cython main()
        main_sig = "def main():\n"
        assert main_sig in code, f"Could not find def main() in {mod_name}.py"
        code = code.replace(
            main_sig,
            main_sig + '    __import__("_sidecar_guard").verify_or_exit()\n',
            1,
        )

    return code


def build_one(product_id: str, pes_source_dir: str, out_dir: str, work_root: str, pub_n_hex: str, ed_pub32: bytes, payloads_out_dir: str, aes_key: bytes, transform_secret: bytes = b"") -> str:
    cfg = TARGETS[product_id]
    exe_name = cfg["exe_name"]
    entry_mod = cfg["entry_mod"]
    src_mods = [
        m for m in cfg["modules"]
        if m != "_sidecar_guard" and os.path.isfile(os.path.join(pes_source_dir, f"{m}.py"))
    ]
    if entry_mod not in src_mods:
        raise FileNotFoundError(f"Entry module {entry_mod}.py tidak ditemukan di {pes_source_dir}")
    modules = src_mods + ["_sidecar_guard"]

    work_dir = os.path.join(work_root, product_id)
    src_dir = os.path.join(work_dir, "src")
    pyd_dir = os.path.join(work_dir, "pyd")

    if os.path.exists(work_dir):
        shutil.rmtree(work_dir, ignore_errors=True)
    os.makedirs(src_dir, exist_ok=True)
    os.makedirs(pyd_dir, exist_ok=True)
    os.makedirs(out_dir, exist_ok=True)

    # 1. Copy, scrub overlay literals -> XOR runtime getters, and inject in-.pyd Cython guards
    for mod in src_mods:
        with open(os.path.join(pes_source_dir, f"{mod}.py"), "r", encoding="utf-8") as f:
            code = f.read()
        code = (
            code.replace(
                'PES6D3D8Overlay("SA CHAOS PES 6", "SA-CHAOS.id")',
                'PES6D3D8Overlay(__import__("_sidecar_guard").overlay_left(), __import__("_sidecar_guard").overlay_right())',
            )
            .replace(
                'PES13D3D9Overlay("SA CHAOS PES 13", "SA-CHAOS.id")',
                'PES13D3D9Overlay(__import__("_sidecar_guard").overlay_left(), __import__("_sidecar_guard").overlay_right())',
            )
            .replace('"SA CHAOS PES 6"', '""')
            .replace('"SA CHAOS PES 13"', '""')
            .replace('"SA-CHAOS.id"', '""')
        )
        # Externalize this game's offsets + AOB signatures to the server payload,
        # replacing the literals with get_payload() loaders (step 9b anti-piracy).
        if mod == entry_mod and product_id in PAYLOAD_SPECS:
            payload, code = extract_payload_literals(code, PAYLOAD_SPECS[product_id])
            os.makedirs(payloads_out_dir, exist_ok=True)
            payload_path = os.path.join(payloads_out_dir, f'{cfg["sachaos_key"]}.json')
            with open(payload_path, "w", encoding="utf-8") as pf:
                json.dump(payload, pf, indent=2, sort_keys=True)
            needles = payload_audit_needles(payload)
            _EXTRA_NEEDLES.extend(n.encode("utf-8") for n in needles)
            for n in needles:  # build-local guarantee: no AOB pattern left in source
                assert n not in code, f"payload leak: {n[:24]!r} still in {mod}.py after extraction"
            print(
                f"[{product_id.upper()}] Externalized payload -> {payload_path} "
                f'(addrs={len(payload.get("addrs", {}))}, aob={len(payload.get("aob", {}))})'
            )
        code = inject_cython_guards(mod, code)
        with open(os.path.join(src_dir, f"{mod}.py"), "w", encoding="utf-8") as f:
            f.write(code)

    # 2. Generate XOR-hardened _sidecar_guard.py (RSA-2048 sig_v2 + Hybrid HWID + WS token + Anti-Debugger)
    secret_key = os.urandom(32)
    guard_src = (
        GUARD_TEMPLATE.replace("__KEY_BYTES__", repr(secret_key))
        .replace("__PUBN_BYTES__", repr(xor_bytes(pub_n_hex.encode("utf-8"), secret_key)))
        .replace("__PROD_BYTES__", repr(xor_bytes(product_id.encode("utf-8"), secret_key)))
        .replace("__OVL_BYTES__", repr(xor_bytes(cfg["overlay_left"].encode("utf-8"), secret_key)))
        .replace("__OVR_BYTES__", repr(xor_bytes(cfg["overlay_right"].encode("utf-8"), secret_key)))
        .replace("__ED_BYTES__", repr(xor_bytes(ed_pub32.hex().encode("utf-8"), secret_key)))
        .replace("__APROD_BYTES__", repr(xor_bytes(cfg["sachaos_key"].encode("utf-8"), secret_key)))
        .replace("__AES_BYTES__", repr(xor_bytes(aes_key.hex().encode("utf-8"), secret_key)))
        .replace("__XFORM_BYTES__", repr(xor_bytes(transform_secret.hex().encode("utf-8"), secret_key)))
    )
    with open(os.path.join(src_dir, "_sidecar_guard.py"), "w", encoding="utf-8") as f:
        f.write(guard_src)

    # 3. Compile ALL modules (including _sidecar_guard) to Native x64 C Machine Code (.pyd)
    setup_py = os.path.join(work_dir, "setup_native.py")
    with open(setup_py, "w", encoding="utf-8") as f:
        f.write(
            f"""from setuptools import setup, Extension
from Cython.Build import cythonize
from Cython.Compiler import Options

Options.docstrings = False
mods = {modules!r}
exts = [
    Extension(
        m,
        [f"src/{{m}}.py"],
        extra_compile_args=["/O2"],
    )
    for m in mods
]
setup(
    name="sa_chaos_{product_id}_native",
    ext_modules=cythonize(
        exts,
        compiler_directives={{
            "language_level": "3",
            "embedsignature": False,
            "binding": False,
        }},
        quiet=True,
    ),
)
"""
        )

    print(f"\n[{product_id.upper()}] Compiling {len(modules)} modules to Native x64 C (.pyd via Cython + MSVC /O2)...")
    subprocess.run(
        [sys.executable, setup_py, "build_ext", "--build-lib", pyd_dir],
        cwd=work_dir,
        check=True,
    )

    pyds = [f for f in os.listdir(pyd_dir) if f.endswith(".pyd")]
    print(f"[{product_id.upper()}] Built {len(pyds)} native C .pyd binaries: {pyds}")
    if len(pyds) != len(modules):
        raise RuntimeError(f"Expected {len(modules)} .pyd files for {product_id}, got {pyds}")

    # 4. Minimal entry script (even if someone edits _native_entry.pyc, guards are compiled inside .pyd!)
    entry_path = os.path.join(work_dir, "_native_entry.py")
    imports_line = ", ".join(modules)
    with open(entry_path, "w", encoding="utf-8") as f:
        f.write(
            f"""import argparse, asyncio, base64, collections, ctypes, ctypes.wintypes
import hashlib, hmac, json, os, random, re, struct, subprocess, sys, threading, time, traceback

if __name__ == "__main__" and len(sys.argv) >= 3 and sys.argv[1] == "--sa-chaos-attest":
    import _sidecar_guard
    _sub = sys.argv[2]
    _hw = sys.argv[3] if len(sys.argv) >= 4 else ""
    sys.stdout.write(json.dumps(_sidecar_guard.compute_attestation(_sub, _hw)) + "\\n")
    sys.stdout.flush()
    sys.exit(0)

import {imports_line}

if __name__ == "__main__":
    {entry_mod}.main()
"""
        )

    # 5. Pack native .pyd DLLs + stdlib into single standalone EXE via PyInstaller
    cmd = [
        sys.executable,
        "-m",
        "PyInstaller",
        "--onefile",
        "--noconsole",
        "--clean",
        "--noconfirm",
        "--name",
        exe_name,
        "--paths",
        pyd_dir,
        "--distpath",
        out_dir,
        "--workpath",
        os.path.join(work_dir, "pyi_build"),
        "--specpath",
        work_dir,
    ]
    for mod in modules:
        cmd.extend(["--hidden-import", mod])
    cmd.append(entry_path)

    print(f"[{product_id.upper()}] Packing hardened Native C .pyd binaries into {exe_name}.exe...")
    subprocess.run(cmd, check=True)

    exe_path = os.path.join(out_dir, f"{exe_name}.exe")
    size_mb = os.path.getsize(exe_path) / (1024 * 1024)
    print(f"[OK] Built HARDENED NATIVE C sidecar: {exe_path} ({size_mb:.2f} MB)")
    return exe_path


# Extended at build time with the AOB pattern strings pulled into the server
# payload, so the EXE audit fails if any of them survive into the compiled output.
_EXTRA_NEEDLES: list = []


def _find_needles(data: bytes) -> set:
    low = data.lower()
    return {
        n.decode("utf-8", "ignore")
        for n in (AUDIT_NEEDLES + _EXTRA_NEEDLES)
        if n.lower() in low
    }


def audit_module_constants(src_dir: str) -> dict:
    """Checks the string constants compiled into each .pyd.

    Cython stores them LZSS-compressed, so scanning the .pyd itself would miss them. Docstrings are
    skipped because the build sets Options.docstrings = False.
    """
    leaks = {}
    for py in sorted(pathlib.Path(src_dir).glob("*.py")):
        tree = ast.parse(py.read_text(encoding="utf-8"))
        docstrings = set()
        for node in ast.walk(tree):
            if isinstance(node, (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
                if ast.get_docstring(node, clean=False) is not None:
                    docstrings.add(id(node.body[0].value))
        hits = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.Constant) and id(node) not in docstrings:
                if isinstance(node.value, str):
                    hits |= _find_needles(node.value.encode("utf-8", "ignore"))
                elif isinstance(node.value, bytes):
                    hits |= _find_needles(node.value)
        if hits:
            leaks[py.name] = hits
    return leaks


def audit_exe_contents(exe_path: str) -> dict:
    """Checks every file inside the EXE after decompression (the EXE itself is zlib-compressed)."""
    from PyInstaller.archive.readers import CArchiveReader

    leaks = {}
    hits = _find_needles(pathlib.Path(exe_path).read_bytes())
    if hits:
        leaks["<raw exe>"] = hits
    archive = CArchiveReader(exe_path)
    for name, entry in archive.toc.items():
        if entry[-1] == "z":
            pyz = archive.open_embedded_archive(name)
            for mod in pyz.toc:
                data = pyz.extract(mod, raw=True)
                if data and (hits := _find_needles(data)):
                    leaks[f"{name}/{mod}"] = hits
        elif hits := _find_needles(archive.extract(name) or b""):
            leaks[name] = hits
    return leaks


def audit_exes(built: list[tuple[str, str]]) -> bool:
    print("\n[*] Audit keamanan EXE (cek plaintext string leak)...")
    has_leak = False
    for exe_path, src_dir in built:
        name = os.path.basename(exe_path)
        leaks = {**audit_module_constants(src_dir), **audit_exe_contents(exe_path)}
        if leaks:
            has_leak = True
            for where, hits in leaks.items():
                print(f"  [WARN] {name}: {where} leaks {sorted(hits)}")
        else:
            print(f"  [OK] {name} -> 0 leaks (konstanta modul + isi arsip)")
    return not has_leak


# The api.sa-chaos.id connect-ticket Ed25519 public key bundled in the Electron
# app (main/server/connect-ticket-verifier.js). The sidecar uses it to verify
# license leases + payload envelopes. Override with --ed25519-pubkey if rotated.
DEFAULT_ED25519_PUB_PEM = (
    "-----BEGIN PUBLIC KEY-----\n"
    "MCowBQYDK2VwAyEAxTxB6s0buVai22vXWOylEBoUbib5PIQ39GdFRXsVycs=\n"
    "-----END PUBLIC KEY-----"
)


def _ed25519_raw_from_pem(pem_text: str) -> bytes:
    body = "".join(line.strip() for line in pem_text.strip().splitlines() if "-----" not in line)
    der = base64.b64decode(body)
    if len(der) < 32:
        raise ValueError("Ed25519 SPKI public key too short")
    return der[-32:]


def main():
    parser = argparse.ArgumentParser(description="Build Hardened Native Cython+MSVC PES Sidecars for Electron S3")
    parser.add_argument("--source", default=r"D:\PES 21 CHAOS", help="PES source directory")
    parser.add_argument("--out", required=True, help="Output directory for sidecar EXEs")
    parser.add_argument("--pubkey", default=r"D:\PES 21 CHAOS\license_server\public_key.json", help="Path to public_key.json")
    parser.add_argument(
        "--ed25519-pubkey",
        default="",
        help="Path to the api.sa-chaos.id connect-ticket Ed25519 PUBLIC key (SPKI PEM). "
             "Defaults to the key bundled in the Electron app. MUST match the server's CONNECT_TICKET private key.",
    )
    parser.add_argument(
        "--payloads-out",
        default=r"C:\SA-Chaos\SA-CHAOS-CONFIG\server\payloads",
        help="Directory to write per-game payload JSON (<product_key>.json) served by api.sa-chaos.id. "
             "Copy/deploy these to the server's SIDECAR_PAYLOADS_DIR.",
    )
    parser.add_argument(
        "--releases-out",
        default=r"C:\SA-Chaos\SA-CHAOS-CONFIG\server\sidecar_releases.json",
        help="Where to write the manifest of official sidecar .exe SHA-256 hashes "
             "{<product_key>: [sha256]}. Deploy to the server's SIDECAR_RELEASES_FILE so "
             "it can flag edited/patched EXEs. Empty string disables writing it.",
    )
    parser.add_argument(
        "--payload-aes-key",
        default=os.environ.get("SIDECAR_PAYLOAD_AES_KEY", ""),
        help="64 hex chars (32 bytes) AES-256-GCM key embedded in the guard to decrypt the "
             "server payload. MUST equal the server's SIDECAR_PAYLOAD_AES_KEY. "
             "Defaults to env SIDECAR_PAYLOAD_AES_KEY. If empty, payloads are served/consumed as plaintext.",
    )
    parser.add_argument(
        "--transform-secret",
        default=os.environ.get("SIDECAR_TRANSFORM_SECRET", ""),
        help="64 hex chars (32 bytes) HMAC-SHA256 shared secret embedded XOR-obfuscated in the guard "
             "for Anti-Piracy v2 per-user payload watermarking (xor-v1) and guard attestation. "
             "MUST equal the server's SIDECAR_TRANSFORM_SECRET. Defaults to env SIDECAR_TRANSFORM_SECRET.",
    )
    parser.add_argument(
        "--products",
        default="pes6,pes13,pes21",
        help="Comma-separated product IDs (pes6,pes13,pes21)",
    )
    args = parser.parse_args()

    if not os.path.isfile(args.pubkey):
        print(f"[ERROR] public_key.json tidak ditemukan: {args.pubkey}")
        sys.exit(1)
    with open(args.pubkey, "r", encoding="utf-8") as f:
        pub_n_hex = str(json.load(f).get("n_hex", "")).strip()
    if len(pub_n_hex) < 256:
        print("[ERROR] n_hex di public_key.json tidak valid.")
        sys.exit(1)

    ed_pem = DEFAULT_ED25519_PUB_PEM
    if args.ed25519_pubkey:
        if not os.path.isfile(args.ed25519_pubkey):
            print(f"[ERROR] Ed25519 public key tidak ditemukan: {args.ed25519_pubkey}")
            sys.exit(1)
        with open(args.ed25519_pubkey, "r", encoding="utf-8") as f:
            ed_pem = f.read()
    try:
        ed_pub32 = _ed25519_raw_from_pem(ed_pem)
    except Exception as exc:
        print(f"[ERROR] Ed25519 public key tidak valid: {exc}")
        sys.exit(1)
    if len(ed_pub32) != 32:
        print("[ERROR] Ed25519 public key harus tepat 32 byte.")
        sys.exit(1)

    aes_hex = str(args.payload_aes_key or "").strip()
    if aes_hex:
        import re as _re
        if not _re.fullmatch(r"[0-9a-fA-F]{64}", aes_hex):
            print("[ERROR] --payload-aes-key harus 64 karakter hex (32 byte) untuk AES-256-GCM.")
            sys.exit(1)
        aes_key = bytes.fromhex(aes_hex)
        print("[*] Payload AES-256-GCM: AKTIF (pastikan server SIDECAR_PAYLOAD_AES_KEY sama persis).")
    else:
        aes_key = b""
        print("[!] PERINGATAN: --payload-aes-key / SIDECAR_PAYLOAD_AES_KEY tidak diset. "
              "Payload akan diproses sebagai PLAINTEXT (base64). Set kunci untuk mengaktifkan enkripsi AES.")

    xform_hex = str(args.transform_secret or "").strip()
    if xform_hex:
        import re as _re2
        if not _re2.fullmatch(r"[0-9a-fA-F]{64}", xform_hex):
            print("[ERROR] --transform-secret harus 64 karakter hex (32 byte) untuk HMAC-SHA256.")
            sys.exit(1)
        transform_secret = bytes.fromhex(xform_hex)
        print("[*] Anti-Piracy v2 (Watermark + Attestation): AKTIF (pastikan server SIDECAR_TRANSFORM_SECRET sama persis).")
    else:
        transform_secret = b""
        print("[!] INFO: --transform-secret tidak diset. Guard dibangun tanpa v2 watermark/attestation (mode v1).")

    selected = [p.strip().lower() for p in args.products.split(",") if p.strip().lower() in TARGETS]
    if not selected:
        print("[ERROR] Tidak ada produk valid yang dipilih.")
        sys.exit(1)

    work_root = os.path.join(os.environ.get("TEMP", os.getcwd()), "sa-chaos-pes-native-sidecars")
    built = []
    release_hashes = {}
    for pid in selected:
        exe_path = build_one(pid, args.source, args.out, work_root, pub_n_hex, ed_pub32, args.payloads_out, aes_key, transform_secret)
        built.append((exe_path, os.path.join(work_root, pid, "src")))
        with open(exe_path, "rb") as ef:
            release_hashes.setdefault(TARGETS[pid]["sachaos_key"], []).append(
                hashlib.sha256(ef.read()).hexdigest()
            )

    if not audit_exes(built):
        print("\n[ERROR] Peringatan: Terdeteksi plaintext leak pada audit EXE.")
        sys.exit(2)

    # Emit/merge the official-release hash manifest so the server can flag
    # edited/patched EXEs (SIDECAR_RELEASES_FILE). Merge with any existing file so
    # products built separately, and recent prior builds, stay recognized.
    if args.releases_out:
        manifest = {}
        if os.path.isfile(args.releases_out):
            try:
                with open(args.releases_out, "r", encoding="utf-8") as mf:
                    existing = json.load(mf)
                if isinstance(existing, dict):
                    manifest = {k: list(v) for k, v in existing.items() if isinstance(v, list)}
            except Exception:
                manifest = {}
        for key, hashes in release_hashes.items():
            merged = list(dict.fromkeys(manifest.get(key, []) + hashes))
            manifest[key] = merged
        os.makedirs(os.path.dirname(args.releases_out) or ".", exist_ok=True)
        with open(args.releases_out, "w", encoding="utf-8") as mf:
            json.dump(manifest, mf, indent=2, sort_keys=True)
        print(f"[*] Release hash manifest -> {args.releases_out}")
        for key, hashes in release_hashes.items():
            print(f"    {key}: {hashes[0]}")

    print("\n[OK] Semua sidecar Native Cython (.pyd + in-.pyd guard + WS auth) lulus audit keamanan (0 leaks)!")


if __name__ == "__main__":
    main()
