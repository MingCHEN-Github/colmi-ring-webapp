#!/usr/bin/env python3
"""Emulate the 0x252BC IMU hook stub against the real detector blob."""
from __future__ import annotations

import json
import pathlib
import struct
import sys

from unicorn import Uc, UC_ARCH_ARM, UC_MODE_THUMB, UC_HOOK_CODE
from unicorn.arm_const import (UC_ARM_REG_R0, UC_ARM_REG_R1, UC_ARM_REG_R2,
                               UC_ARM_REG_R3, UC_ARM_REG_R4, UC_ARM_REG_R8,
                               UC_ARM_REG_R9, UC_ARM_REG_R10, UC_ARM_REG_R11,
                               UC_ARM_REG_SP, UC_ARM_REG_LR, UC_ARM_REG_PC)

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1] / "tools"))
import fw_patch

FLASH = 0x75000
CODE = 0x75010
RAM = 0x20013250
STACK = 0x2003F800
SENT = 0x76000
CTX = RAM
UPTIME = 0x21438
ORIG = 0x3C2CC

syms = json.loads((HERE / "build/fall.syms.json").read_text())
blob = (HERE / "build/fall.bin").read_bytes()


def main():
    stub_at = CODE + len(blob)
    if stub_at & 1:
        stub_at += 1
    stub = fw_patch.build_stub_imu(
        stub_at, CTX, CODE + syms["fall_feed"], CODE + syms["fall_init"],
        CODE + syms["fall_alert"], UPTIME, ORIG, SENT)

    u = Uc(UC_ARCH_ARM, UC_MODE_THUMB)
    u.mem_map(FLASH & ~0xFFF, 0x2000)
    u.mem_map(0x20012000, 0x4000)
    u.mem_map(0x2003E000, 0x3000)
    u.mem_map(0x21000, 0x1000)
    u.mem_map(0x3C000, 0x1000)
    u.mem_map(0x2A000, 0x1000)
    u.mem_map(0x45000, 0x1000)
    u.mem_write(CODE, blob)
    u.mem_write(stub_at, stub)
    u.mem_write(SENT, b"\xfe\xe7")
    u.mem_write(UPTIME, b"\x70\x47")   # bx lr, r0 is set by the test via hook
    u.mem_write(ORIG, b"\x70\x47")
    u.mem_write(0x2ABEC, b"\x70\x47")
    u.mem_write(0x45558, b"\x70\x47")

    now = [1000]
    alerts = []
    last = []

    def hook(uc, a, s, _):
        last.append(a)
        if len(last) > 8: last.pop(0)
        if a == UPTIME:
            uc.reg_write(UC_ARM_REG_R0, now[0])
        if a == CODE + syms["fall_alert"]:
            alerts.append(now[0])
        if (a & ~1) == SENT:
            uc.emu_stop()
    u.hook_add(UC_HOOK_CODE, hook)

    def call(x, y, z):
        now[0] += 20
        u.reg_write(UC_ARM_REG_SP, STACK)
        u.reg_write(UC_ARM_REG_R0, x)
        u.reg_write(UC_ARM_REG_R1, y)
        u.reg_write(UC_ARM_REG_R2, z)
        u.reg_write(UC_ARM_REG_R4, 0x4444)
        u.reg_write(UC_ARM_REG_R8, 0x8888)
        u.reg_write(UC_ARM_REG_R9, 0x9999)
        u.reg_write(UC_ARM_REG_R10, 0xAAAA)
        u.reg_write(UC_ARM_REG_R11, 0xBBBB)
        u.reg_write(UC_ARM_REG_LR, SENT | 1)
        try:
            u.emu_start(stub_at | 1, 0, count=100000)
        except Exception:
            print("FAULT", [hex(x) for x in last], "pc", hex(u.reg_read(UC_ARM_REG_PC)))
            raise
        try:
            pass
        finally:
            pass
        assert (u.reg_read(UC_ARM_REG_PC) & ~1) == SENT, ("stub did not return", [hex(x) for x in last])
        for reg, want in ((UC_ARM_REG_R4, 0x4444), (UC_ARM_REG_R8, 0x8888),
                          (UC_ARM_REG_R9, 0x9999), (UC_ARM_REG_R10, 0xAAAA),
                          (UC_ARM_REG_R11, 0xBBBB)):
            assert u.reg_read(reg) == want, f"register {reg} not preserved"

    for ms, x, y, z in [(1000, 0, 0, 8192), (200, 0, 0, 400),
                        (400, 0, 0, 32000), (2400, 5800, 5800, 0)]:
        for _ in range(ms // 20):
            call(x, y, z)
    assert alerts, "no alert callback"
    print("IMU stub preserves registers, detects and alerts at", alerts[0])


if __name__ == "__main__":
    main()
