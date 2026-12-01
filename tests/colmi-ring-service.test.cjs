// Run with: node tests/colmi-ring-service.test.cjs
// Node 24 also supports: node --test --test-isolation=none tests/colmi-ring-service.test.cjs
// Compile the existing TypeScript in memory; no Bluetooth hardware or test packages needed.
/* eslint-disable @typescript-eslint/no-require-imports -- CommonJS node:test harness loads TypeScript without extra dependencies. */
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
  loaded.require = (specifier) => specifier.startsWith('.')
    ? loadTypeScript(path.resolve(path.dirname(filename), `${specifier}.ts`))
    : standardRequire(specifier);
  modules.set(filename, loaded);
  const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  });
  loaded._compile(outputText, filename);
  return loaded.exports;
}

const { ColmiRingService } = loadTypeScript(path.resolve(__dirname, '../lib/colmi-ring-service.ts'));
const { COLMI_BLE_CONFIG, DEVICE_INFO_CONFIG, createRingRequestOptions, makePacket } = loadTypeScript(path.resolve(__dirname, '../lib/constants.ts'));
const { hopeRawCaptureToCsv } = loadTypeScript(path.resolve(__dirname, '../lib/hope-raw-protocol.ts'));
const { HOPE_IMU_REVISION, hopeImuCaptureToCsv } = loadTypeScript(path.resolve(__dirname, '../lib/hope-imu-protocol.ts'));

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function mockRing(t, {
  properties = { write: true, writeWithoutResponse: false },
  cancel = false,
  name = 'R02_TEST',
  metadata = null,
  missingWrite = false,
  missingNotify = false,
  missingService = false,
  notifyProperties = { notify: true, indicate: false },
  forgetSupported = false,
} = {}) {
  const priorNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  let selections = 0;
  let connects = 0;
  let forgetCalls = 0;
  const sessions = [];
  const requests = [];
  const device = new EventTarget();
  device.id = 'mock-browser-device-id';
  device.name = name;
  if (forgetSupported) device.forget = async () => { forgetCalls++; };
  const gatt = {
    connected: false,
    async connect() {
      connects++;
      this.connected = true;
      const writes = [];
      const notification = new EventTarget();
      notification.properties = notifyProperties;
      notification.startNotifications = async () => notification;
      notification.stopNotifications = async () => notification;
      const characteristic = {
        properties,
        writeValue: async (data) => { writes.push({ mode: 'legacy', data: Array.from(data) }); },
        writeValueWithResponse: async (data) => { writes.push({ mode: 'response', data: Array.from(data) }); },
        writeValueWithoutResponse: async (data) => { writes.push({ mode: 'no-response', data: Array.from(data) }); },
      };
      const service = {
        async getCharacteristic(uuid) {
          if (uuid === COLMI_BLE_CONFIG.writeCharacteristicUUID && !missingWrite) return characteristic;
          if (uuid === COLMI_BLE_CONFIG.notifyCharacteristicUUID && !missingNotify) return notification;
          if (missingWrite || missingNotify) throw new DOMException(`No characteristic ${uuid}`, 'NotFoundError');
          throw new Error(`Unexpected characteristic ${uuid}`);
        },
      };
      this.getPrimaryService = async (uuid) => {
        if (uuid === DEVICE_INFO_CONFIG.serviceUUID) {
          if (!metadata) throw new DOMException('Device Information is not present', 'NotFoundError');
          return {
            async getCharacteristic(characteristicUUID) {
              const values = {
                '00002a27-0000-1000-8000-00805f9b34fb': metadata.hardwareRevision,
                '00002a26-0000-1000-8000-00805f9b34fb': metadata.firmwareRevision,
                '00002a28-0000-1000-8000-00805f9b34fb': metadata.softwareRevision,
              };
              const value = values[characteristicUUID];
              if (value === undefined) throw new DOMException('Optional revision is not present', 'NotFoundError');
              return { async readValue() { return new DataView(new TextEncoder().encode(value).buffer); } };
            },
          };
        }
        assert.equal(uuid, COLMI_BLE_CONFIG.serviceUUID);
        if (missingService) throw new DOMException(`No Qring UART service ${uuid}`, 'NotFoundError');
        return service;
      };
      sessions.push({ characteristic, notification, writes, service });
      return this;
    },
    disconnect() {
      this.connected = false;
      device.dispatchEvent(new Event('gattserverdisconnected'));
    },
  };
  device.gatt = gatt;
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { userAgent: 'MockChrome/142.0', platform: 'MacIntel', bluetooth: { async requestDevice(options) {
      selections++;
      requests.push(options);
      if (cancel) throw new DOMException('User cancelled device selection', 'NotFoundError');
      return device;
    } } },
  });
  const service = new ColmiRingService();
  t.after(async () => {
    await service.disconnect();
    if (priorNavigator) Object.defineProperty(globalThis, 'navigator', priorNavigator);
    else delete globalThis.navigator;
  });
  return {
    service, device, sessions, requests,
    get selections() { return selections; },
    get connects() { return connects; },
    get forgetCalls() { return forgetCalls; },
    drop() { gatt.disconnect(); },
    battery(sessionIndex = sessions.length - 1) {
      const characteristic = sessions[sessionIndex].notification;
      characteristic.value = new DataView(makePacket(3, new Uint8Array([84, 0])).buffer);
      characteristic.dispatchEvent(new Event('characteristicvaluechanged'));
    },
  };
}

function chooserAcceptsName(options, name) {
  return options.acceptAllDevices === true || options.filters.some(filter =>
    filter.name === name || (filter.namePrefix !== undefined && name.startsWith(filter.namePrefix)));
}

function emitPacket(ring, packet) {
  const characteristic = ring.sessions.at(-1).notification;
  characteristic.value = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
  characteristic.dispatchEvent(new Event('characteristicvaluechanged'));
}

async function flushMicrotasks() {
  for (let index = 0; index < 30; index++) await Promise.resolve();
}

const hopeMetadata = { hardwareRevision: 'RF20_V2.0', firmwareRevision: 'HOPE_V1.1____260709' };

function hopeFrame(values = [1, -2, 32767, -32768, 0, 1234]) {
  const payload = new Uint8Array(12);
  const view = new DataView(payload.buffer);
  values.forEach((value, index) => view.setInt16(index * 2, value, true));
  return makePacket(0xc9, payload);
}

function imuMetadataFrame() {
  return makePacket(0xd1, Uint8Array.of(1, 0x6c, 0x4c, 0x4c, 0x44, 0x46, 0x20, 0xa8, 0x61, 0, 0, 104, 0, 7));
}
function imuFrames(sequence = 0, ticks = 1000) {
  const a = new Uint8Array(14); const b = new Uint8Array(14);
  const av = new DataView(a.buffer); const bv = new DataView(b.buffer);
  a[0] = 0x10; b[0] = 0x11;
  av.setUint32(1, sequence, true); bv.setUint32(1, sequence, true);
  av.setUint32(5, ticks, true); av.setInt16(9, -100, true); av.setInt16(11, 200, true);
  [300, -400, 500, -600].forEach((value, index) => bv.setInt16(5 + index * 2, value, true));
  return [makePacket(0xd0, a), makePacket(0xd0, b)];
}

test('IMU research firmware sends C964 and exports genuine six-axis records only after metadata', async (t) => {
  const ring = mockRing(t, { name: 'HOPE Ring', metadata: { ...hopeMetadata, firmwareRevision: HOPE_IMU_REVISION } });
  await ring.service.connect();
  assert.equal(ring.service.supportsHopeRawMotion(), true);
  assert.equal(ring.service.supportsHopeImuMotion(), true);
  assert.equal(ring.service.isRawDataSupported(), false);
  const legacy = []; const health = [];
  await ring.service.startNotifications(value => health.push(value), value => legacy.push(value));
  ring.service.startPacketCapture();
  await ring.service.startHopeRawMotion();
  assert.deepEqual(ring.sessions[0].writes.map(write => write.data.slice(0, 2)), [[0xc9, 0], [0xc9, 100]]);
  for (const frame of imuFrames()) emitPacket(ring, frame);
  assert.equal(ring.service.getHopeImuStatus().sampleCount, 0);
  emitPacket(ring, imuMetadataFrame());
  for (const frame of imuFrames()) emitPacket(ring, frame);
  assert.equal(ring.service.getHopeRawStatus().state, 'streaming');
  assert.equal(ring.service.getHopeImuStatus().lastSample.gxRaw, -400);
  assert.equal(ring.service.getHopeImuStatus().lastSample.deviceTimeUs, 25000);
  assert.equal(ring.service.getConnectionDiagnostics().hopeImu.metadata.sampleRateHz, 104);
  assert.equal(legacy.length, 0); assert.equal(health.length, 0);
  assert.match(hopeImuCaptureToCsv(ring.service.exportPacketCapture()), /-100,200,300,-400,500,-600/);
  await ring.service.stopHopeRawMotion();
  assert.deepEqual(ring.sessions[0].writes.at(-1).data.slice(0, 2), [0xc9, 0]);
});

test('IMU partial samples cannot span reconnect and the stream never automatically resumes', async (t) => {
  const ring = mockRing(t, { metadata: { ...hopeMetadata, firmwareRevision: HOPE_IMU_REVISION } });
  await ring.service.connect(); await ring.service.startHopeRawMotion();
  emitPacket(ring, imuMetadataFrame()); emitPacket(ring, imuFrames()[0]);
  ring.drop(); await ring.service.reconnect();
  assert.deepEqual(ring.sessions[1].writes.map(write => write.data.slice(0, 2)), [[0xc9, 0]]);
  emitPacket(ring, imuFrames()[1]);
  assert.equal(ring.service.getHopeImuStatus().sampleCount, 0);
  assert.equal(ring.service.getHopeImuStatus().metadata, null);
  assert.equal(ring.service.getHopeRawStatus().state, 'idle');
});

test('HOPE starts once using stop then start, and counts two native samples without legacy callbacks', async (t) => {
  const ring = mockRing(t, { name: 'COLMI AERO', metadata: hopeMetadata });
  await ring.service.connect();
  assert.equal(ring.service.supportsHopeRawMotion(), true);
  const health = [];
  const legacyMotion = [];
  await ring.service.startNotifications(data => health.push(data), data => legacyMotion.push(data));
  ring.service.startPacketCapture();
  await Promise.all([ring.service.startHopeRawMotion(), ring.service.startHopeRawMotion()]);
  await ring.service.startHopeRawMotion();
  assert.deepEqual(ring.sessions[0].writes.map(value => value.data.slice(0, 2)), [[0xc9, 0], [0xc9, 99]]);
  assert.equal(ring.service.getHopeRawStatus().state, 'waiting');
  emitPacket(ring, hopeFrame());
  assert.deepEqual(ring.service.getHopeRawStatus().lastSamples, [
    { x: 1, y: -2, z: 32767 }, { x: -32768, y: 0, z: 1234 },
  ]);
  assert.equal(ring.service.getHopeRawStatus().sampleCount, 2);
  assert.equal(ring.service.getHopeRawStatus().state, 'streaming');
  const invalid = hopeFrame();
  invalid[15] ^= 1;
  emitPacket(ring, invalid);
  ring.battery();
  assert.equal(ring.service.getHopeRawStatus().sampleCount, 2);
  assert.deepEqual(health.map(data => data.battery), [84]);
  assert.equal(legacyMotion.length, 0);
  assert.equal(ring.service.exportPacketCapture().records.length, 5);
  await ring.service.stopHopeRawMotion();
  assert.equal(ring.service.getHopeRawStatus().state, 'idle');
  assert.deepEqual(ring.sessions[0].writes.at(-1).data.slice(0, 2), [0xc9, 0]);
});

test('HOPE raw mode never sends commands to an unmatched firmware or interprets its C9 samples', async (t) => {
  const ring = mockRing(t, { name: 'COLMI AERO', metadata: { ...hopeMetadata, hardwareRevision: 'RF20CA_V2.0' } });
  await ring.service.connect();
  assert.equal(ring.service.supportsHopeRawMotion(), false);
  await assert.rejects(ring.service.startHopeRawMotion(), /firmware|verified|support/i);
  emitPacket(ring, hopeFrame());
  assert.equal(ring.service.getHopeRawStatus().packetCount, 0);
  assert.equal(ring.sessions[0].writes.length, 0);
});

test('a renamed HOPE ring cannot inherit the legacy A1 command or g decoder', async (t) => {
  const ring = mockRing(t, { name: 'R02_TEST', metadata: hopeMetadata });
  await ring.service.connect();
  assert.equal(ring.service.supportsHopeRawMotion(), true);
  assert.equal(ring.service.isRawDataSupported(), false);
  await assert.rejects(ring.service.startRawDataMode(), /raw|verified/i);
  assert.equal(ring.sessions[0].writes.length, 0);
});

test('an unknown-model R20 development ring can start, record and export inspected C9 without legacy motion', async (t) => {
  const metadata = { hardwareRevision: 'RF20_V2.0', firmwareRevision: 'HOPE_Vdev____260709' };
  const ring = mockRing(t, { name: 'R20_83D1', metadata });
  assert.equal(await ring.service.connect({ model: 'auto', discovery: 'all' }), true);
  assert.equal(ring.service.getDeviceInfo().model, 'unknown');
  assert.equal(ring.service.supportsHopeRawMotion(), true);
  assert.equal(ring.service.isRawDataSupported(), false);
  const legacyMotion = [];
  const health = [];
  await ring.service.startNotifications(data => health.push(data), data => legacyMotion.push(data));
  ring.service.startPacketCapture();
  await ring.service.startHopeRawMotion();
  assert.deepEqual(ring.sessions[0].writes.map(write => write.data.slice(0, 2)), [[0xc9, 0], [0xc9, 99]]);
  assert.equal(ring.service.getHopeRawStatus().state, 'waiting');
  emitPacket(ring, hopeFrame([-1, 2, -3, 4, -5, 6]));
  assert.equal(ring.service.getHopeRawStatus().state, 'streaming');
  assert.equal(ring.service.getHopeRawStatus().sampleCount, 2);
  assert.deepEqual(ring.service.getHopeRawStatus().lastSamples, [{ x: -1, y: 2, z: -3 }, { x: 4, y: -5, z: 6 }]);
  assert.equal(legacyMotion.length, 0);
  assert.equal(health.length, 0);
  await assert.rejects(ring.service.startRawDataMode(), /raw|verified/i);
  await ring.service.stopHopeRawMotion();
  ring.service.stopPacketCapture();
  const capture = ring.service.exportPacketCapture();
  assert.deepEqual(capture.device, { name: 'R20_83D1', model: 'unknown', ...metadata, softwareRevision: null });
  assert.deepEqual(capture.records.map(record => record.direction), ['tx', 'tx', 'rx', 'tx']);
  const rows = hopeRawCaptureToCsv(capture).trimEnd().split('\n');
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[1].split(',').slice(2), ['2', '0', '-1', '2', '-3']);
  assert.deepEqual(rows[2].split(',').slice(2), ['2', '1', '4', '-5', '6']);
  assert.equal(ring.service.getHopeRawStatus().state, 'idle');
});

test('HOPE waits for an in-flight measurement start before stopping it', async (t) => {
  const ring = mockRing(t, { name: 'COLMI AERO', metadata: hopeMetadata });
  await ring.service.connect();
  const session = ring.sessions[0];
  const gate = deferred();
  const begun = deferred();
  session.characteristic.writeValueWithResponse = async data => {
    session.writes.push({ mode: 'response', data: Array.from(data) });
    if (data[0] === 0x69) { begun.resolve(); await gate.promise; }
  };
  const healthStarting = ring.service.startRealTimeHeartRate();
  await begun.promise;
  const rawStarting = ring.service.startHopeRawMotion();
  await flushMicrotasks();
  assert.equal(session.writes.length, 1);
  gate.resolve();
  await Promise.all([healthStarting, rawStarting]);
  assert.deepEqual(session.writes.map(value => value.data.slice(0, 2)), [[0x69, 1], [0x6a, 1], [0xc9, 0], [0xc9, 99]]);
  assert.equal(ring.service.isHeartRateMonitoring(), false);
});

test('HOPE passive packets preserve native sample order and never claim a requested stream', async (t) => {
  const ring = mockRing(t, { name: 'COLMI AERO', metadata: hopeMetadata });
  await ring.service.connect();
  const storage = new Uint8Array(32).fill(0xee);
  storage.set(hopeFrame(), 7);
  emitPacket(ring, storage.subarray(7, 23));
  const snapshot = ring.service.getHopeRawStatus();
  assert.equal(snapshot.state, 'idle');
  assert.equal(snapshot.packetCount, 1);
  assert.equal(snapshot.sampleCount, 2);
  assert.equal(typeof snapshot.lastPacketAt, 'number');
  snapshot.lastSamples[0].x = 9999;
  assert.equal(ring.service.getHopeRawStatus().lastSamples[0].x, 1);
  assert.equal(ring.service.getRawDataMode(), false);
  assert.equal(ring.sessions[0].writes.length, 0);
});

test('HOPE stops game and health measurements before its raw test and blocks overlapping starts', async (t) => {
  const ring = mockRing(t, { name: 'COLMI AERO', metadata: hopeMetadata });
  await ring.service.connect();
  const session = answerGestureQueries(ring, { mode: 2, strength: 9 });
  await ring.service.startGameMode();
  await ring.service.startRealTimeHeartRate();
  await ring.service.startRealTimeSpO2();
  const before = session.writes.length;
  await ring.service.startHopeRawMotion();
  assert.deepEqual(session.writes.slice(before).map(value => value.data.slice(0, 5)), [
    [0x3b, 2, 1, 2, 9], [0x6a, 1, 0, 0, 0], [0x6a, 3, 0, 0, 0],
    [0xc9, 0, 0, 0, 0], [0xc9, 99, 0, 0, 0],
  ]);
  assert.equal(ring.service.isHeartRateMonitoring(), false);
  assert.equal(ring.service.isSpO2Monitoring(), false);
  await assert.rejects(ring.service.startGameMode(), /stop HOPE/i);
  await assert.rejects(ring.service.startRealTimeHeartRate(), /stop HOPE/i);
  await assert.rejects(ring.service.startRealTimeSpO2(), /stop HOPE/i);
  assert.equal(session.writes.some(value => value.data[0] === 0xa1), false);
});

for (const [profileName, name, metadata] of [
  ['V1.1', 'COLMI AERO', hopeMetadata],
  ['Vdev', 'R20_83D1', { ...hopeMetadata, firmwareRevision: 'HOPE_Vdev____260709' }],
]) {
  test(`HOPE ${profileName} auto-stop is bounded to 30 seconds and generic Stop All uses C9 00`, async (t) => {
    const ring = mockRing(t, { name, metadata });
    await ring.service.connect();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    await ring.service.startHopeRawMotion();
    t.mock.timers.tick(29999);
    await flushMicrotasks();
    assert.equal(ring.sessions[0].writes.length, 2);
    t.mock.timers.tick(1);
    await flushMicrotasks();
    assert.equal(ring.service.getHopeRawStatus().state, 'idle');
    assert.deepEqual(ring.sessions[0].writes.at(-1).data.slice(0, 2), [0xc9, 0]);
    t.mock.timers.tick(60000);
    await flushMicrotasks();
    assert.equal(ring.sessions[0].writes.length, 3);
    await ring.service.startHopeRawMotion();
    assert.equal(ring.service.getRawDataMode(), true);
    await ring.service.stopRawDataMode();
    assert.equal(ring.service.getRawDataMode(), false);
    assert.deepEqual(ring.sessions[0].writes.at(-1).data.slice(0, 2), [0xc9, 0]);
  });
}

test('HOPE disconnect stops the test before closing GATT', async (t) => {
  const ring = mockRing(t, { name: 'COLMI AERO', metadata: hopeMetadata });
  await ring.service.connect();
  await ring.service.startHopeRawMotion();
  await ring.service.disconnect();
  assert.deepEqual(ring.sessions[0].writes.map(value => value.data.slice(0, 2)), [[0xc9, 0], [0xc9, 99], [0xc9, 0]]);
  assert.equal(ring.service.getHopeRawStatus().state, 'idle');
  assert.equal(ring.service.isConnected(), false);
});

test('HOPE lost link is stopped on reconnect before health commands and never auto-resumes', async (t) => {
  const ring = mockRing(t, { name: 'COLMI AERO', metadata: hopeMetadata });
  await ring.service.connect();
  await ring.service.startHopeRawMotion();
  ring.drop();
  assert.equal(ring.service.getHopeRawStatus().state, 'stop-pending');
  assert.equal(await ring.service.reconnect(), true);
  await ring.service.requestBattery();
  assert.deepEqual(ring.sessions[1].writes.map(value => value.data.slice(0, 2)), [[0xc9, 0], [3, 0]]);
  assert.equal(ring.service.getHopeRawStatus().state, 'idle');
});

test('HOPE a failed stop blocks ordinary writes until an idempotent stop succeeds', async (t) => {
  const ring = mockRing(t, { name: 'COLMI AERO', metadata: hopeMetadata });
  await ring.service.connect();
  await ring.service.startHopeRawMotion();
  const session = ring.sessions[0];
  const write = session.characteristic.writeValueWithResponse;
  session.characteristic.writeValueWithResponse = async () => { throw new Error('Ambiguous stop delivery'); };
  await assert.rejects(ring.service.stopHopeRawMotion(), /Ambiguous stop/);
  assert.equal(ring.service.getHopeRawStatus().state, 'stop-pending');
  await assert.rejects(ring.service.requestBattery(), /stop previous HOPE/i);
  await assert.rejects(ring.service.startHopeRawMotion(), /stop.*previous/i);
  session.characteristic.writeValueWithResponse = write;
  await ring.service.stopHopeRawMotion();
  await ring.service.requestBattery();
  assert.deepEqual(session.writes.slice(-2).map(value => value.data.slice(0, 2)), [[0xc9, 0], [3, 0]]);
});

test('HOPE an ambiguous enable failure retains a stop and never releases queued ordinary writes', async (t) => {
  const ring = mockRing(t, { name: 'COLMI AERO', metadata: hopeMetadata });
  await ring.service.connect();
  const session = ring.sessions[0];
  const gate = deferred();
  const begun = deferred();
  const write = session.characteristic.writeValueWithResponse;
  session.characteristic.writeValueWithResponse = async data => {
    await write(data);
    if (data[0] === 0xc9 && data[1] === 99) {
      begun.resolve();
      await gate.promise;
      throw new Error('Enable may have reached the ring');
    }
  };
  const starting = assert.rejects(ring.service.startHopeRawMotion(), /may have reached/);
  await begun.promise;
  const battery = assert.rejects(ring.service.requestBattery(), /stop previous HOPE/i);
  gate.resolve();
  await Promise.all([starting, battery]);
  assert.equal(ring.service.getHopeRawStatus().state, 'stop-pending');
  assert.deepEqual(session.writes.map(value => value.data.slice(0, 2)), [[0xc9, 0], [0xc9, 99]]);
  session.characteristic.writeValueWithResponse = write;
  await ring.service.stopHopeRawMotion();
  assert.equal(ring.service.getHopeRawStatus().state, 'idle');
  assert.deepEqual(session.writes.at(-1).data.slice(0, 2), [0xc9, 0]);
});

test('HOPE cancellation while reset is queued prevents the toggling enable', async (t) => {
  const ring = mockRing(t, { name: 'COLMI AERO', metadata: hopeMetadata });
  await ring.service.connect();
  const session = ring.sessions[0];
  const gate = deferred();
  const begun = deferred();
  session.characteristic.writeValueWithResponse = async data => {
    session.writes.push({ mode: 'response', data: Array.from(data) });
    if (data[0] === 3) { begun.resolve(); await gate.promise; }
  };
  const battery = ring.service.requestBattery();
  await begun.promise;
  const starting = assert.rejects(ring.service.startHopeRawMotion(), /cancel/i);
  await flushMicrotasks();
  const stopping = ring.service.stopHopeRawMotion();
  gate.resolve();
  await Promise.all([battery, starting, stopping]);
  assert.equal(session.writes.some(value => value.data[0] === 0xc9 && value.data[1] === 99), false);
  assert.equal(ring.service.getHopeRawStatus().state, 'idle');
});

test('HOPE failed reconnect stop cannot release a queued normal write', async (t) => {
  const ring = mockRing(t, { name: 'COLMI AERO', metadata: hopeMetadata });
  await ring.service.connect();
  await ring.service.startHopeRawMotion();
  ring.drop();
  const begun = deferred();
  const gate = deferred();
  const connect = ring.device.gatt.connect.bind(ring.device.gatt);
  ring.device.gatt.connect = async () => {
    const server = await connect();
    const session = ring.sessions.at(-1);
    session.characteristic.writeValueWithResponse = async data => {
      session.writes.push({ mode: 'response', data: Array.from(data) });
      begun.resolve();
      await gate.promise;
      throw new Error('Reconnect stop failed');
    };
    return server;
  };
  const reconnecting = ring.service.reconnect();
  await begun.promise;
  const battery = assert.rejects(ring.service.requestBattery(), /stop|lost|connect/i);
  gate.resolve();
  assert.equal(await reconnecting, false);
  await battery;
  assert.deepEqual(ring.sessions[1].writes.map(value => value.data.slice(0, 2)), [[0xc9, 0]]);
  assert.equal(ring.service.getHopeRawStatus().state, 'stop-pending');
});

function answerGestureQueries(ring, { mode = 2, strength = 9, capabilities = true } = {}) {
  const session = ring.sessions.at(-1);
  session.characteristic.writeValueWithResponse = async (data) => {
    const bytes = Array.from(data);
    session.writes.push({ mode: 'response', data: bytes });
    if (bytes[0] === 0x3c && capabilities) {
      emitPacket(ring, makePacket(0x3c, new Uint8Array([0, 0x80, 0x20, 0, 0, 0x20])));
    } else if (bytes[0] === 0x3b && bytes[1] === 1) {
      emitPacket(ring, makePacket(0x3b, new Uint8Array([1, 1, mode, strength])));
    }
  };
  return session;
}

test('packet capture is passive, preserves long offset notifications, and keeps health callbacks', async (t) => {
  const ring = mockRing(t, { name: 'COLMI AERO' });
  assert.throws(() => ring.service.startPacketCapture(), /connect/i);
  await ring.service.connect();
  let notifyStarts = 0;
  ring.sessions[0].notification.startNotifications = async () => { notifyStarts++; };
  ring.service.startPacketCapture();
  assert.equal(notifyStarts, 0);
  assert.equal(ring.sessions[0].writes.length, 0);
  const health = [];
  const motion = [];
  await ring.service.startNotifications(data => health.push(data), data => motion.push(data));
  const backing = new Uint8Array(78).fill(0xee);
  const frame = backing.subarray(7, 71);
  frame.set(Array.from({ length: 64 }, (_, index) => index));
  emitPacket(ring, frame);
  ring.battery();
  await ring.service.requestBattery();
  const capture = ring.service.exportPacketCapture();
  assert.equal(capture.schemaVersion, 1);
  assert.equal(capture.device.model, 'aero');
  assert.equal(capture.browserDeviceId, ring.device.id);
  assert.match(capture.timestampMeaning, /host/i);
  assert.equal(capture.records.length, 3);
  assert.equal(capture.records[0].hex.split(' ').length, 64);
  assert.ok(capture.records[0].hex.startsWith('00 01 02'));
  assert.equal(capture.records[2].direction, 'tx');
  assert.deepEqual(health.map(value => value.battery), [84]);
  assert.equal(motion.length, 0);
  ring.drop();
  assert.equal(ring.service.getPacketCaptureStatus().stopReason, 'disconnected');
  assert.equal(ring.service.exportPacketCapture().records.length, 3);
  capture.records.length = 0;
  assert.equal(ring.service.exportPacketCapture().records.length, 3);
});

test('capture records a failed attempted TX but excludes stale queued work', async (t) => {
  const ring = mockRing(t);
  await ring.service.connect();
  ring.service.startPacketCapture();
  ring.sessions[0].characteristic.writeValueWithResponse = async () => {
    throw new DOMException('Mock write failed', 'NetworkError');
  };
  await assert.rejects(ring.service.requestBattery(), /Network error/);
  const failed = ring.service.exportPacketCapture().records;
  assert.equal(failed.length, 1);
  assert.match(failed[0].error, /Mock write failed/);
  const gate = deferred();
  const begun = deferred();
  ring.sessions[0].characteristic.writeValueWithResponse = async () => { begun.resolve(); await gate.promise; };
  const first = ring.service.requestBattery().catch(() => {});
  await begun.promise;
  const stale = assert.rejects(ring.service.requestDetailedSteps());
  ring.drop();
  await ring.service.reconnect();
  ring.service.startPacketCapture();
  gate.resolve();
  await Promise.all([first, stale]);
  assert.equal(ring.service.exportPacketCapture().records.length, 0);
});

test('game mode queries receive synchronous replies before enable and restore exact strength', async (t) => {
  const ring = mockRing(t, { name: 'COLMI AERO' });
  await ring.service.connect();
  const session = answerGestureQueries(ring);
  const first = ring.service.startGameMode();
  const duplicate = ring.service.startGameMode();
  await Promise.all([first, duplicate]);
  assert.deepEqual(session.writes.map(value => value.data.slice(0, 5)), [
    [0x3c, 0, 0, 0, 0], [0x3b, 1, 1, 0, 0], [0x3b, 2, 1, 7, 1],
  ]);
  assert.equal(ring.service.getGestureStatus().state, 'active');
  await ring.service.stopGameMode();
  assert.deepEqual(session.writes.at(-1).data.slice(0, 5), [0x3b, 2, 1, 2, 9]);
  assert.equal(ring.service.getGestureStatus().state, 'idle');
});

test('gesture capability timeout never writes an enable command', async (t) => {
  const ring = mockRing(t, { name: 'COLMI AERO' });
  await ring.service.connect();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const rejected = assert.rejects(ring.service.startGameMode(), /timed out/i);
  await flushMicrotasks();
  t.mock.timers.tick(3001);
  await rejected;
  assert.deepEqual(ring.sessions[0].writes.map(value => value.data[0]), [0x3c]);
  assert.notEqual(ring.service.getGestureStatus().state, 'active');
});

test('gesture settings timeout never changes mode after successful capabilities', async (t) => {
  const ring = mockRing(t, { name: 'COLMI AERO' });
  await ring.service.connect();
  answerGestureQueries(ring);
  await ring.service.readGestureCapabilities();
  ring.sessions[0].characteristic.writeValueWithResponse = async data => {
    ring.sessions[0].writes.push({ mode: 'response', data: Array.from(data) });
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const rejected = assert.rejects(ring.service.startGameMode(), /timed out/i);
  await flushMicrotasks();
  t.mock.timers.tick(3001);
  await rejected;
  assert.equal(ring.sessions[0].writes.some(value => value.data[0] === 0x3b && value.data[1] === 2), false);
});

test('validated game events retain unsigned counters without becoming motion samples', async (t) => {
  const ring = mockRing(t, { name: 'COLMI AERO' });
  await ring.service.connect();
  const health = [];
  const motion = [];
  await ring.service.startNotifications(data => health.push(data), data => motion.push(data));
  const packet = makePacket(0xf3, new Uint8Array([0x25, 0xff, 0xff, 0xff, 0xfe]));
  emitPacket(ring, packet);
  emitPacket(ring, packet);
  const broken = packet.slice();
  broken[15] ^= 1;
  emitPacket(ring, broken);
  emitPacket(ring, packet.subarray(0, 15));
  const status = ring.service.getGestureStatus();
  assert.equal(status.eventsReceived, 2);
  assert.equal(status.lastCounter, 4294967294);
  assert.equal(typeof status.lastEventAt, 'number');
  assert.equal(motion.length, 0);
  ring.battery();
  assert.equal(health.at(-1).battery, 84);
});

test('captured RF20CA 0x29 events update gesture status without inventing a counter or IMU sample', async (t) => {
  const ring = mockRing(t, { name: 'COLMI AERO' });
  await ring.service.connect();
  const health = [];
  const motion = [];
  await ring.service.startNotifications(data => health.push(data), data => motion.push(data));
  ring.service.startPacketCapture();
  emitPacket(ring, makePacket(0x73, new Uint8Array([0x25, 0, 0, 0, 7])));
  assert.equal(ring.service.getGestureStatus().lastCounter, 7);

  const captured = Uint8Array.from([0x73, 0x29, ...Array(13).fill(0), 0x9c]);
  emitPacket(ring, captured);
  let status = ring.service.getGestureStatus();
  assert.equal(status.eventsReceived, 2);
  assert.equal(status.lastAction, 'game-event');
  assert.equal(status.lastCounter, null, 'The counterless event must not leave a stale 0x25 counter');
  assert.equal(typeof status.lastEventAt, 'number');

  emitPacket(ring, makePacket(0xf3, new Uint8Array([0x29])));
  const invalid = captured.slice();
  invalid[15] ^= 1;
  emitPacket(ring, invalid);
  status = ring.service.getGestureStatus();
  assert.equal(status.eventsReceived, 3);
  assert.equal(status.lastCounter, null);
  assert.equal(motion.length, 0);
  assert.equal(health.length, 0);
  assert.equal(ring.sessions[0].writes.length, 0);
  const frames = ring.service.exportPacketCapture().records;
  assert.equal(frames.length, 4, 'Raw capture preserves even the invalid notification');
  assert.equal(frames[1].direction, 'rx');
  assert.equal(frames[1].hex, '73 29 00 00 00 00 00 00 00 00 00 00 00 00 00 9c');
  assert.equal(frames[3].hex, '73 29 00 00 00 00 00 00 00 00 00 00 00 00 00 9d');
  ring.battery();
  assert.equal(health.at(-1).battery, 84);
  assert.equal(motion.length, 0);
});

test('explicit disconnect restores game settings before the GATT link closes', async (t) => {
  const ring = mockRing(t, { name: 'COLMI AERO' });
  await ring.service.connect();
  const session = answerGestureQueries(ring, { mode: 4, strength: 11 });
  await ring.service.startGameMode();
  await ring.service.disconnect();
  assert.deepEqual(session.writes.at(-1).data.slice(0, 5), [0x3b, 2, 1, 4, 11]);
  assert.equal(ring.service.getGestureStatus().state, 'idle');
  assert.equal(ring.service.isConnected(), false);
});

test('unexpected disconnection preserves restore settings until same-device reconnect', async (t) => {
  const ring = mockRing(t, { name: 'COLMI AERO' });
  await ring.service.connect();
  answerGestureQueries(ring, { mode: 5, strength: 13 });
  await ring.service.startGameMode();
  ring.drop();
  assert.equal(ring.service.getGestureStatus().state, 'restore-pending');
  assert.equal(await ring.service.reconnect(), true);
  assert.deepEqual(ring.sessions[1].writes[0].data.slice(0, 5), [0x3b, 2, 1, 5, 13]);
  assert.equal(ring.service.getGestureStatus().state, 'idle');
  await ring.service.requestBattery();
  assert.equal(ring.sessions[1].writes[1].data[0], 3);
});

test('an interrupted start cannot enable game mode after stop or reconnect', async (t) => {
  const ring = mockRing(t, { name: 'COLMI AERO' });
  await ring.service.connect();
  const attempt = assert.rejects(ring.service.startGameMode(), /cancel|disconnect|lost/i);
  await flushMicrotasks();
  await ring.service.stopGameMode();
  emitPacket(ring, makePacket(0x3c, new Uint8Array([0, 0x80, 0x20, 0, 0, 0x20])));
  await attempt;
  assert.equal(ring.sessions[0].writes.some(value => value.data[0] === 0x3b && value.data[1] === 2), false);
  assert.equal(ring.service.getGestureStatus().state, 'idle');
});

test('game diagnostics refuse unsupported ring models and skip mode writes when already game mode', async (t) => {
  await t.test('legacy ring', async (t) => {
    const ring = mockRing(t);
    await ring.service.connect();
    await assert.rejects(ring.service.startGameMode(), /AERO/i);
    assert.equal(ring.sessions[0].writes.length, 0);
  });
  await t.test('AERO already in game mode', async (t) => {
    const ring = mockRing(t, { name: 'COLMI AERO' });
    await ring.service.connect();
    const session = answerGestureQueries(ring, { mode: 7, strength: 21 });
    await ring.service.startGameMode();
    await ring.service.stopGameMode();
    assert.equal(session.writes.filter(value => value.data[0] === 0x3b && value.data[1] === 2).length, 0);
  });
});

test('30-second diagnostic timer restores settings once without enabling game mode again', async (t) => {
  const ring = mockRing(t, { name: 'COLMI AERO' });
  await ring.service.connect();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const session = answerGestureQueries(ring, { mode: 3, strength: 17 });
  await ring.service.startGameMode();
  t.mock.timers.tick(30000);
  await flushMicrotasks();
  assert.equal(ring.service.getGestureStatus().state, 'idle');
  assert.deepEqual(session.writes.at(-1).data.slice(0, 5), [0x3b, 2, 1, 3, 17]);
  const count = session.writes.length;
  t.mock.timers.tick(60000);
  await flushMicrotasks();
  assert.equal(session.writes.length, count);
});

test('failed restoration remains pending and can be retried while connected', async (t) => {
  const ring = mockRing(t, { name: 'COLMI AERO' });
  await ring.service.connect();
  const session = answerGestureQueries(ring, { mode: 6, strength: 14 });
  await ring.service.startGameMode();
  const original = session.characteristic.writeValueWithResponse;
  session.characteristic.writeValueWithResponse = async () => { throw new DOMException('Mock restore failed', 'NetworkError'); };
  await assert.rejects(ring.service.stopGameMode(), /Network error/);
  assert.equal(ring.service.getGestureStatus().state, 'restore-pending');
  assert.match(ring.service.getGestureStatus().error, /Network error/);
  await assert.rejects(ring.service.startGameMode(), /restore/i);
  session.characteristic.writeValueWithResponse = original;
  await ring.service.stopGameMode();
  assert.deepEqual(session.writes.at(-1).data.slice(0, 5), [0x3b, 2, 1, 6, 14]);
  assert.equal(ring.service.getGestureStatus().state, 'idle');
});

test('failed intentional-disconnect restoration survives selection of the same device', async (t) => {
  const ring = mockRing(t, { name: 'COLMI AERO' });
  await ring.service.connect();
  const session = answerGestureQueries(ring, { mode: 2, strength: 19 });
  await ring.service.startGameMode();
  session.characteristic.writeValueWithResponse = async () => { throw new Error('Mock disconnect restore failed'); };
  await ring.service.disconnect();
  assert.equal(ring.service.getGestureStatus().state, 'restore-pending');
  assert.equal(ring.service.isConnected(), false);
  assert.equal(await ring.service.connect(), true);
  assert.deepEqual(ring.sessions[1].writes[0].data.slice(0, 5), [0x3b, 2, 1, 2, 19]);
  assert.equal(ring.service.getGestureStatus().state, 'idle');
});

test('a failed reconnect restoration cannot release normal queued writes before cleanup', async (t) => {
  const ring = mockRing(t, { name: 'COLMI AERO' });
  await ring.service.connect();
  answerGestureQueries(ring, { mode: 2, strength: 19 });
  await ring.service.startGameMode();
  ring.drop();
  const begun = deferred();
  const gate = deferred();
  const connect = ring.device.gatt.connect.bind(ring.device.gatt);
  ring.device.gatt.connect = async () => {
    const server = await connect();
    const session = ring.sessions.at(-1);
    session.characteristic.writeValueWithResponse = async data => {
      session.writes.push({ mode: 'response', data: Array.from(data) });
      if (data[0] === 0x3b) {
        begun.resolve();
        await gate.promise;
        throw new Error('Mock reconnect restore failed');
      }
    };
    return server;
  };
  const reconnecting = ring.service.reconnect();
  await begun.promise;
  const battery = assert.rejects(ring.service.requestBattery(), /restore|lost|connect/i);
  gate.resolve();
  assert.equal(await reconnecting, false);
  await battery;
  assert.deepEqual(ring.sessions[1].writes.map(value => value.data[0]), [0x3b]);
  assert.equal(ring.service.getGestureStatus().state, 'restore-pending');
});

test('passive music events remain separate from unsigned game counters', async (t) => {
  const ring = mockRing(t, { name: 'COLMI AERO' });
  await ring.service.connect();
  emitPacket(ring, makePacket(0x73, new Uint8Array([0x25, 0xff, 0xff, 0xff, 0xff])));
  emitPacket(ring, makePacket(0x9d, new Uint8Array([3])));
  const status = ring.service.getGestureStatus();
  assert.equal(status.eventsReceived, 2);
  assert.equal(status.lastAction, 'next-track');
  assert.equal(status.lastCounter, 4294967295);
  assert.equal(ring.sessions[0].writes.length, 0);
  emitPacket(ring, makePacket(0x1d, new Uint8Array([0xff])));
  assert.equal(ring.service.getGestureStatus().eventsReceived, 2);
});

test('capability query deduplicates and its expired queued write never reaches GATT or capture', async (t) => {
  const ring = mockRing(t, { name: 'COLMI AERO' });
  await ring.service.connect();
  await ring.service.startNotifications(() => {});
  ring.service.startPacketCapture();
  const gate = deferred();
  const begun = deferred();
  ring.sessions[0].characteristic.writeValueWithResponse = async () => { begun.resolve(); await gate.promise; };
  const blocking = ring.service.requestBattery();
  await begun.promise;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = assert.rejects(ring.service.readGestureCapabilities(), /timed out/i);
  const second = assert.rejects(ring.service.readGestureCapabilities(), /timed out/i);
  await flushMicrotasks();
  t.mock.timers.tick(3001);
  await Promise.all([first, second]);
  gate.resolve();
  await blocking;
  await flushMicrotasks();
  const capture = ring.service.exportPacketCapture();
  assert.equal(capture.records.length, 1);
  assert.ok(capture.records[0].hex.startsWith('03 '));
});

test('stopping while an enable write is queued prevents that enable and restores prior settings', async (t) => {
  const ring = mockRing(t, { name: 'COLMI AERO' });
  await ring.service.connect();
  const session = answerGestureQueries(ring, { mode: 2, strength: 23 });
  await ring.service.readGestureCapabilities();
  const gate = deferred();
  const settingsSent = deferred();
  const write = session.characteristic.writeValueWithResponse;
  session.characteristic.writeValueWithResponse = async data => {
    await write(data);
    if (data[0] === 0x3b && data[1] === 1) {
      settingsSent.resolve();
      await gate.promise;
    }
  };
  const starting = assert.rejects(ring.service.startGameMode(), /cancel/i);
  await settingsSent.promise;
  await flushMicrotasks();
  const stopping = ring.service.stopGameMode();
  gate.resolve();
  await Promise.all([starting, stopping]);
  const modeWrites = session.writes.filter(value => value.data[0] === 0x3b && value.data[1] === 2);
  assert.deepEqual(modeWrites.map(value => value.data.slice(0, 5)), [[0x3b, 2, 1, 2, 23]]);
  assert.equal(ring.service.getGestureStatus().state, 'idle');
});

test('service-only discovery uses Qring service alternatives without name filters', () => {
  const options = createRingRequestOptions({ discovery: 'services' });
  assert.equal(options.acceptAllDevices, undefined);
  assert.ok(options.filters.length > 0);
  for (const filter of options.filters) {
    assert.equal(filter.name, undefined);
    assert.equal(filter.namePrefix, undefined);
    assert.equal(filter.services?.length, 1, 'Each service must be an alternative, not an AND requirement');
  }
  assert.deepEqual(options.filters.flatMap(filter => filter.services).sort(), [
    COLMI_BLE_CONFIG.serviceUUID,
    '0000fee7-0000-1000-8000-00805f9b34fb',
    '0000fe00-0000-1000-8000-00805f9b34fb',
    '0000fe01-0000-1000-8000-00805f9b34fb',
    '0000fe02-0000-1000-8000-00805f9b34fb',
  ].sort());
  assert.ok(options.optionalServices.includes(COLMI_BLE_CONFIG.serviceUUID));
  assert.ok(options.optionalServices.includes(DEVICE_INFO_CONFIG.serviceUUID));
});

test('cancelled discovery diagnostics preserve each requested scan mode without claiming a selected device', async (t) => {
  for (const discovery of ['filtered', 'all', 'services']) {
    await t.test(discovery, async (t) => {
      const ring = mockRing(t, { cancel: true });
      assert.equal(ring.service.getConnectionDiagnostics().connectionRequest, null);
      assert.equal(await ring.service.connect({ model: 'aero', discovery }), false);
      const diagnostics = ring.service.getConnectionDiagnostics();
      assert.deepEqual(diagnostics.connectionRequest, { model: 'aero', discovery });
      assert.equal(diagnostics.connectionStage, 'Selecting device');
      assert.equal(diagnostics.lastConnectionFailure.name, 'NotFoundError');
      assert.equal(diagnostics.browserDeviceId, null);
      assert.equal(diagnostics.device.name, '');
      assert.equal(ring.selections, 1);
      assert.equal(ring.connects, 0);
      assert.equal(ring.requests[0].acceptAllDevices === true, discovery === 'all');
      diagnostics.connectionRequest.discovery = 'changed snapshot';
      assert.equal(ring.service.getConnectionDiagnostics().connectionRequest.discovery, discovery);
    });
  }
});

test('unsupported-device GATT failure preserves the original failure stage and browser evidence', async (t) => {
  const ring = mockRing(t, { name: 'COLMI AERO', forgetSupported: true });
  let connectAttempts = 0;
  let serviceLookups = 0;
  ring.device.gatt.getPrimaryService = async () => { serviceLookups++; throw new Error('Unexpected service lookup'); };
  ring.device.gatt.connect = async () => {
    connectAttempts++;
    throw new DOMException('Unsupported device.', 'NetworkError');
  };
  assert.equal(await ring.service.connect(), false);
  assert.equal(connectAttempts, 1);
  assert.equal(serviceLookups, 0);
  assert.equal(ring.sessions.length, 0);
  assert.equal(ring.service.isConnected(), false);
  assert.equal(ring.selections, 1);
  const diagnostics = ring.service.getConnectionDiagnostics();
  assert.deepEqual(diagnostics.connectionRequest, { model: 'auto', discovery: 'filtered' });
  assert.equal(diagnostics.connectionStage, 'Connecting to ring');
  assert.deepEqual(diagnostics.lastConnectionFailure, {
    stage: 'Connecting to ring', name: 'NetworkError', message: 'Unsupported device.',
  });
  assert.equal(diagnostics.browserDeviceId, 'mock-browser-device-id');
  assert.equal(diagnostics.browser.userAgent, 'MockChrome/142.0');
  assert.equal(diagnostics.browser.platform, 'MacIntel');
  assert.equal(diagnostics.browser.bluetoothAvailable, true);
  assert.equal(diagnostics.forgetSupported, true);
  assert.match(diagnostics.lastConnectionError, /NetworkError: Unsupported device\./);
});

test('a failed selected device can be forgotten without opening another chooser', async (t) => {
  const ring = mockRing(t, { name: 'COLMI AERO', forgetSupported: true });
  ring.device.gatt.connect = async () => { throw new DOMException('Unsupported device.', 'NetworkError'); };
  assert.equal(await ring.service.connect(), false);
  assert.equal(await ring.service.forgetSelectedDevice(), true);
  assert.equal(ring.forgetCalls, 1);
  assert.equal(ring.device.gatt.connected, false);
  assert.equal(await ring.service.reconnect(), false);
  assert.equal(ring.selections, 1);
});

test('forgetting still clears the local selection when the browser cannot revoke permission', async (t) => {
  const ring = mockRing(t, { name: 'COLMI AERO' });
  assert.equal(await ring.service.connect(), true);
  assert.equal(ring.service.getConnectionDiagnostics().forgetSupported, false);
  assert.equal(await ring.service.forgetSelectedDevice(), false);
  assert.equal(ring.device.gatt.connected, false);
  assert.equal(ring.service.isConnected(), false);
  assert.equal(await ring.service.reconnect(), false);
  assert.equal(ring.selections, 1);
});

test('AERO uses Qring measurement parameters for heart rate and SpO2', async (t) => {
  const ring = mockRing(t, { name: 'COLMI AERO' });
  await ring.service.connect();
  await ring.service.startRealTimeHeartRate();
  await ring.service.startRealTimeSpO2();
  assert.deepEqual(ring.sessions[0].writes[0].data.slice(0, 3), [0x69, 0x01, 0x00]);
  assert.equal(ring.sessions[0].writes[0].data[15], 0x6a);
  assert.deepEqual(ring.sessions[0].writes[1].data.slice(0, 3), [0x69, 0x03, 0x25]);
  assert.equal(ring.sessions[0].writes[1].data[15], 0x91);
});

test('legacy R02 retains the existing heart-rate and SpO2 start parameters', async (t) => {
  const ring = mockRing(t);
  await ring.service.connect();
  await ring.service.startRealTimeHeartRate();
  await ring.service.startRealTimeSpO2();
  assert.deepEqual(ring.sessions[0].writes[0].data.slice(0, 3), [0x69, 0x01, 0x01]);
  assert.deepEqual(ring.sessions[0].writes[1].data.slice(0, 3), [0x69, 0x03, 0x01]);
});

test('AERO requests the Qring current-day step summary instead of interval history', async (t) => {
  const ring = mockRing(t, { name: 'COLMI AERO' });
  await ring.service.connect();
  await ring.service.requestSteps();
  assert.deepEqual(ring.sessions[0].writes[0].data, [0x48, ...Array(14).fill(0), 0x48]);
});

test('legacy R02 step refresh continues requesting its interval history', async (t) => {
  const ring = mockRing(t);
  await ring.service.connect();
  await ring.service.requestSteps();
  assert.equal(ring.sessions[0].writes[0].data[0], 0x43);
});

test('AERO decodes big-endian 24-bit current-day steps, including zero', async (t) => {
  const ring = mockRing(t, { name: 'COLMI AERO' });
  await ring.service.connect();
  const received = [];
  await ring.service.startNotifications(data => received.push(data));
  emitPacket(ring, makePacket(0x48, new Uint8Array([0x12, 0x34, 0x56])));
  assert.equal(received.at(-1)?.steps, 0x123456);
  emitPacket(ring, makePacket(0x48, new Uint8Array([0, 0, 0])));
  assert.equal(received.at(-1)?.steps, 0);
  assert.equal(received.length, 2);
});

test('invalid-checksum current-day steps cannot update AERO health data', async (t) => {
  const ring = mockRing(t, { name: 'COLMI AERO' });
  await ring.service.connect();
  const received = [];
  await ring.service.startNotifications(data => received.push(data));
  const packet = makePacket(0x48, new Uint8Array([0x12, 0x34, 0x56]));
  packet[15] ^= 1;
  emitPacket(ring, packet);
  assert.equal(received.length, 0);
});

for (const [type, key, value] of [[1, 'heartRate', 72], [3, 'spO2', 98], [6, 'heartRate', 74]]) {
  test(`AERO decodes Qring real-time reading type ${type} into ${key}`, async (t) => {
    const ring = mockRing(t, { name: 'COLMI AERO' });
    await ring.service.connect();
    const received = [];
    await ring.service.startNotifications(data => received.push(data));
    emitPacket(ring, makePacket(0x69, new Uint8Array([type, 0, value])));
    assert.equal(received.at(-1)?.[key], value);
  });
}

test('AERO accepts Qring high-bit heart-rate response commands', async (t) => {
  const ring = mockRing(t, { name: 'COLMI AERO' });
  await ring.service.connect();
  const received = [];
  await ring.service.startNotifications(data => received.push(data));
  emitPacket(ring, makePacket(0xe9, new Uint8Array([1, 0, 76])));
  assert.equal(received.at(-1)?.heartRate, 76);
});

test('AERO accepts Qring high-bit current-day step response commands', async (t) => {
  const ring = mockRing(t, { name: 'COLMI AERO' });
  await ring.service.connect();
  const received = [];
  await ring.service.startNotifications(data => received.push(data));
  emitPacket(ring, makePacket(0xc8, new Uint8Array([0x01, 0x23, 0x45])));
  assert.equal(received.at(-1)?.steps, 0x012345);
});

test('AERO high-bit heart-rate error responses cannot publish a measurement', async (t) => {
  const ring = mockRing(t, { name: 'COLMI AERO' });
  await ring.service.connect();
  const received = [];
  await ring.service.startNotifications(data => received.push(data));
  emitPacket(ring, makePacket(0xe9, new Uint8Array([1, 2, 76])));
  assert.equal(received.some(data => data.heartRate != null || data.spO2 != null), false);
});

test('AERO high-bit responses still require the original frame checksum', async (t) => {
  const ring = mockRing(t, { name: 'COLMI AERO' });
  await ring.service.connect();
  const received = [];
  await ring.service.startNotifications(data => received.push(data));
  for (const [command, payload] of [[0xe9, [1, 0, 76]], [0xc8, [0x01, 0x23, 0x45]]]) {
    const packet = makePacket(command, new Uint8Array(payload));
    packet[15] ^= 1;
    emitPacket(ring, packet);
  }
  assert.equal(received.length, 0);
});

test('legacy R02 retains its error handling for high-bit response commands', async (t) => {
  const ring = mockRing(t);
  await ring.service.connect();
  const received = [];
  await ring.service.startNotifications(data => received.push(data));
  emitPacket(ring, makePacket(0xe9, new Uint8Array([1, 0, 76])));
  emitPacket(ring, makePacket(0xc8, new Uint8Array([0x01, 0x23, 0x45])));
  assert.equal(received.length, 0);
});

test('filtered discovery includes AERO spelling variants and all existing R-series names', () => {
  const options = createRingRequestOptions();
  for (const name of ['AERO', 'AERO_7E12', 'AREO', 'COLMI AERO', 'Colmi AERO', 'colmi aero']) {
    assert.equal(chooserAcceptsName(options, name), true, `Chooser excludes ${name}`);
  }
  for (let model = 1; model <= 9; model++) {
    const prefix = `R${String(model).padStart(2, '0')}`;
    assert.equal(chooserAcceptsName(options, `${prefix}_TEST`), true);
    assert.equal(chooserAcceptsName(options, `COLMI ${prefix}`), true);
  }
  assert.ok(options.filters.some(filter => filter.services?.includes(COLMI_BLE_CONFIG.serviceUUID)));
  assert.ok(options.optionalServices.includes(COLMI_BLE_CONFIG.serviceUUID));
  assert.ok(options.optionalServices.includes(DEVICE_INFO_CONFIG.serviceUUID));
});

test('all-device discovery uses one chooser with both protocol services authorized', async (t) => {
  const ring = mockRing(t, { name: 'Personal ring' });
  assert.equal(await ring.service.connect({ discovery: 'all', model: 'aero' }), true);
  assert.equal(ring.requests.length, 1);
  assert.equal(ring.requests[0].acceptAllDevices, true);
  assert.equal(ring.requests[0].filters, undefined);
  assert.ok(ring.requests[0].optionalServices.includes(COLMI_BLE_CONFIG.serviceUUID));
  assert.ok(ring.requests[0].optionalServices.includes(DEVICE_INFO_CONFIG.serviceUUID));
  assert.equal(ring.service.getDeviceInfo().model, 'aero');
});

test('cancelling the all-device chooser never falls back to another permission request', async (t) => {
  const ring = mockRing(t, { cancel: true });
  assert.equal(await ring.service.connect({ discovery: 'all' }), false);
  assert.equal(ring.requests.length, 1);
  assert.equal(ring.requests[0].acceptAllDevices, true);
});

test('AERO connects over the common UART, reads revisions, receives battery and reconnects', async (t) => {
  const revisions = { hardwareRevision: 'AERO_HW_1', firmwareRevision: 'AERO_FW_1', softwareRevision: 'QRING_1' };
  const ring = mockRing(t, { name: 'COLMI AERO', metadata: revisions });
  assert.equal(await ring.service.connect(), true);
  assert.equal(chooserAcceptsName(ring.requests[0], ring.device.name), true);
  assert.deepEqual(ring.service.getDeviceInfo(), { name: 'COLMI AERO', model: 'aero', ...revisions });
  const received = [];
  await ring.service.startNotifications(data => received.push(data));
  await ring.service.requestBattery();
  ring.battery();
  assert.equal(received.at(-1).battery, 84);
  ring.drop();
  assert.equal(await ring.service.reconnect(), true);
  await ring.service.startNotifications(data => received.push(data));
  ring.battery();
  assert.equal(received.length, 2);
  assert.equal(ring.selections, 1);
  assert.equal(ring.connects, 2);
  await ring.service.requestBattery();
  assert.equal(ring.sessions[1].writes.length, 1);
});

test('missing optional Device Information does not prevent AERO connection', async (t) => {
  const ring = mockRing(t, { name: 'AREO_TEST' });
  assert.equal(await ring.service.connect(), true);
  assert.deepEqual(ring.service.getDeviceInfo(), {
    name: 'AREO_TEST', model: 'aero', hardwareRevision: null, firmwareRevision: null, softwareRevision: null,
  });
});

test('missing individual revision characteristics leave the other AERO metadata usable', async (t) => {
  const ring = mockRing(t, { name: 'AERO_TEST', metadata: { firmwareRevision: 'AERO_FW_ONLY' } });
  assert.equal(await ring.service.connect(), true);
  const info = ring.service.getDeviceInfo();
  assert.equal(info.firmwareRevision, 'AERO_FW_ONLY');
  assert.equal(info.hardwareRevision, null);
  assert.equal(info.softwareRevision, null);
});

test('AERO prefers response writes when the characteristic supports both modes', async (t) => {
  const ring = mockRing(t, { name: 'AERO_TEST', properties: { write: true, writeWithoutResponse: true } });
  await ring.service.connect();
  await ring.service.requestBattery();
  assert.equal(ring.sessions[0].writes[0].mode, 'response');
});

test('AERO uses no-response writes if that is the only advertised mode', async (t) => {
  const ring = mockRing(t, { name: 'AERO_TEST', properties: { write: false, writeWithoutResponse: true } });
  await ring.service.connect();
  await ring.service.requestBattery();
  assert.equal(ring.sessions[0].writes[0].mode, 'no-response');
});

test('R-series keeps no-response preference when both write modes are available', async (t) => {
  const ring = mockRing(t, { properties: { write: true, writeWithoutResponse: true } });
  await ring.service.connect();
  await ring.service.requestBattery();
  assert.equal(ring.sessions[0].writes[0].mode, 'no-response');
  assert.equal(ring.service.isRawDataSupported(), true);
});

test('AERO cannot send unverified legacy raw commands or decode its notifications as R02 motion', async (t) => {
  const ring = mockRing(t, { name: 'COLMI AERO' });
  await ring.service.connect();
  assert.equal(ring.service.isRawDataSupported(), false);
  await assert.rejects(ring.service.startRawDataMode(), /raw|accelerometer/i);
  assert.equal(ring.sessions[0].writes.length, 0);
  let rawCalls = 0;
  const received = [];
  await ring.service.startNotifications(data => received.push(data), () => rawCalls++);
  const characteristic = ring.sessions[0].notification;
  characteristic.value = new DataView(makePacket(0xa1, new Uint8Array([3, 1, 2, 3, 4, 5, 6])).buffer);
  characteristic.dispatchEvent(new Event('characteristicvaluechanged'));
  assert.equal(rawCalls, 0);
  assert.equal(received.some(data => data.accelerometer != null), false);
  assert.equal(ring.service.isConnected(), true);
});

test('AERO diagnostics retain bounded undecoded notifications and return detached snapshots', async (t) => {
  const ring = mockRing(t, { name: 'COLMI AERO' });
  await ring.service.connect();
  let rawCalls = 0;
  const received = [];
  await ring.service.startNotifications(data => received.push(data), () => rawCalls++);
  const characteristic = ring.sessions[0].notification;
  const startedAt = Date.now();
  for (let index = 0; index < 35; index++) {
    // A non-zero DataView offset ensures diagnostics export only the actual RX frame.
    const storage = new Uint8Array(68).fill(0xff);
    const frame = storage.subarray(2, 66);
    frame.fill(0);
    frame.set([0xa1, 0x03, index]);
    characteristic.value = new DataView(storage.buffer, 2, 64);
    characteristic.dispatchEvent(new Event('characteristicvaluechanged'));
  }
  const finishedAt = Date.now();
  assert.equal(rawCalls, 0);
  assert.equal(received.length, 0);
  const snapshot = ring.service.getConnectionDiagnostics();
  assert.equal(snapshot.connected, true);
  assert.equal(snapshot.device.model, 'aero');
  assert.equal(snapshot.recentNotifications.length, 32);
  assert.match(snapshot.recentNotifications[0].hex, /^a1 03 03 /);
  assert.match(snapshot.recentNotifications.at(-1).hex, /^a1 03 22 /);
  assert.equal(snapshot.recentNotifications[0].hex.split(' ').length, 64);
  for (const frame of snapshot.recentNotifications) {
    assert.ok(Number.isInteger(frame.receivedAt));
    assert.ok(frame.receivedAt >= startedAt && frame.receivedAt <= finishedAt);
  }
  snapshot.device.name = 'Mutated';
  snapshot.protocol.serviceUUID = 'Mutated';
  snapshot.writeProperties.write = false;
  snapshot.notifyProperties.notify = false;
  snapshot.recentNotifications[0].hex = 'Mutated';
  snapshot.recentNotifications.push({ hex: 'Mutated', receivedAt: 0 });
  const fresh = ring.service.getConnectionDiagnostics();
  assert.equal(fresh.device.name, 'COLMI AERO');
  assert.equal(fresh.protocol.serviceUUID, COLMI_BLE_CONFIG.serviceUUID);
  assert.equal(fresh.writeProperties.write, true);
  assert.equal(fresh.notifyProperties.notify, true);
  assert.equal(fresh.recentNotifications.length, 32);
  assert.match(fresh.recentNotifications[0].hex, /^a1 03 03 /);
});

test('unknown selected rings do not inherit the legacy raw sensor decoder', async (t) => {
  const ring = mockRing(t, { name: 'Personal ring' });
  await ring.service.connect({ discovery: 'all' });
  assert.equal(ring.service.getDeviceInfo().model, 'unknown');
  assert.equal(ring.service.isRawDataSupported(), false);
});

test('all-device selection can inspect an unnamed ring without claiming legacy raw support', async (t) => {
  const ring = mockRing(t, { name: '' });
  await ring.service.connect({ discovery: 'all' });
  assert.equal(ring.service.isConnected(), true);
  assert.equal(ring.service.getDeviceInfo().model, 'unknown');
  assert.equal(ring.service.isRawDataSupported(), false);
});

test('incompatible UART characteristics produce an actionable connection error', async (t) => {
  const ring = mockRing(t, { name: 'COLMI AERO', missingWrite: true });
  assert.equal(await ring.service.connect(), false);
  assert.equal(ring.service.isConnected(), false);
  assert.match(ring.service.getLastConnectionError(), /characteristic|service|protocol|UART/i);
});

test('a ring without the common UART reports its unsupported service instead of staying connected', async (t) => {
  const ring = mockRing(t, { name: 'Personal ring', missingService: true });
  assert.equal(await ring.service.connect({ discovery: 'all' }), false);
  assert.equal(ring.service.isConnected(), false);
  assert.equal(ring.device.gatt.connected, false);
  assert.match(ring.service.getLastConnectionError(), /service|protocol|UART/i);
});

test('a UART characteristic without a supported write mode cannot be marked connected', async (t) => {
  const ring = mockRing(t, { name: 'COLMI AERO', properties: { write: false, writeWithoutResponse: false } });
  assert.equal(await ring.service.connect(), false);
  assert.match(ring.service.getLastConnectionError(), /writ/i);
});

test('a UART characteristic without notifications or indications cannot be marked connected', async (t) => {
  const ring = mockRing(t, { name: 'COLMI AERO', notifyProperties: { notify: false, indicate: false } });
  assert.equal(await ring.service.connect(), false);
  assert.match(ring.service.getLastConnectionError(), /notif|indicat/i);
});

test('the common UART accepts an indication-only notification characteristic', async (t) => {
  const ring = mockRing(t, { name: 'COLMI AERO', notifyProperties: { notify: false, indicate: true } });
  assert.equal(await ring.service.connect(), true);
  const received = [];
  await ring.service.startNotifications(data => received.push(data));
  ring.battery();
  assert.equal(received[0].battery, 84);
});

test('cancelled selection does not open another chooser', async (t) => {
  const ring = mockRing(t, { cancel: true });
  assert.equal(await ring.service.connect(), false);
  assert.equal(ring.selections, 1);
});

test('reconnect reuses the authorized device and discovers fresh GATT characteristics', async (t) => {
  const ring = mockRing(t);
  assert.equal(await ring.service.connect(), true);
  ring.drop();
  assert.equal(ring.service.isConnected(), false);
  assert.equal(await ring.service.reconnect(), true);
  assert.equal(ring.selections, 1);
  assert.equal(ring.connects, 2);
  await ring.service.requestBattery();
  assert.equal(ring.sessions[0].writes.length, 0);
  assert.equal(ring.sessions[1].writes.length, 1);
});

test('explicit disconnect forgets the device and cannot reconnect in the background', async (t) => {
  const ring = mockRing(t);
  await ring.service.connect();
  await ring.service.disconnect();
  assert.equal(await ring.service.reconnect(), false);
  assert.equal(ring.connects, 1);
  assert.equal(ring.selections, 1);
});

test('disconnect during device selection cancels the pending connection', async (t) => {
  const ring = mockRing(t);
  const gate = deferred();
  navigator.bluetooth.requestDevice = async () => gate.promise;
  const pending = ring.service.connect();
  await ring.service.disconnect();
  gate.resolve(ring.device);
  assert.equal(await pending, false);
  assert.equal(ring.connects, 0);
  assert.equal(ring.service.isConnected(), false);
});

test('disconnect during GATT connect stops setup before discovering stale attributes', async (t) => {
  const ring = mockRing(t);
  await ring.service.connect();
  ring.drop();
  const gate = deferred();
  const started = deferred();
  const connect = ring.device.gatt.connect.bind(ring.device.gatt);
  let lookups = 0;
  ring.device.gatt.connect = async () => {
    started.resolve();
    await gate.promise;
    const server = await connect();
    const getPrimaryService = server.getPrimaryService;
    server.getPrimaryService = async (uuid) => { lookups++; return getPrimaryService(uuid); };
    return server;
  };
  const pending = ring.service.reconnect();
  await started.promise;
  await ring.service.disconnect();
  gate.resolve();
  assert.equal(await pending, false);
  assert.equal(ring.device.gatt.connected, false);
  assert.equal(lookups, 0);
  assert.equal(ring.service.isConnected(), false);
});

test('disconnect during service discovery stops later characteristic discovery', async (t) => {
  const ring = mockRing(t);
  await ring.service.connect();
  ring.drop();
  const gate = deferred();
  const started = deferred();
  const connect = ring.device.gatt.connect.bind(ring.device.gatt);
  let characteristicLookups = 0;
  ring.device.gatt.connect = async () => {
    const server = await connect();
    const oldService = ring.sessions.at(-1).service;
    const getCharacteristic = oldService.getCharacteristic;
    oldService.getCharacteristic = async (uuid) => {
      characteristicLookups++;
      return getCharacteristic(uuid);
    };
    server.getPrimaryService = async () => { started.resolve(); await gate.promise; return oldService; };
    return server;
  };
  const pending = ring.service.reconnect();
  await started.promise;
  await ring.service.disconnect();
  gate.resolve();
  assert.equal(await pending, false);
  assert.equal(characteristicLookups, 0);
  assert.equal(ring.service.isConnected(), false);
});

test('a failed reconnect retains the selected device for the next attempt', async (t) => {
  const ring = mockRing(t);
  await ring.service.connect();
  ring.drop();
  const connect = ring.device.gatt.connect.bind(ring.device.gatt);
  ring.device.gatt.connect = async () => { throw new DOMException('Device unavailable', 'NetworkError'); };
  assert.equal(await ring.service.reconnect(), false);
  ring.device.gatt.connect = connect;
  assert.equal(await ring.service.reconnect(), true);
  assert.equal(ring.selections, 1);
  assert.equal(ring.service.isConnected(), true);
});

test('simultaneous reconnect requests share one GATT setup attempt', async (t) => {
  const ring = mockRing(t);
  await ring.service.connect();
  ring.drop();
  const gate = deferred();
  const connect = ring.device.gatt.connect.bind(ring.device.gatt);
  let attempts = 0;
  ring.device.gatt.connect = async () => { attempts++; await gate.promise; return connect(); };
  const first = ring.service.reconnect();
  const second = ring.service.reconnect();
  gate.resolve();
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assert.equal(attempts, 1);
  assert.equal(ring.selections, 1);
});

test('replacing notification subscriptions delivers each packet once to the latest callback', async (t) => {
  const ring = mockRing(t);
  await ring.service.connect();
  let oldCalls = 0;
  const latest = [];
  await ring.service.startNotifications(() => oldCalls++);
  await ring.service.startNotifications((data) => latest.push(data));
  ring.battery();
  assert.equal(oldCalls, 0);
  assert.equal(latest.length, 1);
  assert.equal(latest[0].battery, 84);
});

test('disconnection clears raw mode and detaches old notification callbacks', async (t) => {
  const ring = mockRing(t);
  await ring.service.connect();
  let calls = 0;
  await ring.service.startNotifications(() => calls++);
  await ring.service.startRawDataMode();
  assert.equal(ring.service.getRawDataMode(), true);
  ring.drop();
  assert.equal(ring.service.getRawDataMode(), false);
  ring.battery(0);
  assert.equal(calls, 0);
  assert.equal(await ring.service.reconnect(), true);
  await ring.service.startNotifications(() => calls++);
  ring.battery();
  assert.equal(calls, 1);
});

for (const [properties, mode] of [
  [{ write: false, writeWithoutResponse: true }, 'no-response'],
  [{ write: true, writeWithoutResponse: false }, 'response'],
]) {
  test(`commands use the advertised ${mode} write type`, async (t) => {
    const ring = mockRing(t, { properties });
    await ring.service.connect();
    await ring.service.requestDetailedSteps(0);
    assert.equal(ring.sessions[0].writes.length, 1);
    assert.equal(ring.sessions[0].writes[0].mode, mode);
    assert.equal(ring.sessions[0].writes[0].data[0], 67);
  });
}

test('simultaneous commands wait for the previous GATT write', async (t) => {
  const ring = mockRing(t);
  await ring.service.connect();
  const gate = deferred();
  let active = 0;
  let maximum = 0;
  let calls = 0;
  const write = async () => {
    active++;
    maximum = Math.max(maximum, active);
    calls++;
    await gate.promise;
    active--;
  };
  Object.assign(ring.sessions[0].characteristic, {
    writeValue: write, writeValueWithResponse: write, writeValueWithoutResponse: write,
  });
  const first = ring.service.requestBattery();
  const second = ring.service.requestDetailedSteps();
  await new Promise(setImmediate);
  assert.equal(calls, 1);
  gate.resolve();
  await Promise.all([first, second]);
  assert.equal(maximum, 1);
  assert.equal(calls, 2);
});

test('a failed optional step request leaves notifications and later commands usable', async (t) => {
  const ring = mockRing(t);
  await ring.service.connect();
  const received = [];
  await ring.service.startNotifications((data) => received.push(data));
  const characteristic = ring.sessions[0].characteristic;
  const originals = {
    writeValue: characteristic.writeValue,
    writeValueWithResponse: characteristic.writeValueWithResponse,
    writeValueWithoutResponse: characteristic.writeValueWithoutResponse,
  };
  const fail = async () => { throw new DOMException('Unsupported write', 'NotSupportedError'); };
  Object.assign(characteristic, {
    writeValue: fail, writeValueWithResponse: fail, writeValueWithoutResponse: fail,
  });
  await assert.rejects(ring.service.requestDetailedSteps(), /not supported|unsupported/i);
  assert.equal(ring.service.isConnected(), true);
  ring.battery();
  assert.equal(received[0].battery, 84);
  Object.assign(characteristic, originals);
  await ring.service.requestBattery();
  assert.equal(ring.sessions[0].writes.length, 1);
});

test('queued commands from a lost connection cannot write into a new session', async (t) => {
  const ring = mockRing(t);
  await ring.service.connect();
  const gate = deferred();
  const started = deferred();
  const write = async () => { started.resolve(); await gate.promise; };
  Object.assign(ring.sessions[0].characteristic, {
    writeValue: write, writeValueWithResponse: write, writeValueWithoutResponse: write,
  });
  // The first in-flight write may finish or fail depending on browser timing.
  const first = ring.service.requestBattery().catch(() => {});
  await started.promise;
  const stale = assert.rejects(ring.service.requestDetailedSteps());
  ring.drop();
  assert.equal(await ring.service.reconnect(), true);
  gate.resolve();
  await Promise.all([first, stale]);
  assert.equal(ring.sessions[1].writes.length, 0);
  await ring.service.requestBattery();
  assert.equal(ring.sessions[1].writes.length, 1);
});
