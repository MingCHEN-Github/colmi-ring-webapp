#!/usr/bin/env python3
"""Dev server for the Aero Lab web app (app/).

Serves app/ at /, firmware images from fw/ at /fw/<name>.bin, versioned
releases at /fw/releases/Vx.y/<file>.bin (see tools/fw_release.py) and a
listing of both at /fw/index.json. POST /log saves an uploaded session log
to work/logs/ ("Send log to Mac" in the app). Every response is `Cache-Control: no-store`, so Chrome on the
phone always runs the current code (no more `?v=` bumps).

Binds 127.0.0.1 only. The Android phone reaches it through
`adb reverse tcp:PORT tcp:PORT`, which this script sets up when adb is found
(tools/platform-tools/adb or PATH).

    python3 tools/serve_app.py            # http://localhost:8080 on the phone
    python3 tools/serve_app.py --no-adb --port 8090
"""
from __future__ import annotations

import argparse
import functools
import json
import re
import shutil
import subprocess
import sys
import time
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parent.parent
APP = ROOT / "app"
FW = ROOT / "fw"
RELEASES = FW / "releases"
RELEASE_PATH = re.compile(r"^releases/(V\d+\.\d+)/([A-Za-z0-9_.-]+\.bin)$")
VERSION = re.compile(r"^V(\d+)\.(\d+)$")
LOGS = ROOT / "work" / "logs"
MAX_LOG = 16 * 1024 * 1024
CAPTURES = ROOT / "work" / "captures"
MAX_CAP = 64 * 1024 * 1024


class Handler(SimpleHTTPRequestHandler):
    def end_headers(self) -> None:
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def do_GET(self) -> None:  # noqa: N802 (http.server API)
        path = unquote(urlsplit(self.path).path)
        if path == "/fw/index.json":
            return self._fw_index()
        if path.startswith("/fw/"):
            return self._fw_file(path[len("/fw/"):])
        return super().do_GET()

    def do_POST(self) -> None:  # noqa: N802
        path = unquote(urlsplit(self.path).path)
        if path == "/log":
            return self._save_upload(LOGS, "aero-%s.log", MAX_LOG, None)
        if path == "/capture":  # developer raw-sensor CSV (app Developer card)
            return self._save_upload(CAPTURES, "aero-capture-%s.csv", MAX_CAP,
                                     self.headers.get("X-Capture-Name"))
        return self.send_error(404)

    def _save_upload(self, folder: Path, pattern: str, maxn: int, name_hint) -> None:
        try:
            n = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            n = -1
        if not 0 < n <= maxn:
            return self.send_error(413 if n > maxn else 411)
        text = self.rfile.read(n).decode("utf-8", "replace")
        folder.mkdir(parents=True, exist_ok=True)
        stamp = time.strftime("%Y%m%d-%H%M%S")
        safe = None
        if name_hint:  # trust only a basename of [A-Za-z0-9._-], ending .csv
            base = re.sub(r"[^A-Za-z0-9._-]", "_", name_hint.strip())
            if base.endswith(".csv") and base not in ("", ".", ".."):
                safe = base
        target = folder / (safe or (pattern % stamp))
        i = 1
        while target.exists():
            i += 1
            target = folder / ("%s-%d%s" % (target.stem, i, target.suffix))
        target.write_text(text)
        print("saved: %s (%d bytes)" % (target.relative_to(ROOT), n), flush=True)
        self._json({"saved": str(target.relative_to(ROOT))})

    def _fw_index(self) -> None:
        self._json(release_items() + experiment_items())

    def _json(self, obj) -> None:
        body = json.dumps(obj).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _fw_file(self, name: str) -> None:
        # Flat fw/*.bin, or exactly releases/Vx.y/<file>.bin. Nothing else.
        m = RELEASE_PATH.match(name)
        if m:
            target = RELEASES / m.group(1) / m.group(2)
        elif "/" in name or "\\" in name or not name.endswith(".bin"):
            return self.send_error(404)
        else:
            target = FW / name
        if not target.is_file():
            return self.send_error(404)
        data = target.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", "application/octet-stream")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, fmt: str, *args) -> None:
        sys.stderr.write("%s %s\n" % (self.log_date_time_string(), fmt % args))


def release_items() -> list[dict]:
    """fw/releases/Vx.y/MANIFEST.json, newest version first."""
    out = []
    for d in RELEASES.glob("V*") if RELEASES.exists() else []:
        m = VERSION.match(d.name)
        mf = d / "MANIFEST.json"
        if not (m and mf.is_file()):
            continue
        try:
            man = json.loads(mf.read_text())
        except ValueError:
            continue
        out.append(((int(m.group(1)), int(m.group(2))), {
            "group": "release",
            "path": "releases/%s/%s" % (d.name, man["file"]),
            "name": man["file"],
            "version": d.name,
            "label": man.get("label", ""),
            "base": man.get("base"),
            "sha256": man.get("sha256", ""),
            "size": man.get("size", 0),
        }))
    return [item for _, item in sorted(out, key=lambda x: x[0], reverse=True)]


def experiment_items() -> list[dict]:
    """Loose fw/*.bin (vendor downloads and old experiments), newest first."""
    items = [
        {"group": "experiment", "path": p.name, "name": p.name,
         "size": p.stat().st_size, "mtime": int(p.stat().st_mtime)}
        for p in FW.glob("*.bin")
        if p.is_file()
    ]
    items.sort(key=lambda x: x["mtime"], reverse=True)
    return items


def adb_reverse(port: int) -> None:
    adb = ROOT / "tools" / "platform-tools" / "adb"
    exe = str(adb) if adb.exists() else shutil.which("adb")
    if not exe:
        print("adb not found; set up the phone with: adb reverse tcp:%d tcp:%d" % (port, port), flush=True)
        return
    res = subprocess.run([exe, "reverse", "tcp:%d" % port, "tcp:%d" % port],
                         capture_output=True, text=True)
    if res.returncode == 0:
        print("adb reverse tcp:%d -> phone http://localhost:%d" % (port, port), flush=True)
    else:
        print("adb reverse failed (phone attached? USB debugging on?): %s"
              % (res.stderr.strip() or res.stdout.strip()), flush=True)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--port", type=int, default=8080)
    ap.add_argument("--no-adb", action="store_true", help="do not run adb reverse")
    args = ap.parse_args()

    handler = functools.partial(Handler, directory=str(APP))
    server = ThreadingHTTPServer(("127.0.0.1", args.port), handler)
    print("serving %s (+ fw/) on http://127.0.0.1:%d" % (APP, args.port), flush=True)
    if not args.no_adb:
        adb_reverse(args.port)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
