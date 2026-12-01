// Run with: node tests/hope-raw-protocol.test.cjs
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
  HOPE_RAW_FIRMWARE_SHA256,
  HOPE_DEV_RAW_FIRMWARE_SHA256,
  getHopeRawFirmwareProfile,
  isHopeRawFirmware,
  createHopeRawStopPacket,
  createHopeRawStartPacket,
  decodeHopeRawPacket,
  hopeRawCaptureToCsv,
} = loadTypeScript(path.resolve(__dirname, '../lib/hope-raw-protocol.ts'));

const identity = { hardwareRevision: 'RF20_V2.0', firmwareRevision: 'HOPE_V1.1____260709' };
const devIdentity = { hardwareRevision: 'RF20_V2.0', firmwareRevision: 'HOPE_Vdev____260709' };

function checksum(bytes) {
  bytes[15] = bytes.subarray(0, 15).reduce((sum, byte) => sum + byte, 0) & 255;
  return bytes;
}

function rawPacket(values = [0, 0, 0, 0, 0, 0]) {
  const bytes = new Uint8Array(16);
  bytes[0] = 0xc9;
  const view = new DataView(bytes.buffer);
  values.forEach((value, index) => view.setInt16(1 + index * 2, value, true));
  return checksum(bytes);
}

function record(bytes, overrides = {}) {
  return {
    direction: 'rx',
    hex: Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join(' '),
    receivedAt: 1795502112992,
    elapsedMs: 12.75,
    ...overrides,
  };
}

test('firmware provenance preserves separate complete hashes for the inspected V1.1 and DEV1 binaries', () => {
  assert.equal(HOPE_RAW_FIRMWARE_SHA256, '949cc552cead34b65c09fd8cf9c6134e79836d86aaf34be93cf84cc88a568f67');
  assert.equal(HOPE_DEV_RAW_FIRMWARE_SHA256, '204b0b8cf9eb75a1c350cae6cd3ce35b4ad6dd74dee2774251e08cb7932873ec');
});

test('the raw profile matches both exact runtime identity strings', () => {
  assert.equal(isHopeRawFirmware(identity), true);
  for (const unsupported of [
    { ...identity, hardwareRevision: 'RF20CA_V2.0' },
    { ...identity, firmwareRevision: 'RF20CA_2.00.02_260825' },
    { ...identity, firmwareRevision: 'RF20_2.00.38_261126' },
    { ...identity, firmwareRevision: 'HOPE_V1.1___260709' },
    { ...identity, firmwareRevision: 'HOPE_V1.1____260709 ' },
    { ...identity, hardwareRevision: null },
    { ...identity, firmwareRevision: null },
  ]) assert.equal(isHopeRawFirmware(unsupported), false);
});

test('the exact inspected development revision stays distinct from V1.1 and unrelated firmware', () => {
  assert.equal(getHopeRawFirmwareProfile(identity), 'inspected');
  assert.equal(getHopeRawFirmwareProfile(devIdentity), 'inspected-dev');
  assert.equal(isHopeRawFirmware(devIdentity), true);
  for (const unsupported of [
    { ...devIdentity, hardwareRevision: 'RF20CA_V2.0' },
    { ...devIdentity, hardwareRevision: null },
    { ...devIdentity, firmwareRevision: 'HOPE_Vdev____260710' },
    { ...devIdentity, firmwareRevision: 'HOPE_Vdev___260709' },
    { ...devIdentity, firmwareRevision: 'HOPE_Vdev____260709 ' },
    { ...devIdentity, firmwareRevision: 'HOPE_V2.0____260709' },
    { ...devIdentity, firmwareRevision: 'RF20CA_2.00.02_260825' },
    { ...devIdentity, firmwareRevision: null },
  ]) {
    assert.equal(getHopeRawFirmwareProfile(unsupported), null);
    assert.equal(isHopeRawFirmware(unsupported), false);
  }
});

test('start and stop use C9 payload 63 and 00 with exact additive checksums', () => {
  assert.deepEqual(Array.from(createHopeRawStopPacket()), [0xc9, ...Array(14).fill(0), 0xc9]);
  assert.deepEqual(Array.from(createHopeRawStartPacket()), [0xc9, 0x63, ...Array(13).fill(0), 0x2c]);
});

test('two XYZ samples decode signed little endian counts in wire order', () => {
  const bytes = rawPacket([-32768, 32767, -1, 0x1234, -0x1234, 256]);
  assert.deepEqual(decodeHopeRawPacket(bytes), {
    samples: [
      { x: -32768, y: 32767, z: -1 },
      { x: 0x1234, y: -0x1234, z: 256 },
    ],
  });
});

test('a nonzero buffer offset preserves the two signed XYZ samples', () => {
  const storage = new Uint8Array(45).fill(0x7f);
  const bytes = rawPacket([101, -202, 303, -404, 505, -606]);
  storage.set(bytes, 11);
  assert.deepEqual(decodeHopeRawPacket(storage.subarray(11, 27)), {
    samples: [{ x: 101, y: -202, z: 303 }, { x: -404, y: 505, z: -606 }],
  });
});

test('zero samples and repeated identical packets are retained without treating them as ACKs', () => {
  const expected = { samples: [{ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }] };
  const bytes = rawPacket();
  assert.deepEqual(decodeHopeRawPacket(bytes), expected);
  assert.deepEqual(decodeHopeRawPacket(bytes), expected);
});

test('length, opcode, padding and additive checksum must match the observed raw sender', () => {
  assert.equal(decodeHopeRawPacket(rawPacket().subarray(0, 15)), null);
  assert.equal(decodeHopeRawPacket(new Uint8Array(17)), null);
  const damaged = rawPacket([1, 2, 3, 4, 5, 6]);
  damaged[5] ^= 1;
  assert.equal(decodeHopeRawPacket(damaged), null);
  for (const offset of [13, 14]) {
    const bytes = rawPacket();
    bytes[offset] = 1;
    assert.equal(decodeHopeRawPacket(checksum(bytes)), null);
  }
  for (const opcode of [0x49, 0x73, 0xca, 0x69]) {
    const bytes = rawPacket();
    bytes[0] = opcode;
    assert.equal(decodeHopeRawPacket(checksum(bytes)), null);
  }
});

test('CSV exports only received valid raw frames with original capture indices and host times', () => {
  const raw = rawPacket([-32768, 32767, -1, 4, -5, 6]);
  const unrelated = rawPacket();
  unrelated[0] = 0x73;
  checksum(unrelated);
  const corrupt = rawPacket();
  corrupt[15] ^= 1;
  const csv = hopeRawCaptureToCsv({
    device: identity,
    records: [
      record(createHopeRawStartPacket(), { direction: 'tx' }),
      record(unrelated),
      record(raw),
      record(corrupt),
      record(raw, { receivedAt: 1795502112993, elapsedMs: 13.125 }),
    ],
  });
  assert.equal(csv, [
    'host_received_at_ms,host_elapsed_ms,packet_index,sample_in_packet,x_counts,y_counts,z_counts',
    '1795502112992,12.75,2,0,-32768,32767,-1',
    '1795502112992,12.75,2,1,4,-5,6',
    '1795502112993,13.125,4,0,-32768,32767,-1',
    '1795502112993,13.125,4,1,4,-5,6',
    '',
  ].join('\n'));
  assert.doesNotMatch(csv, /sensor_time|sample_rate|gyro|g_units/);
});

test('CSV retains all-zero samples and repeated values', () => {
  const csv = hopeRawCaptureToCsv({ device: identity, records: [record(rawPacket()), record(rawPacket())] });
  assert.equal(csv.trimEnd().split('\n').length, 5);
  assert.match(csv, /1795502112992,12\.75,0,0,0,0,0\n1795502112992,12\.75,0,1,0,0,0/);
  assert.match(csv, /1795502112992,12\.75,1,0,0,0,0\n1795502112992,12\.75,1,1,0,0,0/);
});

test('development firmware CSV decodes only valid RX frames and preserves the original recording metadata', () => {
  const capture = {
    device: { name: 'R20_83D1', model: 'unknown', ...devIdentity },
    browserDeviceId: 'development-ring-browser-id',
    records: [
      record(createHopeRawStartPacket(), { direction: 'tx' }),
      record(rawPacket([-1, 2, -3, 4, -5, 6])),
    ],
  };
  const before = JSON.parse(JSON.stringify(capture));
  const csv = hopeRawCaptureToCsv(capture);
  assert.equal(csv, [
    'host_received_at_ms,host_elapsed_ms,packet_index,sample_in_packet,x_counts,y_counts,z_counts',
    '1795502112992,12.75,1,0,-1,2,-3',
    '1795502112992,12.75,1,1,4,-5,6',
    '',
  ].join('\n'));
  assert.deepEqual(capture, before);
  assert.equal(capture.device.firmwareRevision, 'HOPE_Vdev____260709');
});

test('CSV rejects unsupported identities and missing or invalid capture sources', () => {
  for (const capture of [
    null,
    {},
    { device: identity },
    { device: identity, records: {} },
    { device: null, records: [] },
    { device: { ...identity, firmwareRevision: 'RF20CA_2.00.02_260825' }, records: [record(rawPacket())] },
  ]) assert.throws(() => hopeRawCaptureToCsv(capture), /capture|firmware|identity/i);
});

test('CSV requires actual raw RX samples and directs the user to record the test', () => {
  for (const records of [
    [],
    [record(createHopeRawStartPacket(), { direction: 'tx' })],
    [record(rawPacket(), { hex: 'c9 garbage' })],
    [record(rawPacket(), { hex: 'c9 00 00 00 00 00 00 00 00 00 00 00 00 00 00 c9 trailing' })],
  ]) assert.throws(() => hopeRawCaptureToCsv({ device: identity, records }), /start.*recording.*test/i);
});

test('CSV refuses missing, nonfinite or nonnumeric host timestamps on valid raw frames', () => {
  for (const overrides of [
    { receivedAt: NaN },
    { elapsedMs: Infinity },
    { receivedAt: '=1+1' },
    { elapsedMs: undefined },
  ]) assert.throws(() => hopeRawCaptureToCsv({ device: identity, records: [record(rawPacket(), overrides)] }), /timestamp/i);
});
