# HOPE V1.1: first HOPE firmware revision

Base: V1.0 (Colmi RF20 2.00.36_260709, unmodified). Spec:
`firmware/hope/V1.1.json` (27 byte-level changes, each with its original bytes,
the new instruction, and the reason). Build: `tools/fw_build.py`. Evidence:
`work/analysis/notes_fabrication.md` (audit), `work/analysis/emu_v11.py`
(emulation, 55/55 checks), `work/analysis/review_v1.1.md` (independent review).

## Status (2026-11-27)

* **Release V1.1 as built here does not install on a stock ring.** It carries
  Colmi's V1.0 signature, which no longer matches the changed code. Flashed
  twice on unit A (2026-11-26 16:45 and 17:01): "DFU verify accepted", the ring
  rebooted and came back reporting `RF20_2.00.36_260709`, so it kept V1.0. The
  stock bootloader checks Colmi's RF20 signature; the earlier belief that it
  does not (`CONTAINER.md`, `SIGNING.md`) came from a test image that only made
  the ring go silent.
* Later that day unit A's bootloader was re-keyed to HOPE's key
  (confidential, `docs/FLEET_REKEY.md`) and `fw/HOPE_V1.1_oursigned.bin` (the
  same V1.1 payload, signed with `keys/our_signing_key.pem`) installed: the
  app reported "HOPE V1.1 is running". The files check out (the re-keyed
  bootloader differs from the stock dump only in the 64 key bytes, and they are
  the key that signed that image). Next steps: `docs/PLAN.md`.
* On a re-keyed ring only HOPE-signed images install. Step 8 of the test plan
  (flash V1.0 back) needs V1.0 re-signed with HOPE's key; Colmi's V1.0 is now
  turned away. The app's Firmware card shows which key signed an image.

## Rule

**The ring never reports or stores a health value it did not measure.** Where
V1.0 made a number up, V1.1 sends "no reading" (value 0, no frame, or no
stored record). Real measurements are reported exactly as before.

## What V1.0 invented and what V1.1 does instead

| # | V1.0 (Colmi base) | V1.1 |
| --- | --- | --- |
| F1 | Blood pressure (0x69 types 2/5) computed from heart rate + `rand()`, clamped to 90–140 / 60–90. There is no BP sensor. | SBP/DBP 0; heart rate in the same frame is real |
| F2 | Missing SpO2, blood sugar (type 9, no sensor: always) and HR > 220 replaced by 95–98 | 0 |
| F3 | Missing or out-of-range stress/HRV replaced by 30–39 | 0 in the live window; HRV measurement ends with no value after 120 s, or when out of range |
| F4 | Live temperature: everything up to 34.9 °C (incl. sensor absent) replaced by a random 36.0–36.9 °C | measured value; 0 when there is none |
| F5–F8 | Scheduled temperature, SpO2, HRV, stress: a random value stored in history when the measurement produced none | measurement ends with no record |
| F9 | Scheduled HR with no result stored as last HR + `rand()%10` (drifts upward) | no record, no HR-alarm count |
| F10 | HR getter returned the last-ever HR when the ring was off or still measuring; scheduled HR stored it with a new time | 0 unless the current result is valid |
| F11 | Realtime HR (type 6) ±1 bpm random jitter | the algorithm's HR, unchanged |
| F13 | Sleep stages (light/deep/REM/awake) drawn by `rand()`; no sensor input | no sleep data (all-zero block) until HOPE has a real sleep algorithm |
| F14 | Temperature "calibration" squeezed any 28–36 °C surface reading into 36.0–37.0 °C (ring on a table read 36 °C), +1.0 °C above 36 | the measured CT7117 temperature (plus the stored calibration offset, 0 by default). This is ring/skin temperature, not core body temperature |
| F15 | SpO2 stop reply (0x6A) could repeat an old session's value | 0; live frames carry the real SpO2 |
| F12 | `0xFE` wrote up to 900 minutes of fake sleep records | command disabled (below) |

## Factory commands disabled

Any connected phone could use these without authentication. They now get the
standard "not supported" reply (`key|0x80, EE`):

* `0xC4` storage/settings erase and reset, bond clear
* `0xFF` factory wipe
* `0xFE` synthetic sleep generator
* `0xC6` (`C6 6C` runs the same data wipe as `0xFF`, then reboots)

Still available: `0xA0` hardware status (used by the app's Hardware check),
`0xA1` factory self-test (reads real sensors), `0x08` power off.
If HOPE needs factory reset later, it comes back authenticated.

## Identity

DIS firmware revision `HOPE_V1.1____260709` (the app shows "HOPE V1.1 (Colmi
base 260709)"). Hardware revision `RF20_V2.0`, the container header, the
`0x93` version reply (`2.00.36_260709`) and the BLE name `R20_xxxx` are
unchanged, so the update path and the model check behave as before.

## What you will notice

* Sleep shows nothing.
* Body temperature shows the ring temperature (often 28–34 °C), or nothing.
* Blood pressure and blood sugar show nothing (0).
* HRV/stress sometimes show nothing where V1.0 always showed 30–39.
* Heart rate below ~51 bpm and SpO2 at or below 60 % are still never reported
  (the GH3026 result filter). That is under-reporting, not invention; it is on
  the list for a later revision.
* HRV with no valid value now ends without a final `0x69` frame (V1.0 sent an
  invented one); the SpO2 `0x6A` stop reply carries 0 (the live frames carry
  the value).
* An OTA does not touch the data partition: history stored while V1.0 ran
  (HR, temperature, SpO2, HRV, stress, sleep) may contain invented values and
  V1.1 still serves it. Wipe it once on V1.0 before flashing: app → Ring
  history → **Wipe history** (`FF 66 66`: erases the HR, temperature, SpO2,
  HRV, stress, sleep and step stores, writes the current settings back, keeps
  BLE pairing, reboots after ~2 s). V1.1 blocks the command.

## Not changed

Bluetooth, the update service (`de5bf728…`, key `0x0F`), MCUboot header and
trailer, partitions, the sensor drivers, step counting, the IMU path.

## Update path and recovery

On this firmware a completed OTA requests a **permanent** MCUboot upgrade
(`boot_request_upgrade(1)` at `0x2b320`), so there is no automatic test-boot
rollback. Earlier experiments saw a broken image revert only after a long
power-off. V1.1 changes nothing that runs at boot or in Bluetooth/OTA, so even
a fault in a measurement path would leave the ring connectable for a re-flash.

## Flash and test plan

1. On V1.0: Hardware check, IMU six-position check, Send log to Mac (baseline),
   then **Wipe history** (the ring reboots; reconnect).
2. Flash V1.1 from the app (Firmware → V1.1). Reconnect.
3. Device card shows "HOPE V1.1 (Colmi base 260709)".
4. Hardware check: same chip results as on V1.0.
5. Heart rate on the finger: shows bpm as before. Off the finger: "not worn",
   no number.
6. Command `0xCD` / `0xFF` / `0xC6`: reply `CD EE` / `FF EE` / `C6 EE` (the app asks before sending
   0xFF; it is safe now).
7. Command `0x50` `55 AA`: vibrates.
8. **Update path proof:** flash V1.0 from V1.1, confirm it reports
   `RF20_2.00.36_260709`, then flash V1.1 again. Only then use V1.1 day to day.
   On a re-keyed ring both images must be signed with HOPE's key (see Status).
   The app reports "installed" or "NOT installed" after each reconnect.
9. `python3 tools/fw_release.py note V1.1 "..."` with the results; Send log to Mac.
