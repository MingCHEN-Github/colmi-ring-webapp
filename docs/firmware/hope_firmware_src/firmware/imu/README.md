# HOPE IMU1 candidate

This directory adds a dedicated, timestamped six-axis research mode to the
inspected RF20 DEV1 binary. It contains the acquisition engine, UART codec,
exact binary binding, instruction trampolines, tests, and a reproducible build
script. It is separate from the older fall-detector patch helpers.

The generated image is an **unsigned offline candidate**. It has not been
validated on a physical ring and must not be treated as an installable release.
The companion firmware uploader rejects the unsigned image. The dashboard
recognizes the new runtime revision only after it is installed; that identity
guard is not cryptographic attestation. The owner signs and verifies a candidate
through the team's existing process. No signing key is needed or accessed to
build this candidate.

## Supported base and build

The build accepts only this complete DEV1 file SHA256:

`204b0b8cf9eb75a1c350cae6cd3ce35b4ad6dd74dee2774251e08cb7932873ec`

The runtime identity changes from `RF20_V2.0 / HOPE_Vdev____260709` to
`RF20_V2.0 / HOPE_Vimu1___261201`. Other AERO hardware/firmware is not covered.
The new sensor mode requires WHO_AM_I `0x6c` and verified register readback;
the acceleration-only `0x44` fallback is refused. WHO_AM_I alone does not prove
the exact sensor model or its scale on a different board.

Build with a Clang toolchain that supports Cortex-M33, LLD, llvm-objcopy, and
llvm-nm. From the dashboard repository root:

```sh
python docs/firmware/hope_firmware_src/firmware/imu/build_candidate.py \
  --base data_collection_test/HOPE_DEV1_oursigned.bin \
  --out-dir docs/firmware/hope-imu-v1 \
  --clang clang --lld ld.lld --objcopy llvm-objcopy --nm llvm-nm
python -B tools/hope_candidate.py build \
  docs/firmware/hope-imu-v1/hope_imu.spec.json \
  --base data_collection_test/HOPE_DEV1_oursigned.bin \
  --output docs/firmware/hope-imu-v1/HOPE_IMU1.unsigned.bin \
  --manifest docs/firmware/hope-imu-v1/HOPE_IMU1.manifest.json
```

The blob must fit the existing 4096-byte region. The linker refuses mutable
globals; runtime memory is supplied through the audited binding below. The
guarded builder checks the exact base hash, every replaced instruction, blob
hash, payload bounds, patch overlap, and firmware identity. It recomputes the
container hash/checksum and removes the stale signature. This does not sign the
image or prove acceptance by the physical bootloader.

## Acquisition and controls

`C9 00` stops either raw mode. `C9 64` requests the new six-axis mode; the old
`C9 63` mode remains the original two-acceleration-samples format. The custom
control hook latches each `C9 64` received during an active new session. Even if
stop/start commands arrive between main-loop polls, firmware restores the old
sensor state and starts a fresh metadata, clock, and sequence session.

The candidate snapshots the affected sensor registers before changing them.
It temporarily pauses normal sensor FIFO, idle, and gesture reconfiguration
paths. Its settings, for the matching ST register layout, are:

| Register | Value | Requested configuration |
|---|---:|---|
| CTRL1_XL, `0x10` | `0x4c` | Accelerometer 104 Hz, ±8 g |
| CTRL2_G, `0x11` | `0x4c` | Gyroscope 104 Hz, ±2000 degrees/s |
| FIFO_CTRL3, `0x09` | `0x44` | Batch both sensors at 104 Hz |
| FIFO_CTRL4, `0x0a` | `0x46` | Continuous FIFO, hardware timestamp every slot |
| CTRL10_C, `0x19` | timestamp bit `0x20` set | Enable sensor timestamp counter |

It discards the 200 ms gyro startup interval, flushes the FIFO, resets the
sensor timestamp counter, reads back configuration, then sends metadata before
sample frames. Each FIFO word is read as its original full tag plus six data
bytes. Even tag parity and the two-bit time-slot counter are retained.

A record requires acceleration, gyro, and a hardware timestamp for the same
FIFO slot. Channel order is unrestricted. Missing channels, invalid tags, and
overflow never become zero-valued substitutes. Partial slots are discarded;
overflow/parity errors require a fresh timestamp anchor. Stop restores the
saved sensor registers before normal processing resumes. Restoration failure
keeps exclusive ownership and retries; a new start cannot silently bypass it.
There is a 60-second firmware failsafe in addition to the dashboard's bounded
test. Normal vendor motion/gesture processing is paused during this mode.

## Wire format and timing

All messages use the existing UART notification characteristic
`6e400003-b5a3-f393-e0a9-e50e24dcca9e`. Frames are 16 bytes with the original
8-bit additive checksum over bytes 0 through 14.

`D1` metadata is sent once per session, after readback and before samples:

| Bytes | Field |
|---|---|
| 0 | `D1` |
| 1 | Version 1 |
| 2 | WHO_AM_I |
| 3–7 | CTRL1_XL, CTRL2_G, FIFO_CTRL3, FIFO_CTRL4, CTRL10_C |
| 8–11 | Nominal sensor tick duration in ns, uint32 LE (`25000`) |
| 12–13 | Requested ODR in Hz, uint16 LE (`104`) |
| 14 | Capabilities: accel, gyro, timestamp bits (`7` after valid setup) |
| 15 | Checksum |

Setup/readback failure attempts a D1 frame with capabilities zero. No sample
record is emitted as a substitute for that failure.

Each six-axis record has two D0 fragments:

| Bytes | Part `0x10` | Part `0x11` |
|---|---|---|
| 0–1 | `D0 10` | `D0 11` |
| 2–5 | Sequence uint32 LE | Same sequence |
| 6–9 | Hardware sensor timestamp uint32 LE | Accel Z int16 LE, gyro X int16 LE |
| 10–13 | Accel X and Y int16 LE | Gyro Y and Z int16 LE |
| 14 | Low quality-flag byte | High quality-flag byte |
| 15 | Checksum | Checksum |

Native axes remain **counts**. The dashboard preserves them and may derive
nominal physical units from the verified configuration. Signed extremes and
real zero readings are retained. CSV device time comes from unwrapped hardware
sensor ticks at a nominal **25 µs per tick**. Browser RX timestamps describe
arrival, not acquisition. Device timestamp reset starts a new session; clock
accuracy and scale still need physical confirmation. The firmware uptime clock
is used only for settling/failsafe delays, never sample timestamps.

Quality flags are:

| Bit | Meaning |
|---:|---|
| 0 | Timestamp reconstructed; reserved, not used by this hardware-timestamp path |
| 1 | FIFO overrun observed |
| 2 | Missing/duplicate/skipped time slot or unexpected timestamp interval |
| 3 | Complete record could not be queued for UART transmission |
| 4 | Sensor configuration or timestamp BDR changed |
| 5 | Sensor clock reset/discontinuity, including the first record |
| 6 | Sensor read/tag/parity error |
| 7 | Warmup; reserved, warmup samples are discarded here |

Sequence gaps expose dropped transmitted records. A pairing gap can be flagged
without an exact missing-record count. This format carries angular velocity;
it does not estimate orientation or quaternions. Gyro bias calibration and
sensor fusion are separate work.

## Exact integration and preserved behavior

`hope_imu.spec.json` records every old/new instruction. The binding guards:

- Main consumer call at `0x55f40` and normal sensor callback at `0x2dd40`.
- FIFO reader entry `0x2d750`, including direct factory-reader calls.
- Gesture configuration entries `0x2dd68` and `0x2ddc0`.
- C9 command case at `0x28512`, retaining its original dispatcher stack cleanup.

The old gyro buffer at `0x2001324c` is borrowed only while exclusive ownership
is held. Its previous contents can be arbitrary. The broker lives separately
at `0x200156fd`, a byte cleared by the original BSS initialization. Bit 0 keeps
the old indication; bit 1 is ownership, bits 2–6 count nested normal users,
and bit 7 latches a restart request. The old writer at `0x2d476` is patched to
preserve these fields. IRQ-protected entry/acquisition checks prevent a normal
reader and the new mode from using the sensor concurrently. The old gyro path
must be disabled before this buffer can be borrowed.

The 4096-byte FF region at `0x7d80c` is **not unused padding**: the vendor passes
it as an external-flash fill source. A verified wrapper at call `0x291fe`
preserves those 4096 FF bytes by writing sixteen 256-byte chunks from verified
MCUboot-header FF padding at `0x10020`. Errors propagate. The blob must never be
installed without this preservation patch. The candidate does not extend the
unknown firmware slot or change the bootloader.

This adapter changes one 4096-byte backend call into sixteen calls. Offline
tests check byte content, offsets, return values, and ABI; physical flash
backend timing, interleaving, and recovery behavior still require validation.

UART frames are reserved and copied as a complete record under a short IRQ
lock. Kernel wakeup occurs after restoring IRQ state. A full queue drops the
record with a sequence gap and a following TX-drop flag, rather than
overwriting queued health/data frames or sending half a six-axis record.

## Verification and physical validation still required

Portable host tests can be compiled without a vendor SDK:

```sh
cc -std=c11 -O2 -Wall -Wextra -Werror -pedantic \
  firmware/imu/hope_imu.c firmware/imu/hope_imu_test.c -o /tmp/hope-imu-core-test
/tmp/hope-imu-core-test
cc -std=c11 -O2 -Wall -Wextra -Werror -pedantic \
  firmware/imu/hope_imu.c firmware/imu/hope_imu_device.c \
  firmware/imu/hope_imu_device_test.c -o /tmp/hope-imu-device-test
/tmp/hope-imu-device-test
```

Run those commands from this source package root. Independent ARM emulation
must additionally execute the actual patched dispatcher, binding, relocated
prologues, queue copies, restoration failures, rapid restart, and FF-fill
caller. Passing mocks verifies software behavior; it does not identify the
physical sensor or demonstrate actual Bluetooth throughput.

Before a signed test release is installed, the owner must verify the sensor
model/board and retain a working recovery image. On the physical ring, verify
metadata/readback; stationary gyro near its measured bias; six orientations
for acceleration; controlled rotations about each axis; timestamp cadence;
missing-data flags; stop/restoration; reconnect; and current draw. Preserve the
original packet JSON and native counts alongside CSV. No physical flash or
sensor validation is performed by this build.

The conditional sensor register/FIFO interpretation follows ST's
[LSM6DSO datasheet](https://www.st.com/resource/en/datasheet/lsm6dso.pdf) and
[AN5192 FIFO timestamp guidance](https://www.st.com/resource/en/application_note/an5192-lsm6dso-alwayson-3d-accelerometer-and-3d-gyroscope-stmicroelectronics.pdf).
Image/container handling follows the
[MCUboot image format](https://docs.mcuboot.com/design.html).
