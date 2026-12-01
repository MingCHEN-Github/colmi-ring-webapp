#!/usr/bin/env python3
"""Versioned firmware releases for HOPE Ring B v1 (Colmi Aero, RF20 base).

Layout (fw/releases/):

    V1.0/   Colmi original, RF20 base 2.00.36_260709, never modified
    V1.1/   first HOPE revision
    V1.2/   ...

Each version folder holds exactly one image plus MANIFEST.json (sha256, base
version, container strings, change list, test notes). Images are written
read-only and are never replaced: an edit always becomes the next version.

    tools/fw_release.py init                       # create V1.0 from fw/RF20_V2.0.bin
    tools/fw_release.py add IMAGE -c "what changed" [-c ...]   # next version
    tools/fw_release.py list
    tools/fw_release.py verify                     # re-hash everything
    tools/fw_release.py diff V1.0 V1.1             # changed byte ranges
    tools/fw_release.py note V1.1 "flashed unit A, boots, HR ok"
"""
from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import os
import re
import shutil
import stat
import struct
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
REL = ROOT / "fw" / "releases"
SOURCE_ORIGINAL = ROOT / "fw" / "RF20_V2.0.bin"

# Colmi-supplied RF20 base image, 2.00.36_260709 (fw/RF20_V2.0.bin as received).
ORIGINAL_SHA256 = "08b9e5fe5949bd7cb6630790c690f07400a51badeb4a9835a4bb687c4449e0d2"
ORIGINAL_NAME = "RF20_V2.0_2.00.36_260709.bin"
MODEL = "RF20_V2.0"

VERSION_RE = re.compile(r"^V(\d+)\.(\d+)$")


class ReleaseError(Exception):
    pass


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def cstr(b: bytes) -> str:
    return b.split(b"\0", 1)[0].decode("ascii", "replace").strip()


def check_image(raw: bytes, model: str = MODEL) -> dict:
    """Container checks for an nRF54 (e5c3bd81) image. Raises on failure."""
    if len(raw) < 0x50 + 0x20 or raw[:4] != bytes.fromhex("e5c3bd81"):
        raise ReleaseError("not an nRF54 e5c3bd81 container")
    body = len(raw) - 0x50
    l1, l2, total = struct.unpack_from("<III", raw, 4)
    problems = []
    if l1 != body or l2 != body:
        problems.append("length fields %#x/%#x != body %#x" % (l1, l2, body))
    if total != (sum(raw[0x50:]) & 0xFFFFFFFF):
        problems.append("0x0C additive sum does not match the body")
    if struct.unpack_from("<I", raw, 0x50)[0] != 0x96F3B83D:
        problems.append("no MCUboot image header at 0x50")
    hdr_size = struct.unpack_from("<H", raw, 0x58)[0]
    img_size = struct.unpack_from("<I", raw, 0x5C)[0]
    tlv_off = 0x50 + hdr_size + img_size
    digest_ok = None
    if tlv_off + 4 <= len(raw) and struct.unpack_from("<H", raw, tlv_off)[0] == 0x6907:
        tlv_end = tlv_off + struct.unpack_from("<H", raw, tlv_off + 2)[0]
        p = tlv_off + 4
        while p + 4 <= tlv_end:
            kind, ln = struct.unpack_from("<HH", raw, p)
            if kind == 0x10:  # SHA-256 over MCUboot header + payload
                digest_ok = raw[p + 4:p + 4 + ln] == hashlib.sha256(raw[0x50:tlv_off]).digest()
            p += 4 + ln
    if digest_ok is None:
        problems.append("no SHA-256 TLV")
    elif not digest_ok:
        problems.append("SHA-256 TLV does not match header + payload")
    img_model = cstr(raw[0x30:0x50])
    if img_model != model:
        problems.append("model %r, expected %r" % (img_model, model))
    if problems:
        raise ReleaseError("; ".join(problems))
    return {"version": cstr(raw[0x10:0x30]), "model": img_model,
            "img_size": img_size, "size": len(raw)}


def parse_version(v: str) -> tuple[int, int]:
    m = VERSION_RE.match(v)
    if not m:
        raise ReleaseError("version must look like V1.1, got %r" % v)
    return int(m.group(1)), int(m.group(2))


def versions() -> list[str]:
    if not REL.exists():
        return []
    vs = [p.name for p in REL.iterdir() if p.is_dir() and VERSION_RE.match(p.name)]
    return sorted(vs, key=parse_version)


def manifest(v: str) -> dict:
    path = REL / v / "MANIFEST.json"
    if not path.exists():
        raise ReleaseError("%s has no MANIFEST.json" % v)
    return json.loads(path.read_text())


def write_manifest(v: str, m: dict) -> None:
    (REL / v / "MANIFEST.json").write_text(json.dumps(m, indent=2) + "\n")


def image_path(v: str) -> Path:
    return REL / v / manifest(v)["file"]


def freeze(path: Path) -> None:
    path.chmod(stat.S_IRUSR | stat.S_IRGRP | stat.S_IROTH)


def today() -> str:
    return dt.date.today().isoformat()


def cmd_init(_a) -> None:
    if (REL / "V1.0").exists():
        raise ReleaseError("V1.0 already exists; nothing to do")
    raw = SOURCE_ORIGINAL.read_bytes()
    if sha256(raw) != ORIGINAL_SHA256:
        raise ReleaseError("%s does not match the original sha256; refusing" % SOURCE_ORIGINAL)
    info = check_image(raw)
    d = REL / "V1.0"
    d.mkdir(parents=True)
    out = d / ORIGINAL_NAME
    out.write_bytes(raw)
    freeze(out)
    write_manifest("V1.0", {
        "version": "V1.0",
        "label": "Colmi original, RF20 base",
        "file": ORIGINAL_NAME,
        "sha256": ORIGINAL_SHA256,
        "size": len(raw),
        "base": None,
        "container": {"version": info["version"], "model": info["model"]},
        "created": today(),
        "source": "fw/RF20_V2.0.bin as supplied by Colmi (OEM)",
        "changes": ["Unmodified. Known-good baseline and restore image."],
        "notes": [],
    })
    print("V1.0 created: %s (read-only)" % out.relative_to(ROOT))


def cmd_add(a) -> None:
    vs = versions()
    if not vs:
        raise ReleaseError("run `init` first")
    latest = vs[-1]
    major, minor = parse_version(latest)
    new = a.version or "V%d.%d" % (major, minor + 1)
    if new in vs:
        raise ReleaseError("%s exists; releases are never replaced" % new)
    if parse_version(new) <= parse_version(latest):
        raise ReleaseError("%s is not newer than %s" % (new, latest))
    if not a.change:
        raise ReleaseError("describe the change with -c")
    raw = Path(a.image).read_bytes()
    info = check_image(raw)
    digest = sha256(raw)
    for v in vs:
        if manifest(v)["sha256"] == digest:
            raise ReleaseError("image is identical to %s" % v)
    base = a.base or latest
    if base not in vs:
        raise ReleaseError("unknown base %s" % base)
    d = REL / new
    d.mkdir()
    name = "HOPE_%s.bin" % new
    out = d / name
    out.write_bytes(raw)
    freeze(out)
    write_manifest(new, {
        "version": new,
        "label": a.label or "HOPE revision",
        "file": name,
        "sha256": digest,
        "size": len(raw),
        "base": base,
        "container": {"version": info["version"], "model": info["model"]},
        "created": today(),
        "source": os.path.relpath(Path(a.image).resolve(), ROOT),
        "changes": a.change,
        "notes": [],
    })
    print("%s created from %s: %s (read-only)" % (new, base, out.relative_to(ROOT)))
    for r in ranges(image_path(base).read_bytes(), raw):
        print("  changed 0x%06x..0x%06x (%d bytes)" % (r[0], r[1] - 1, r[1] - r[0]))


def cmd_list(_a) -> None:
    for v in versions():
        m = manifest(v)
        print("%-6s %-10s %s  %s  base=%s" % (
            v, m["created"], m["sha256"][:12], m["label"], m["base"] or "-"))
        for c in m["changes"]:
            print("         - %s" % c)
        for n in m["notes"]:
            print("         * %s" % n)


def cmd_verify(_a) -> None:
    bad = 0
    vs = versions()
    if not vs or vs[0] != "V1.0":
        print("FAIL no V1.0 original")
        sys.exit(1)
    for v in vs:
        m = manifest(v)
        p = REL / v / m["file"]
        raw = p.read_bytes()
        issues = []
        if sha256(raw) != m["sha256"]:
            issues.append("sha256 changed")
        if v == "V1.0" and m["sha256"] != ORIGINAL_SHA256:
            issues.append("original manifest altered")
        if p.stat().st_mode & (stat.S_IWUSR | stat.S_IWGRP | stat.S_IWOTH):
            issues.append("image is writable")
        try:
            check_image(raw)
        except ReleaseError as e:
            issues.append(str(e))
        extra = [x.name for x in (REL / v).iterdir() if x.name not in (m["file"], "MANIFEST.json")]
        if extra:
            issues.append("extra files: %s" % ", ".join(extra))
        bad += bool(issues)
        print("%-6s %s" % (v, "ok" if not issues else "FAIL " + "; ".join(issues)))
    sys.exit(1 if bad else 0)


def ranges(a: bytes, b: bytes) -> list[tuple[int, int]]:
    out, start = [], None
    n = max(len(a), len(b))
    for i in range(n):
        diff = i >= len(a) or i >= len(b) or a[i] != b[i]
        if diff and start is None:
            start = i
        elif not diff and start is not None:
            out.append((start, i))
            start = None
    if start is not None:
        out.append((start, n))
    # merge ranges closer than 16 bytes
    merged: list[tuple[int, int]] = []
    for r in out:
        if merged and r[0] - merged[-1][1] < 16:
            merged[-1] = (merged[-1][0], r[1])
        else:
            merged.append(r)
    return merged


def cmd_diff(a) -> None:
    x, y = image_path(a.a).read_bytes(), image_path(a.b).read_bytes()
    for s, e in ranges(x, y):
        region = ("Colmi header" if e <= 0x50 else
                  "MCUboot header" if e <= 0x850 else "payload/TLV")
        print("0x%06x..0x%06x %5d bytes  %s" % (s, e - 1, e - s, region))


def cmd_note(a) -> None:
    m = manifest(a.version)
    m["notes"].append("%s %s" % (today(), a.text))
    write_manifest(a.version, m)
    print("noted on %s" % a.version)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("init").set_defaults(fn=cmd_init)
    p = sub.add_parser("add")
    p.add_argument("image")
    p.add_argument("-c", "--change", action="append", default=[])
    p.add_argument("--version", help="default: next minor (V1.1, V1.2, ...)")
    p.add_argument("--base", help="default: latest version")
    p.add_argument("--label")
    p.set_defaults(fn=cmd_add)
    sub.add_parser("list").set_defaults(fn=cmd_list)
    sub.add_parser("verify").set_defaults(fn=cmd_verify)
    p = sub.add_parser("diff")
    p.add_argument("a")
    p.add_argument("b")
    p.set_defaults(fn=cmd_diff)
    p = sub.add_parser("note")
    p.add_argument("version")
    p.add_argument("text")
    p.set_defaults(fn=cmd_note)
    a = ap.parse_args()
    try:
        a.fn(a)
    except ReleaseError as e:
        print("error: %s" % e, file=sys.stderr)
        sys.exit(2)


if __name__ == "__main__":
    main()
