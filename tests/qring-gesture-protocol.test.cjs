// Run with: node tests/qring-gesture-protocol.test.cjs
/* eslint-disable @typescript-eslint/no-require-imports -- Compile TypeScript in memory without adding test dependencies. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const test = require('node:test');
const ts = require('typescript');

const modules = new Map();
function loadTypeScript(filename) {
  if (modules.has(filename)) return modules.get(filename).exports;
  const loaded = new Module(filename, module);
  loaded.filename = filename;
  loaded.paths = Module._nodeModulePaths(path.dirname(filename));
  const standardRequire = loaded.require.bind(loaded);
  loaded.require = specifier => specifier.startsWith('.')
    ? loadTypeScript(path.resolve(path.dirname(filename), `${specifier}.ts`))
    : standardRequire(specifier);
  modules.set(filename, loaded);
  const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  });
  loaded._compile(outputText, filename);
  return loaded.exports;
}

const {
  decodeQringGesturePacket,
  createGestureCapabilitiesPacket,
  createGestureSettingsReadPacket,
  createGestureModePacket,
} = loadTypeScript(path.resolve(__dirname, '../lib/qring-gesture-protocol.ts'));

function packet(command, payload = []) {
  const bytes = new Uint8Array(16);
  bytes[0] = command;
  bytes.set(payload, 1);
  bytes[15] = bytes.subarray(0, 15).reduce((sum, byte) => sum + byte, 0) & 255;
  return bytes;
}

test('capability queries match Qring command 0x3c exactly', () => {
  assert.deepEqual(Array.from(createGestureCapabilitiesPacket()), [0x3c, ...Array(14).fill(0), 0x3c]);
});

test('gesture settings reads select the gesture channel, not the touch channel', () => {
  assert.deepEqual(Array.from(createGestureSettingsReadPacket()), [0x3b, 1, 1, ...Array(12).fill(0), 0x3d]);
});

test('game entry and restoring a prior mode use exact Qring gesture writes', () => {
  assert.deepEqual(Array.from(createGestureModePacket(7, 1)), [0x3b, 2, 1, 7, 1, ...Array(10).fill(0), 0x46]);
  assert.deepEqual(Array.from(createGestureModePacket(1, 5)), [0x3b, 2, 1, 1, 5, ...Array(10).fill(0), 0x44]);
  assert.deepEqual(Array.from(createGestureModePacket(0, 1)), [0x3b, 2, 1, 0, 1, ...Array(10).fill(0), 0x3f]);
});

test('mode writes reject values that cannot be represented as an exact byte', () => {
  for (const value of [-1, 256, 1.5, NaN, Infinity]) {
    assert.throws(() => createGestureModePacket(value, 1), RangeError);
    assert.throws(() => createGestureModePacket(1, value), RangeError);
  }
  assert.equal(createGestureModePacket(255, 255).length, 16);
});

test('capability flags use frame offsets 2, 3 and 6 from the inspected parser', () => {
  assert.deepEqual(decodeQringGesturePacket(packet(0x3c, [0, 0x80, 0x20, 0, 0, 0x20])), {
    kind: 'capabilities', gesture: true, game: true, gameTouch: true,
  });
  assert.deepEqual(decodeQringGesturePacket(packet(0x3c, [0x80, 0, 0, 0x20, 0x20, 0])), {
    kind: 'capabilities', gesture: false, game: false, gameTouch: false,
  });
});

test('gesture settings preserve the returned mode and strength', () => {
  assert.deepEqual(decodeQringGesturePacket(packet(0x3b, [1, 1, 4, 9])), {
    kind: 'settings', mode: 4, strength: 9,
  });
});

test('write acknowledgements and touch-channel settings are not gesture settings', () => {
  assert.equal(decodeQringGesturePacket(packet(0x3b, [2, 1, 7, 1])), null);
  assert.equal(decodeQringGesturePacket(packet(0x3b, [1, 0, 1, 5])), null);
});

test('game events expose their unsigned big-endian counter and no motion axes', () => {
  assert.deepEqual(decodeQringGesturePacket(packet(0x73, [0x25, 0x12, 0x34, 0x56, 0x78])), {
    kind: 'event', counter: 0x12345678,
  });
  assert.deepEqual(decodeQringGesturePacket(packet(0x73, [0x25, 255, 255, 255, 255])), {
    kind: 'event', counter: 0xffffffff,
  });
});

test('the captured RF20CA subtype 0x29 game event has no device counter', () => {
  const captured = Uint8Array.from([0x73, 0x29, ...Array(13).fill(0), 0x9c]);
  assert.deepEqual(decodeQringGesturePacket(captured), { kind: 'event', counter: null });
  assert.deepEqual(decodeQringGesturePacket(packet(0xf3, [0x29])), { kind: 'event', counter: null });
  // Its unused payload is not the counter carried by the distinct 0x25 event.
  assert.deepEqual(decodeQringGesturePacket(packet(0x73, [0x29, 0x12, 0x34, 0x56, 0x78])), {
    kind: 'event', counter: null,
  });
  captured[15] ^= 1;
  assert.equal(decodeQringGesturePacket(captured), null);
});

test('media notifications expose classified actions without changing device mode', () => {
  const actions = ['play-pause', 'previous-track', 'next-track', 'volume-up', 'volume-down'];
  for (let index = 0; index < actions.length; index++) {
    assert.deepEqual(decodeQringGesturePacket(packet(0x1d, [index + 1])), {
      kind: 'music-event', action: actions[index],
    });
  }
  assert.deepEqual(decodeQringGesturePacket(packet(0x9d, [3])), {
    kind: 'music-event', action: 'next-track',
  });
  for (const unknown of [0, 6, 255]) {
    assert.equal(decodeQringGesturePacket(packet(0x1d, [unknown])), null);
  }
});

test('high-bit command aliases follow Qring routing after wire checksum validation', () => {
  assert.deepEqual(decodeQringGesturePacket(packet(0xf3, [0x25, 0, 0, 0, 2])), { kind: 'event', counter: 2 });
  assert.deepEqual(decodeQringGesturePacket(packet(0xbb, [1, 1, 7, 1])), { kind: 'settings', mode: 7, strength: 1 });
  assert.deepEqual(decodeQringGesturePacket(packet(0xbc, [0, 0x80, 0x20])), {
    kind: 'capabilities', gesture: true, game: true, gameTouch: false,
  });
});

test('decoding respects a packet slice with a nonzero buffer offset', () => {
  const storage = new Uint8Array(30).fill(0xff);
  storage.set(packet(0x73, [0x25, 0x80, 0, 0, 1]), 7);
  assert.deepEqual(decodeQringGesturePacket(storage.subarray(7, 23)), { kind: 'event', counter: 0x80000001 });
});

test('15-byte and 64-byte frames, invalid checksums and unrelated notifications are rejected', () => {
  const valid = packet(0x73, [0x25, 0, 0, 0, 3]);
  assert.equal(decodeQringGesturePacket(valid.subarray(0, 15)), null);
  const large = new Uint8Array(64);
  large.set(valid);
  assert.equal(decodeQringGesturePacket(large), null);
  valid[15] ^= 1;
  assert.equal(decodeQringGesturePacket(valid), null);
  assert.equal(decodeQringGesturePacket(packet(0x73, [0x24, 0, 0, 0, 3])), null);
  assert.equal(decodeQringGesturePacket(packet(0x03, [92])), null);
  assert.equal(decodeQringGesturePacket(packet(0xa1, [3, 4, 5, 6])), null);
});
