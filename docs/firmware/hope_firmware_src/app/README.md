# Aero Lab (own app)

A single-page Web Bluetooth client for the Aero/R02 protocol. No vendor SDK.
It runs in Chrome on the Android phone; the Mac only serves the files.

```
python3 tools/serve_app.py        # from the repo root
# phone (USB debugging on): Chrome -> http://localhost:8080
```

`serve_app.py` serves `app/` plus every image in `fw/` (picker in the
Firmware card), sends `Cache-Control: no-store` so the phone always runs the
current code, binds `127.0.0.1` only, and runs `adb reverse tcp:8080 tcp:8080`.
Nothing outside `app/` and `fw/*.bin` is reachable (the signing key in `keys/`
is not).

## What it does

* **Device**: connect (filtered, or any name), reconnect without the chooser
  (after a flash the ring reboots; tap Reconnect after ~20 s), disconnect.
  Reads hardware/firmware (DIS), battery with charging flag (polled every
  60 s, tap the number to refresh), and the full feature bitmap. Bits the
  firmware sets that the SDK does not name are shown in amber as `bit B.b`.
* **Heart rate**: `0x69 [01 00 00]` start, `0x6A [01 bpm 00]` stop. Shows
  "not worn" when the ring reports error 1. (QRing also sends a `0x1E [03]`
  keepalive; this firmware does not implement it, so we do not send it.)
* **Motion sensor**: test mode `0xC9` (`C9 63` on, `C9 00` off). Shows raw
  X/Y/Z, the magnitude in g (±4 g, 8197 counts/g; the dev build reports ±8 g,
  4098 counts/g, and the app rescales automatically), the rate, and which chip
  produced the data (LSM6DSO 16-bit vs the driver's LIS2DW12 fallback, whose
  low 2 bits are always 0). Lay the ring still: expect ~1.00 g.
* **Developer (raw capture)**: on the dev build (`HOPE_Vdev`, advertises
  `DEV_`), records raw accelerometer (`0xC9`, 104 Hz), raw PPG/SpO2 (`0x69`
  type 13/14: green/red/IR + accel), and an experimental temperature self-test
  (`0xA1`). Each stream is logged to CSV, downloaded, and uploaded to the Mac
  (`work/captures/`). Also a one-tap rename to "Dev Ring". See
  `docs/DEV_FIRMWARE.md`.
* **Firmware**: pick a release (`fw/releases/`, newest first), an old file
  from `fw/`, a file, or a URL. Each image is inspected
  before it can be flashed: container format, version, model, length fields,
  the `0x0C` additive sum (or CRC32 for R02), the MCUboot header, and the
  image model against the ring's hardware string (the ring rejects a model
  mismatch). Failing checks block Flash unless "flash anyway" is ticked; the
  override resets with every new image. Flash always asks for confirmation.
  The DFU transfer itself is unchanged from the proven flasher.
* **Hardware check**: `0xA0` (which chips answered at boot, battery mV,
  interrupt lines fired). Results clear on connect and disconnect, and the
  result line says when the check ran, on which firmware, and whether it
  matches the previous check.
* **Quick tests**: one tap each: Vibrate (`50 55 AA`, no reply), Short buzz
  (`0x10`), Battery (`0x03`), Steps today (`0x48`: 24-bit big-endian steps,
  plus two counters the SDK calls calories and distance, units unconfirmed),
  Version (`0x93`, two frames), Features (`0x3C`), Sync clock (`0x01`, BCD
  date and time from the phone).
* **Ring name**: Colmi's naming command `0x18` with sub `0x32` and up to 12
  bytes advertises the name exactly ("HOPE Ring"); it is stored in the device
  config (flash `0x115000`, kept by the history wipe). Restore sends an empty
  name, which brings back `R20_` + 4 MAC digits. Connect also finds names
  starting with "HOPE". Not yet tried on the ring.
* **Flash result**: the Firmware card shows the DIS string an image will
  report once it runs and which key signed it (Colmi's RF20 key, HOPE's key, or
  neither; a ring installs only images signed with the key in its bootloader).
  After a flash, the next connect compares the ring's DIS string with it and
  reports "installed" or "NOT installed".
* **Command**: raw key + hex payload console. Every tx/rx frame is kept in the
  session log (shown when "show raw frames" is on); **Download log** saves all
  of it with millisecond timestamps for trial-and-error runs.

All GATT writes go through one queue, so parallel actions cannot collide with
"GATT operation already in progress".

## Decoders

`protocol.js` decodes each response the way the vendor SDK does
(`decomp/aar/.../communication/rsp/`). The SDK hands every parser
`frame[1..14]`; `parse().data` is the same slice, so SDK `data[i]` is our
`data[i]`:

| Key | SDK class | Fields |
| --- | --- | --- |
| `0x03` | `BatteryRsp` | `data[0]` percent, `data[1] == 1` charging |
| `0x3C` | `DeviceSupportFunctionRsp` | bitmap bytes `data[1..10]` |
| `0x69` | `StartHeartRateRsp` | `data[0]` type, `data[1]` err (1 = not worn, 2 = measuring), `data[2]` bpm |
| `0xC9` | `TestResp` | X1 Y1 Z1 X2 Y2 Z2, int16 little-endian |

Bit 7 of the key is an error flag only when the frame answers a pending
request for the lower key; the firmware also has native keys at `0x80+`
(`0xC9`, `0xCB`, `0xA0`, …), which are routed by the full byte.

The old app read battery from `data[1]`, which is the charging flag, so a full
ring on the charger showed **1 %**.

## Tests

```
node app/protocol.test.mjs                  # decoders, real captured frames, images in fw/
python3 tools/serve_app.py --no-adb --port 8091 &
node tools/app_smoke.mjs http://127.0.0.1:8091/ [shot.png]   # headless Chrome, mocked ring
```

The smoke test drives the real page against a mock ring that replays the
captured Aero frames, streams a heart-rate session, acks a full DFU transfer
and reboots, and fails if two GATT operations overlap.

The `.bin` copies in `app/` predate the `fw/` picker and are no longer used
(except `HOPE_V1.1_oursigned.bin`, added by the re-key session; the same file
is in `fw/`).

`app.js` also exposes `memRead` / `memWriteBlock` on `window` (raw memory and
RRAM writes over `0xCD`, added for the bootloader re-key, `docs/FLEET_REKEY.md`).
There is no button for them; they only work on stock firmware.

## Ring history wipe

"Wipe history" sends `FF 66 66` (Colmi firmware only; disabled on HOPE builds,
which block `0xFF`). The ring erases every history store, keeps settings and
pairing, and reboots ~2 s later; the app reports the reboot as success and
says so if no reboot follows within 15 s.
