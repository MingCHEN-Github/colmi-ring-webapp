// Run with: node tests/ble-packet-capture.test.cjs
/* eslint-disable @typescript-eslint/no-require-imports -- Match the dependency-free TypeScript test harness used by this repository. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const test = require('node:test');
const ts = require('typescript');

const filename = path.resolve(__dirname, '../lib/ble-packet-capture.ts');
const loaded = new Module(filename, module);
loaded.filename = filename;
loaded.paths = Module._nodeModulePaths(path.dirname(filename));
loaded._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText, filename);
const { BlePacketCapture } = loaded.exports;

function controlledCapture(options = {}) {
  let wall = 1000;
  let monotonic = 10;
  return {
    capture: new BlePacketCapture({ ...options, now: () => wall, monotonicNow: () => monotonic }),
    clock(nextWall, nextMonotonic) { wall = nextWall; monotonic = nextMonotonic; },
  };
}

test('an unused capture is empty and stopping it is safe', () => {
  const capture = new BlePacketCapture();
  assert.deepEqual(capture.getStatus(), {
    active: false, startedAt: null, endedAt: null, stopReason: null,
    packetCount: 0, byteCount: 0, maxPackets: 10000, maxBytes: 1024 * 1024, truncated: false,
  });
  capture.record('rx', new Uint8Array([1]), 'notify');
  capture.stop();
  assert.deepEqual(capture.getSnapshot(), { ...capture.getStatus(), records: [] });
});

test('recording preserves notification boundaries, view offsets, and copied bytes', () => {
  const { capture } = controlledCapture();
  capture.start();
  const storage = new Uint8Array([0xff, 0xee, 0xa1, 0x03, 0x00, 0xfe, 0xdd]);
  capture.record('rx', storage.subarray(2, 6), 'notify');
  capture.record('rx', new Uint8Array(64).fill(0xc9), 'notify');
  storage.fill(0);
  const snapshot = capture.getSnapshot();
  assert.equal(snapshot.packetCount, 2);
  assert.equal(snapshot.byteCount, 68);
  assert.equal(snapshot.records[0].hex, 'a1 03 00 fe');
  assert.equal(snapshot.records[1].hex.split(' ').length, 64);
  assert.ok(snapshot.records[1].hex.split(' ').every(byte => byte === 'c9'));
});

test('snapshot and status mutations cannot alter the captured evidence', () => {
  const { capture } = controlledCapture();
  capture.start();
  capture.record('tx', new Uint8Array([0x03]), 'write', 'write rejected');
  const snapshot = capture.getSnapshot();
  snapshot.records[0].hex = 'changed';
  snapshot.records[0].error = 'changed';
  snapshot.records.push({ direction: 'rx', hex: '00' });
  snapshot.packetCount = 200;
  const status = capture.getStatus();
  status.active = false;
  status.maxPackets = 1;
  const fresh = capture.getSnapshot();
  assert.equal(fresh.packetCount, 1);
  assert.equal(fresh.records.length, 1);
  assert.equal(fresh.records[0].hex, '03');
  assert.equal(fresh.records[0].error, 'write rejected');
  assert.equal(fresh.active, true);
  assert.equal(fresh.maxPackets, 10000);
});

test('elapsed host time uses the monotonic clock even when wall time moves backwards', () => {
  const { capture, clock } = controlledCapture();
  capture.start();
  clock(900, 35);
  capture.record('tx', new Uint8Array([0x69, 0x01]), 'write', 'NetworkError');
  clock(950, 40);
  capture.stop();
  assert.deepEqual(capture.getSnapshot().records, [{
    direction: 'tx', characteristicUUID: 'write', hex: '69 01',
    receivedAt: 900, elapsedMs: 25, error: 'NetworkError',
  }]);
  assert.equal(capture.getStatus().startedAt, 1000);
  assert.equal(capture.getStatus().endedAt, 950);
  assert.equal(capture.getStatus().stopReason, 'manual');
  assert.equal(capture.getStatus().truncated, false);
});

test('packet capacity retains the final fitting packet and stops without overwriting', () => {
  const { capture, clock } = controlledCapture({ maxPackets: 2 });
  capture.start();
  capture.record('rx', new Uint8Array([1]), 'notify');
  clock(1100, 20);
  capture.record('rx', new Uint8Array([2]), 'notify');
  const ended = capture.getSnapshot();
  assert.equal(ended.active, false);
  assert.equal(ended.stopReason, 'limit-reached');
  assert.equal(ended.truncated, true);
  assert.equal(ended.endedAt, 1100);
  assert.deepEqual(ended.records.map(record => record.hex), ['01', '02']);
  clock(1200, 30);
  capture.record('rx', new Uint8Array([3]), 'notify');
  capture.stop('disconnected');
  assert.deepEqual(capture.getSnapshot(), ended);
});

test('byte capacity never keeps a partial notification', () => {
  const { capture } = controlledCapture({ maxBytes: 3 });
  capture.start();
  capture.record('rx', new Uint8Array([1, 2]), 'notify');
  capture.record('rx', new Uint8Array([3, 4]), 'notify');
  const snapshot = capture.getSnapshot();
  assert.equal(snapshot.byteCount, 2);
  assert.equal(snapshot.packetCount, 1);
  assert.equal(snapshot.records[0].hex, '01 02');
  assert.equal(snapshot.active, false);
  assert.equal(snapshot.stopReason, 'limit-reached');
  assert.equal(snapshot.truncated, true);
});

test('exact byte capacity and a single oversized packet both stop explicitly', () => {
  for (const bytes of [new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3, 4])]) {
    const { capture } = controlledCapture({ maxBytes: 3 });
    capture.start();
    capture.record('rx', bytes, 'notify');
    const snapshot = capture.getSnapshot();
    assert.equal(snapshot.packetCount, bytes.length === 3 ? 1 : 0);
    assert.equal(snapshot.byteCount, bytes.length === 3 ? 3 : 0);
    assert.equal(snapshot.records.length, snapshot.packetCount);
    assert.equal(snapshot.stopReason, 'limit-reached');
    assert.equal(snapshot.truncated, true);
    assert.equal(snapshot.active, false);
  }
});

test('manual and disconnected stops preserve their reason and ignore later packets', () => {
  for (const reason of ['manual', 'disconnected']) {
    const { capture, clock } = controlledCapture();
    capture.start();
    capture.record('rx', new Uint8Array([1]), 'notify');
    clock(1100, 20);
    capture.stop(reason);
    clock(1200, 30);
    capture.record('rx', new Uint8Array([2]), 'notify');
    capture.stop('limit-reached');
    const status = capture.getStatus();
    assert.equal(status.stopReason, reason);
    assert.equal(status.endedAt, 1100);
    assert.equal(status.packetCount, 1);
    assert.equal(status.truncated, false);
  }
});

test('starting again resets an active or completed capture without mutating old exports', () => {
  const { capture, clock } = controlledCapture({ maxPackets: 1 });
  capture.start();
  capture.record('rx', new Uint8Array([1]), 'notify');
  const old = capture.getSnapshot();
  clock(2000, 100);
  capture.start();
  assert.deepEqual(capture.getSnapshot(), {
    active: true, startedAt: 2000, endedAt: null, stopReason: null,
    packetCount: 0, byteCount: 0, maxPackets: 1, maxBytes: 1024 * 1024,
    truncated: false, records: [],
  });
  clock(2100, 125);
  capture.start();
  clock(2200, 130);
  capture.record('rx', new Uint8Array([2]), 'notify');
  assert.equal(capture.getSnapshot().records[0].elapsedMs, 5);
  assert.equal(old.records[0].hex, '01');
  assert.equal(old.truncated, true);
});

test('zero-length notifications remain distinguishable packets', () => {
  const { capture } = controlledCapture();
  capture.start();
  capture.record('rx', new Uint8Array(0), 'notify');
  const snapshot = capture.getSnapshot();
  assert.equal(snapshot.packetCount, 1);
  assert.equal(snapshot.byteCount, 0);
  assert.equal(snapshot.records[0].hex, '');
  assert.equal(snapshot.active, true);
  assert.equal(Object.hasOwn(snapshot.records[0], 'error'), false);
});

test('invalid capacities cannot accidentally make the recorder unbounded', () => {
  for (const value of [0, -1, 1.5, NaN, Infinity]) {
    assert.throws(() => new BlePacketCapture({ maxPackets: value }), RangeError);
    assert.throws(() => new BlePacketCapture({ maxBytes: value }), RangeError);
  }
});
