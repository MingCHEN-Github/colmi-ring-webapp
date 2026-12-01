// Run with: node tests/dashboard-reconnection.test.cjs
/* eslint-disable @typescript-eslint/no-require-imports -- CommonJS node:test harness loads TypeScript without extra dependencies. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const sourceModules = new Map();
function loadSourceModule(filename) {
  if (sourceModules.has(filename)) return sourceModules.get(filename).exports;
  const loaded = new Module(filename, module);
  loaded.filename = filename;
  loaded.paths = Module._nodeModulePaths(path.dirname(filename));
  const standardRequire = loaded.require.bind(loaded);
  loaded.require = name => name.startsWith('.')
    ? loadSourceModule(path.resolve(path.dirname(filename), `${name}.ts`))
    : standardRequire(name);
  sourceModules.set(filename, loaded);
  const source = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  loaded._compile(source, filename);
  return loaded.exports;
}

const hopeProtocol = loadSourceModule(path.resolve(__dirname, '../lib/hope-raw-protocol.ts'));
const hopeImuProtocol = loadSourceModule(path.resolve(__dirname, '../lib/hope-imu-protocol.ts'));

// Exercise the actual component hooks with controlled timers and Bluetooth promises.
// Child cards remain inert JSX nodes; no DOM or physical Bluetooth device is needed.
function mountComponent(file, props = {}, { strict = false, dependencies = {}, userAgent = '', globals = {} } = {}) {
  const slots = [];
  const timers = new Map();
  let nextTimer = 0;
  let now = 0;
  let index = 0;
  let dirty = false;
  let tree;
  let mounted = true;
  let postUnmountUpdates = 0;
  const pendingEffects = [];
  const sameDeps = (a, b) => a && b && a.length === b.length && a.every((value, i) => Object.is(value, b[i]));
  const react = {
    useState(initial) {
      const i = index++;
      if (!slots[i]) slots[i] = { value: typeof initial === 'function' ? initial() : initial };
      return [slots[i].value, value => {
        if (!mounted) { postUnmountUpdates += 1; return; }
        const next = typeof value === 'function' ? value(slots[i].value) : value;
        if (!Object.is(slots[i].value, next)) { slots[i].value = next; dirty = true; }
      }];
    },
    useRef(initial) {
      const i = index++;
      if (!slots[i]) slots[i] = { current: initial };
      return slots[i];
    },
    useCallback(callback, deps) {
      const i = index++;
      if (!slots[i] || !sameDeps(slots[i].deps, deps)) slots[i] = { value: callback, deps };
      return slots[i].value;
    },
    useSyncExternalStore(_subscribe, getSnapshot) {
      index++;
      return getSnapshot();
    },
    useEffect(create, deps) {
      const i = index++;
      const previous = slots[i];
      if (!previous || !sameDeps(previous.deps, deps)) {
        slots[i] = { deps, create, cleanup: previous?.cleanup };
        pendingEffects.push(slots[i]);
      }
    }
  };
  react.default = react;
  const jsx = (type, nodeProps) => ({ type, props: nodeProps });
  const exports = {};
  const source = ts.transpileModule(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2020 }
  }).outputText;
  const createTimer = (callback, delay = 0, interval = false) => {
    const id = ++nextTimer;
    timers.set(id, { callback, at: now + delay, interval: interval ? delay : 0 });
    return id;
  };
  vm.runInNewContext(source, {
    exports,
    require(name) {
      if (Object.prototype.hasOwnProperty.call(dependencies, name)) return dependencies[name];
      if (name === 'react') return react;
      if (name === 'react/jsx-runtime') return { jsx, jsxs: jsx };
      if (name === '../lib/hope-raw-protocol') return hopeProtocol;
      if (name === '../lib/hope-imu-protocol') return hopeImuProtocol;
      return new Proxy({}, { get: (_, key) => key });
    },
    console: { log() {}, warn() {}, error() {} },
    Date,
    setTimeout: (callback, delay) => createTimer(callback, delay),
    clearTimeout: id => timers.delete(id),
    setInterval: (callback, delay) => createTimer(callback, delay, true),
    clearInterval: id => timers.delete(id),
    window: { confirm: () => true },
    navigator: { bluetooth: {}, userAgent },
    ...globals,
  }, { filename: file });
  const Component = exports.default || exports.DataDashboard || exports.RingConnector || exports.DebugInfo;
  const render = () => {
    index = 0;
    dirty = false;
    tree = Component(props);
    for (const effect of pendingEffects.splice(0)) {
      effect.cleanup?.();
      effect.cleanup = effect.create();
    }
  };
  render();
  if (strict) {
    for (const effect of slots.filter(slot => slot.create)) effect.cleanup?.();
    for (const effect of slots.filter(slot => slot.create)) effect.cleanup = effect.create();
  }
  const flush = async () => {
    for (let i = 0; i < 30; i++) {
      await Promise.resolve();
      if (dirty && mounted) render();
    }
  };
  const find = (type, predicate = () => true) => {
    const visit = node => {
      if (!node || typeof node !== 'object') return undefined;
      if (node.type === type && predicate(node)) return node;
      const children = node.props?.children;
      for (const child of Array.isArray(children) ? children.flat(Infinity) : [children]) {
        const result = visit(child);
        if (result) return result;
      }
    };
    return visit(tree);
  };
  return {
    flush,
    find,
    get textContent() {
      const text = node => {
        if (typeof node === 'string' || typeof node === 'number') return String(node);
        if (!node || typeof node !== 'object') return '';
        const children = node.props?.children;
        return (Array.isArray(children) ? children.flat(Infinity) : [children]).map(text).join(' ');
      };
      return text(tree);
    },
    get postUnmountUpdates() { return postUnmountUpdates; },
    async advance(duration) {
      const target = now + duration;
      while (true) {
        const next = [...timers.entries()].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        const [id, timer] = next;
        now = timer.at;
        if (timer.interval) timer.at += timer.interval;
        else timers.delete(id);
        timer.callback();
        await flush();
      }
      now = target;
      await flush();
    },
    unmount() {
      mounted = false;
      for (const effect of slots.filter(slot => slot.create)) effect.cleanup?.();
    }
  };
}

function fakeRing() {
  return {
    connected: true,
    raw: false,
    rawSupported: true,
    reconnectCalls: 0,
    chooserCalls: 0,
    notificationCalls: 0,
    rawStarts: 0,
    rawStops: 0,
    dataCallback: null,
    isConnected() { return this.connected; },
    isHeartRateMonitoring() { return false; },
    isSpO2Monitoring() { return false; },
    getRawDataMode() { return this.raw; },
    isRawDataSupported() { return this.rawSupported; },
    getDeviceInfo() {
      return { name: 'R02_TEST', model: 'r-series', hardwareRevision: null, firmwareRevision: null, softwareRevision: null };
    },
    async startNotifications(callback) { this.notificationCalls += 1; this.dataCallback = callback; },
    stopNotifications() { this.dataCallback = null; },
    async requestSteps() {},
    async reconnect() { this.reconnectCalls += 1; return false; },
    async connect() { this.chooserCalls += 1; throw new Error('Unexpected device chooser'); },
    async startRawDataMode() { this.rawStarts += 1; this.raw = true; },
    async stopRawDataMode() { this.rawStops += 1; this.raw = false; },
    async disconnect() { this.connected = false; }
  };
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function metricPacket(patch, timestamp) {
  return {
    heartRate: null,
    steps: null,
    battery: null,
    spO2: null,
    accelerometer: null,
    ...patch,
    timestamp,
  };
}

test('interleaved sensor packets and battery refresh retain previously received readings', async (t) => {
  const ring = fakeRing();
  const app = mountComponent('components/DataDashboard.tsx', { ringService: ring });
  t.after(() => app.unmount());
  await app.flush();
  assert.equal(typeof ring.dataCallback, 'function');

  ring.dataCallback(metricPacket({ heartRate: 72 }, 1000));
  await app.flush();
  assert.equal(app.find('HeartRateCard').props.heartRate, 72);

  ring.dataCallback(metricPacket({ steps: 86 }, 2000));
  await app.flush();
  assert.equal(app.find('HeartRateCard').props.heartRate, 72);
  assert.equal(app.find('StepsCard').props.steps, 86);

  ring.dataCallback(metricPacket({ spO2: 97 }, 3000));
  await app.flush();
  ring.dataCallback(metricPacket({ battery: 99 }, 4000));
  await app.flush();
  assert.equal(app.find('HeartRateCard').props.heartRate, 72);
  assert.equal(app.find('StepsCard').props.steps, 86);
  assert.equal(app.find('SpO2Card').props.spO2, 97);
  assert.equal(app.find('BatteryCard').props.battery, 99);
  assert.equal(app.find('DashboardHeader').props.lastUpdate.getTime(), 4000);
});

test('zero step and battery readings remain valid when later packets have null fields', async (t) => {
  const ring = fakeRing();
  const app = mountComponent('components/DataDashboard.tsx', { ringService: ring });
  t.after(() => app.unmount());
  await app.flush();

  ring.dataCallback(metricPacket({ steps: 86, battery: 99 }, 1000));
  await app.flush();
  ring.dataCallback(metricPacket({ steps: 0 }, 2000));
  await app.flush();
  assert.equal(app.find('StepsCard').props.steps, 0);
  assert.equal(app.find('BatteryCard').props.battery, 99);

  ring.dataCallback(metricPacket({ battery: 0 }, 3000));
  await app.flush();
  ring.dataCallback(metricPacket({}, 4000));
  await app.flush();
  assert.equal(app.find('StepsCard').props.steps, 0);
  assert.equal(app.find('BatteryCard').props.battery, 0);
  assert.equal(app.find('DashboardHeader').props.lastUpdate.getTime(), 4000);
  assert.equal(app.find('StatusFooter').props.lastUpdate.getTime(), 4000);
});

test('page preserves the dashboard across a drop and leaves only on explicit disconnect', async () => {
  const ring = fakeRing();
  const app = mountComponent('app/page.tsx');
  app.find('RingConnector').props.onConnect(ring);
  await app.flush();
  assert.ok(app.find('DataDashboard'));
  ring.connected = false;
  await app.advance(6000);
  assert.ok(app.find('DataDashboard'));
  app.find('DataDashboard').props.onDisconnect();
  await app.flush();
  assert.ok(app.find('RingConnector'));
});

test('automatic reconnect stops after five failures and never opens the chooser', async () => {
  const ring = fakeRing();
  const app = mountComponent('components/DataDashboard.tsx', { ringService: ring });
  await app.flush();
  ring.connected = false;
  await app.advance(30000);
  assert.equal(ring.reconnectCalls, 5);
  assert.equal(ring.chooserCalls, 0);
  assert.equal(app.find('ConnectionStatusCard').props.connectionState, 'disconnected');
  assert.match(app.find('ConnectionAlert').props.message, /5 attempts/);
  app.find('ConnectionStatusCard').props.onReconnect();
  await app.flush();
  await app.advance(2000);
  assert.equal(ring.reconnectCalls, 6);
  app.unmount();
});

test('unmount cancels pending timers and ignores a reconnect resolving afterwards', async () => {
  const ring = fakeRing();
  const app = mountComponent('components/DataDashboard.tsx', { ringService: ring });
  await app.flush();
  const pending = deferred();
  ring.reconnect = async function () { this.reconnectCalls += 1; return pending.promise; };
  ring.connected = false;
  await app.advance(3000);
  assert.equal(ring.reconnectCalls, 1);
  app.unmount();
  pending.resolve(true);
  await app.flush();
  await app.advance(30000);
  assert.equal(ring.reconnectCalls, 1);
  assert.equal(ring.notificationCalls, 1);
  assert.equal(app.postUnmountUpdates, 0);
});

test('StrictMode cleanup during notification setup does not strand recovery or overlap operations', async () => {
  const ring = fakeRing();
  const pending = deferred();
  let active = 0;
  let maximumActive = 0;
  ring.startNotifications = async function () {
    this.notificationCalls += 1;
    active += 1;
    maximumActive = Math.max(maximumActive, active);
    if (this.notificationCalls === 1) await pending.promise;
    active -= 1;
  };
  ring.reconnect = async function () { this.reconnectCalls += 1; return true; };
  const app = mountComponent('components/DataDashboard.tsx', { ringService: ring }, { strict: true });
  await app.flush();
  assert.equal(ring.notificationCalls, 1);
  pending.resolve();
  await app.flush();
  await app.advance(4000);
  assert.equal(maximumActive, 1);
  assert.equal(ring.notificationCalls, 2);
  assert.equal(app.find('DashboardHeader').props.isConnected, true);
  app.unmount();
});

test('reconnection resumes raw streaming, while Stop during a drop clears that intent', async () => {
  for (const stopDuringDrop of [false, true]) {
    const ring = fakeRing();
    ring.reconnect = async function () { this.reconnectCalls += 1; this.connected = true; return true; };
    const app = mountComponent('components/DataDashboard.tsx', { ringService: ring });
    await app.flush();
    app.find('Tabs').props.onChange('sensors');
    await app.flush();
    await app.find('AccelerometerCard').props.onStartRawData();
    await app.flush();
    ring.connected = false;
    ring.raw = false;
    if (stopDuringDrop) await app.find('AccelerometerCard').props.onStopRawData();
    await app.advance(4000);
    assert.equal(ring.raw, !stopDuringDrop);
    assert.equal(ring.rawStarts, stopDuringDrop ? 1 : 2);
    app.unmount();
  }
});

test('explicit Disconnect cancels a scheduled retry and returns control to the page', async () => {
  const ring = fakeRing();
  let disconnects = 0;
  const app = mountComponent('components/DataDashboard.tsx', {
    ringService: ring,
    onDisconnect: () => { disconnects += 1; }
  });
  await app.flush();
  ring.connected = false;
  await app.advance(1000);
  await app.find('DashboardHeader').props.onDisconnect();
  await app.flush();
  await app.advance(30000);
  assert.equal(disconnects, 1);
  assert.equal(ring.reconnectCalls, 0);
  app.unmount();
});

test('an unsupported detailed-step request is displayed while the dashboard stays connected', async () => {
  const ring = fakeRing();
  ring.requestDetailedSteps = async () => { throw new Error('Operation not supported'); };
  const app = mountComponent('components/DataDashboard.tsx', { ringService: ring });
  await app.flush();
  await app.find('ActivityCard').props.onRequestDetailedSteps();
  await app.flush();
  assert.match(app.find('ConnectionAlert').props.message, /Operation not supported/);
  assert.equal(app.find('DashboardHeader').props.isConnected, true);
  assert.equal(ring.reconnectCalls, 0);
  app.unmount();
});

test('AERO keeps health connection available while unverified raw views are disabled', async () => {
  const ring = fakeRing();
  ring.rawSupported = false;
  ring.supportsHopeRawMotion = () => false;
  ring.getDeviceInfo = () => ({
    name: 'COLMI AERO', model: 'aero', hardwareRevision: 'RF20CA_V2.0', firmwareRevision: 'RF20CA_2.00.02_260825', softwareRevision: null,
  });
  ring.getPacketCaptureStatus = () => ({ active: false, packetCount: 0, byteCount: 0 });
  ring.getGestureStatus = () => ({ state: 'idle', eventsReceived: 0, lastCounter: null });
  const app = mountComponent('components/DataDashboard.tsx', { ringService: ring });
  await app.flush();
  assert.equal(app.find('DashboardHeader').props.isConnected, true);
  for (const tab of ['sensors', 'gestures', 'drawing', 'pointer']) {
    app.find('Tabs').props.onChange(tab);
    await app.flush();
    assert.match(app.textContent, /Raw motion unavailable/i);
    assert.equal(app.find('HopeRawMotionPanel'), undefined);
    if (tab === 'sensors' || tab === 'gestures') {
      assert.equal(app.find('AeroMotionDiagnostics')?.props.ringService, ring);
    }
  }
  app.find('Tabs').props.onChange('settings');
  await app.flush();
  assert.equal(app.find('AeroMotionDiagnostics')?.props.ringService, ring);
  assert.equal(app.find('HopeRawMotionPanel'), undefined);
  assert.equal(app.find('AccelerometerCard'), undefined);
  assert.equal(app.find('GestureTrainer'), undefined);
  assert.equal(app.find('DrawingCanvas'), undefined);
  assert.equal(app.find('PointerControl'), undefined);
  assert.equal(ring.rawStarts, 0);
  assert.equal(app.find('DashboardHeader').props.isConnected, true);
  app.unmount();
});

test('a connected AERO service from before hot reload shows reconnect guidance without crashing', async () => {
  const ring = fakeRing();
  ring.rawSupported = false;
  ring.getDeviceInfo = () => ({
    name: 'COLMI AERO', model: 'aero', hardwareRevision: 'RF20CA_V2.0', firmwareRevision: 'RF20CA_2.00.02_260825', softwareRevision: null,
  });
  assert.equal(ring.getPacketCaptureStatus, undefined);
  assert.equal(ring.getGestureStatus, undefined);
  const app = mountComponent('components/DataDashboard.tsx', { ringService: ring });
  await app.flush();
  for (const tab of ['sensors', 'gestures', 'settings']) {
    app.find('Tabs').props.onChange(tab);
    await app.flush();
    assert.ok(app.find('p', node => node.props['data-testid'] === 'motion-tools-reconnect'));
    assert.match(app.textContent, /refresh/i);
    assert.match(app.textContent, /reconnect/i);
    assert.equal(app.find('AeroMotionDiagnostics'), undefined);
    assert.equal(app.find('DashboardHeader').props.isConnected, true);
  }
  assert.equal(ring.rawStarts, 0);
  assert.equal(ring.reconnectCalls, 0);
  app.unmount();
});

test('connector forwards AERO and all-device choices on one explicit connection click', async () => {
  const requests = [];
  let connected;
  class FakeService {
    async connect(options) { requests.push({ model: options.model, discovery: options.discovery }); return true; }
    getLastConnectionError() { return null; }
  }
  const app = mountComponent('components/RingConnector.tsx', { onConnect: service => { connected = service; } }, {
    dependencies: { '../lib/colmi-ring-service': { ColmiRingService: FakeService } },
  });
  await app.flush();
  await app.advance(5000);
  assert.equal(requests.length, 0);
  app.find('select').props.onChange({ target: { value: 'aero' } });
  app.find('input').props.onChange({ target: { checked: true } });
  await app.flush();
  assert.equal(app.find('button').props.disabled, false);
  await app.find('button').props.onClick();
  await app.flush();
  assert.deepEqual(requests, [{ model: 'aero', discovery: 'all' }]);
  assert.ok(connected instanceof FakeService);
  assert.equal(app.find('button').props.disabled, true);
  app.unmount();
});

test('connector shows cancellation and the service error, with one request per retry click', async () => {
  let requests = 0;
  let connections = 0;
  let failure = 'User cancelled device selection';
  class FakeService {
    async connect() { requests++; return false; }
    getLastConnectionError() { return failure; }
  }
  const app = mountComponent('components/RingConnector.tsx', { onConnect: () => { connections++; } }, {
    dependencies: { '../lib/colmi-ring-service': { ColmiRingService: FakeService } },
  });
  await app.find('button').props.onClick();
  await app.flush();
  assert.equal(requests, 1);
  assert.match(app.textContent, /Connection cancelled/);
  assert.equal(app.find('button').props.disabled, false);
  await app.advance(10000);
  assert.equal(requests, 1);
  failure = 'Qring UART characteristic does not advertise notifications';
  await app.find('button').props.onClick();
  await app.flush();
  assert.equal(requests, 2);
  assert.ok(app.textContent.includes(failure));
  await app.advance(10000);
  assert.equal(requests, 2);
  assert.equal(connections, 0);
  app.unmount();
});

test('connector unmount cancels its pending service and ignores late connection success', async () => {
  const pending = deferred();
  let handedOff = 0;
  let disconnects = 0;
  class FakeService {
    async connect() { return pending.promise; }
    getLastConnectionError() { return null; }
    async disconnect() { disconnects += 1; }
  }
  const app = mountComponent('components/RingConnector.tsx', { onConnect: () => { handedOff += 1; } }, {
    dependencies: { '../lib/colmi-ring-service': { ColmiRingService: FakeService } },
  });
  const attempt = app.find('button').props.onClick();
  await app.flush();
  app.unmount();
  assert.ok(disconnects >= 1);
  pending.resolve(true);
  await attempt;
  assert.equal(handedOff, 0);
  assert.equal(app.postUnmountUpdates, 0);
});

test('connector hands successful service ownership to the dashboard without disconnecting it', async () => {
  let handedOff;
  let disconnects = 0;
  class FakeService {
    async connect() { return true; }
    getLastConnectionError() { return null; }
    async disconnect() { disconnects += 1; }
  }
  const app = mountComponent('components/RingConnector.tsx', { onConnect: service => { handedOff = service; } }, {
    strict: true,
    dependencies: { '../lib/colmi-ring-service': { ColmiRingService: FakeService } },
  });
  await app.find('button').props.onClick();
  await app.flush();
  assert.ok(handedOff instanceof FakeService);
  app.unmount();
  assert.equal(disconnects, 0);
});

test('failed connection diagnostics and service-only recovery stay available before dashboard entry', async () => {
  const requests = [];
  class FakeService {
    async connect(options) { requests.push(options.discovery); return false; }
    getLastConnectionError() { return 'Connecting to ring failed. NetworkError: Unsupported device.'; }
    getConnectionDiagnostics() {
      return {
        device: { name: 'COLMI AERO', model: 'aero' },
        browserDeviceId: 'chrome-peripheral-id', connectionStage: 'Connecting to ring',
        lastConnectionFailure: { stage: 'Connecting to ring', name: 'NetworkError', message: 'Unsupported device.' },
        forgetSupported: true,
      };
    }
    async disconnect() {}
    async forgetSelectedDevice() { return true; }
  }
  const app = mountComponent('components/RingConnector.tsx', { onConnect() { assert.fail('A failed device cannot enter dashboard'); } }, {
    dependencies: { '../lib/colmi-ring-service': { ColmiRingService: FakeService } },
  });
  await app.find('button').props.onClick();
  await app.flush();
  assert.match(app.textContent, /NetworkError: Unsupported device/);
  const download = app.find('button', node => node.props['data-testid'] === 'download-connection-diagnostics');
  const services = app.find('button', node => node.props['data-testid'] === 'scan-qring-services');
  assert.ok(download);
  assert.equal(download.props.disabled, false);
  assert.ok(services);
  await app.advance(10000);
  assert.deepEqual(requests, ['filtered']);
  await services.props.onClick();
  await app.flush();
  assert.deepEqual(requests, ['filtered', 'services']);
  assert.match(app.textContent, /do not advertise/i);
  app.unmount();
});

test('forgetting a failed selected ring never opens another chooser automatically', async () => {
  let requests = 0;
  let forgets = 0;
  let selected = true;
  class FakeService {
    async connect() { requests += 1; return false; }
    getLastConnectionError() { return 'Connecting to ring failed. NetworkError: Unsupported device.'; }
    getConnectionDiagnostics() { return { forgetSupported: selected }; }
    async forgetSelectedDevice() { forgets += 1; selected = false; return true; }
    async disconnect() {}
  }
  const app = mountComponent('components/RingConnector.tsx', { onConnect() {} }, {
    dependencies: { '../lib/colmi-ring-service': { ColmiRingService: FakeService } },
  });
  await app.find('button').props.onClick();
  await app.flush();
  const forget = app.find('button', node => node.props['data-testid'] === 'forget-selected-ring');
  assert.ok(forget);
  await forget.props.onClick();
  await app.flush();
  await app.advance(10000);
  assert.equal(forgets, 1);
  assert.equal(requests, 1);
  assert.match(app.textContent, /Connect Ring/);
  assert.match(app.textContent, /forgotten/i);
  await app.find('button').props.onClick();
  await app.flush();
  assert.equal(requests, 2);
  app.unmount();
});

const reportedVsCodeUserAgent = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Code/1.140.0 Chrome/150.0.7871.250 Electron/43.7.3 Safari/537.36';

test('VS Code browser guidance keeps the normal connection click available', async () => {
  let requests = 0;
  let connected;
  class FakeService {
    async connect() { requests += 1; return true; }
  }
  const app = mountComponent('components/RingConnector.tsx', { onConnect: service => { connected = service; } }, {
    userAgent: reportedVsCodeUserAgent,
    dependencies: { '../lib/colmi-ring-service': { ColmiRingService: FakeService } },
  });
  const notice = app.find('div', node => node.props['data-testid'] === 'embedded-browser-guidance');
  assert.ok(notice, 'VS Code embedded browser should have visible connection guidance');
  assert.match(app.textContent, /VS Code/);
  assert.match(app.textContent, /standalone Chrome or Edge/i);
  assert.match(app.textContent, /this computer/i);
  assert.match(app.textContent, /local forwarded address.*Ports panel/i);
  assert.equal(app.find('button').props.disabled, false);
  await app.advance(10000);
  assert.equal(requests, 0);
  await app.find('button').props.onClick();
  await app.flush();
  assert.equal(requests, 1);
  assert.ok(connected instanceof FakeService);
  app.unmount();
});

test('standalone Chrome and generic Electron are not labeled as VS Code', () => {
  const chrome = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.7871.250 Safari/537.36';
  for (const userAgent of [chrome, `${chrome} Electron/43.7.3`]) {
    const app = mountComponent('components/RingConnector.tsx', { onConnect() {} }, { userAgent });
    assert.equal(app.find('div', node => node.props['data-testid'] === 'embedded-browser-guidance'), undefined);
    assert.doesNotMatch(app.textContent, /VS Code/);
    assert.equal(app.find('button').props.disabled, false);
    app.unmount();
  }
});

test('VS Code connection errors retain the browser failure and suggest a standalone comparison', async () => {
  let requests = 0;
  const failure = 'Connecting to ring failed. NetworkError: Unsupported device.';
  class FakeService {
    async connect() { requests += 1; return false; }
    getLastConnectionError() { return failure; }
    async disconnect() {}
  }
  const app = mountComponent('components/RingConnector.tsx', { onConnect() { assert.fail('Cannot hand off failed connection'); } }, {
    userAgent: reportedVsCodeUserAgent,
    dependencies: { '../lib/colmi-ring-service': { ColmiRingService: FakeService } },
  });
  await app.find('button').props.onClick();
  await app.flush();
  assert.ok(app.textContent.includes(failure));
  const troubleshooting = app.find('p', node => typeof node.props.children === 'string' && node.props.children.includes('Try this dashboard in standalone'));
  assert.ok(troubleshooting, 'Failed connection should have host-specific troubleshooting');
  assert.match(troubleshooting.props.children, /standalone Chrome or Edge on this computer/i);
  assert.match(troubleshooting.props.children, /local forwarded address.*Ports panel/i);
  assert.equal(app.find('button').props.disabled, false);
  await app.advance(10000);
  assert.equal(requests, 1);
  await app.find('button').props.onClick();
  await app.flush();
  assert.equal(requests, 2);
  app.unmount();
});

for (const failure of ['User cancelled device selection', 'No device selected']) {
  test(`missing-ring recovery after "${failure}" requires an explicit all-device scan click`, async () => {
    const requests = [];
    const cleanup = deferred();
    class FakeService {
      async connect(options) { requests.push({ model: options.model, discovery: options.discovery }); return false; }
      getLastConnectionError() { return failure; }
      async disconnect() { await cleanup.promise; }
    }
    const app = mountComponent('components/RingConnector.tsx', { onConnect() { assert.fail('No ring was selected'); } }, {
      dependencies: { '../lib/colmi-ring-service': { ColmiRingService: FakeService } },
    });
    const scanButton = () => app.find('button', node => node.props['data-testid'] === 'show-all-nearby-devices');
    assert.equal(scanButton(), undefined);
    assert.equal(app.find('input').props.checked, false);
    app.find('select').props.onChange({ target: { value: 'aero' } });
    await app.flush();
    await app.find('button').props.onClick();
    await app.flush();
    assert.deepEqual(requests, [{ model: 'aero', discovery: 'filtered' }]);
    assert.match(app.textContent, /No device was selected/);
    assert.match(app.textContent, /If your ring was missing/i);
    if (failure.startsWith('User cancelled')) assert.match(app.textContent, /Connection cancelled/);
    else assert.ok(app.textContent.includes(failure));
    assert.ok(scanButton(), 'An empty chooser needs an explicit broad-scan recovery action');
    await app.advance(10000);
    assert.equal(requests.length, 1);
    const attempt = scanButton().props.onClick();
    assert.deepEqual(requests, [
      { model: 'aero', discovery: 'filtered' },
      { model: 'aero', discovery: 'all' },
    ], 'Chooser must be invoked during the click without awaiting the previous connection cleanup');
    await attempt;
    await app.flush();
    assert.equal(app.find('input').props.checked, true);
    assert.equal(scanButton(), undefined, 'Broad-scan recovery should not duplicate a checked option');
    assert.match(app.textContent, /scan already used Show all nearby devices/i);
    await app.advance(10000);
    assert.equal(requests.length, 2);
    await app.find('button').props.onClick();
    await app.flush();
    assert.deepEqual(requests[2], { model: 'aero', discovery: 'all' });
    cleanup.resolve();
    app.unmount();
  });
}

test('a missing GATT service is not mislabeled as chooser cancellation', async () => {
  const failure = 'GATT service not found';
  class FakeService {
    async connect() { return false; }
    getLastConnectionError() { return failure; }
    async disconnect() {}
  }
  const app = mountComponent('components/RingConnector.tsx', { onConnect() {} }, {
    dependencies: { '../lib/colmi-ring-service': { ColmiRingService: FakeService } },
  });
  await app.find('button').props.onClick();
  await app.flush();
  assert.ok(app.textContent.includes(failure));
  assert.doesNotMatch(app.textContent, /Connection cancelled|No device was selected/);
  app.unmount();
});

function fakeAeroDiagnosticsRing() {
  return {
    calls: [],
    capture: { active: false, packetCount: 0, byteCount: 0, stopReason: null, truncated: false },
    gesture: { state: 'idle', eventsReceived: 0, lastCounter: null, capabilities: null, error: null },
    getPacketCaptureStatus() { return { ...this.capture }; },
    getGestureStatus() { return { ...this.gesture }; },
    startPacketCapture() { this.calls.push('capture-start'); this.capture.active = true; },
    stopPacketCapture() { this.calls.push('capture-stop'); this.capture.active = false; },
    async readGestureCapabilities() { this.calls.push('capabilities'); },
    async startGameMode() { this.calls.push('game-start'); this.gesture.state = 'active'; },
    async stopGameMode() { this.calls.push('game-stop'); this.gesture.state = 'idle'; },
    exportPacketCapture() { this.calls.push('capture-export'); return { packets: [] }; },
  };
}

function findButton(app, label) {
  return app.find('button', node => node.props.children === label);
}

function fakeDownloads() {
  const downloads = [];
  const links = [];
  const revoked = [];
  return {
    downloads, links, revoked,
    globals: {
      Blob: class {
        constructor(parts, options) { this.parts = parts; this.type = options.type; }
      },
      URL: {
        createObjectURL(blob) {
          const content = blob.parts.join('');
          downloads.push({ content, snapshot: blob.type === 'application/json' ? JSON.parse(content) : undefined, type: blob.type });
          return 'blob:mock-download';
        },
        revokeObjectURL(url) { revoked.push(url); },
      },
      document: {
        createElement(tag) {
          assert.equal(tag, 'a');
          const link = { click() { this.clicked = true; }, remove() { this.removed = true; } };
          links.push(link);
          return link;
        },
        body: { appendChild(link) { assert.ok(links.includes(link)); } },
      },
    },
  };
}

test('AERO packet recording stays passive and never requests capabilities or game mode', async () => {
  const ring = fakeAeroDiagnosticsRing();
  const app = mountComponent('components/AeroMotionDiagnostics.tsx', { ringService: ring, isConnected: true });
  await app.advance(1000);
  assert.deepEqual(ring.calls, []);
  await findButton(app, 'Start packet recording').props.onClick();
  await app.flush();
  assert.deepEqual(ring.calls, ['capture-start']);
  assert.equal(findButton(app, 'Start packet recording').props.disabled, true);
  assert.equal(findButton(app, 'Stop recording').props.disabled, false);
  await findButton(app, 'Stop recording').props.onClick();
  await app.flush();
  assert.deepEqual(ring.calls, ['capture-start', 'capture-stop']);
  assert.equal(findButton(app, 'Start packet recording').props.disabled, false);
  app.unmount();
});

test('AERO polling reflects recording capacity, device events and restoration errors', async () => {
  const ring = fakeAeroDiagnosticsRing();
  const props = { ringService: ring, isConnected: true };
  const app = mountComponent('components/AeroMotionDiagnostics.tsx', props);
  assert.equal(findButton(app, 'Download packet recording').props.disabled, true);
  ring.capture = { active: false, packetCount: 25, byteCount: 400, stopReason: 'capacity', truncated: true };
  ring.gesture = { state: 'restore-pending', eventsReceived: 3, lastCounter: 42, capabilities: null, error: 'Reconnect to restore the previous mode' };
  await app.advance(499);
  assert.equal(findButton(app, 'Download packet recording').props.disabled, true);
  await app.advance(1);
  assert.equal(findButton(app, 'Download packet recording').props.disabled, false);
  assert.match(app.textContent, /25\s+packets/);
  assert.match(app.textContent, /reached its capacity/);
  assert.match(app.textContent, /Events received:\s+3/);
  assert.match(app.textContent, /Device counter:\s+42/);
  assert.match(app.find('p', node => node.props.role === 'alert').props.children, /Reconnect to restore/);
  assert.equal(findButton(app, 'Start game event test').props.disabled, true);
  assert.equal(findButton(app, 'Stop and restore gesture mode').props.disabled, false);
  props.isConnected = false;
  await app.advance(500);
  assert.equal(findButton(app, 'Start packet recording').props.disabled, true);
  assert.equal(findButton(app, 'Stop and restore gesture mode').props.disabled, true);
  assert.equal(findButton(app, 'Download packet recording').props.disabled, false);
  app.unmount();
  await app.advance(1000);
  assert.equal(app.postUnmountUpdates, 0);
});

test('AERO game actions show pending state and recover from a failed request without starting recording', async () => {
  const ring = fakeAeroDiagnosticsRing();
  const pending = deferred();
  ring.startGameMode = async () => {
    ring.calls.push('game-start');
    await pending.promise;
    throw new Error('Gesture settings response timed out');
  };
  const app = mountComponent('components/AeroMotionDiagnostics.tsx', { ringService: ring, isConnected: true });
  const action = findButton(app, 'Start game event test').props.onClick();
  await app.flush();
  assert.equal(findButton(app, 'Start game event test').props.disabled, true);
  assert.equal(findButton(app, 'Read gesture capabilities').props.disabled, true);
  pending.resolve();
  await action;
  await app.flush();
  assert.deepEqual(ring.calls, ['game-start']);
  assert.match(app.find('p', node => node.props.role === 'alert').props.children, /settings response timed out/);
  assert.equal(findButton(app, 'Start game event test').props.disabled, false);
  ring.startGameMode = async () => { ring.calls.push('game-retry'); ring.gesture.state = 'active'; };
  await findButton(app, 'Start game event test').props.onClick();
  await app.flush();
  assert.equal(app.find('p', node => node.props.role === 'alert'), undefined);
  assert.equal(findButton(app, 'Start game event test').props.disabled, true);
  assert.equal(findButton(app, 'Stop and restore gesture mode').props.disabled, false);
  await findButton(app, 'Stop and restore gesture mode').props.onClick();
  await app.flush();
  assert.deepEqual(ring.calls, ['game-start', 'game-retry', 'game-stop']);
  assert.equal(findButton(app, 'Start game event test').props.disabled, false);
  app.unmount();
});

test('AERO packet download exports the live recording at click time and releases its URL', () => {
  const ring = fakeAeroDiagnosticsRing();
  ring.capture.packetCount = 1;
  let snapshot = { packets: [{ hex: 'old' }] };
  ring.exportPacketCapture = () => { ring.calls.push('capture-export'); return snapshot; };
  const browser = fakeDownloads();
  const app = mountComponent('components/AeroMotionDiagnostics.tsx', { ringService: ring, isConnected: true }, browser);
  assert.deepEqual(ring.calls, []);
  snapshot = { packets: [{ hex: 'fresh' }, { hex: 'newest' }] };
  findButton(app, 'Download packet recording').props.onClick();
  assert.deepEqual(ring.calls, ['capture-export']);
  assert.deepEqual(browser.downloads[0].snapshot, snapshot);
  assert.equal(browser.downloads[0].type, 'application/json');
  assert.match(browser.links[0].download, /^colmi-aero-packets-\d+\.json$/);
  assert.equal(browser.links[0].clicked, true);
  assert.equal(browser.links[0].removed, true);
  assert.deepEqual(browser.revoked, ['blob:mock-download']);
  app.unmount();
});

test('Advanced Bluetooth diagnostic download obtains a fresh service snapshot only when clicked', () => {
  const browser = fakeDownloads();
  let reads = 0;
  let latest = { recentNotifications: [{ hex: 'old' }] };
  const app = mountComponent('components/DebugInfo.tsx', {
    isConnected: true, isPolling: false,
    diagnostics: { recentNotifications: [] },
    getDiagnostics() { reads += 1; return latest; },
  }, browser);
  assert.equal(reads, 0);
  latest = { recentNotifications: [{ hex: 'fresh ring reply' }] };
  findButton(app, 'Download Bluetooth diagnostics').props.onClick();
  assert.equal(reads, 1);
  assert.deepEqual(browser.downloads[0].snapshot, latest);
  assert.equal(browser.links[0].download, 'colmi-bluetooth-diagnostics.json');
  app.unmount();
});

test('AERO unmount suppresses component updates from a late game request', async () => {
  const ring = fakeAeroDiagnosticsRing();
  const pending = deferred();
  ring.startGameMode = () => pending.promise;
  const app = mountComponent('components/AeroMotionDiagnostics.tsx', { ringService: ring, isConnected: true });
  const action = findButton(app, 'Start game event test').props.onClick();
  await app.flush();
  app.unmount();
  pending.resolve();
  await action;
  assert.equal(app.postUnmountUpdates, 0);
});

function fakeHopeRawRing() {
  return Object.assign(fakeRing(), fakeAeroDiagnosticsRing(), {
    rawSupported: false,
    hopeRaw: {
      supported: true, state: 'idle', packetCount: 0, sampleCount: 0,
      lastSamples: [], lastPacketAt: null, error: null,
    },
    getDeviceInfo() {
      return {
        name: 'COLMI AERO', model: 'aero', hardwareRevision: 'RF20_V2.0',
        firmwareRevision: 'HOPE_V1.1____260709', softwareRevision: null,
      };
    },
    supportsHopeRawMotion() { return true; },
    getHopeRawStatus() {
      return { ...this.hopeRaw, lastSamples: this.hopeRaw.lastSamples.map(sample => ({ ...sample })) };
    },
    async startHopeRawMotion() { this.calls.push('hope-start'); this.hopeRaw.state = 'waiting'; },
    async stopHopeRawMotion() { this.calls.push('hope-stop'); this.hopeRaw.state = 'idle'; },
  });
}

test('verified HOPE firmware gets its own Sensors and Advanced panel while legacy motion tools stay guarded', async (t) => {
  const ring = fakeHopeRawRing();
  const app = mountComponent('components/DataDashboard.tsx', { ringService: ring });
  t.after(() => app.unmount());
  await app.flush();
  for (const tab of ['sensors', 'settings']) {
    app.find('Tabs').props.onChange(tab);
    await app.flush();
    assert.equal(app.find('HopeRawMotionPanel')?.props.ringService, ring);
    assert.equal(app.find('HopeRawMotionPanel')?.props.isConnected, true);
    assert.equal(app.find('AccelerometerCard'), undefined);
    assert.equal(app.find('GestureTrainer'), undefined);
    assert.equal(app.find('DrawingCanvas'), undefined);
    assert.equal(app.find('PointerControl'), undefined);
  }
  for (const tab of ['gestures', 'drawing', 'pointer']) {
    app.find('Tabs').props.onChange(tab);
    await app.flush();
    assert.match(app.textContent, /Raw motion unavailable/i);
    assert.equal(app.find('HopeRawMotionPanel'), undefined);
    assert.equal(app.find('GestureTrainer'), undefined);
    assert.equal(app.find('DrawingCanvas'), undefined);
    assert.equal(app.find('PointerControl'), undefined);
  }
  assert.equal(ring.rawStarts, 0);
  assert.deepEqual(ring.calls, []);
});

test('a renamed unknown-model development ring gets the HOPE panel without enabling stock or legacy motion tools', async (t) => {
  const ring = fakeHopeRawRing();
  ring.getDeviceInfo = () => ({
    name: 'R20_83D1', model: 'unknown', hardwareRevision: 'RF20_V2.0',
    firmwareRevision: 'HOPE_Vdev____260709', softwareRevision: null,
  });
  ring.supportsHopeRawMotion = () => hopeProtocol.isHopeRawFirmware(ring.getDeviceInfo());
  const app = mountComponent('components/DataDashboard.tsx', { ringService: ring });
  t.after(() => app.unmount());
  await app.flush();
  for (const tab of ['sensors', 'settings']) {
    app.find('Tabs').props.onChange(tab);
    await app.flush();
    assert.equal(app.find('HopeRawMotionPanel')?.props.ringService, ring);
    assert.equal(app.find('HopeRawMotionPanel')?.props.isConnected, true);
    assert.equal(app.find('AeroMotionDiagnostics'), undefined);
    assert.equal(app.find('AccelerometerCard'), undefined);
  }
  for (const tab of ['gestures', 'drawing', 'pointer']) {
    app.find('Tabs').props.onChange(tab);
    await app.flush();
    assert.equal(app.find('GestureTrainer'), undefined);
    assert.equal(app.find('DrawingCanvas'), undefined);
    assert.equal(app.find('PointerControl'), undefined);
  }
  assert.deepEqual(ring.calls, []);
  assert.equal(ring.rawStarts, 0);
});

test('development HOPE panel distinguishes static C9 confirmation from physical verification and stays passive before start', async (t) => {
  const ring = fakeHopeRawRing();
  ring.getDeviceInfo = () => ({
    name: 'R20_83D1', model: 'unknown', hardwareRevision: 'RF20_V2.0',
    firmwareRevision: 'HOPE_Vdev____260709', softwareRevision: null,
  });
  const app = mountComponent('components/HopeRawMotionPanel.tsx', { ringService: ring, isConnected: true });
  t.after(() => app.unmount());
  await app.advance(1000);
  assert.deepEqual(ring.calls, []);
  assert.match(app.textContent, /HOPE_Vdev____260709/);
  assert.match(app.textContent, /C9 protocol confirmed by static analysis/i);
  assert.match(app.textContent, /physical (?:reception|stream(?:ing)?|delivery).*?(?:needs|requires?|remains?|not|unverified|verification)/i);
  assert.doesNotMatch(app.textContent, /candidate|not (?:been )?inspected|differs from the inspected|experimental development build/i);
  assert.equal(findButton(app, 'Start HOPE raw test').props.disabled, false);
  await findButton(app, 'Start packet recording').props.onClick();
  await app.flush();
  assert.deepEqual(ring.calls, ['capture-start']);
  await findButton(app, 'Start HOPE raw test').props.onClick();
  await app.flush();
  assert.deepEqual(ring.calls, ['capture-start', 'hope-start']);
  assert.equal(ring.rawStarts, 0);
});

test('six-axis HOPE panel displays measured gyro fields and sensor time without starting capture', async (t) => {
  const ring = fakeHopeRawRing();
  ring.getDeviceInfo = () => ({
    name: 'HOPE Ring', model: 'unknown', hardwareRevision: 'RF20_V2.0',
    firmwareRevision: 'HOPE_Vimu1___261201', softwareRevision: null,
  });
  ring.getHopeImuStatus = () => ({
    metadata: { whoAmI: 0x6c, sampleRateHz: 104, timestampTickNs: 25000, accelGPerCount: 0.000244, gyroDpsPerCount: 0.07 },
    lastSample: { sequence: 12, deviceTimeUs: 25000, axRaw: 1, ayRaw: 2, azRaw: 3, gxRaw: -456, gyRaw: 5, gzRaw: 6, qualityFlags: 2 },
    missingSamples: 3, incompleteRecords: 1, invalidFrames: 0, error: null,
  });
  const app = mountComponent('components/HopeRawMotionPanel.tsx', { ringService: ring, isConnected: true });
  t.after(() => app.unmount());
  await app.advance(1000);
  assert.deepEqual(ring.calls, []);
  assert.match(app.textContent, /six-axis IMU test/);
  assert.match(app.textContent, /-456/);
  assert.match(app.textContent, /25000/);
  assert.match(app.textContent, /Missing sequence records:\s+3/);
  assert.equal(findButton(app, 'Download six-axis CSV').props.disabled, true);
  assert.doesNotMatch(app.textContent, /C9 protocol confirmed/);
});

test('Stop All reads the current raw service mode before the next dashboard polling tick', async (t) => {
  const ring = fakeHopeRawRing();
  const app = mountComponent('components/DataDashboard.tsx', { ringService: ring });
  t.after(() => app.unmount());
  await app.flush();
  assert.equal(app.find('DashboardHeader').props.isAnyMonitoringActive, false);
  ring.raw = true;
  await app.find('DashboardHeader').props.onStopAll();
  await app.flush();
  assert.equal(ring.rawStops, 1);
  assert.equal(ring.raw, false);
  assert.equal(ring.rawStarts, 0);
});

test('HOPE packet recording stays passive until the separate raw test is explicitly started', async (t) => {
  const ring = fakeHopeRawRing();
  const app = mountComponent('components/HopeRawMotionPanel.tsx', { ringService: ring, isConnected: true });
  t.after(() => app.unmount());
  await app.advance(1000);
  assert.deepEqual(ring.calls, []);
  assert.equal(findButton(app, 'Download packet JSON').props.disabled, true);
  assert.equal(findButton(app, 'Download XYZ CSV').props.disabled, true);
  await findButton(app, 'Start packet recording').props.onClick();
  await app.flush();
  assert.deepEqual(ring.calls, ['capture-start']);
  assert.equal(findButton(app, 'Start packet recording').props.disabled, true);
  assert.equal(findButton(app, 'Start HOPE raw test').props.disabled, false);
  await findButton(app, 'Stop recording').props.onClick();
  await app.flush();
  assert.deepEqual(ring.calls, ['capture-start', 'capture-stop']);
  await findButton(app, 'Start HOPE raw test').props.onClick();
  await app.flush();
  assert.deepEqual(ring.calls, ['capture-start', 'capture-stop', 'hope-start']);
  assert.match(app.textContent, /Raw state:\s+waiting/);
  assert.match(app.textContent, /Waiting for motion packets/);
  assert.equal(findButton(app, 'Stop HOPE raw test').props.disabled, false);
  assert.equal(ring.rawStarts, 0);
  await findButton(app, 'Stop HOPE raw test').props.onClick();
  await app.flush();
  assert.deepEqual(ring.calls, ['capture-start', 'capture-stop', 'hope-start', 'hope-stop']);
  assert.equal(findButton(app, 'Start HOPE raw test').props.disabled, false);
});

test('HOPE Stop remains usable during a pending start and a late start error cannot replace the stopped state', async (t) => {
  const ring = fakeHopeRawRing();
  const pending = deferred();
  ring.startHopeRawMotion = async () => {
    ring.calls.push('hope-start');
    ring.hopeRaw.state = 'starting';
    await pending.promise;
    throw new Error('Superseded start failed');
  };
  const app = mountComponent('components/HopeRawMotionPanel.tsx', { ringService: ring, isConnected: true });
  t.after(() => app.unmount());
  const starting = findButton(app, 'Start HOPE raw test').props.onClick();
  await app.flush();
  assert.equal(findButton(app, 'Start HOPE raw test').props.disabled, true);
  assert.equal(findButton(app, 'Stop HOPE raw test').props.disabled, false);
  await findButton(app, 'Stop HOPE raw test').props.onClick();
  await app.flush();
  pending.resolve();
  await starting;
  await app.flush();
  assert.deepEqual(ring.calls, ['hope-start', 'hope-stop']);
  assert.match(app.textContent, /Raw state:\s+idle/);
  assert.equal(app.find('p', node => node.props.role === 'alert'), undefined);
  assert.equal(findButton(app, 'Start HOPE raw test').props.disabled, false);
});

test('HOPE polling displays two XYZ count samples and pending-stop errors without claiming sensor units', async () => {
  const ring = fakeHopeRawRing();
  ring.hopeRaw.state = 'waiting';
  const props = { ringService: ring, isConnected: true };
  const app = mountComponent('components/HopeRawMotionPanel.tsx', props);
  assert.equal(findButton(app, 'Stop HOPE raw test').props.disabled, false);
  ring.hopeRaw = {
    supported: true, state: 'streaming', packetCount: 1, sampleCount: 2,
    lastSamples: [{ x: -32768, y: 20, z: 16384 }, { x: 32767, y: -30, z: 16380 }],
    lastPacketAt: 1234, error: null,
  };
  await app.advance(499);
  assert.match(app.textContent, /Raw state:\s+waiting/);
  await app.advance(1);
  assert.match(app.textContent, /Raw state:\s+streaming/);
  assert.match(app.textContent, /C9 packets:\s+1/);
  assert.match(app.textContent, /Acceleration samples:\s+2/);
  for (const value of [-32768, 20, 16384, 32767, -30, 16380]) {
    assert.ok(app.find('td', node => node.props.children === value));
  }
  assert.match(app.textContent, /native sensor counts/);
  assert.match(app.textContent, /gyroscope output have not been verified/);
  assert.doesNotMatch(app.textContent, /\d+\s*(?:g|deg\/s|rad\/s)\b/);
  ring.hopeRaw.state = 'stop-pending';
  ring.hopeRaw.error = 'Reconnect the same ring to stop the raw test';
  ring.capture = { active: false, packetCount: 25, byteCount: 400, truncated: true, stopReason: 'capacity' };
  await app.advance(500);
  assert.match(app.find('p', node => node.props.role === 'alert').props.children, /Reconnect the same ring/);
  assert.match(app.textContent, /Recording reached capacity/);
  assert.equal(findButton(app, 'Start HOPE raw test').props.disabled, true);
  assert.equal(findButton(app, 'Stop HOPE raw test').props.disabled, false);
  props.isConnected = false;
  await app.advance(500);
  assert.equal(findButton(app, 'Stop HOPE raw test').props.disabled, true);
  assert.equal(findButton(app, 'Start packet recording').props.disabled, true);
  assert.equal(findButton(app, 'Download packet JSON').props.disabled, false);
  assert.equal(findButton(app, 'Download XYZ CSV').props.disabled, false);
  app.unmount();
  await app.advance(1000);
  assert.equal(app.postUnmountUpdates, 0);
});

test('HOPE JSON and CSV downloads use fresh capture snapshots and release each object URL', (t) => {
  const ring = fakeHopeRawRing();
  ring.capture.packetCount = 1;
  let latest = { device: ring.getDeviceInfo(), packets: [{ hex: 'old' }] };
  ring.exportPacketCapture = () => { ring.calls.push('capture-export'); return latest; };
  const csvSnapshots = [];
  const browser = fakeDownloads();
  const app = mountComponent('components/HopeRawMotionPanel.tsx', { ringService: ring, isConnected: true }, {
    ...browser,
    dependencies: {
      '../lib/hope-raw-protocol': {
        getHopeRawFirmwareProfile: hopeProtocol.getHopeRawFirmwareProfile,
        hopeRawCaptureToCsv(snapshot) { csvSnapshots.push(snapshot); return 'x_counts,y_counts,z_counts\n-1,2,3\n'; },
      },
    },
  });
  t.after(() => app.unmount());
  assert.deepEqual(ring.calls, []);
  latest = { device: ring.getDeviceInfo(), packets: [{ hex: 'fresh JSON' }] };
  findButton(app, 'Download packet JSON').props.onClick();
  assert.deepEqual(browser.downloads[0].snapshot, latest);
  assert.equal(browser.downloads[0].type, 'application/json');
  latest = { device: ring.getDeviceInfo(), packets: [{ hex: 'fresh CSV' }] };
  findButton(app, 'Download XYZ CSV').props.onClick();
  assert.deepEqual(csvSnapshots, [latest]);
  assert.equal(browser.downloads[1].content, 'x_counts,y_counts,z_counts\n-1,2,3\n');
  assert.equal(browser.downloads[1].type, 'text/csv');
  assert.deepEqual(ring.calls, ['capture-export', 'capture-export']);
  assert.match(browser.links[0].download, /^hope-raw-\d+\.json$/);
  assert.match(browser.links[1].download, /^hope-raw-\d+\.csv$/);
  assert.ok(browser.links.every(link => link.clicked && link.removed));
  assert.deepEqual(browser.revoked, ['blob:mock-download', 'blob:mock-download']);
});

test('HOPE failed starts report their error and allow retry without entering game mode', async (t) => {
  const ring = fakeHopeRawRing();
  ring.startHopeRawMotion = async () => { ring.calls.push('hope-start'); throw new Error('HOPE stream write failed'); };
  const app = mountComponent('components/HopeRawMotionPanel.tsx', { ringService: ring, isConnected: true });
  t.after(() => app.unmount());
  await findButton(app, 'Start HOPE raw test').props.onClick();
  await app.flush();
  assert.match(app.find('p', node => node.props.role === 'alert').props.children, /HOPE stream write failed/);
  assert.equal(findButton(app, 'Start HOPE raw test').props.disabled, false);
  ring.startHopeRawMotion = async () => { ring.calls.push('hope-retry'); ring.hopeRaw.state = 'waiting'; };
  await findButton(app, 'Start HOPE raw test').props.onClick();
  await app.flush();
  assert.equal(app.find('p', node => node.props.role === 'alert'), undefined);
  assert.deepEqual(ring.calls, ['hope-start', 'hope-retry']);
});

test('HOPE unmount suppresses late raw-request updates and clears polling', async () => {
  const ring = fakeHopeRawRing();
  const pending = deferred();
  ring.startHopeRawMotion = () => pending.promise;
  const app = mountComponent('components/HopeRawMotionPanel.tsx', { ringService: ring, isConnected: true });
  const action = findButton(app, 'Start HOPE raw test').props.onClick();
  await app.flush();
  app.unmount();
  pending.resolve();
  await action;
  await app.advance(1000);
  assert.equal(app.postUnmountUpdates, 0);
});
