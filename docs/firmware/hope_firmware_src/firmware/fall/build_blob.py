#!/usr/bin/env python3
"""Build the position-independent fall detector blob.

Compiles fall.c for Cortex-M33, extracts the raw .text, and writes a symbols
JSON so the patch tool can find fall_init/fall_feed without symbols in the
target image.  The blob has no relocations and no mutable globals: the caller
supplies a pointer to a struct fall_ctx in RAM.
"""
from __future__ import annotations

import json
import pathlib
import subprocess
import sys

CLANG = "clang"
OBJDUMP = "/Applications/Xcode.app/Contents/Developer/Toolchains/XcodeDefault.xctoolchain/usr/bin/llvm-objdump"
NM = "/Applications/Xcode.app/Contents/Developer/Toolchains/XcodeDefault.xctoolchain/usr/bin/llvm-nm"

CFLAGS = [
    "--target=thumbv8m.main-none-eabi",
    "-mcpu=cortex-m33",
    "-mthumb",
    "-Os",
    "-ffreestanding",
    "-fno-builtin",
    "-fno-stack-protector",
    "-fomit-frame-pointer",
    "-DFALL_CPG=8192",
    "-DFALL_DEBUG_PING",
    "-Wall",
    "-Wextra",
]


def main() -> None:
    here = pathlib.Path(__file__).resolve().parent
    out_dir = here / "build"
    out_dir.mkdir(exist_ok=True)
    from elftools.elf.elffile import ELFFile

    def build(src: str, name: str):
        obj = out_dir / name
        subprocess.run([CLANG, *CFLAGS, "-c", str(here / src), "-o", str(obj)], check=True)
        syms = {}
        for line in subprocess.check_output([NM, "-n", str(obj)], text=True).splitlines():
            parts = line.split()
            if len(parts) == 3 and parts[1] in ("T", "t"):
                syms[parts[2]] = int(parts[0], 16)
        with open(obj, "rb") as fh:
            blob = ELFFile(fh).get_section_by_name(".text").data()
        return blob, syms

    body, syms = build("fall.c", "fall.o")
    alert, asyms = build("alert_rf20.c", "alert.o")
    if len(body) & 1:
        body += b"\0"
    off = len(body)
    syms.update({k: v + off for k, v in asyms.items()})
    blob = body + alert

    (out_dir / "fall.bin").write_bytes(blob)
    (out_dir / "fall.syms.json").write_text(json.dumps(syms, indent=1))
    print(f"fall.bin: {len(blob)} bytes, symbols {syms}")


if __name__ == "__main__":
    main()
