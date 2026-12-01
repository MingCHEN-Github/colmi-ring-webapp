# Accelerometer signal and recorded data

## On the ring

* Sensor: LIS2DW12 over SPI, ±4 g, 200 Hz, FIFO in stream mode.
* Sample: 6 bytes, little-endian int16 X, Y, Z in sensor axes.
* Scale: 0.122 mg/LSB, i.e. **8192 counts per g**. 1 g at rest ≈ 8192.
* The detector consumes one sample at a time and computes |a| itself; it does
  not need the mounting orientation.
* Timestamps are milliseconds from the ring's monotonic clock.

## Recorded data (host)

Record to JSONL, one object per sample:

```json
{"t": 1730000000123, "ax": 0.031, "ay": -0.012, "az": 1.004, "label": "walk"}
```

* `t` ms monotonic, `ax/ay/az` in g, `label` optional at event level.
* Keep the raw counts too when possible (`ax_c` …) so rounding can be checked.
* Label segments, not single samples: `fall_freefall`, `fall_impact`,
  `fall_still`, `walk`, `sit`, `stand`, `stair`, `door_slam`, `hand_clap`,
  `pickup`, `none`.
* Events to capture: 20 cushion drops, 10 hard drops, 10 hand drops, 10 slow
  crouches, 10 minutes walking, 5 minutes sitting, stair descent, door slams.

## Timing expectations

Detection must complete within ~300 ms of impact, motor within ~100 ms after
that. Keep any window logic sample-count independent; use timestamps.

## Frame checks

Sanity checks before trusting a recording: at rest |a| must sit near 1 g;
free fall near 0 g; impacts are spikes of 2 g and more with a fast decay.
