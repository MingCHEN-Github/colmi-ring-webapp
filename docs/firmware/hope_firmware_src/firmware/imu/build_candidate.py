#!/usr/bin/env python3
"""Compile the bounded RF20 IMU blob and an exact-byte unsigned build spec.

This command never signs or flashes. The separate guarded candidate builder
must validate the spec and remove the stale signature before creating an image.
All generated files go to the explicitly selected output directory.
"""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import shutil
import struct
import subprocess

BASE_SHA256 = "204b0b8cf9eb75a1c350cae6cd3ce35b4ad6dd74dee2774251e08cb7932873ec"
CAVE_VA = 0x7D80C
BIAS = 0xFFB0


def branch(source: int, destination: int, link: bool) -> bytes:
    offset = (destination & ~1) - (source + 4)
    if offset & 1 or not -(1 << 24) <= offset < (1 << 24):
        raise ValueError("invalid Thumb branch offset")
    s, i1, i2 = (offset >> 24) & 1, (offset >> 23) & 1, (offset >> 22) & 1
    j1, j2 = 1 ^ i1 ^ s, 1 ^ i2 ^ s
    return struct.pack("<HH", 0xF000 | (s << 10) | ((offset >> 12) & 0x3FF),
                       (0xD000 if link else 0x9000) | (j1 << 13) |
                       (j2 << 11) | ((offset >> 1) & 0x7FF))


def executable(value: str) -> str:
    result = shutil.which(value)
    if not result:
        raise SystemExit(f"Required build tool unavailable: {value}")
    return result


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", type=Path, required=True)
    parser.add_argument("--out-dir", type=Path, required=True)
    parser.add_argument("--clang", default="clang")
    parser.add_argument("--lld", default="ld.lld")
    parser.add_argument("--objcopy", default="llvm-objcopy")
    parser.add_argument("--nm", default="llvm-nm")
    args = parser.parse_args()
    base = args.base.read_bytes()
    if hashlib.sha256(base).hexdigest() != BASE_SHA256:
        raise SystemExit("Base is not the inspected HOPE_DEV1 image")
    if base[CAVE_VA - BIAS:CAVE_VA - BIAS + 4096] != b"\xff" * 4096:
        raise SystemExit("Inspected FF fill buffer no longer matches")
    if base[0x10020 - BIAS:0x10120 - BIAS] != b"\xff" * 256:
        raise SystemExit("Replacement FF fill source no longer matches")
    if branch(0x55F40, 0x2DA1C, True) != bytes.fromhex("d7f76cfd"):
        raise SystemExit("Thumb branch encoder self-check failed")
    clang, lld, objcopy, nm = map(executable, (args.clang, args.lld, args.objcopy, args.nm))
    out = args.out_dir.resolve()
    out.mkdir(parents=True, exist_ok=True)
    source = Path(__file__).resolve().parent
    flags = ["--target=arm-none-eabi", "-mcpu=cortex-m33", "-mthumb",
             "-mfloat-abi=soft", "-Oz", "-ffreestanding", "-fno-builtin",
             "-fno-stack-protector", "-fno-unwind-tables", "-fno-asynchronous-unwind-tables",
             "-ffunction-sections", "-fdata-sections", "-Wall", "-Wextra", "-Werror"]
    objects = []
    for name in ("hope_imu.c", "hope_imu_device.c", "hope_imu_rf20.c", "hope_imu_trampolines.S"):
        obj = out / (Path(name).stem + ".o")
        subprocess.run([clang, *flags, "-c", str(source / name), "-o", str(obj)], check=True)
        objects.append(str(obj))
    linker = out / "hope_imu.ld"
    linker.write_text("""ENTRY(hope_main)
MEMORY { PATCH (rx) : ORIGIN = 0x7d80c, LENGTH = 4096 }
hope_vendor_control_epilogue = 0x28521;
hope_vendor_fifo_continue = 0x2d755;
hope_vendor_gesture_start_continue = 0x2dd6d;
hope_vendor_gesture_resume_continue = 0x2ddc5;
SECTIONS {
 .text : { *(.text .text.*) *(.rodata .rodata.*) } > PATCH
 .data : { *(.data .data.*) } > PATCH
 .bss : { *(.bss .bss.* COMMON) } > PATCH
 /DISCARD/ : { *(.ARM.exidx*) *(.ARM.extab*) *(.comment*) }
}
ASSERT(SIZEOF(.data) == 0, "mutable globals not allowed")
ASSERT(SIZEOF(.bss) == 0, "mutable globals not allowed")
""")
    elf = out / "hope_imu.elf"
    subprocess.run([lld, "-T", str(linker), "-Map=" + str(out / "hope_imu.map"),
                    "-o", str(elf), *objects], check=True)
    blob = out / "hope_imu.bin"
    subprocess.run([objcopy, "-O", "binary", str(elf), str(blob)], check=True)
    raw = blob.read_bytes()
    if len(raw) > 4096:
        raise SystemExit("Linked blob exceeds the preserved 4096-byte fill buffer")
    listing = subprocess.check_output([nm, "--defined-only", "-n", str(elf)], text=True)
    symbols = {}
    for line in listing.splitlines():
        parts = line.split()
        if len(parts) == 3:
            symbols[parts[2]] = int(parts[0], 16)
    (out / "hope_imu.symbols.json").write_text(json.dumps(symbols, indent=2) + "\n")
    patch_sites = [
        (0x28512, "484b5a79", "hope_control_case", False, "Preserve C9 controls and latch a fresh mode100 session for every new start command"),
        (0x55F40, "d7f76cfd", "hope_main", True, "Main sensor consumer; preserves legacy worker outside mode100"),
        (0x2DD40, "fff7a6bd", "hope_guard_worker", False, "Guard normal sensor state/FIFO callback"),
        (0x2D750, "2de9f041", "hope_guard_fifo", False, "Guard every normal FIFO reader before borrowed gyro RAM can be written"),
        (0x2DD68, "38b5114c", "hope_guard_gesture_start", False, "Guard gesture sensor reconfiguration; relocated PC-relative load in trampoline"),
        (0x2DDC0, "38b50023", "hope_guard_gesture_resume", False, "Guard alternate sensor reconfiguration"),
        (0x2D476, "074b1a70", "hope_gyro_flag_store", True, "Preserve old gyro flag bit0 and new ownership/busy broker bits"),
        (0x291FE, "31f0a1f9", "hope_flash_ff_write", True, "Preserve old 4096-byte FF external-flash fill using verified header FF chunks"),
    ]
    patches = []
    for va, expected, name, link, why in patch_sites:
        if base[va - BIAS:va - BIAS + 4] != bytes.fromhex(expected):
            raise SystemExit(f"Inspected instructions differ at{va:#x}")
        patches.append({"id": name, "va": hex(va), "expect": expected,
                        "new": branch(va, symbols[name], link).hex(), "why": why})
    old_identity, identity = b"HOPE_Vdev____260709", b"HOPE_Vimu1___261201"
    if len(old_identity) != len(identity):
        raise SystemExit("Identity patch length changed")
    patches.append({"id": "imu-runtime-identity", "va": "0x7d580",
                    "expect": old_identity.hex(), "new": identity.hex(),
                    "why": "Gate the new timestamped six-axis wire format on an exact firmware revision"})
    patches.append({"id": "imu-code-with-preserved-ff-fill", "va": hex(CAVE_VA),
                    "expect_fill": 255, "length": 4096, "new_file": blob.name,
                    "new_sha256": hashlib.sha256(raw).hexdigest(), "pad_byte": 255,
                    "why": "Code occupies the old FF fill source only with its verified fill caller redirected above"})
    spec = {
        "schemaVersion": 1, "base_sha256": BASE_SHA256,
        "model": "RF20_V2.0", "base_firmware_revision": old_identity.decode(),
        "firmware_revision": identity.decode(),
        "ram_reservations": [
            {"start": "0x2001324c", "size": 492,
             "why": "Borrow old gyro circular buffer only after broker ownership and all normal FIFO/configuration guards; reject previously enabled gyro; restore before release"},
            {"start": "0x200156fd", "size": 1,
             "why": "Existing gyro flag becomes broker: bit0 preserved by patched original store, bit1 ownership, bits2..6 nested normal worker count, bit7 restart request; no runtime state read from borrowed buffer before ownership"}
        ],
        "patches": patches,
        "limitations": ["Unsigned offline candidate, never ready for OTA as produced",
                        "No physical ring validation or signing performed",
                        "Nominal 25us sensor ticks; hardware sensor model and clock accuracy need validation",
                        "60-second firmware failsafe; normal vendor sensor processing is paused in dedicated mode100"]
    }
    (out / "hope_imu.spec.json").write_text(json.dumps(spec, indent=2) + "\n")
    print(json.dumps({"blob_bytes": len(raw), "blob": str(blob),
                      "spec": str(out / "hope_imu.spec.json"), "otaEligible": False}))


if __name__ == "__main__":
    main()
