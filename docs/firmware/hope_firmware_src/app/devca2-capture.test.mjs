import assert from 'node:assert/strict';
import { resolveObjectURL } from 'node:buffer';
import { readFile } from 'node:fs/promises';
import { setImmediate as settle } from 'node:timers/promises';
import test from 'node:test';
import { CH_FW, CH_HW, CH_NOTIFY, CH_WRITE, KEY, SVC_DIS, SVC_UART, frame } from './protocol.js';

// Exercise the real HTML controls, BLE notification handler, and both export
// destinations. Only the device, DOM, and elapsed time are test doubles.
const devCa = { hardware: 'RF20CA_V2.0', firmware: 'HOPE_Vdev_CA___260825' };
const html = await readFile(new URL('./index.html', import.meta.url), 'utf8');
let pageNumber = 0;

function axes(...values) {
  const bytes = new Uint8Array(values.length * 2);
  const view = new DataView(bytes.buffer);
  values.forEach((value, i) => view.setInt16(i * 2, value, true));
  return bytes;
}

function fixtureDevice(identity) {
  const device = Object.assign(new EventTarget(), { id: 'test-device', name: 'COLMI AERO' });
  const notify = Object.assign(new EventTarget(), { startNotifications: async () => {} });
  const writes = [];
  const pollReplies = [];
  function emit(key, payload) {
    const data = frame(key, payload);
    notify.value = new DataView(data.buffer);
    notify.dispatchEvent(new Event('characteristicvaluechanged'));
  }
  const write = {
    async writeValue(data) {
      const [key, sub] = data;
      writes.push([key, sub]);
      if (key === KEY.BATTERY || key === KEY.FEATURES) emit(key, []);
      if (key === 0xca && sub < 2) emit(key, [sub]);
      if (key === 0xca && sub === 2 && pollReplies.length) emit(key, pollReplies.shift());
    },
  };
  device.gatt = {
    connected: false,
    async connect() { this.connected = true; return this; },
    disconnect() { this.connected = false; device.dispatchEvent(new Event('gattserverdisconnected')); },
    async getPrimaryService(service) {
      assert.ok([SVC_DIS, SVC_UART].includes(service));
      return { async getCharacteristic(id) {
        if (id === CH_WRITE) return write;
        if (id === CH_NOTIFY) return notify;
        assert.ok(id === CH_HW || id === CH_FW);
        return { readValue: async () => new TextEncoder().encode(id === CH_HW ? identity.hardware : identity.firmware) };
      } };
    },
  };
  return { device, writes, pollReplies, emit };
}

async function openLab(t, identity = devCa) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.UTC(2026, 11, 1) });
  const start = Date.now();
  const ring = fixtureDevice(identity);
  const uploads = [], downloads = [];
  const element = () => ({
    textContent: '', disabled: false, childElementCount: 0, classList: { toggle() {}, remove() {}, add() {} },
    append() { this.childElementCount++; },
  });
  const elements = new Map(Array.from(html.matchAll(/\bid="([^"]+)"/g), ([, id]) => [id, element()]));
  const get = id => elements.get(id);
  const click = id => { assert.equal(get(id).disabled, false, `button ${id} is enabled`); return get(id).onclick(); };
  const document = {
    getElementById: get,
    querySelectorAll: () => [],
    createElement: tag => tag === 'a' ? {
      click() { downloads.push({ name: this.download, blob: resolveObjectURL(this.href) }); },
    } : element(),
  };
  const fetch = async (url, opts) => {
    if (url === 'fw/index.json') return { ok: false };
    assert.equal(url, '/capture');
    uploads.push({ name: opts.headers['X-Capture-Name'], csv: opts.body });
    return { ok: true, json: async () => ({ saved: `work/captures/${uploads.at(-1).name}` }) };
  };
  // Each test imports an isolated instance of the same browser entry module.
  const mocks = { document, fetch, window: {}, performance: { now: () => Date.now() - start },
    navigator: { bluetooth: { requestDevice: async () => ring.device } } };
  for (const [name, value] of Object.entries(mocks)) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    t.after(() => { if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete globalThis[name]; });
  }
  await import(`./app.js?test=${++pageNumber}`);
  assert.equal(get('capGyro').disabled, true);
  assert.equal(get('capAccelGyro').disabled, true);
  await click('connect');
  assert.equal(get('status').textContent, 'connected');
  return { ...ring, get, click, uploads, downloads };
}

// The command loop alternates timers, GATT promises, and notification callbacks.
async function until(t, ready) {
  for (let i = 0; i < 200; i++) {
    await settle();
    if (ready()) return;
    t.mock.timers.tick(25);
  }
  assert.fail('timed out waiting for the simulated ring');
}

async function endRecording(t, lab) {
  const stopping = lab.click('capStop');
  let done = false;
  const stopped = Promise.resolve(stopping).then(() => { done = true; });
  await until(t, () => done);
  await stopped;
}

async function savedRows(lab, kind, expectedHeader) {
  assert.equal(lab.uploads.length, 1);
  assert.equal(lab.downloads.length, 1);
  const [{ name, csv }] = lab.uploads;
  assert.ok(name.startsWith(`aero-${kind}-`) && name.endsWith('.csv'));
  assert.equal(lab.downloads[0].name, name);
  assert.equal(await lab.downloads[0].blob.text(), csv);
  const [header, ...lines] = csv.trimEnd().split('\n');
  assert.equal(header, expectedHeader);
  return lines.map(line => line.split(','));
}
const gyroHeader = 'host_elapsed_ms,gx_raw,gy_raw,gz_raw';
const combinedHeader = 'host_elapsed_ms,sensor,sample_in_packet,ax_raw,ay_raw,az_raw,gx_raw,gy_raw,gz_raw';

function observePoll() {
  const outcome = { state: 'pending' };
  window.aero.command(0xca, Uint8Array.of(2), 650, true).then(
    data => Object.assign(outcome, { state: 'received', data }),
    error => Object.assign(outcome, { state: 'failed', error })
  );
  return outcome;
}

test('gyro poll reply budget starts after the Bluetooth write completes', async t => {
  const lab = await openLab(t);
  let finishWrite;
  window.aero.state.write.writeValue = () => new Promise(resolve => { finishWrite = resolve; });
  const poll = observePoll();
  await settle();
  t.mock.timers.tick(900); // simulates a GATT operation longer than the entire reply timeout
  await settle();
  assert.equal(poll.state, 'pending');
  finishWrite();
  await settle();
  t.mock.timers.tick(640);
  lab.emit(0xca, axes(10, 20, -30));
  await settle();
  assert.equal(poll.state, 'received');
  assert.equal(poll.data[0], 10);
  assert.ok(window.aero.logBuf.some(line => line.includes('gyro poll write completed')));
});

test('an early gyro notification is retained while its Bluetooth write is still pending', async t => {
  const lab = await openLab(t);
  let finishWrite, failWrite;
  window.aero.state.write.writeValue = () => {
    lab.emit(0xca, axes(12, -6, 45));
    return new Promise((resolve, reject) => { finishWrite = resolve; failWrite = reject; });
  };
  const first = observePoll();
  await settle();
  assert.equal(first.state, 'pending');
  finishWrite();
  await settle();
  assert.equal(first.state, 'received');
  assert.equal(first.data[0], 12);
  const second = observePoll();
  await settle();
  failWrite(new Error('test write rejected'));
  await settle();
  assert.equal(second.state, 'failed');
  assert.match(second.error.message, /test write rejected/);
});

test('a stuck gyro poll write yields a transport error, independently of reply timeout', async t => {
  await openLab(t);
  let finishWrite;
  window.aero.state.write.writeValue = () => new Promise(resolve => { finishWrite = resolve; });
  const poll = observePoll();
  await settle();
  t.mock.timers.tick(3001);
  await settle();
  assert.equal(poll.state, 'failed');
  assert.match(poll.error.message, /write did not complete/i);
  assert.equal(window.aero.state.waiters.get(0xca)?.length ?? 0, 0);
  finishWrite();
  await settle();
  assert.ok(!window.aero.logBuf.some(line => line.includes('gyro poll write completed')));
});

test('disconnect after an early notification ends a pending gyro write immediately', async t => {
  const lab = await openLab(t);
  let finishWrite;
  window.aero.state.write.writeValue = () => {
    lab.emit(0xca, axes(12, 0, 0));
    return new Promise(resolve => { finishWrite = resolve; });
  };
  const poll = observePoll();
  await settle();
  lab.device.gatt.disconnect();
  await settle();
  assert.equal(poll.state, 'failed');
  assert.match(poll.error.message, /disconnect/i);
  finishWrite();
  t.mock.timers.tick(5000);
  await settle();
  assert.ok(!window.aero.logBuf.some(line => line.includes('gyro poll write completed')));
});

for (const identity of [
  { ...devCa, firmware: 'RF20CA_2.00.02_260825' },
  { ...devCa, hardware: 'RF20_V2.0' },
]) {
  test(`gyro capture unavailable for ${identity.hardware} / ${identity.firmware}`, async t => {
    const lab = await openLab(t, identity);
    for (const id of ['capGyro', 'capAccelGyro']) assert.equal(lab.get(id).disabled, true);
    assert.equal(lab.get('capAccel').disabled, false);
    assert.equal(lab.writes.some(([key]) => key === 0xca), false);
  });
}

test('gyro capture preserves signed, zero and EE-like measurements and excludes control ACKs', async t => {
  const lab = await openLab(t);
  lab.pollReplies.push(axes(-32768, 0, 32767), axes(0, 0, 0), axes(238, 0, 0));
  const started = lab.click('capGyro');
  await until(t, () => !lab.pollReplies.length);
  await started;
  await endRecording(t, lab);
  assert.deepEqual(lab.writes.filter(([key]) => key === 0xca).map(([, sub]) => sub), [1, 2, 2, 2, 0]);
  assert.equal(lab.writes.some(([key]) => key === 0xc9), false);
  const rows = await savedRows(lab, 'gyro', gyroHeader);
  assert.deepEqual(rows.map(row => row.slice(1)), [['-32768', '0', '32767'], ['0', '0', '0'], ['238', '0', '0']]);
});

test('combined capture keeps each accelerometer and gyroscope sample in its own CSV row', async t => {
  const lab = await openLab(t);
  lab.pollReplies.push(axes(20, 30, -40));
  const started = lab.click('capAccelGyro');
  await until(t, () => lab.writes.some(([key, mode]) => key === 0xc9 && mode === 0x63));
  t.mock.timers.tick(300);
  await settle();
  assert.ok(!lab.writes.some(([key]) => key === 0xca), 'writing C9 alone is insufficient to enable gyro');
  lab.emit(0xc9, axes(-1, -2, 3, 4, 5, 6));
  await until(t, () => !lab.pollReplies.length);
  await started;
  await endRecording(t, lab);
  assert.ok(lab.writes.some(([key, mode]) => key === 0xc9 && mode === 0));
  assert.ok(lab.writes.some(([key, mode]) => key === 0xca && mode === 0));
  const rows = await savedRows(lab, 'accel-gyro', combinedHeader);
  const accel = rows.filter(row => row[1] === 'accel');
  assert.deepEqual(accel.map(row => row.slice(3)), [['-1', '-2', '3', '', '', ''], ['4', '5', '6', '', '', '']]);
  assert.equal(accel[0][0], accel[1][0]);
  assert.notEqual(accel[0][2], accel[1][2]);
  assert.deepEqual(rows.filter(row => row[1] === 'gyro').map(row => row.slice(3)), [['', '', '', '20', '30', '-40']]);
});

test('combined capture can borrow a running Motion sensor stream without toggling it off', async t => {
  const lab = await openLab(t);
  await lab.click('imuStart');
  const c9Writes = () => lab.writes.filter(([key]) => key === 0xc9);
  assert.deepEqual(c9Writes(), [[0xc9, 0x63]]);
  lab.pollReplies.push(axes(7, 8, 9));
  const started = lab.click('capAccelGyro');
  await settle();
  assert.ok(!lab.writes.some(([key]) => key === 0xca), 'borrowed stream still requires a fresh C9 packet');
  lab.emit(0xc9, axes(11, 22, 33, 44, 55, 66));
  await until(t, () => !lab.pollReplies.length);
  await started;
  await endRecording(t, lab);
  assert.deepEqual(c9Writes(), [[0xc9, 0x63]], 'recording must leave the pre-existing stream running');
  const rows = await savedRows(lab, 'accel-gyro', combinedHeader);
  assert.deepEqual(rows.map(row => row[1]).sort(), ['accel', 'accel', 'gyro']);
  await lab.click('imuStop');
  assert.deepEqual(c9Writes().at(-1), [0xc9, 0]);
});

test('combined recording restarts acceleration after a standalone capture and a late packet', async t => {
  const lab = await openLab(t);
  t.mock.timers.tick(2500);
  await lab.click('capAccel');
  lab.emit(0xc9, axes(1, 2, 3, 4, 5, 6));
  assert.equal(lab.get('imuStop').disabled, false);
  await endRecording(t, lab);
  lab.emit(0xc9, axes(10, 20, 30, 40, 50, 60));
  assert.equal(lab.get('imuStart').disabled, false);

  lab.pollReplies.push(axes(7, 8, 9));
  await lab.click('capAccelGyro');
  const c9Writes = () => lab.writes.filter(([key]) => key === 0xc9).map(([, mode]) => mode);
  await until(t, () => c9Writes().length === 4);
  assert.deepEqual(c9Writes(), [0x63, 0, 0, 0x63]);
  assert.equal(lab.writes.some(([key]) => key === 0xca), false);
  lab.emit(0xc9, axes(11, 22, 33, 44, 55, 66));
  await until(t, () => !lab.pollReplies.length);
  await endRecording(t, lab);
  assert.deepEqual(c9Writes(), [0x63, 0, 0, 0x63, 0]);
  assert.equal(lab.uploads.length, 2);
  const [header, ...rows] = lab.uploads[1].csv.trimEnd().split('\n');
  assert.equal(header, combinedHeader);
  assert.deepEqual(rows.map(row => row.split(',').slice(1).join(',')), [
    'accel,0,11,22,33,,,', 'accel,1,44,55,66,,,', 'gyro,0,,,,7,8,9',
  ]);
});

test('missing first acceleration packet stops the owned C9 stream without attempting the gyro', async t => {
  const lab = await openLab(t);
  const started = lab.click('capAccelGyro');
  const c9Writes = () => lab.writes.filter(([key]) => key === 0xc9);
  await until(t, () => c9Writes().some(([, mode]) => mode === 0x63));
  await until(t, () => !lab.get('capAccelGyro').disabled);
  await started;
  assert.equal(lab.writes.some(([key]) => key === 0xca), false);
  assert.deepEqual(c9Writes().at(-1), [0xc9, 0]);
  assert.equal(lab.uploads.length, 0);
  assert.equal(lab.downloads.length, 0);
  assert.equal(lab.get('capStop').disabled, true);
  assert.match(lab.get('capOut').textContent, /gyro recording did not start/i);
  assert.doesNotMatch(lab.get('capOut').textContent, /no gyro readings received/i);
});

test('combined capture with only acceleration saves partial rows and reports missing gyro measurements', async t => {
  const lab = await openLab(t);
  const started = lab.click('capAccelGyro');
  await until(t, () => lab.writes.some(([key, sub]) => key === 0xc9 && sub === 0x63));
  lab.emit(0xc9, axes(11, 22, 33, 44, 55, 66));
  await until(t, () => lab.writes.some(([key, sub]) => key === 0xca && sub === 2));
  await started;
  await endRecording(t, lab);
  const rows = await savedRows(lab, 'accel-gyro', combinedHeader);
  assert.deepEqual(rows.map(row => row[1]), ['accel', 'accel']);
  assert.deepEqual(rows.map(row => row.slice(6)), [['', '', ''], ['', '', '']]);
  assert.deepEqual(lab.writes.filter(([key]) => key === 0xc9).at(-1), [0xc9, 0]);
  assert.deepEqual(lab.writes.filter(([key]) => key === 0xca).at(-1), [0xca, 0]);
  assert.match(lab.get('capOut').textContent, /no gyro/i);
});

test('gyro CSV uses notification arrival time even if the poll write completes later', async t => {
  const lab = await openLab(t);
  const writer = window.aero.state.write;
  const write = writer.writeValue.bind(writer);
  let confirmWrite, sampleReceivedAt;
  writer.writeValue = data => {
    if (data[0] !== 0xca || data[1] !== 2) return write(data);
    sampleReceivedAt = performance.now();
    lab.emit(0xca, axes(7, 8, 9));
    return new Promise(resolve => { confirmWrite = resolve; });
  };
  const start = performance.now();
  await lab.click('capGyro');
  await until(t, () => confirmWrite);
  t.mock.timers.tick(210);
  confirmWrite();
  await settle();
  await endRecording(t, lab);
  const rows = await savedRows(lab, 'gyro', gyroHeader);
  assert.deepEqual(rows, [[String(sampleReceivedAt - start), '7', '8', '9']]);
});

test('a silent gyro poll does not turn control acknowledgements into an empty or zero sample CSV', async t => {
  const lab = await openLab(t);
  const started = lab.click('capGyro');
  await until(t, () => lab.writes.some(([key, sub]) => key === 0xca && sub === 2));
  await started;
  await endRecording(t, lab);
  assert.equal(lab.uploads.length, 0);
  assert.equal(lab.downloads.length, 0);
  assert.equal(lab.writes.at(-1)[1], 0);
  assert.equal(lab.get('capGyro').disabled, false);
});

test('Stop waits for a pending poll before sending the disable command on the same reply channel', async t => {
  const lab = await openLab(t);
  const started = lab.click('capGyro');
  await until(t, () => lab.writes.some(([key, sub]) => key === 0xca && sub === 2));
  await started;
  const stopping = lab.click('capStop');
  await settle();
  assert.equal(lab.writes.some(([key, sub]) => key === 0xca && sub === 0), false);
  lab.emit(0xca, axes(0, -45, 123));
  await Promise.resolve(stopping);
  assert.ok(lab.writes.some(([key, sub]) => key === 0xca && sub === 0));
  assert.equal(lab.get('capStop').disabled, true);
});

test('link loss saves captured gyro rows and reconnect does not restart polling', async t => {
  const lab = await openLab(t);
  lab.pollReplies.push(axes(12, -34, 56));
  const started = lab.click('capGyro');
  await until(t, () => !lab.pollReplies.length);
  await started;
  lab.device.gatt.disconnect();
  await until(t, () => lab.uploads.length > 0);
  const [[, gx, gy, gz]] = await savedRows(lab, 'gyro', gyroHeader);
  assert.deepEqual([gx, gy, gz], ['12', '-34', '56']);
  assert.equal(lab.get('capGyro').disabled, true);
  const polls = () => lab.writes.filter(([key, sub]) => key === 0xca && sub === 2).length;
  const beforeReconnect = polls();
  await lab.click('reconnect');
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(polls(), beforeReconnect);
});
