/* eslint-disable @typescript-eslint/no-require-imports -- In-memory TypeScript test harness. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const test = require('node:test');
const ts = require('typescript');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const modules = new Map();
function load(filename) {
  if (modules.has(filename)) return modules.get(filename).exports;
  const loaded = new Module(filename);
  loaded.filename = filename;
  loaded.paths = Module._nodeModulePaths(path.dirname(filename));
  const standardRequire = loaded.require.bind(loaded);
  loaded.require = specifier => specifier.startsWith('.') ? load(path.resolve(path.dirname(filename), `${specifier}.ts`)) : standardRequire(specifier);
  modules.set(filename, loaded);
  loaded._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText, filename);
  return loaded.exports;
}
const protocol = load(path.resolve(__dirname, '../lib/hope-imu-protocol.ts'));
const identity = { hardwareRevision: 'RF20_V2.0', firmwareRevision: 'HOPE_Vimu1___261201' };
function checksum(frame) {
  frame[15] = frame.slice(0, 15).reduce((sum, byte) => sum + byte, 0) & 255;
  return frame;
}
function metadata(overrides = {}) {
  const frame = Uint8Array.of(0xd1, 1, 0x6c, 0x4c, 0x4c, 0x44, 0x46, 0x20, 0xa8, 0x61, 0, 0, 104, 0, 7, 0);
  for (const [index, value] of Object.entries(overrides)) frame[index] = value;
  return checksum(frame);
}
function sample(sequence = 0, ticks = 1000, axes = [-32768, 32767, -3, 4, -5, 6], flags = 0x105) {
  const a = new Uint8Array(16); const b = new Uint8Array(16);
  a[0] = b[0] = 0xd0; a[1] = 0x10; b[1] = 0x11;
  const av = new DataView(a.buffer); const bv = new DataView(b.buffer);
  av.setUint32(2, sequence, true); bv.setUint32(2, sequence, true);
  av.setUint32(6, ticks, true);
  av.setInt16(10, axes[0], true); av.setInt16(12, axes[1], true);
  axes.slice(2).forEach((value, index) => bv.setInt16(6 + index * 2, value, true));
  a[14] = flags & 255; b[14] = flags >>> 8;
  return [checksum(a), checksum(b)];
}
function record(bytes, direction = 'rx') {
  return { direction, hex: Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join(' '), receivedAt: 1000000, elapsedMs: 100 };
}
test('six-axis controls and support match only the new exact firmware revision', () => {
  assert.equal(protocol.isHopeImuFirmware(identity), true);
  for (const other of [
    { ...identity, hardwareRevision: 'RF20CA_V2.0' },
    { ...identity, firmwareRevision: 'HOPE_Vdev____260709' },
    { ...identity, firmwareRevision: 'HOPE_Vimu2___261201' },
  ]) assert.equal(protocol.isHopeImuFirmware(other), false);
  assert.deepEqual(Array.from(protocol.createHopeImuStartPacket()).slice(0, 2), [0xc9, 100]);
  assert.deepEqual(Array.from(protocol.createHopeImuStopPacket()).slice(0, 2), [0xc9, 0]);
});
test('sensor register metadata determines scales and time resolution', () => {
  const decoder = new protocol.HopeImuDecoder();
  const result = decoder.push(metadata());
  assert.equal(result.kind, 'metadata');
  assert.equal(result.metadata.timestampTickNs, 25000);
  assert.equal(result.metadata.accelGPerCount, 0.000244);
  assert.equal(result.metadata.gyroDpsPerCount, 0.07);
  assert.equal(result.metadata.sampleRateHz, 104);
  assert.equal(new protocol.HopeImuDecoder().push(metadata({ 2: 0x44 })), null);
  assert.equal(new protocol.HopeImuDecoder().push(metadata({ 4: 0 })), null);
  assert.equal(new protocol.HopeImuDecoder().push(metadata({ 5: 4 })), null);
  assert.equal(new protocol.HopeImuDecoder().push(metadata({ 6: 6 })), null);
  assert.equal(new protocol.HopeImuDecoder().push(metadata({ 7: 0 })), null);
});
test('joins matching fragments, retains signed extremes, zeros, flags and sensor time', () => {
  const decoder = new protocol.HopeImuDecoder(); decoder.push(metadata());
  const [a, b] = sample();
  assert.equal(decoder.push(a), null);
  const result = decoder.push(b);
  assert.equal(result.kind, 'sample');
  assert.deepEqual(result.sample, {
    sequence: 0, timestampTicks: 1000, deviceTimeUs: 25000,
    axRaw: -32768, ayRaw: 32767, azRaw: -3, gxRaw: 4, gyRaw: -5, gzRaw: 6,
    qualityFlags: 0x105, sequenceGap: 0, sessionIndex: 0,
  });
  const zeros = sample(1, 1385, [0, 0, 0, 0, 0, 0], 0);
  decoder.push(zeros[1]);
  assert.equal(decoder.push(zeros[0]).sample.gxRaw, 0);
  assert.equal(decoder.push(b), null);
  assert.equal(decoder.push(a), null);
});
test('rejects wrong checksums, versions, partial records, and samples before metadata', () => {
  const decoder = new protocol.HopeImuDecoder();
  const [a, b] = sample();
  assert.equal(decoder.push(a), null); assert.equal(decoder.push(b), null);
  decoder.push(metadata());
  const broken = a.slice(); broken[10] ^= 1;
  assert.equal(decoder.push(broken), null); assert.equal(decoder.push(b), null);
  const version = a.slice(); version[1] = 0x20;
  assert.equal(decoder.push(checksum(version)), null);
  assert.equal(decoder.getStatus().sampleCount, 0);
});
test('tracks sequence loss and unwraps the real sensor clock and sequence counter', () => {
  const decoder = new protocol.HopeImuDecoder(); decoder.push(metadata());
  for (const frame of sample(0xfffffffe, 0xffffff00)) decoder.push(frame);
  let result;
  for (const frame of sample(1, 0x100)) result = decoder.push(frame);
  assert.equal(result.sample.sequenceGap, 2);
  assert.equal(result.sample.deviceTimeUs, (0x100000000 + 0x100) * 25);
  assert.equal(decoder.getStatus().missingSamples, 2);
  for (const frame of sample(0, 0x80)) assert.equal(decoder.push(frame), null);
});
test('reset and metadata boundaries cannot combine fragments or sensor times across sessions', () => {
  const decoder = new protocol.HopeImuDecoder(); decoder.push(metadata());
  const [a, b] = sample(); decoder.push(a); decoder.reset();
  assert.equal(decoder.push(b), null);
  decoder.push(metadata()); assert.equal(decoder.push(b), null);
  assert.equal(decoder.getStatus().sampleCount, 0);
});
test('invalid metadata invalidates previously accepted scales and prevents stale decoding', () => {
  const decoder = new protocol.HopeImuDecoder(); decoder.push(metadata());
  decoder.push(metadata({ 5: 4 }));
  for (const frame of sample()) assert.equal(decoder.push(frame), null);
  assert.equal(decoder.getStatus().metadata, null);
});
test('clock reversal and incomplete fragments cannot invent time or missing axes', () => {
  const decoder = new protocol.HopeImuDecoder(); decoder.push(metadata());
  for (const frame of sample(0, 1000)) decoder.push(frame);
  for (const frame of sample(1, 900)) assert.equal(decoder.push(frame), null);
  assert.match(decoder.getStatus().error, /clock discontinuity/i);
  decoder.reset(); decoder.push(metadata());
  for (let i = 0; i < 30; i++) decoder.push(sample(i, 1000 + 385 * i)[0]);
  assert.ok(decoder.getStatus().pendingFragments <= 8);
  assert.equal(decoder.getStatus().sampleCount, 0);
});
test('CSV exports the requested six axes and device time, retaining metadata and quality', () => {
  const capture = { device: identity, records: [record(metadata()), ...sample().map(frame => record(frame))] };
  const csv = protocol.hopeImuCaptureToCsv(capture);
  assert.match(csv, /^session_index,sequence,device_time_us,ax_raw,ay_raw,az_raw,gx_raw,gy_raw,gz_raw,quality_flags,/);
  assert.match(csv, /0,0,25000,-32768,32767,-3,4,-5,6,261,/);
  assert.match(csv, /timestamp_tick_ns/);
  assert.throws(() => protocol.hopeImuCaptureToCsv({ ...capture, device: { ...identity, firmwareRevision: 'HOPE_Vdev____260709' } }), /firmware/i);
  assert.throws(() => protocol.hopeImuCaptureToCsv({ device: identity, records: sample().map(frame => record(frame)) }), /metadata/i);
});
test('a new start in a recording requires fresh metadata even when counters appear continuous', () => {
  const capture = { device: identity, records: [
    record(metadata()), ...sample().map(frame => record(frame)),
    record(protocol.createHopeImuStartPacket(), 'tx'),
    ...sample(1, 1385).map(frame => record(frame)),
  ] };
  assert.equal(protocol.hopeImuCaptureToCsv(capture).trim().split('\n').length, 2);
});
test('the real firmware C encoder round-trips through the dashboard decoder', () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'hope-imu-roundtrip-'));
  try {
    const source = path.join(temporary, 'fixture.c');
    const binary = path.join(temporary, 'fixture');
    fs.writeFileSync(source, `#include "hope_imu.h"
#include <stdio.h>
int main(void) {
  struct hope_imu_metadata m = {0x6c,0x4c,0x4c,0x44,0x46,0x20,25000,104,7};
  struct hope_imu_record r = {123,45678,{-32768,32767,-1},{0,1,-12345},0x81a5};
  unsigned char frames[3][16];
  hope_imu_encode_metadata(&m, frames[0]);
  hope_imu_encode_record(&r, frames[1], frames[2]);
  for (unsigned i=0; i<3; ++i) {
    for (unsigned j=0; j<16; ++j) printf("%02x",frames[i][j]);
    puts("");
  }
  return 0;
}
`);
    const directory = path.resolve(__dirname, '../docs/firmware/hope_firmware_src/firmware/imu');
    const compiled = spawnSync(process.env.CC || 'cc', ['-std=c11', '-Wall', '-Wextra', '-Werror', '-I', directory, source, path.join(directory, 'hope_imu.c'), '-o', binary], { encoding: 'utf8' });
    assert.equal(compiled.status, 0, compiled.stderr || compiled.error?.message);
    const emitted = spawnSync(binary, [], { encoding: 'utf8' });
    assert.equal(emitted.status, 0, emitted.stderr);
    const decoder = new protocol.HopeImuDecoder();
    let result;
    for (const line of emitted.stdout.trim().split('\n')) result = decoder.push(Uint8Array.from(Buffer.from(line, 'hex')));
    assert.deepEqual(result.sample, {
      sessionIndex: 0, sequence: 123, timestampTicks: 45678, deviceTimeUs: 1141950,
      axRaw: -32768, ayRaw: 32767, azRaw: -1, gxRaw: 0, gyRaw: 1, gzRaw: -12345,
      qualityFlags: 0x81a5, sequenceGap: 0,
    });
  } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
});
