r"""
build_pes_sidecars_native.py — Hardened Native C (Cython + MSVC /O2) Sidecar Builder
====================================================================================
Compiles pure WebSocket PES engines (PES6, PES_13, PES21 + chaos_core + overlays +
_sidecar_guard) into TRUE NATIVE x64 MACHINE CODE (.pyd DLLs via Cython + MSVC /O2 —
ZERO .pyc bytecode!).

Security (Layer 2 — Anti-Standalone / Anti-Copy-Paste):
  - Embeds XOR-obfuscated RSA-2048 Public Key (n_hex, e=65537) & expected productId
    inside the Cython-compiled `_sidecar_guard` .pyd module.
  - Requires a fresh RSA-2048 `sig_v2` signed launch ticket passed by Electron via
    `SA_CHAOS_TICKET` env var (immediately scrubbed from env after reading).
  - Verifies:
      1. RSA-2048 PKCS#1 v1.5 SHA-256 `sig_v2` signature
      2. `ok == True` & `expected_product` in signed `products`
      3. `server_ts` freshness (<= 600s) & `expires_at` not expired
      4. Local Hybrid TPM HWID (`SA-CHAOS-HWID-v2`) matches ticket HWID
  - Runs plaintext string-leak security audit on every output EXE.
"""

import argparse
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
        "overlay_left": "SA CHAOS PES 6",
        "overlay_right": "SA-CHAOS.id",
        "modules": ["chaos_core", "pes6_overlay", "PES6", "_sidecar_guard"],
    },
    "pes13": {
        "exe_name": "SA_CHAOS_PES13",
        "entry_mod": "PES_13",
        "overlay_left": "SA CHAOS PES 13",
        "overlay_right": "SA-CHAOS.id",
        "modules": ["chaos_core", "pes13_overlay", "PES_13", "_sidecar_guard"],
    },
    "pes21": {
        "exe_name": "SA_CHAOS_PES21",
        "entry_mod": "PES21",
        "overlay_left": "SA CHAOS PES 21",
        "overlay_right": "SA-CHAOS.id",
        "modules": ["chaos_core", "PES21", "_sidecar_guard"],
    },
}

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
import hashlib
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
_SHA256_DER_PREFIX = bytes.fromhex("3031300d060960864801650304020105000420")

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


def _dx(blob: bytes) -> str:
    kl = len(_K)
    return bytes(b ^ _K[i % kl] for i, b in enumerate(blob)).decode("utf-8", errors="ignore")


def overlay_left() -> str:
    return _dx(_E_OVL)


def overlay_right() -> str:
    return _dx(_E_OVR)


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
    tpm_h = _read_tpm_ek_hash()
    if tpm_h:
        return hashlib.sha256(f"TPM2:{tpm_h}".encode("utf-8")).hexdigest()[:32]
    u, s = _read_smbios()
    if u or s:
        return hashlib.sha256(f"SMBIOS:{u}|{s}".encode("utf-8")).hexdigest()[:32]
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
    return hashlib.sha256(f"OS:{pc}|{mguid}".encode("utf-8")).hexdigest()[:32]


def verify_or_exit() -> None:
    raw_b64 = os.environ.pop("SA_CHAOS_TICKET", "").strip()
    if not raw_b64:
        sys.exit(11)

    try:
        ticket = json.loads(base64.b64decode(raw_b64).decode("utf-8"))
    except Exception:
        sys.exit(12)

    if not isinstance(ticket, dict) or ticket.get("ok") is not True:
        sys.exit(13)

    expected_prod = _dx(_E_PROD).strip().lower()
    pub_n_hex = _dx(_E_PUBN).strip()
    if not expected_prod or not pub_n_hex:
        sys.exit(14)

    raw_prods = ticket.get("products")
    if not isinstance(raw_prods, list):
        sys.exit(15)
    norm_prods = sorted({str(p).strip().lower() for p in raw_prods if str(p).strip()})
    resp_prod = str(ticket.get("product") or "").strip().lower()

    if expected_prod not in norm_prods:
        sys.exit(16)
    if resp_prod and resp_prod != expected_prod:
        sys.exit(17)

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
        sys.exit(18)

    now_sec = int(time.time())
    if expires_at > 0 and now_sec > expires_at:
        sys.exit(19)
    if server_ts <= 0 or abs(now_sec - server_ts) > 600:
        sys.exit(20)

    ticket_hwid = str(ticket.get("hwid") or "").strip().lower()
    if not ticket_hwid or ticket_hwid != _get_hybrid_hwid():
        sys.exit(21)
'''


def xor_bytes(data: bytes, key: bytes) -> bytes:
    kl = len(key)
    return bytes(b ^ key[i % kl] for i, b in enumerate(data))


def build_one(product_id: str, pes_source_dir: str, out_dir: str, work_root: str, pub_n_hex: str) -> str:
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

    # 1. Copy & replace overlay literals with XOR-decrypted runtime getters (0 plaintext leaks!)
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
        with open(os.path.join(src_dir, f"{mod}.py"), "w", encoding="utf-8") as f:
            f.write(code)

    # 2. Generate XOR-hardened _sidecar_guard.py (RSA-2048 sig_v2 + Hybrid HWID + XOR overlay text)
    secret_key = os.urandom(32)
    guard_src = (
        GUARD_TEMPLATE.replace("__KEY_BYTES__", repr(secret_key))
        .replace("__PUBN_BYTES__", repr(xor_bytes(pub_n_hex.encode("utf-8"), secret_key)))
        .replace("__PROD_BYTES__", repr(xor_bytes(product_id.encode("utf-8"), secret_key)))
        .replace("__OVL_BYTES__", repr(xor_bytes(cfg["overlay_left"].encode("utf-8"), secret_key)))
        .replace("__OVR_BYTES__", repr(xor_bytes(cfg["overlay_right"].encode("utf-8"), secret_key)))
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

    # 4. Generate minimal native entry script enforcing _sidecar_guard.verify_or_exit() first
    entry_path = os.path.join(work_dir, "_native_entry.py")
    imports_line = ", ".join(modules)
    with open(entry_path, "w", encoding="utf-8") as f:
        f.write(
            f"""import argparse, asyncio, base64, collections, ctypes, ctypes.wintypes
import hashlib, json, os, random, re, struct, subprocess, sys, threading, time, traceback
import {imports_line}

if __name__ == "__main__":
    _sidecar_guard.verify_or_exit()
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


def audit_exes(exe_paths: list[str]) -> bool:
    print("\n[*] Audit keamanan EXE (cek plaintext string leak)...")
    has_leak = False
    for p_str in exe_paths:
        p = pathlib.Path(p_str)
        raw = p.read_bytes().lower()
        sz_mb = p.stat().st_size / 1048576.0
        hits = [s.decode("utf-8") for s in AUDIT_NEEDLES if s.lower() in raw]
        if hits:
            print(f"  [WARN] {p.name} leaks: {hits}")
            has_leak = True
        else:
            print(f"  [OK] {p.name} ({sz_mb:.2f} MB) -> 0 leaks")
    return not has_leak


def main():
    parser = argparse.ArgumentParser(description="Build Hardened Native Cython+MSVC PES Sidecars for Electron S3")
    parser.add_argument("--source", default=r"D:\PES 21 CHAOS", help="PES source directory")
    parser.add_argument("--out", required=True, help="Output directory for sidecar EXEs")
    parser.add_argument("--pubkey", default=r"D:\PES 21 CHAOS\license_server\public_key.json", help="Path to public_key.json")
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

    selected = [p.strip().lower() for p in args.products.split(",") if p.strip().lower() in TARGETS]
    if not selected:
        print("[ERROR] Tidak ada produk valid yang dipilih.")
        sys.exit(1)

    work_root = os.path.join(os.environ.get("TEMP", os.getcwd()), "sa-chaos-pes-native-sidecars")
    built_paths = []
    for pid in selected:
        built_paths.append(build_one(pid, args.source, args.out, work_root, pub_n_hex))

    if not audit_exes(built_paths):
        print("\n[ERROR] Peringatan: Terdeteksi plaintext leak pada audit EXE.")
        sys.exit(2)

    print("\n[OK] Semua sidecar Native Cython (.pyd + RSA-2048 sig_v2 guard) lulus audit keamanan (0 leaks)!")


if __name__ == "__main__":
    main()
