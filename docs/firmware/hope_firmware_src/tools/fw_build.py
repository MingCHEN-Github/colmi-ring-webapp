#!/usr/bin/env python3
"""Build a HOPE firmware revision from a released base and a patch spec.

    ./venv/bin/python tools/fw_build.py firmware/hope/V1.1.json            # build + check
    ./venv/bin/python tools/fw_build.py firmware/hope/V1.1.json --release  # ... and register

The spec (JSON) names the base release and lists every change:

    {"version": "V1.1", "base": "V1.0", "label": "...",
     "patches": [{"id": "...", "va": "0x7d580", "why": "...",
                  "expect": "hex" | "expect_ascii": "text",
                  "new": "hex"    | "new_ascii": "text",
                  "asm_before": ["bls #0x28466"], "asm_after": ["nop"]}]}

Rules enforced:
  * the base image must match its release SHA-256;
  * every patch lies inside the application payload, keeps its length, does
    not overlap another patch, and the base bytes must equal `expect`;
  * `asm_before` / `asm_after` (optional) must match the Thumb disassembly;
  * afterwards only the patched bytes, the image SHA-256 TLV and the Colmi
    0x0C sum may differ from the base. The vendor key hash and signature TLVs
    are kept as they are (the stock bootloader does not check the signature;
    docs/SIGNING.md mode 1), and the result must pass fw_release.check_image.

Output: work/build/HOPE_<version>.bin and HOPE_<version>.report.json.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from pathlib import Path

TOOLS = Path(__file__).resolve().parent
sys.path.insert(0, str(TOOLS))  # sibling modules (also under python -I)
import fw_container  # noqa: E402
import fw_release  # noqa: E402

ROOT = TOOLS.parent
BUILD = ROOT / "work" / "build"
VA_OFFSET = 0xFFB0  # running address = file offset + 0xFFB0 (app at 0x10800)


class BuildError(Exception):
    pass


def disasm(code: bytes, va: int) -> list[str]:
    from capstone import CS_ARCH_ARM, CS_MODE_MCLASS, CS_MODE_THUMB, Cs

    md = Cs(CS_ARCH_ARM, CS_MODE_THUMB | CS_MODE_MCLASS)
    out, used = [], 0
    for i in md.disasm(code, va):
        out.append(("%s %s" % (i.mnemonic, i.op_str)).strip())
        used += i.size
    if used != len(code):
        out.append("<%d undecoded bytes>" % (len(code) - used))
    return out


def field_bytes(p: dict, name: str) -> bytes:
    if name in p:
        return bytes.fromhex(p[name].replace(" ", ""))
    if name + "_ascii" in p:
        return p[name + "_ascii"].encode("ascii")
    raise BuildError("%s: needs %s or %s_ascii" % (p.get("id", "?"), name, name))


def build(spec_path: Path) -> tuple[Path, dict]:
    spec = json.loads(spec_path.read_text())
    version, base = spec["version"], spec["base"]
    track = spec.get("track", "release")
    if track == "dev":
        # Dev-track builds are never registered as numbered releases; they only
        # need a filename-safe version token (e.g. "DEV1"). See docs/DEV_FIRMWARE.md.
        if not re.fullmatch(r"[A-Za-z0-9._-]+", version):
            raise BuildError("dev version must be a filename-safe token, got %r" % version)
    else:
        fw_release.parse_version(version)
    man = fw_release.manifest(base)
    raw0 = fw_release.image_path(base).read_bytes()
    if hashlib.sha256(raw0).hexdigest() != man["sha256"]:
        raise BuildError("base %s does not match its manifest hash" % base)
    im0 = fw_container.Image(raw0)
    lo, hi = im0.payload_off, im0.tlv_off

    raw = bytearray(raw0)
    taken: list[tuple[int, int, str]] = []
    report = []
    for p in spec["patches"]:
        pid = p["id"]
        va = int(p["va"], 16)
        off = va - VA_OFFSET
        old, new = field_bytes(p, "expect"), field_bytes(p, "new")
        if len(old) != len(new) or not new:
            raise BuildError("%s: expect and new must have the same, non-zero length" % pid)
        if not (lo <= off and off + len(new) <= hi):
            raise BuildError("%s: %#x is outside the application payload" % (pid, va))
        for a, b, other in taken:
            if off < b and a < off + len(new):
                raise BuildError("%s overlaps %s" % (pid, other))
        if bytes(raw0[off:off + len(old)]) != old:
            raise BuildError("%s: base bytes at %#x are %s, spec expects %s"
                             % (pid, va, raw0[off:off + len(old)].hex(), old.hex()))
        entry = {"id": pid, "va": "%#x" % va, "file_offset": "%#x" % off,
                 "before": old.hex(), "after": new.hex(), "why": p["why"]}
        for key, code in (("asm_before", old), ("asm_after", new)):
            if key in p:
                got = disasm(code, va)
                if got != p[key]:
                    raise BuildError("%s: %s is %s, spec says %s" % (pid, key, got, p[key]))
                entry[key] = got
        raw[off:off + len(new)] = new
        taken.append((off, off + len(new), pid))
        report.append(entry)

    im = fw_container.Image(bytes(raw))
    out = im.rebuild_tlv(im.tlv(fw_container.TLV_KEYHASH), im.tlv(fw_container.TLV_SIG))
    base_model = man.get("container", {}).get("model", fw_release.MODEL)
    info = fw_release.check_image(bytes(out), model=base_model)
    if len(out) != len(raw0):
        raise BuildError("size changed")

    # Nothing but the patches, the digest TLV and the 0x0C sum may differ.
    digest_off = im.tlv_off + 8  # TLV area header (4) + SHA-256 TLV header (4)
    allowed = [(a, b) for a, b, _ in taken] + [(0x0C, 0x10), (digest_off, digest_off + 32)]
    for i in (i for i in range(len(out)) if out[i] != raw0[i]):
        if not any(x <= i < y for x, y in allowed):
            raise BuildError("unexpected change at file offset 0x%x" % i)
    if out[digest_off - 4:digest_off] != bytes.fromhex("10002000"):
        raise BuildError("SHA-256 TLV is not where expected")

    BUILD.mkdir(parents=True, exist_ok=True)
    img = BUILD / ("HOPE_%s.bin" % version)
    img.write_bytes(out)
    rep = {
        "version": version, "base": base, "base_sha256": man["sha256"], "track": track,
        "label": spec.get("label", ""), "spec": str(spec_path.relative_to(ROOT)),
        "sha256": hashlib.sha256(out).hexdigest(), "size": len(out),
        "container": info, "patches": report,
    }
    (BUILD / ("HOPE_%s.report.json" % version)).write_text(json.dumps(rep, indent=2) + "\n")
    return img, rep


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("spec", type=Path)
    ap.add_argument("--release", action="store_true", help="register the build with fw_release.py add")
    a = ap.parse_args()
    try:
        img, rep = build(a.spec.resolve())
    except (BuildError, fw_release.ReleaseError, fw_container.ContainerError) as e:
        sys.exit("build failed: %s" % e)
    print("built %s (%d bytes, sha256 %s)" % (img.relative_to(ROOT), rep["size"], rep["sha256"][:16]))
    for p in rep["patches"]:
        print("  %-24s %s  %s -> %s" % (p["id"], p["va"], p["before"][:24], p["after"][:24]))
        for k in ("asm_before", "asm_after"):
            if k in p:
                print("  %24s %s: %s" % ("", k, "; ".join(p[k])))
    print("checks: base hash, expected bytes, payload bounds, no overlap, only patched bytes + digest + sum changed, container OK")
    if a.release:
        if rep.get("track") == "dev":
            sys.exit("dev-track builds are never registered as releases; drop --release")
        changes = ["%s @%s: %s" % (p["id"], p["va"], p["why"]) for p in rep["patches"]]
        fw_release.cmd_add(argparse.Namespace(
            image=str(img), change=changes, version=rep["version"], base=rep["base"],
            label=rep["label"]))


if __name__ == "__main__":
    main()
