# On-ring fall detection (firmware, no phone dependency)

> **Correction (2026-11-26):** the application runs at `0x10800`, not
> `0x8000`. Every absolute address below is `0x8800` low (file offsets were
> right). The IMU is an **LSM6DSO** at 26 Hz, ±4 g, 0.122 mg/LSB on I²C, not a
> LIS3DH/LIS2DW12 at 200 Hz; the `--fifo-watermark` site is on the LIS2DW12
> fallback path. Current facts: `docs/HARDWARE_MAP.md`.

Requirement: detection runs on the ring, alerts in well under a second, vibrates
immediately, and only then notifies the phone. The phone shows the alert and a
cancel action; it is not in the detection path.

Fall detection is the **best possible first on-ring feature** here: it needs
only the LSM6DSO accelerometer and the motor. The GH3026 PPG difficulty does
not block it.

## Behaviour

1. LSM6DSO runs at 25 Hz idle, 50–100 Hz when motion is present, FIFO + wake
   interrupt.
2. On-ring state machine: free fall → impact → 1.5–2 s stillness/orientation
   check → debounce.
3. On detection: motor pattern immediately, BLE alert to the phone in the same
   tick.
4. Phone app: full-screen alert, caregiver notification, cancel button.
5. Tap/gesture on the ring cancels and sends a cancel event.
6. If the phone is absent, the ring still vibrates and retries the alert when a
   link returns.

Timing budget: detect ≤ 300 ms after impact, motor ≤ 100 ms later, BLE alert
≤ 200 ms. No cloud in the path.

## Firmware strategies

### A. Patch the stock RF20 application (preferred)

Keeps the BLE stack, drivers, power management, touch and motor paths. We only
add one task and one hook.

1. Dump the decrypted running app over SWD.
2. Diff it against the encrypted RF20 file to derive the cipher keystream (or
   extract the key/mode from the bootloader).
3. Find the IMU task / step input function and a code cave.
4. Inject a small detector blob; patch one call and the motor/notify calls.
5. Recompute the plaintext CRC32/header, re-encrypt with the derived keystream
   (stream cipher) or the extracted key (block cipher), and flash.
6. Test on A; keep B stock.

If the payload is signed, the same dump reveals the verification routine; if it
is not, a one-byte padding patch with a valid CRC proves patchability before we
invest in the detector.

### B. Own application (fallback and long-term)

NCS/Zephyr app replacing the vendor firmware. Only IMU, motor, BLE, power and
touch are needed. GH3026 can wait. This is more work but removes the vendor key
dependency and gives us our own OTA.

Use B only if the bootloader is unrecoverable or patching is blocked.

## Security gates

| State | Action |
| --- | --- |
| APPROTECT open | dump immediately, patch strategy A |
| APPROTECT locked, ERASEPROTECT clear | mass-erase A, build B; test B read-only first |
| ERASEPROTECT set on both | build B on the erased unit; map IMU/motor by PCB continuity |
| Payload signed | bootloader does not enforce it; re-sign with our key and re-key the bootloader for enforcement (`SIGNING.md`) |

## Before the DK arrives

* Write the detector as portable C with a fixed input struct (`ax, ay, az, dt`)
  and unit tests using recorded vectors.
* Add a phone-side alert/cancel UI and BLE event handler; the ring event can be
  simulated.
* Log real accel from the stock ring (test mode `0xC9` if it works) to tune
  thresholds.
* Prepare the NCS build for a Cortex-M33 blob and the hook ABI.

## Test matrix

* 20 cushion drops from waist height, 10 hand drops, crouch, sit, walk.
* False-positive runs: hand clap, door slam, running, stair descent.
* Motor pattern + BLE alert latency measured from impact.
* Cancel by tap; cancel by phone; no phone present.
* Battery drain over 24 h at idle ODR.

## Concrete hook points (found 2026-11-24)

The g-sensor driver is `qc_code/gsensor/lis3dh_spi.c` (LIS3DH-compatible over
SPI, device id `0x19`):

| item | address |
| --- | --- |
| register write helper `(reg, value)` | `0x47c02` |
| register read helper `(reg, buf, len)` | `0x47bf6` |
| FIFO count read (`0x2F & 0x3F`) | `0x47ce8` |
| FIFO drain (command `0x44` path) | `0x1d87c` |

The drain reads up to 32 samples of 6 bytes (`OUT_X_L..OUT_Z_H`, little-endian
int16) into `sp+0x19`, with `r4` = sample count. ODR is 200 Hz and the range is
`±8 g` (4 mg/LSB). Magnitude is orientation-free, so no mounting knowledge is
needed for detection.

Hook the single 4-byte instruction at `0x1d80e` (`ldr r6,[pc,#0xcc]`,
literal `0x2001304E`) with `bl <cave>`. The cave gets `r0` = sample count and
`r1` = sample buffer, may clobber `r0-r3`, must preserve `r4-r11`, and must
finish with:

```
movw r6, #0x304e
movt r6, #0x2001
b 0x1d812
```

A 4096-byte run of `0xFF` exists at `0x6d85c..0x6e85c` and is the code cave.
Build with keystone (Thumb, `CS_MODE_MCLASS`), keep the detector under ~3.5 KiB,
recompute the `0x0C` sum, and keep the `RF20_V2.0` model string on unit A.
