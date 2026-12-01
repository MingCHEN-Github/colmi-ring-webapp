# Fall detector on the companion (no custom firmware)

Goal: detect a fall from ring motion and vibrate the ring as an alert. All
logic runs on the phone; the ring stays on stock firmware.

## Actuator: known command

`NotificationEventNotifyReq` key `0x51` supports custom vibration:

```
09 <priority> <state> <loops> <active 1..127> <pause>
state: 1 stop, 2 start
```

Example, 3 buzzes of 1 s with 100 ms gaps:

```
key 0x51
payload 09 01 02 03 64 0A
```

This is the same mechanism used for notification/find vibration, so it needs
no firmware change. It can be retriggered for a stronger alert.

## Sensor: candidate path

`CMD_TEST_OPEN` key `0xC9` / `CMD_TEST_CLOSE` `0xCA` are unused by QRing but
exist in the SDK. Hypothesis: test mode streams raw sensor frames.

Test procedure:
1. Connect to the stock reference ring.
2. Enable the monitor checkbox in `app/`.
3. Send `0xC9`, log every notification for 10 s, send `0xCA`.
4. Classify payloads: timestamp, accel XYZ, gyro, PPG, or debug text.

If test mode does not stream accel, fall back to:

* phone IMU (`TYPE_ACCELEROMETER`, `TYPE_GYROSCOPE`) for detection, ring only
  as the vibrator;
* or ring step/motion records as a coarse trigger.

## Detector (phone side)

Sampling at 25–50 Hz, magnitude `m = sqrt(ax²+ay²+az²)`:

1. free fall: `m < 0.5 g` for ≥ 150 ms
2. impact: `m > 2.5 g` within 600 ms of free fall
3. post-impact stillness/orientation change for 2 s
4. debounce 10 s, then `0x51` vibration
5. optional cancel window: if the user moves normally within 10 s, one short
   confirmation buzz instead of the alarm pattern

Keep the algorithm in a small module with recorded-data replay so thresholds
can be tuned offline.

## Data set

Log raw frames to JSONL on the phone: timestamp, accel/gyro, label
(walk/sit/fall simulation). Fall simulation: drop the ring onto a cushion from
waist height, hand drop, and a slow crouch. At least 20 events, plus 10 min of
daily motion.

## Open issues

* Does `0xC9` stream IMU data? (test on stock B)
* Frame format and rate.
* Whether A's IMU survived the pry; use B until confirmed.
* Battery/charging on A: LED is dead, so runtime is limited.
