#!/usr/bin/env python3
"""Emulate the compiled detector blob and replay the host test vectors.

No target firmware: this checks the Cortex-M33 machine code and the ABI only.
"""
from __future__ import annotations

import json
import pathlib
import struct

from unicorn import Uc, UC_ARCH_ARM, UC_MODE_THUMB, UC_HOOK_CODE
from unicorn.arm_const import (UC_ARM_REG_R0, UC_ARM_REG_R1, UC_ARM_REG_R2,
                               UC_ARM_REG_R3, UC_ARM_REG_SP, UC_ARM_REG_LR,
                               UC_ARM_REG_PC)

HERE = pathlib.Path(__file__).resolve().parent
FLASH = 0x75000
CODE = FLASH + 0x10
RAM = 0x2003F000
STACK = 0x2003F800
SENTINEL = 0x76000

syms = json.loads((HERE / "build/fall.syms.json").read_text())
init = CODE + syms["fall_init"]
feed = CODE + syms["fall_feed"]


class Detector:
    def __init__(self):
        self.u = Uc(UC_ARCH_ARM, UC_MODE_THUMB)
        self.u.mem_map(FLASH & ~0xFFF, 0x2000)
        self.u.mem_map(RAM & ~0xFFF, 0x2000)
        self.u.mem_write(CODE, (HERE / "build/fall.bin").read_bytes())
        self.u.mem_write(SENTINEL, b"\xfe\xe7")

        def hook(uc, address, size, _):
            if (address & ~1) == SENTINEL:
                uc.emu_stop()
        self.u.hook_add(UC_HOOK_CODE, hook)
        self.u.reg_write(UC_ARM_REG_SP, STACK)
        self.u.reg_write(UC_ARM_REG_LR, SENTINEL | 1)
        self.u.reg_write(UC_ARM_REG_R0, RAM)
        self.u.reg_write(UC_ARM_REG_R1, 1000)
        self.u.emu_start(init | 1, 0, count=100000)
        assert (self.u.reg_read(UC_ARM_REG_PC) & ~1) == SENTINEL, "init failed"

    def feed(self, x, y, z, t):
        self.u.reg_write(UC_ARM_REG_SP, STACK - 4)
        self.u.mem_write(STACK - 4, struct.pack("<I", t))
        self.u.reg_write(UC_ARM_REG_R0, RAM)
        self.u.reg_write(UC_ARM_REG_R1, x & 0xFFFF)
        self.u.reg_write(UC_ARM_REG_R2, y & 0xFFFF)
        self.u.reg_write(UC_ARM_REG_R3, z & 0xFFFF)
        self.u.reg_write(UC_ARM_REG_LR, SENTINEL | 1)
        self.u.emu_start(feed | 1, 0, count=100000)
        assert (self.u.reg_read(UC_ARM_REG_PC) & ~1) == SENTINEL, "feed failed"
        return self.u.reg_read(UC_ARM_REG_R0)


def main():
    d = Detector()
    t = 1000
    ev = 0
    for ms, x, y, z in [
        (1000, 0, 0, 8192),
        (200, 0, 0, 400),
        (400, 0, 0, 32000),
        (2400, 5800, 5800, 0),
    ]:
        for _ in range(ms // 20):
            t += 20
            ev |= d.feed(x, y, z, t)
    assert ev & 1, f"no detection, ev={ev}"
    print("emulated blob detects the fall, event", ev)


if __name__ == "__main__":
    main()
