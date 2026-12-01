import assert from "node:assert/strict";
import test from "node:test";
import { motionCsvHeader, motionCsvRows } from "./imu-capture.js";
import { frame, parse } from "./protocol.js";

// These synthetic packet fixtures encode the DEVCA2 wire layout explicitly,
// including signed limits, legitimate zeros and the lack of a poll subtype.
function payload(key, bytes) {
  return parse(frame(key, Uint8Array.from(bytes))).data;
}

test("gyro export decodes signed little-endian XYZ and preserves the receive time", () => {
  assert.equal(motionCsvHeader("gyro"), "host_elapsed_ms,gx_raw,gy_raw,gz_raw");
  const bytes = payload(0xca, [0x00, 0x80, 0xff, 0x7f, 0xfe, 0xff]);
  const padded = new Uint8Array(32);
  padded.set(bytes, 9);
  assert.deepEqual(motionCsvRows("gyro", "gyro", padded.subarray(9, 23), 21.5),
    ["21.5,-32768,32767,-2"]);
});

test("in a matched poll, all-zero, control-like and EE-like triples are valid measurements", () => {
  for (const x of [0, 1, 238]) {
    assert.deepEqual(motionCsvRows("gyro", "gyro", payload(0xca, [x]), 0), [`0,${x},0,0`]);
  }
});

test("complete gyro notifications from signed DEVCA2 handler emulation decode in poll context", () => {
  for (const [hex, row] of [
    ["ca00800000ff7f0000000000000000c8", "9,-32768,0,32767"],
    ["caee00000000000000000000000000b8", "9,238,0,0"],
  ]) {
    const reply = parse(Buffer.from(hex, "hex"));
    assert.equal(reply.byte, 0xca);
    assert.deepEqual(motionCsvRows("gyro", "gyro", reply.data, 9), [row]);
  }
});

test("combined export keeps both acceleration rows and independent gyro row in their own columns", () => {
  const mode = "accel-gyro";
  const accel = payload(0xc9, [0xff, 0xff, 0x00, 0x02, 0x00, 0x80, 0xff, 0x7f, 0, 0, 0xf4, 0xfe]);
  const gyro = payload(0xca, [0, 0, 1, 0, 0xff, 0xff]);
  assert.deepEqual(motionCsvHeader(mode).split(","), [
    "host_elapsed_ms", "sensor", "sample_in_packet", "ax_raw", "ay_raw", "az_raw",
    "gx_raw", "gy_raw", "gz_raw",
  ]);
  assert.deepEqual([
    ...motionCsvRows(mode, "accel", accel, 101), ...motionCsvRows(mode, "gyro", gyro, 104),
  ], [
    "101,accel,0,-1,512,-32768,,,",
    "101,accel,1,32767,0,-268,,,",
    "104,gyro,0,,,,0,1,-1",
  ]);
  assert.deepEqual(motionCsvRows("gyro", "accel", accel, 101), []);
});

test("malformed or undocumented payloads cannot produce a measurement", () => {
  const valid = payload(0xca, [0, 0, 0, 0, 0, 0]);
  assert.throws(() => motionCsvRows("gyro", "gyro", valid.slice(0, 6), 0), /14-byte/);
  assert.throws(() => motionCsvRows("gyro", "gyro", valid, NaN), /time/);
  assert.throws(() => motionCsvRows("gyro", "unknown", valid, 0), /sensor/);
  assert.throws(() => motionCsvHeader("invalid"), /mode/);
  valid[13] = 255;
  assert.throws(() => motionCsvRows("gyro", "gyro", valid, 0), /format/);
});
