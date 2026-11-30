// Run with: node tests/bluetooth-probe.test.cjs
/* eslint-disable @typescript-eslint/no-require-imports -- Execute the static probe without browser or test dependencies. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function eventTarget(properties = {}) {
  const listeners = new Map();
  return Object.assign(properties, {
    addEventListener(type, callback) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(callback);
    },
    removeEventListener(type, callback) {
      listeners.set(type, (listeners.get(type) || []).filter(value => value !== callback));
    },
    dispatch(type, detail = {}) {
      return Promise.all((listeners.get(type) || []).map(callback => callback({
        type, target: this, preventDefault() {}, ...detail,
      })));
    },
  });
}

function loadProbe({ storage = new Map(), select, connect, userAgentData } = {}) {
  const nodes = new Map();
  const requests = [];
  const downloads = [];
  const revoked = [];
  const anchors = [];
  const timers = new Map();
  let timerId = 0;
  let connections = 0;
  let disconnections = 0;
  let monotonic = 10;
  const element = (id) => {
    if (!nodes.has(id)) {
      const node = eventTarget({ id, disabled: false, textContent: '', hidden: false });
      node.click = () => node.disabled ? Promise.resolve() : node.dispatch('click');
      node.setAttribute = (name, value) => { node[name] = value; };
      nodes.set(id, node);
    }
    return nodes.get(id);
  };
  const device = eventTarget({ name: 'COLMI AERO', id: 'browser-home-ring-id' });
  device.gatt = {
    connected: false,
    async connect() {
      connections += 1;
      if (connect) return connect(this);
      this.connected = true;
      return this;
    },
    disconnect() {
      disconnections += 1;
      this.connected = false;
      void device.dispatch('gattserverdisconnected');
    },
    async getPrimaryService() { assert.fail('The isolated probe must not discover or write ring services'); },
  };
  const navigator = {
    userAgent: 'MockChrome/158.0', platform: 'MacIntel',
    ...(userAgentData ? { userAgentData } : {}),
    bluetooth: {
      requestDevice(options) {
        requests.push(options);
        return select ? select(device) : Promise.resolve(device);
      },
    },
  };
  const location = { href: 'http://localhost:3000/bluetooth-probe.html', origin: 'http://localhost:3000' };
  const document = eventTarget({
    visibilityState: 'visible',
    getElementById: element,
    createElement(tag) {
      assert.equal(tag, 'a');
      const anchor = { click() { this.clicked = true; }, remove() { this.removed = true; } };
      anchors.push(anchor);
      return anchor;
    },
    body: { appendChild(anchor) { assert.ok(anchors.includes(anchor)); } },
  });
  const sessionStorage = {
    getItem(key) { return storage.get(key) ?? null; },
    setItem(key, value) { storage.set(key, value); },
    removeItem(key) { storage.delete(key); },
  };
  const timeout = (callback, delay) => { const id = ++timerId; timers.set(id, { callback, delay }); return id; };
  const performance = { now() { return monotonic++; } };
  const window = eventTarget({ navigator, location, document, sessionStorage, performance, isSecureContext: true });
  const context = {
    navigator, document, window, sessionStorage, location, performance, isSecureContext: true,
    Date, console, setTimeout: timeout, clearTimeout: id => timers.delete(id),
    Blob: class { constructor(parts, options) { this.parts = parts; this.type = options.type; } },
    URL: {
      createObjectURL(blob) { downloads.push(JSON.parse(blob.parts.join(''))); return 'blob:probe-test'; },
      revokeObjectURL(url) { revoked.push(url); },
    },
  };
  window.setTimeout = context.setTimeout;
  window.clearTimeout = context.clearTimeout;
  const html = fs.readFileSync(path.join(__dirname, '../public/bluetooth-probe.html'), 'utf8');
  const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)];
  assert.equal(scripts.length, 1, 'The probe must use one self-contained inline script');
  vm.runInNewContext(scripts[0][1], context, { filename: 'public/bluetooth-probe.html' });
  return {
    device, requests, downloads, anchors, revoked, window, document, storage, element,
    get connections() { return connections; },
    get disconnections() { return disconnections; },
    click(id) { return element(id).click(); },
    async snapshot() { await element('download-log').click(); return downloads.at(-1); },
    async flush() { for (let index = 0; index < 20; index++) await Promise.resolve(); },
  };
}

test('loading the standalone probe does not open a chooser or connect GATT', async () => {
  const probe = loadProbe();
  await probe.flush();
  assert.equal(probe.requests.length, 0);
  assert.equal(probe.connections, 0);
  assert.equal(probe.element('connect-gatt').disabled, true);
  const snapshot = await probe.snapshot();
  assert.equal(snapshot.selectedDevice, null);
  assert.ok(snapshot.events.some(event => event.type === 'page-load'));
  assert.equal(snapshot.environment.bluetoothApiAvailable, true);
});

test('Select starts one chooser directly in its click and never automatically connects', async () => {
  const selected = deferred();
  const probe = loadProbe({ select: () => selected.promise });
  const click = probe.click('select-device');
  assert.equal(probe.requests.length, 1, 'requestDevice must run before the click handler awaits anything');
  const options = JSON.parse(JSON.stringify(probe.requests[0]));
  assert.deepEqual(options, {
    acceptAllDevices: true,
    optionalServices: ['6e40fff0-b5a3-f393-e0a9-e50e24dcca9e', '0000180a-0000-1000-8000-00805f9b34fb'],
  });
  selected.resolve(probe.device);
  await click;
  await probe.flush();
  assert.equal(probe.connections, 0);
  assert.equal(probe.element('connect-gatt').disabled, false);
  const snapshot = await probe.snapshot();
  assert.equal(snapshot.selectedDevice.id, 'browser-home-ring-id');
  assert.ok(snapshot.events.some(event => event.type === 'request-device-returned'));
});

test('chooser cancellation preserves the native error and retries only on a new click', async () => {
  const error = new Error('User cancelled the requestDevice() chooser.');
  error.name = 'NotFoundError';
  const probe = loadProbe({ select: () => Promise.reject(error) });
  await probe.click('select-device');
  await probe.flush();
  assert.equal(probe.requests.length, 1);
  assert.equal(probe.connections, 0);
  assert.equal(probe.element('connect-gatt').disabled, true);
  const snapshot = await probe.snapshot();
  assert.equal(snapshot.selectedDevice, null);
  assert.deepEqual(snapshot.events.find(event => event.type === 'request-device-error').error, {
    name: 'NotFoundError', message: 'User cancelled the requestDevice() chooser.',
  });
  await probe.click('select-device');
  assert.equal(probe.requests.length, 2);
});

test('GATT connection and disconnect require their separate buttons', async () => {
  const probe = loadProbe();
  await probe.click('select-device');
  assert.equal(probe.connections, 0);
  await probe.click('connect-gatt');
  assert.equal(probe.connections, 1);
  assert.equal(probe.device.gatt.connected, true);
  let snapshot = await probe.snapshot();
  assert.ok(snapshot.events.some(event => event.type === 'gatt-connected'));
  assert.equal(snapshot.selectedDevice.connected, true);
  await probe.click('disconnect-device');
  assert.equal(probe.disconnections, 1);
  snapshot = await probe.snapshot();
  assert.equal(snapshot.selectedDevice.connected, false);
});

test('GATT failure retains the original native error without another chooser', async () => {
  const error = new Error('Unsupported device.');
  error.name = 'NetworkError';
  const probe = loadProbe({ connect: async () => { throw error; } });
  await probe.click('select-device');
  await probe.click('connect-gatt');
  assert.equal(probe.requests.length, 1);
  assert.equal(probe.connections, 1);
  const snapshot = await probe.snapshot();
  assert.deepEqual(snapshot.events.find(event => event.type === 'gatt-connect-error').error, {
    name: 'NetworkError', message: 'Unsupported device.',
  });
});

test('a GATT connection completing after pagehide is immediately released', async () => {
  const pending = deferred();
  const probe = loadProbe({ connect: () => pending.promise });
  await probe.click('select-device');
  const connecting = probe.click('connect-gatt');
  assert.equal(probe.connections, 1);
  await probe.window.dispatch('pagehide');
  probe.device.gatt.connected = true;
  pending.resolve(probe.device.gatt);
  await connecting;
  assert.equal(probe.device.gatt.connected, false);
  const snapshot = await probe.snapshot();
  assert.equal(snapshot.events.some(event => event.type === 'gatt-connected'), false);
  assert.equal(probe.requests.length, 1);
});

test('download reads current log entries and releases its temporary URL', async () => {
  const probe = loadProbe();
  await probe.window.dispatch('blur');
  await probe.window.dispatch('focus');
  probe.document.visibilityState = 'hidden';
  await probe.document.dispatch('visibilitychange');
  const snapshot = await probe.snapshot();
  assert.ok(snapshot.events.some(event => event.type === 'blur'));
  assert.ok(snapshot.events.some(event => event.type === 'focus'));
  assert.ok(snapshot.events.some(event => event.type === 'visibilitychange'));
  assert.equal(probe.anchors.at(-1).clicked, true);
  assert.equal(probe.anchors.at(-1).removed, true);
  assert.equal(probe.revoked.at(-1), 'blob:probe-test');
});

test('pagehide disconnects GATT and survives reload only as log evidence', async () => {
  const storage = new Map();
  const probe = loadProbe({ storage });
  await probe.click('select-device');
  await probe.click('connect-gatt');
  await probe.window.dispatch('pagehide');
  assert.equal(probe.disconnections, 1);
  assert.equal(probe.device.gatt.connected, false);
  const reloaded = loadProbe({ storage });
  const snapshot = await reloaded.snapshot();
  assert.equal(reloaded.requests.length, 0);
  assert.equal(reloaded.connections, 0);
  assert.equal(snapshot.selectedDevice, null);
  assert.equal(reloaded.element('connect-gatt').disabled, true);
  assert.ok(snapshot.events.some(event => event.type === 'pagehide'));
  assert.ok(snapshot.events.some(event => event.type === 'request-device-returned'));
});

test('diagnostic logs are explicitly bounded rather than growing indefinitely', async () => {
  const probe = loadProbe();
  for (let index = 0; index < 1005; index++) await probe.window.dispatch('focus');
  const snapshot = await probe.snapshot();
  assert.ok(snapshot.events.length <= 500);
  assert.equal(snapshot.truncated, true);
  await probe.click('clear-log');
  const cleared = await probe.snapshot();
  assert.equal(cleared.truncated, false);
  assert.equal(cleared.events.some(event => event.type === 'focus'), false);
});

test('blocked session storage does not prevent selection, error recording or download', async () => {
  const error = new Error('User cancelled the requestDevice() chooser.');
  error.name = 'NotFoundError';
  const storage = {
    get() { throw new Error('Storage access denied'); },
    set() { throw new Error('Storage access denied'); },
    delete() { throw new Error('Storage access denied'); },
  };
  const probe = loadProbe({ storage, select: () => Promise.reject(error) });
  await probe.click('select-device');
  const snapshot = await probe.snapshot();
  assert.equal(probe.requests.length, 1);
  assert.equal(probe.connections, 0);
  assert.equal(snapshot.selectedDevice, null);
  assert.ok(snapshot.events.some(event => event.type === 'page-load'));
  assert.equal(snapshot.events.find(event => event.type === 'request-device-error').error.name, 'NotFoundError');
  assert.equal(probe.anchors.at(-1).clicked, true);
});

test('pending client hints never delay device selection and later appear in a fresh download', async () => {
  const pending = deferred();
  const requestedHints = [];
  const probe = loadProbe({ userAgentData: {
    getHighEntropyValues(hints) { requestedHints.push(Array.from(hints)); return pending.promise; },
  } });
  assert.deepEqual(requestedHints, [['platformVersion', 'fullVersionList', 'architecture']]);
  const selection = probe.click('select-device');
  assert.equal(probe.requests.length, 1, 'Client hints must not consume or delay the chooser click');
  await selection;
  let snapshot = await probe.snapshot();
  assert.equal(snapshot.selectedDevice.id, 'browser-home-ring-id');
  assert.equal(snapshot.environment.clientHints, undefined);
  assert.equal(probe.connections, 0);
  const details = {
    platformVersion: '26.0.0', architecture: 'arm',
    fullVersionList: [{ brand: 'Google Chrome', version: '158.0.8100.20' }],
  };
  pending.resolve(details);
  await probe.flush();
  snapshot = await probe.snapshot();
  assert.deepEqual(snapshot.environment.clientHints, details);
  assert.deepEqual(snapshot.events.find(event => event.type === 'client-hints').details, details);
  assert.equal(probe.requests.length, 1);
});

test('rejected or throwing client hints do not block selection or an explicit GATT connection', async () => {
  for (const synchronous of [false, true]) {
    const error = new Error('Client hints unavailable');
    const probe = loadProbe({ userAgentData: {
      getHighEntropyValues() {
        if (synchronous) throw error;
        return Promise.reject(error);
      },
    } });
    await probe.click('select-device');
    await probe.click('connect-gatt');
    const snapshot = await probe.snapshot();
    assert.equal(probe.requests.length, 1);
    assert.equal(probe.connections, 1);
    assert.equal(snapshot.selectedDevice.connected, true);
    assert.equal(snapshot.environment.clientHints, undefined);
    assert.deepEqual(snapshot.events.find(event => event.type === 'client-hints-error').error, {
      name: 'Error', message: 'Client hints unavailable',
    });
  }
});
