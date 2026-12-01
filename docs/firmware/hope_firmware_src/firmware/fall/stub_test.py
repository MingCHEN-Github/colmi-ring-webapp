#!/usr/bin/env python3
"""Emulate the generated hook stub end to end against the real detector blob."""
from __future__ import annotations

import json
import pathlib
import struct
import sys

from unicorn import Uc, UC_ARCH_ARM, UC_MODE_THUMB, UC_HOOK_CODE
from unicorn.arm_const import (UC_ARM_REG_R0, UC_ARM_REG_R1, UC_ARM_REG_R2,
                               UC_ARM_REG_R3, UC_ARM_REG_SP, UC_ARM_REG_LR,
                               UC_ARM_REG_PC)

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1] / "tools"))
import fw_patch

FLASH = 0x75000
CODE = 0x75010
RAM = 0x2003F000
STACK = 0x2003F800
SENT = 0x76000
CTX = RAM

syms = json.loads((HERE / "build/fall.syms.json").read_text())
blob = (HERE / "build/fall.bin").read_bytes()


def main():
    stub_at = CODE + len(blob)
    if stub_at & 1:
        stub_at += 1
    stub = fw_patch.build_stub(
        stub_at, CTX, CODE + syms["fall_feed"], CODE + syms["fall_init"],
        None, {"x": 0, "y": 1, "z": 2, "t": 3}, b"\x00\xbf", SENT)

    u = Uc(UC_ARCH_ARM, UC_MODE_THUMB)
    u.mem_map(FLASH & ~0xFFF, 0x2000)
    u.mem_map(RAM - 0x1000, 0x3000)
    u.mem_write(CODE, blob)
    u.mem_write(stub_at, stub)
    u.mem_write(SENT, b"\xfe\xe7")
    u.hook_add(UC_HOOK_CODE, lambda uc, a, s, _: uc.emu_stop() if (a & ~1) == SENT else None)

    def call(x, y, z, t):
        u.reg_write(UC_ARM_REG_SP, STACK)
        u.reg_write(UC_ARM_REG_R0, x & 0xFFFF)
        u.reg_write(UC_ARM_REG_R1, y & 0xFFFF)
        u.reg_write(UC_ARM_REG_R2, z & 0xFFFF)
        u.reg_write(UC_ARM_REG_R3, t)
        u.reg_write(UC_ARM_REG_LR, SENT | 1)
        u.emu_start(stub_at | 1, 0, count=100000)
        assert (u.reg_read(UC_ARM_REG_PC) & ~1) == SENT, "stub did not return"
        assert u.reg_read(UC_ARM_REG_SP) == STACK, "stack imbalance at return"

    t = 1000
    for ms, x, y, z in [
        (1000, 0, 0, 8192),
        (200, 0, 0, 400),
        (400, 0, 0, 32000),
        (2400, 5800, 5800, 0),
    ]:
        for _ in range(ms // 20):
            t += 20
            call(x, y, z, t)
    last = struct.unpack_from("<I", u.mem_read(CTX, 40), 12)[0]
    assert 4000 < last <= t, f"no alert, last_alert={last} now={t}"
    print("stub calls init/feed, detects, and returns to resume")


if __name__ == "__main__":
    main()
