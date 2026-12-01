#!/usr/bin/env python3
"""Install a position-independent blob into an RF20 image and hook one site.

The RF20 payload has a 4096-byte 0xFF cave at VA 0x7500C.  This tool places a
blob there, writes a small ABI stub (save regs, call fall_feed, call alert),
patches the hook site with a BL, executes the overwritten instructions in the
stub, and then re-signs the image.

Example:
  fw_patch.py install fw/RF20_V2.0.bin \
      --blob firmware/build/fall.bin --cave 0x7500C \
      --hook 0x12345 --resume 0x12349 --ctx 0x2003F000 \
      --alert-offset 732 --key keys/our_signing_key.pem --out fw/patched.bin

The default ABI assumes the hook has x in r0, y in r1, z in r2, t_ms in r3.
Use --map to change it (e.g. --map x=r1,y=r2,z=r3,t=r0).
"""
from __future__ import annotations

import argparse
import json
import pathlib
import struct
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import fw_container as fw

HDR_SIZE = 0x10  # ctx word, alert word, spare


def bl_bytes(src: int, dst: int) -> bytes:
    off = dst - (src + 4)
    if not -(1 << 24) <= off < (1 << 24):
        raise fw.ContainerError("hook out of BL range")
    s = (off >> 24) & 1
    i1 = (off >> 23) & 1
    i2 = (off >> 22) & 1
    imm10 = (off >> 12) & 0x3FF
    imm11 = (off >> 1) & 0x7FF
    j1 = (~(i1 ^ s)) & 1
    j2 = (~(i2 ^ s)) & 1
    return struct.pack("<HH", 0xF000 | (s << 10) | imm10,
                       0xD000 | (j1 << 13) | (j2 << 11) | imm11)


def b_bytes(src: int, dst: int) -> bytes:
    off = dst - (src + 4)
    if not -2048 <= off <= 2046:
        raise fw.ContainerError("2-byte hook out of range")
    return struct.pack("<H", 0xE000 | ((off >> 1) & 0x7FF))


def mov(rd: int, rm: int) -> bytes:
    return struct.pack("<H", 0x4600 | (((rd >> 3) & 1) << 7) | ((rm & 0xF) << 3) | (rd & 7))


def load_slot(rd: int, slot: int) -> bytes:
    off = [0, 4, 8, 12, 32][slot]
    if slot < 4 and rd < 8:
        return struct.pack("<H", 0x9800 | (rd << 8) | slot)
    return struct.pack("<HH", 0xF8DD, (rd << 12) | off)


def bw_bytes(src: int, dst: int) -> bytes:
    off = dst - (src + 4)
    if not -(1 << 24) <= off < (1 << 24):
        raise fw.ContainerError("return branch out of range")
    s = (off >> 24) & 1
    i1 = (off >> 23) & 1
    i2 = (off >> 22) & 1
    j1 = (~(i1 ^ s)) & 1
    j2 = (~(i2 ^ s)) & 1
    return struct.pack("<HH", 0xF000 | (s << 10) | ((off >> 12) & 0x3FF),
                        0x9000 | (j1 << 13) | (j2 << 11) | ((off >> 1) & 0x7FF))


def movw(rd: int, imm: int) -> bytes:
    return struct.pack("<HH", 0xF240 | ((imm >> 12) & 0xF),
                        (((imm >> 8) & 7) << 12) | (rd << 8) | (imm & 0xFF))


def movt(rd: int, imm: int) -> bytes:
    return struct.pack("<HH", 0xF2C0 | ((imm >> 12) & 0xF),
                        (((imm >> 8) & 7) << 12) | (rd << 8) | (imm & 0xFF))


def blob_init_bl(at: int, init: int) -> bytes:
    return bl_bytes(at, init)


def build_stub(va: int, ctx: int, feed: int, init: int, alert: int | None,
               mapping: dict, original: bytes, resume: int) -> bytes:
    s = bytearray(b"\x2d\xe9\x0f\x5f")  # push.w {r0-r3, r12, lr}
    s += movw(0, ctx & 0xFFFF) + movt(0, ctx >> 16)
    # One-time init guarded by header word at ctx_header+12.
    s += load_slot(1, mapping["t"])     # ldr r1, [sp, t]
    s += movw(12, (ctx - 0x10) & 0xFFFF) + movt(12, (ctx - 0x10) >> 16)
    s += struct.pack("<HH", 0xF8DC, 0x200C)  # ldr.w r2, [r12, #12]
    s += b"\x22\xb9"                 # cbnz r2, +8
    s += b"\x01\x22"                 # movs r2, #1
    s += struct.pack("<HH", 0xF8CC, 0x200C)  # str.w r2, [r12, #12]
    s += blob_init_bl(va + len(s), init)
    s += movw(0, ctx & 0xFFFF) + movt(0, ctx >> 16)
    s += load_slot(1, mapping["x"])
    s += load_slot(2, mapping["y"])
    s += load_slot(3, mapping["z"])
    s += load_slot(12, mapping["t"])
    s += b"\x81\xb0"                 # sub sp, #4
    s += struct.pack("<HH", 0xF8CD, 0xC000)  # str.w r12, [sp]  (5th arg)
    bl_at = va + len(s)
    s += bl_bytes(bl_at, feed)
    s += b"\x01\xb0"                 # add sp, #4
    s += b"\x00\x28"                 # cmp r0, #0
    if alert is not None:
        s += b"\x01\xd0"             # beq +1 (skip a 4-byte BL)
        bl_at = va + len(s)
        s += bl_bytes(bl_at, alert)
    else:
        s += b"\x00\xbf"             # nop
    s += b"\xbd\xe8\x0f\x1f"       # pop.w {r0-r3, r8-r12}
    s += struct.pack("<HH", 0xF8DD, 0xE000)  # ldr.w lr, [sp]
    s += b"\x01\xb0"                 # add sp, #4
    s += original
    bw_at = va + len(s)
    s += bw_bytes(bw_at, resume)
    return bytes(s)



def build_stub_imu(va: int, ctx: int, feed: int, init: int, alert: int | None,
                   uptime: int, orig_call: int, resume: int) -> bytes:
    """Hook the 0x252BC call: r0=x, r1=y, r2=z; the displaced BL is called here."""
    s = bytearray(b"\x2d\xe9\xf0\x5f")   # push.w {r4-r12, lr}
    s += mov(8, 0)
    s += mov(9, 1)
    s += mov(10, 2)
    s += movw(0, ctx & 0xFFFF) + movt(0, ctx >> 16)
    bl_at = va + len(s)
    s += bl_bytes(bl_at, uptime)
    s += mov(11, 0)                        # timestamp
    # one-time init
    s += movw(12, (ctx - 0x10) & 0xFFFF) + movt(12, (ctx - 0x10) >> 16)
    s += struct.pack("<HH", 0xF8DC, 0x200C)
    cbnz_at = va + len(s)
    s += b"\x00\x00"                       # cbnz r2, <after init> (patched)
    s += b"\x01\x22"                       # movs r2, #1
    s += struct.pack("<HH", 0xF8CC, 0x200C)
    s += movw(0, ctx & 0xFFFF) + movt(0, ctx >> 16)
    s += mov(1, 11)
    bl_at = va + len(s)
    s += bl_bytes(bl_at, init)
    off = (va + len(s)) - (cbnz_at + 4)
    if not 0 <= off <= 62 or off & 1:
        raise fw.ContainerError("init skip out of range")
    s[cbnz_at - va:cbnz_at - va + 2] = struct.pack("<H", 0xB902 | ((off >> 1) << 3))
    # feed
    s += movw(0, ctx & 0xFFFF) + movt(0, ctx >> 16)
    s += mov(1, 8)
    s += mov(2, 9)
    s += mov(3, 10)
    s += b"\x81\xb0"                       # sub sp, #4
    s += struct.pack("<HH", 0xF8CD, 0xB000)  # str.w r11, [sp]
    bl_at = va + len(s)
    s += bl_bytes(bl_at, feed)
    s += b"\x01\xb0"                       # add sp, #4
    s += b"\x00\x28"                       # cmp r0, #0
    if alert is not None:
        s += b"\x01\xd0"
        bl_at = va + len(s)
        s += bl_bytes(bl_at, alert)
    else:
        s += b"\x00\xbf"
    # call the displaced function with the original arguments
    s += mov(0, 8)
    s += mov(1, 9)
    s += mov(2, 10)
    bl_at = va + len(s)
    s += bl_bytes(bl_at, orig_call)
    s += b"\xbd\xe8\xf0\x9f"            # pop.w {r4-r12, pc}
    bw_at = va + len(s)
    s += bw_bytes(bw_at, resume)
    return bytes(s)


def build_stub_fifo(va: int, ctx: int, feed: int, init: int, alert: int,
                   uptime: int, resume: int) -> bytes:
    """Hook the FIFO-drain completion: r4 = sample count, records at sp+0x19.

    Walks the 6-byte records, feeds each through the detector, and restores
    the drained instruction (r6 = ring state at 0x2001304E) before resuming.
    """
    s = bytearray(b"\x2d\xe9\xf0\x5f")   # push.w {r4-r12, lr}
    s += b"\xa0\x46"                       # mov r8, r4   (count)
    s += struct.pack("<HH", 0xF10D, 0x0641) # add.w r6, sp, #0x41
    s += movw(10, (ctx - 0x10) & 0xFFFF) + movt(10, (ctx - 0x10) >> 16)
    s += struct.pack("<HH", 0xF8DA, 0x200C) # ldr.w r2, [r10, #12]
    cbnz_at = va + len(s)
    s += b"\x00\x00"
    s += b"\x01\x22"                       # movs r2, #1
    s += struct.pack("<HH", 0xF8CA, 0x200C) # str.w r2, [r10, #12]
    s += movw(0, ctx & 0xFFFF) + movt(0, ctx >> 16)
    bl_at = va + len(s)
    s += bl_bytes(bl_at, uptime)
    s += b"\x01\x46"                       # mov r1, r0
    s += movw(0, ctx & 0xFFFF) + movt(0, ctx >> 16)
    bl_at = va + len(s)
    s += bl_bytes(bl_at, init)
    off = (va + len(s)) - (cbnz_at + 4)
    if not 0 <= off <= 62 or off & 1:
        raise fw.ContainerError("init skip out of range")
    s[cbnz_at - va:cbnz_at - va + 2] = struct.pack("<H", 0xB902 | ((off >> 1) << 3))

    loop = va + len(s)
    s += struct.pack("<HH", 0xF1B8, 0x0F00) # cmp.w r8, #0
    beq_at = va + len(s)
    s += b"\x00\x00"
    bl_at = va + len(s)
    s += bl_bytes(bl_at, uptime)
    s += b"\x83\x46"                       # mov r11, r0
    s += b"\x31\x56"                       # ldrsh r1, [r6]
    s += b"\x72\x56"                       # ldrsh r2, [r6, #2]
    s += b"\xb3\x56"                       # ldrsh r3, [r6, #4]
    s += b"\x06\x36"                       # adds r6, #6
    s += movw(0, ctx & 0xFFFF) + movt(0, ctx >> 16)
    s += b"\x81\xb0"                       # sub sp, #4
    s += struct.pack("<HH", 0xF8CD, 0xB000) # str.w r11, [sp]
    bl_at = va + len(s)
    s += bl_bytes(bl_at, feed)
    s += b"\x01\xb0"                       # add sp, #4
    s += b"\x00\x28"                       # cmp r0, #0
    s += b"\x01\xd0"                       # beq +4
    bl_at = va + len(s)
    s += bl_bytes(bl_at, alert)
    s += struct.pack("<HH", 0xF1B8, 0x0801) # subs.w r8, r8, #1
    bw_at = va + len(s)
    s += b"\x00\x00"
    done = va + len(s)
    off = done - (beq_at + 4)
    s[beq_at - va:beq_at - va + 2] = struct.pack("<H", 0xD000 | ((off >> 1) & 0x7F))
    off = loop - (bw_at + 4)
    s[bw_at - va:bw_at - va + 2] = struct.pack("<H", 0xE000 | ((off >> 1) & 0x7FF))
    s += b"\xbd\xe8\xf0\x1f"             # pop.w {r4-r12}
    s += b"\x01\xb0"                       # add sp, #4
    s += movw(6, 0x304E) + movt(6, 0x2001)
    bw_at = va + len(s)
    s += bw_bytes(bw_at, resume)
    return bytes(s)


def build_stub_impact(va: int, ctx: int, alert: int, uptime: int,
                      resume: int, thresh2: int) -> bytes:
    """Minimal smoke-test hook: send the alert when |a|^2 exceeds thresh2.

    ctx points at one u32 holding the last alert time.  Walks the drained FIFO
    records like build_stub_fifo and restores r6 before resuming.
    """
    s = bytearray(b"\x2d\xe9\xf0\x5f")   # push.w {r4-r12, lr}
    s += b"\xa0\x46"                       # mov r8, r4
    s += struct.pack("<HH", 0xF10D, 0x0641) # add.w r6, sp, #0x41
    loop = va + len(s)
    s += struct.pack("<HH", 0xF1B8, 0x0F00) # cmp.w r8, #0
    beq_at = va + len(s)
    s += b"\x00\x00"
    s += b"\xb6\xf9\x00\x10"               # ldrsh.w r1, [r6]
    s += b"\xb6\xf9\x02\x20"               # ldrsh.w r2, [r6, #2]
    s += b"\xb6\xf9\x04\x30"               # ldrsh.w r3, [r6, #4]
    s += b"\x06\x36"                       # adds r6, #6
    s += b"\xc9\x10\xd2\x10\xdb\x10"   # asrs r1/r2/r3, r1/r2/r3, #3
    s += b"\x49\x43\x52\x43\x5b\x43"   # mul r1,r1,r1; r2; r3
    s += b"\x11\x44\x19\x44"             # add r1,r2; add r1,r3
    s += movw(0, thresh2 & 0xFFFF) + movt(0, thresh2 >> 16)
    s += b"\x81\x42"                       # cmp r1, r0
    bls_at = va + len(s)
    s += b"\x00\x00"
    bl_at = va + len(s)
    s += bl_bytes(bl_at, uptime)
    s += b"\x81\x46"                       # mov r9, r0
    s += movw(10, ctx & 0xFFFF) + movt(10, ctx >> 16)
    s += struct.pack("<HH", 0xF8DA, 0x1000) # ldr r1, [r10]
    s += b"\x4a\x46\x52\x1a"             # mov r2,r9; subs r2,r2,r1
    s += movw(3, 2000 & 0xFFFF) + movt(3, 2000 >> 16)
    s += b"\x9a\x42"                       # cmp r2, r3
    bls2_at = va + len(s)
    s += b"\x00\x00"
    s += struct.pack("<HH", 0xF8CA, 0x9000) # str r9, [r10]
    bl_at = va + len(s)
    s += bl_bytes(bl_at, alert)
    next_at = va + len(s)
    for at in (bls_at, bls2_at):
        off = next_at - (at + 4)
        if not 0 <= off <= 254 or off & 1:
            raise fw.ContainerError("impact branch out of range")
        s[at - va:at - va + 2] = struct.pack("<H", 0xD900 | (off >> 1))
    s += struct.pack("<HH", 0xF1B8, 0x0801) # subs.w r8, r8, #1
    bw_at = va + len(s)
    s += b"\x00\x00"
    done = va + len(s)
    off = done - (beq_at + 4)
    s[beq_at - va:beq_at - va + 2] = struct.pack("<H", 0xD000 | ((off >> 1) & 0x7F))
    off = loop - (bw_at + 4)
    s[bw_at - va:bw_at - va + 2] = struct.pack("<H", 0xE000 | ((off >> 1) & 0x7FF))
    s += b"\xbd\xe8\xf0\x1f"             # pop.w {r4-r12}
    s += b"\x01\xb0"                       # add sp, #4
    s += movw(6, 0x304E) + movt(6, 0x2001)
    bw_at = va + len(s)
    s += bw_bytes(bw_at, resume)
    return bytes(s)


def main() -> None:
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("install")
    p.add_argument("image")
    p.add_argument("--blob", required=True)
    p.add_argument("--syms")
    p.add_argument("--cave", type=lambda x: int(x, 0), required=True)
    p.add_argument("--hook", type=lambda x: int(x, 0), required=True)
    p.add_argument("--resume", type=lambda x: int(x, 0), required=True)
    p.add_argument("--replace", type=int, default=4)
    p.add_argument("--ctx", type=lambda x: int(x, 0), required=True)
    p.add_argument("--alert", type=lambda x: int(x, 0))
    p.add_argument("--alert-offset", type=lambda x: int(x, 0))
    p.add_argument("--map", default="x=r0,y=r1,z=r2,t=r3")
    p.add_argument("--kind", choices=["regs", "imu252bc", "fifo", "impact", "nop"], default="regs")
    p.add_argument("--uptime", type=lambda x: int(x, 0), default=0x21438)
    p.add_argument("--orig-call", type=lambda x: int(x, 0), default=0x3C2CC)
    p.add_argument("--fifo-watermark", type=int)
    p.add_argument("--key")
    p.add_argument("--vendor-stale", action="store_true")
    p.add_argument("--out", required=True)
    a = ap.parse_args()

    im = fw.Image(pathlib.Path(a.image).read_bytes())
    blob = pathlib.Path(a.blob).read_bytes()
    if a.syms is None:
        a.syms = str(pathlib.Path(a.blob).with_suffix(".syms.json"))
    cave_off = a.cave - 0x8000 + im.payload_off
    cave_end = cave_off + HDR_SIZE + len(blob)
    if cave_off < im.payload_off or cave_end > im.tlv_off:
        raise SystemExit("cave does not fit inside the payload")
    if a.replace not in (2, 4):
        raise SystemExit("--replace must be 2 or 4")

    feed = a.cave + HDR_SIZE
    if feed & 1 == 0:
        feed += 1
    mapping = {}
    for part in a.map.split(","):
        k, v = part.split("=")
        reg = int(v[1:])
        slot = {0: 0, 1: 1, 2: 2, 3: 3, 12: 4}.get(reg)
        if slot is None:
            raise SystemExit("registers must be r0..r3 or r12")
        mapping[k] = slot

    syms = json.loads(pathlib.Path(a.syms).read_text())
    init = feed + syms["fall_init"]
    fell = feed + syms["fall_feed"]
    if init & 1 == 0:
        init += 1
    if fell & 1 == 0:
        fell += 1
    if a.alert is None and a.alert_offset is not None:
        a.alert = feed + a.alert_offset
        if a.alert & 1 == 0:
            a.alert += 1

    # Header: ctx, alert, code, init flag; stub sits after the blob's code.
    code_at = a.cave + HDR_SIZE + len(blob)
    if code_at & 1:
        code_at += 1

    if a.fifo_watermark is not None:
        if not 1 <= a.fifo_watermark <= 31:
            raise SystemExit("--fifo-watermark must be 1..31")
        wm_off = 0x4F404 - 0x8000 + im.payload_off
        if bytes(im.raw[wm_off:wm_off + 2]) != b"\xdf\x21":
            raise SystemExit("FIFO watermark site not found")
        im.raw[wm_off:wm_off + 2] = bytes([0xC0 | a.fifo_watermark, 0x21])

    hook_off = a.hook - 0x8000 + im.payload_off
    original = bytes(im.raw[hook_off : hook_off + a.replace])
    if a.kind == "imu252bc":
        stub = build_stub_imu(code_at, a.ctx, fell, init, a.alert, a.uptime,
                              a.orig_call, a.resume)
    elif a.kind == "fifo":
        stub = build_stub_fifo(code_at, a.ctx, fell, init, a.alert, a.uptime,
                               a.resume)
    elif a.kind == "nop":
        stub = movw(6, 0x304E) + movt(6, 0x2001) + bw_bytes(code_at + 8, a.resume)
    elif a.kind == "impact":
        stub = build_stub_impact(code_at, a.ctx, a.alert, a.uptime, a.resume,
                                 0x00900000)
    else:
        stub = build_stub(code_at, a.ctx, fell, init, a.alert, mapping, original, a.resume)
    if len(stub) > 0x100:
        raise SystemExit("stub too large")
    header = struct.pack("<III", a.ctx, a.alert or 0, code_at | 1) + b"\0" * 4
    cave = bytearray(header + blob)
    if code_at - (a.cave + HDR_SIZE) > len(blob):
        cave += b"\0" * (code_at - (a.cave + HDR_SIZE) - len(blob))
    cave += stub
    if len(cave) > 0x1000:
        raise SystemExit("blob + stub exceeds the cave")
    im.raw[cave_off : cave_off + len(cave)] = cave
    # Leave the rest of the cave as 0xFF.

    if a.replace == 4:
        im.raw[hook_off : hook_off + 4] = bl_bytes(a.hook, code_at | 1)
    else:
        im.raw[hook_off : hook_off + 2] = b_bytes(a.hook, code_at | 1)

    if a.vendor_stale:
        kh = im.tlv(fw.TLV_KEYHASH)
        sig = im.tlv(fw.TLV_SIG)
        out = im.rebuild_tlv(kh, sig)
        print("kept the stock (now stale) vendor signature")
    else:
        if not a.key:
            raise SystemExit("--key is required unless --vendor-stale")
        key = fw.load_key(pathlib.Path(a.key))
        kh = __import__("hashlib").sha256(fw.spki_of_private(key)).digest()
        digest = fw.Image(bytes(im.rebuild_tlv(kh, None))).image_digest()
        sig = fw.sign_digest(key, digest)
        out = im.rebuild_tlv(kh, sig)
        fw.verify_digest(key.public_key(), fw.Image(bytes(out)).image_digest(), sig)
    pathlib.Path(a.out).write_bytes(out)
    print(json.dumps({"out": a.out, "cave": hex(a.cave), "hook": hex(a.hook),
                      "ctx": hex(a.ctx), "code": hex(code_at),
                      "stub_bytes": len(stub)}, indent=1))


if __name__ == "__main__":
    main()
