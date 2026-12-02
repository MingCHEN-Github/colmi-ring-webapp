// Aero Lab. Response decoders live in protocol.js and mirror the vendor SDK.
// `?v=19` forces Chrome to drop the copy it cached under the old server; the
// dev server (tools/serve_app.py) sends no-store, so no further bumps needed.
import {
  SVC_UART, CH_WRITE, CH_NOTIFY, SVC_DFU, CH_DFU_WRITE, CH_DFU_NOTIFY, SVC_DIS,
  CH_HW, CH_FW, KEY, frame, parse, hex, crc16, dfuFrame, parseDfu, sum8,
  decodeBattery, decodeFeatures, decodeHr, HR_TYPE, hrStartPayload, hrStopPayload,
  decodeImuTest, imuVerdict, IMU_TEST_ON, IMU_TEST_OFF, inspectImage, modelMatches,
  NO_REPLY, DANGEROUS, imuAxisCal, imuMean, IMU_COUNTS_PER_G, decodeHwStatus, decodeFwRevision,
  WIPE_HISTORY, RING_NAME, namePayload, NAME_RESTORE, setTimePayload, decodeTodaySport, replyText, imageSigner,
  IMU_COUNTS_PER_G_8G, heartRawPayload, spo2RawPayload, measureStopPayload, decodeHeartRaw, decodeSpo2Raw,
  selfTestPayload, decodeSelfTest, imageFlashAllowed, HOPE_IMU_FIRMWARE,
} from "./protocol.js?v=22";
import { motionCsvHeader, motionCsvRows } from "./imu-capture.js";
import { recordDevCa2Gyro, stopDevCa2Gyro } from "./devca2-gyro.js";

const $ = (id) => document.getElementById(id);
const BATTERY_POLL_MS = 60000;
const SERVICES = [SVC_UART, SVC_DFU, SVC_DIS];
const NAME_PREFIXES = ["HOPE", "DEV", "R02", "R0", "R2", "X2", "RING", "Ring", "COLMI", "AERO", "Aero"];

const state = {
  device: null, server: null, write: null, notify: null,
  hw: "", fwRev: null, fwText: "", wipeAt: 0, waiters: new Map(), listeners: new Set(), gatt: Promise.resolve(),
  busy: false, flashed: false, batTimer: null,
  hr: { on: false, timer: null, last: 0 },
  imu: { on: false, samples: [], t0: 0, frames: 0, stoppedAt: 0, positions: [] },
  fw: null, fwName: "", fwInfo: null,
  dfuWrite: null, dfuState: { action: 0, error: 0 },
};

// ---- log ---------------------------------------------------------------------
// Every line, raw frames included, is kept for "Download log"; raw frames are
// only shown on screen when the checkbox is on.

const logBuf = [];
function stamp() {
  const d = new Date();
  return d.toTimeString().slice(0, 8) + "." + String(d.getMilliseconds()).padStart(3, "0");
}
function log(line, cls = "", raw = false) {
  const text = `${stamp()} ${line}`;
  logBuf.push(text);
  if (logBuf.length > 20000) logBuf.shift();
  if (raw && !$("raw").checked) return;
  const box = $("log"), el = document.createElement("span");
  el.className = cls;
  el.textContent = text + "\n";
  box.append(el);
  while (box.childElementCount > 500) box.firstChild.remove();
  box.scrollTop = box.scrollHeight;
}
$("clearLog").onclick = () => { $("log").textContent = ""; };
$("saveLog").onclick = () => {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([logBuf.join("\n") + "\n"], { type: "text/plain" }));
  a.download = `aero-log-${new Date().toISOString().replace(/[:.]/g, "-")}.txt`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};
// Upload the session log to the Mac (tools/serve_app.py saves it under work/logs/).
$("sendLog").onclick = async () => {
  try {
    const r = await fetch("/log", { method: "POST", headers: { "Content-Type": "text/plain" }, body: logBuf.join("\n") + "\n" });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json();
    log(`log sent to Mac: ${j.saved} (${logBuf.length} lines)`, "on");
  } catch (e) { log(`send log: ${e.message}`, "err"); }
};

function setStatus(text, cls = "idle") {
  $("status").textContent = text;
  $("status").className = "pill " + cls;
}

function refreshButtons() {
  const on = !!state.write, idle = on && !state.busy;
  const motionBusy = capState?.motion || recoveringMotion;
  $("connect").disabled = on;
  $("connectAll").disabled = on;
  $("reconnect").disabled = on || !state.device;
  $("disconnect").disabled = !on;
  $("refresh").disabled = !idle;
  $("send").disabled = !idle || motionBusy;
  $("hwCheck").disabled = !idle || state.hwBusy;
  for (const b of document.querySelectorAll("button.q")) b.disabled = !idle || state.qBusy;
  $("wipe").disabled = !idle || !state.fwRev || state.fwRev.hope;
  const note = $("wipeNote");
  if (state.fwRev?.hope) note.textContent = `blocked: ${state.fwRev.version} does not accept the wipe command (flash V1.0 to wipe)`;
  else if (note.textContent.startsWith("blocked")) note.textContent = "";
  $("hrStart").disabled = !idle || state.hr.on;
  $("hrStop").disabled = !on || !state.hr.on;
  $("imuStart").disabled = !idle || state.imu.on || motionBusy;
  $("imuStop").disabled = !idle || !state.imu.on || motionBusy;
  $("imuMark").disabled = !on || !state.imu.on;
  $("ota").disabled = !idle || !!capState || recoveringMotion || !state.fw || !flashAllowed();
  $("override").disabled = state.busy;
  capRefresh();
}

// ---- GATT --------------------------------------------------------------------
// Web Bluetooth allows one GATT operation at a time; every write is chained.

function gattWrite(ch, data) {
  const p = state.gatt.then(() => ch.writeValue(data));
  state.gatt = p.catch(() => {});
  return p;
}

async function send(key, payload = new Uint8Array()) {
  if (!state.write) throw new Error("not connected");
  const f = frame(key, payload);
  log(`tx ${hex(f)}`, "tx", true);
  await gattWrite(state.write, f);
}

function dropWaiter(key, w) {
  const list = state.waiters.get(key);
  const i = list ? list.indexOf(w) : -1;
  if (i >= 0) list.splice(i, 1);
}

// Send and wait for the reply with the same key.
function command(key, payload = new Uint8Array(), timeout = 8000, acceptRawReply = false) {
  return new Promise((resolve, reject) => {
    const w = { resolve, reject, timer: 0, acceptRawReply };
    const gyroPoll = key === 0xca && payload[0] === 2 && acceptRawReply;
    const startReplyTimer = () => {
      w.timer = setTimeout(() => {
        dropWaiter(key, w);
        const error = new Error(`no reply to 0x${key.toString(16)}`);
        if (gyroPoll) error.code = "DEVCA2_POLL_NO_REPLY";
        w.reject(error);
      }, timeout);
    };
    if (!state.waiters.has(key)) state.waiters.set(key, []);
    state.waiters.get(key).push(w);
    if (!gyroPoll) {
      startReplyTimer();
      send(key, payload).catch((e) => { clearTimeout(w.timer); dropWaiter(key, w); reject(e); });
      return;
    }

    // Register before sending: Web Bluetooth can deliver the notification
    // before writeValue settles. Require both a successful write and a reply.
    const device = state.device;
    const start = performance.now();
    let reply, written = false, finished = false;
    const disconnected = () => finish(new Error("disconnected during gyro poll"));
    const writeTimer = setTimeout(() => finish(new Error("Gyro poll write did not complete within 3 seconds.")), 3000);
    function finish(error) {
      if (finished) return;
      finished = true;
      clearTimeout(writeTimer);
      clearTimeout(w.timer);
      dropWaiter(key, w);
      device?.removeEventListener("gattserverdisconnected", disconnected);
      if (error) reject(error); else resolve(reply);
    }
    w.resolve = data => {
      reply = data;
      if (written) finish();
    };
    w.reject = finish;
    // An early reply removes w from the shared waiters before the write settles.
    device?.addEventListener("gattserverdisconnected", disconnected);
    send(key, payload).then(() => {
      if (finished) return;
      written = true;
      clearTimeout(writeTimer);
      log(`gyro poll write completed in ${Math.round(performance.now() - start)} ms`, "tx", true);
      if (reply) finish(); else startReplyTimer();
    }, finish);
  });
}

// Send and gather every frame with the same key for `ms` (multi-frame replies such as 0x93).
function collect(key, payload = new Uint8Array(), ms = 1500) {
  return new Promise((resolve, reject) => {
    const got = [];
    const fn = (msg) => { if (msg.byte === key) got.push(msg.data); };
    state.listeners.add(fn);
    send(key, payload).catch((e) => { state.listeners.delete(fn); reject(e); });
    setTimeout(() => { state.listeners.delete(fn); resolve(got); }, ms);
  });
}

function onNotify(ev) {
  if (ev.target !== state.notify) return;
  const receivedAt = performance.now();
  const v = ev.target.value;
  const bytes = new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  const msg = parse(bytes);
  if (!msg) {
    const why = bytes.length === 16 ? "checksum mismatch" : `unexpected length ${bytes.length}`;
    return log(`rx ${hex(bytes)} (${why})`, "err", true);
  }
  if (capState?.motion && (msg.byte === KEY.IMU_TEST || msg.byte === 0xca)) motionArrival.set(msg.data, receivedAt);
  for (const fn of state.listeners) fn(msg);
  // Bit 7 is an error only for a pending request below 0x80; otherwise the full
  // byte is the key (0xC9 test stream, 0xCB fall alert, 0xA0 status, ...).
  const errWaiter = msg.error && state.waiters.get(msg.key)?.length ? state.waiters.get(msg.key).shift() : null;
  const w = !errWaiter && state.waiters.get(msg.byte)?.shift();
  // A confirmed DEVCA2 gyro poll can legitimately return X=238, Y=Z=0,
  // which has the same bytes as the generic unsupported-command reply.
  const failed = !!errWaiter || (msg.unsupported && !w?.acceptRawReply);
  log(`rx ${hex(bytes)}`, failed ? "err" : "rx", true);
  if (errWaiter) {
    clearTimeout(errWaiter.timer);
    return errWaiter.reject(new Error(`device error 0x${msg.data[0].toString(16)}`));
  }
  if (w) {
    clearTimeout(w.timer);
    if (failed) w.reject(new Error("not supported by this firmware (EE)"));
    else w.resolve(msg.data);
  }
  if (failed) return;
  if (msg.byte === KEY.HR_START) onHr(decodeHr(msg.data));
  if (msg.byte === KEY.IMU_TEST) onImu(msg.data);
  if (msg.byte === KEY.FALL) onFall(msg.data);
}

async function connectDevice(device) {
  try {
    if (state.device !== device) {
      state.device = device;
      device.addEventListener("gattserverdisconnected", onDisconnected);
    }
    setStatus("connecting…");
    for (const id of ["hw", "fw", "bat", "feat"]) $(id).textContent = "—";
    $("batBar").value = 0;
    $("batChg").textContent = $("featRaw").textContent = "";
    state.hw = "";
    state.fwRev = null;
    state.fwText = "";
    hwReset("not checked on this connection yet");
    state.server = await device.gatt.connect();
    const uart = await state.server.getPrimaryService(SVC_UART);
    const write = await uart.getCharacteristic(CH_WRITE);
    state.notify = await uart.getCharacteristic(CH_NOTIFY);
    state.notify.addEventListener("characteristicvaluechanged", onNotify);
    await state.notify.startNotifications();
    state.write = write;
    $("name").textContent = device.name || device.id;
    setStatus("connected", "on");
    log(`connected to ${device.name || device.id}`, "on");
    refreshButtons();
    await readInfo();
    clearInterval(state.batTimer);
    state.batTimer = setInterval(() => { if (!state.busy) readBattery(true).catch(() => {}); }, BATTERY_POLL_MS);
  } catch (err) {
    log(`connect: ${err.message || err}`, "err");
    setStatus("disconnected", "err");
    try { device.gatt.disconnect(); } catch {}
  }
}

function onDisconnected(event) {
  if (event?.target && event.target !== state.device) return;
  for (const list of state.waiters.values()) {
    for (const w of list) { clearTimeout(w.timer); w.reject(new Error("disconnected")); }
  }
  state.waiters.clear();
  clearInterval(state.batTimer);
  if (capState) {
    capState.disconnected = true;
    void capStop(capState, "Bluetooth disconnected");
  }
  hrReset();
  state.imu.on = false; // the ring may keep the flag set; frames on reconnect re-mark it
  state.write = state.notify = state.server = state.dfuWrite = null;
  state.gatt = Promise.resolve();
  setStatus("disconnected", "err");
  const wiped = state.wipeAt && performance.now() - state.wipeAt < 15000;
  log(state.flashed ? "disconnected: ring is rebooting into the new image; tap Reconnect in ~20 s"
    : wiped ? "ring rebooted after the wipe: history erased. Tap Reconnect in ~10 s"
    : "disconnected", wiped ? "on" : "err");
  if (wiped) $("wipeNote").textContent = "✓ history erased, ring rebooted";
  if ($("hwOut").childElementCount) hwReset("disconnected: these results are cleared; check again after reconnecting");
  state.flashed = false;
  state.wipeAt = 0;
  refreshButtons();
}

async function pick(opts) {
  try {
    await connectDevice(await navigator.bluetooth.requestDevice(opts));
  } catch (err) {
    log(String(err.message || err), "err");
    if (!state.write) setStatus("disconnected", "err");
  }
}
$("connect").onclick = () => pick({
  filters: NAME_PREFIXES.map((namePrefix) => ({ namePrefix })), optionalServices: SERVICES,
});
$("connectAll").onclick = () => pick({ acceptAllDevices: true, optionalServices: SERVICES });
$("reconnect").onclick = () => state.device && connectDevice(state.device);
$("disconnect").onclick = async () => {
  const device = state.device;
  if (capState?.motion) await capStop(capState);
  if (state.device === device) device?.gatt.disconnect();
};

// ---- device info -------------------------------------------------------------

async function readDis() {
  const svc = await state.server.getPrimaryService(SVC_DIS);
  for (const [id, uuid] of [["hw", CH_HW], ["fw", CH_FW]]) {
    let text = "—";
    try {
      const ch = await svc.getCharacteristic(uuid);
      text = new TextDecoder().decode(await ch.readValue()).replace(/\0/g, "").trim() || "—";
    } catch {}
    $(id).textContent = text;
    if (id === "hw") state.hw = text === "—" ? "" : text;
    if (id === "fw" && text !== "—") {
      const r = decodeFwRevision(text);
      state.fwRev = r;
      state.fwText = text;
      checkFlashResult(text);
      $(id).textContent = r.hope ? `HOPE ${r.version} (Colmi base ${r.build})` : text;
      log(`firmware ${text}${r.hope ? ` = HOPE ${r.version}` : " (Colmi stock)"}`);
    }
  }
  refreshButtons();
}

async function readBattery(quiet = false) {
  const b = decodeBattery(await command(KEY.BATTERY));
  $("bat").textContent = `${b.percent}%`;
  $("batBar").value = b.percent;
  $("batChg").textContent = b.charging ? "⚡ charging" : "";
  log(`battery ${b.percent}%${b.charging ? ", charging" : ""}`, "", quiet);
  return b;
}

async function readFeatures() {
  const f = decodeFeatures(await command(KEY.FEATURES));
  const box = $("feat");
  box.textContent = "";
  for (const n of f.names) {
    const chip = document.createElement("span");
    chip.className = "chip";
    chip.textContent = n;
    box.append(chip);
  }
  for (const u of f.unknown) {
    const chip = document.createElement("span");
    chip.className = "chip unknown";
    chip.textContent = `bit ${u}`;
    chip.title = "set by the firmware, not named in the SDK";
    box.append(chip);
  }
  if (!box.childElementCount) box.textContent = "none";
  $("featRaw").textContent = f.raw;
  log(`features: ${f.names.join(", ")}${f.unknown.length ? ` + unnamed ${f.unknown.join(" ")}` : ""}`);
}

window.command = command;

// --- raw memory access over 0xCD (read = mode 1, write = mode 2) ----------
const RRAMC = 0x5004b000;
async function memRead(addr, len) {
  const out = new Uint8Array(len);
  for (let off = 0; off < len; off += 14) {
    const n = Math.min(14, len - off), a = (addr + off) >>> 0;
    const d = await command(0xcd, Uint8Array.from([1, n, a >>> 24, (a >>> 16) & 255, (a >>> 8) & 255, a & 255]), 4000);
    if (d.length < n) throw new Error("read fail @" + a.toString(16));
    out.set(d.slice(0, n), off);
    window.__rp = addr + off + n;
  }
  return out;
}
function memWord(addr, value) { return command(0xcd, Uint8Array.from([2, 4, addr >>> 24, (addr >>> 16) & 255, (addr >>> 8) & 255, addr & 255, value & 255, (value >>> 8) & 255, (value >>> 16) & 255, (value >>> 24) & 255]), 4000); }
async function memWriteBlock(addr, bytes) {
  await memWord(RRAMC + 0x500, 0x2001);
  for (let i = 0; i < bytes.length; i += 4) {
    const v = bytes[i] | (bytes[i+1] << 8) | (bytes[i+2] << 16) | (bytes[i+3] << 24);
    const a = (addr + i) >>> 0;
    await command(0xcd, Uint8Array.from([2, 4, a >>> 24, (a >>> 16) & 255, (a >>> 8) & 255, a & 255, v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255]), 4000);
  }
  await memWord(RRAMC + 0x8, 1);
  await memWord(RRAMC + 0x500, 0x2000);
}
window.memRead = memRead;
window.memWriteBlock = memWriteBlock;
window.__dump = async (addr, len) => {
  const b = await memRead(addr, len);
  window.__lastDump = b;
  return b.length;
};
window.__dumpB64 = (start, end) => {
  let s = "";
  const b = window.__lastDump;
  for (let i = start; i < end; i += 0x3000) s += btoa(String.fromCharCode.apply(null, b.slice(i, Math.min(end, i + 0x3000))));
  return s;
};

async function readInfo() {
  for (const [what, fn] of [["device info", readDis], ["battery", readBattery], ["features", readFeatures]]) {
    try { await fn(); } catch (e) { log(`${what}: ${e.message}`, "err"); }
  }
  await recoverMotion();
  renderImage(); // the model check depends on the hardware string
}
$("refresh").onclick = readInfo;
$("bat").onclick = () => state.write && !state.busy && readBattery().catch((e) => log(e.message, "err"));

// ---- heart rate (0x69 start, 0x6A stop; see protocol.js) --------------------

const hrData = [];
function showBpm(bpm) {
  $("bpm").textContent = `${bpm} bpm`;
  state.hr.last = bpm;
  hrData.push(bpm);
  if (hrData.length > 300) hrData.shift();
  const c = $("hr"), ctx = c.getContext("2d");
  ctx.clearRect(0, 0, c.width, c.height);
  ctx.strokeStyle = "#6ee7a8";
  ctx.lineWidth = 2;
  ctx.beginPath();
  hrData.forEach((v, i) => {
    const x = (i / 299) * c.width;
    const y = c.height - ((v - 40) / 160) * c.height;
    i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
  });
  ctx.stroke();
}

function onHr(r) {
  if (r.type !== HR_TYPE) return log(`0x69 type ${r.type}: ${r.status}, value ${r.bpm}`);
  $("hrStatus").textContent = r.status === "not worn" ? "not worn — put the ring on a finger" : r.status;
  if (r.err === 0 || r.err === 2) {
    if (r.bpm) showBpm(r.bpm);
  } else if (r.err !== 1) {
    log(`heart rate stopped: ${r.status}`, "err");
    hrReset();
  }
}

function hrReset() {
  clearInterval(state.hr.timer);
  state.hr = { on: false, timer: null, last: state.hr.last };
  if (state.write) setStatus("connected", "on");
  refreshButtons();
}

$("hrStart").onclick = async () => {
  try {
    state.hr = { on: true, timer: null, last: 0 };
    $("hrStatus").textContent = "waiting for the ring…";
    refreshButtons();
    await send(KEY.HR_START, hrStartPayload());
    setStatus("measuring HR", "on");
  } catch (e) {
    log(`HR start: ${e.message}`, "err");
    hrReset();
  }
};
$("hrStop").onclick = async () => {
  const bpm = state.hr.last;
  hrReset();
  $("hrStatus").textContent = "stopped";
  try { await send(KEY.HR_STOP, hrStopPayload(bpm)); } catch (e) { log(`HR stop: ${e.message}`, "err"); }
};

// ---- hardware check (0xA0) ---------------------------------------------------
// Which chips answered on their bus at boot and which interrupt lines have
// fired since boot. A part that answers proves its bus, address and pins.

let lastHwRaw = "";
function hwReset(note) {
  $("hwOut").textContent = "";
  $("hwNote").textContent = note;
  $("hwNote").className = "dim";
}

$("hwCheck").onclick = async () => {
  state.hwBusy = true;
  refreshButtons();
  hwReset("checking…");
  try {
    const d = await command(KEY.HW_STATUS);
    const h = decodeHwStatus(d);
    const mark = (ok) => (ok ? "✓" : "✗");
    const hx = (v) => `0x${v.toString(16).padStart(2, "0")}`;
    const rows = [
      ["Motion sensor (I²C 0x6A)", `${mark(h.imu.ok)} ${h.imu.ok ? "answered" : `no answer (${hx(h.imu.raw)})`}`],
      ["Heart-rate GH3026 (I²C 0x14)", `${mark(h.ppg.ok)} ${h.ppg.ok ? "answered" : `no answer (${hx(h.ppg.raw)})`}`],
      ["Temperature CT7117 (I²C 0x48)", `${mark(h.temp.ok)} ID ${hx(h.temp.raw)}${h.temp.ok ? "" : " (expected 0x59: body temperature cannot be read)"}`],
      ["Charger IC (I²C 0x07)", `${mark(h.charger.ok)} ${h.charger.ok ? "answered (ID 0xE)" : `no answer (${hx(h.charger.raw)})`}`],
      ["Haptic driver (I²C 0x58)", `${mark(h.haptic.ok)} type ${h.haptic.type}${h.haptic.id ? ` (${h.haptic.id})` : " (no answer)"}`],
      ["Battery", `${h.percent}%, ${h.mv} mV`],
      ["Interrupt fired since boot", `motion P1.14 ${mark(h.irq.imu)}, heart-rate P1.06 ${mark(h.irq.ppg)}, charger P0.03 ${mark(h.irq.charger)}`],
    ];
    const box = $("hwOut");
    box.textContent = "";
    for (const [k, v] of rows) {
      const dt = document.createElement("dt"), dd = document.createElement("dd");
      dt.textContent = k; dd.textContent = v;
      box.append(dt, dd);
    }
    const raw = hex(d), same = raw === lastHwRaw;
    lastHwRaw = raw;
    const allOk = h.imu.ok && h.ppg.ok && h.temp.ok && h.charger.ok && h.haptic.ok;
    $("hwNote").textContent = `${allOk ? "✓ all chips answered" : "✗ a chip did not answer"} · checked ${stamp().slice(0, 8)}`
      + ` on ${state.fwText || "unknown firmware"}${same ? " · same as the previous check" : ""}`;
    $("hwNote").className = allOk ? "on" : "err";
    log(`hardware: ${rows.map(([k, v]) => `${k}: ${v}`).join("; ")}; raw ${raw}`, "on");
  } catch (e) {
    hwReset(`✗ no answer: ${e.message}`);
    $("hwNote").className = "err";
    log(`hardware check: ${e.message}`, "err");
  } finally {
    state.hwBusy = false;
    refreshButtons();
  }
};

// ---- quick tests ---------------------------------------------------------------
// One tap each; the raw command box below still sends any key and payload.

function quick(id, run, outId = "qOut") {
  $(id).onclick = async () => {
    const label = $(id).textContent;
    state.qBusy = true;
    refreshButtons();
    const out = $(outId);
    out.className = "dim";
    out.textContent = `${label}…`;
    try {
      const text = await run();
      out.textContent = `${label}: ${text}`;
      out.className = "on";
      log(`${label}: ${text}`, "on");
    } catch (e) {
      out.textContent = `${label}: ✗ ${e.message}`;
      out.className = "err";
      log(`${label}: ${e.message}`, "err");
    } finally {
      state.qBusy = false;
      refreshButtons();
    }
  };
}
quick("qVibrate", async () => {
  await send(KEY.FIND, Uint8Array.of(0x55, 0xaa));
  return "sent; the ring should vibrate now (this command has no reply)";
});
quick("qBuzz", async () => { await command(0x10); return "✓ the ring acknowledged and plays a short buzz"; });
quick("qBattery", async () => { const b = await readBattery(true); return `${b.percent}%${b.charging ? ", charging" : ""}`; });
quick("qSteps", async () => {
  const t = decodeTodaySport(await command(0x48));
  return `${t.steps} steps today; other counters ${t.kcal} and ${t.distance} (SDK: calories, distance; units not confirmed)`;
});
quick("qVersion", async () => {
  const texts = (await collect(0x93)).map(replyText).filter(Boolean);
  return texts.length ? `version reply "${texts.join(" ")}"` : "no version text in the reply";
});
quick("qFeatures", async () => { await readFeatures(); return "see Features on the Device card"; });
quick("qTime", async () => {
  const now = new Date();
  const frames = await collect(0x01, setTimePayload(now));
  return `${frames.length ? "✓" : "sent (no reply seen)"} ring clock set to ${now.toTimeString().slice(0, 8)} ${now.toDateString()}`;
});

// ---- ring name (Colmi naming command 0x18; no firmware change) ------------------

async function setName(payload, wanted) {
  const d = await command(0x18, payload, 5000);
  if (d[0] !== payload[0] || d[1] !== payload[1]) throw new Error(`unexpected reply ${hex(d)}`);
  return `✓ the ring stored it; it advertises "${wanted}" after you disconnect (scan again to see it)`;
}
quick("nameSet", async () => {
  if (!confirm(`Rename the ring to "${RING_NAME}"?\n\nThe ring stores the name (it survives reboots and the history wipe) `
    + `and advertises it once disconnected. "Restore R20 name" undoes it. This app finds the ring under both names.`)) return "cancelled";
  return setName(namePayload(RING_NAME), RING_NAME);
}, "nameOut");
quick("nameRestore", async () => {
  if (!confirm("Restore the default name (R20_ + 4 MAC digits, e.g. R20_83D1)?")) return "cancelled";
  return setName(NAME_RESTORE, "R20_xxxx");
}, "nameOut");

// ---- wipe history (Colmi firmware only) ---------------------------------------

$("wipe").onclick = async () => {
  if (!state.fwRev || state.fwRev.hope) return;
  if (!confirm("Erase ALL health history on the ring (heart rate, SpO2, temperature, HRV, stress, sleep, steps)?\n\n"
    + "Settings and phone pairing are kept. The ring reboots about 2 s later. This cannot be undone.")) {
    return log("wipe cancelled");
  }
  try {
    state.wipeAt = performance.now();
    await send(0xff, WIPE_HISTORY);
    $("wipeNote").textContent = "wipe sent, waiting for the ring to reboot…";
    log("wipe sent (FF 66 66); the ring erases its history and reboots in ~2 s");
    setTimeout(() => {
      if (state.wipeAt && state.write) {
        state.wipeAt = 0;
        $("wipeNote").textContent = "✗ the ring did not reboot: the wipe may not have run";
        log("wipe: no reboot within 15 s, the wipe may not have run", "err");
      }
    }, 15000);
  } catch (e) { state.wipeAt = 0; log(`wipe: ${e.message}`, "err"); }
};

// Counts per g depends on the running build: dev firmware is +-8 g, others +-4 g.
const cpg = () => (state.fwRev?.dev ? IMU_COUNTS_PER_G_8G : IMU_COUNTS_PER_G);

// ---- IMU check (test mode 0xC9, see protocol.js) ------------------------------
// Lay the ring still: expect ~1.00 g. The low bits tell the LSM6DSO (16-bit)
// from the driver's LIS2DW12 fallback (14-bit, low 2 bits always 0).

function onImu(d) {
  const imu = state.imu;
  if (!imu.on) {
    // Frames still in flight after Stop are dropped; later ones mean the ring
    // was already streaming (e.g. after a reconnect).
    if (performance.now() - imu.stoppedAt < 2000) return;
    Object.assign(imu, { on: true, samples: [], t0: performance.now(), frames: 0 });
    refreshButtons();
  }
  const pair = decodeImuTest(d);
  imu.frames++;
  imu.samples.push(...pair);
  if (imu.samples.length > 600) imu.samples.splice(0, imu.samples.length - 600);
  const s = pair[1];
  $("imuXYZ").textContent = `${s.x} / ${s.y} / ${s.z}`;
  const m = imuMean(imu.samples, 50, cpg());
  const g = (c) => (c / cpg()).toFixed(3);
  $("imuMean").textContent = `${g(m.x)} / ${g(m.y)} / ${g(m.z)} g`;
  const secs = (performance.now() - imu.t0) / 1000;
  if (secs > 1) $("imuRate").textContent = `${((imu.frames * 2) / secs).toFixed(1)} samples/s`;
  const v = imuVerdict(imu.samples, cpg());
  if (v.status !== "done") { $("imuStatus").textContent = `collecting ${v.n}/40 samples…`; return; }
  $("imuG").textContent = `${v.g.toFixed(3)} g (±${v.sd.toFixed(3)})`;
  $("imuChip").textContent = v.chip;
  $("imuStatus").textContent = !v.still ? "ring is moving: lay it flat and still for the 1 g check"
    : v.scaleOk ? "✓ 1 g at rest: scale matches ±4 g, 0.122 mg/LSB"
    : `✗ ${v.g.toFixed(2)} g at rest: scale differs from ±4 g`;
}

async function stopCaptureAccel() {
  const writer = state.write;
  await send(KEY.IMU_TEST, IMU_TEST_OFF);
  if (state.write === writer) {
    Object.assign(state.imu, { on: false, stoppedAt: performance.now() });
  }
}

async function imuStop() {
  const v = imuVerdict(state.imu.samples, cpg());
  Object.assign(state.imu, { on: false, stoppedAt: performance.now() });
  refreshButtons();
  if (v.status === "done") {
    log(`IMU check: ${v.n} samples, ${v.g.toFixed(3)} g ±${v.sd.toFixed(3)}, low bits ${(v.lowBits * 100).toFixed(0)}% → ${v.chip}`);
  }
  try { await send(KEY.IMU_TEST, IMU_TEST_OFF); } catch (e) { log(`IMU stop: ${e.message}`, "err"); }
}

$("imuStart").onclick = async () => {
  Object.assign(state.imu, { on: true, samples: [], t0: performance.now(), frames: 0 });
  ["imuXYZ", "imuMean", "imuG", "imuRate", "imuChip"].forEach((id) => { $(id).textContent = "–"; });
  $("imuStatus").textContent = "waiting for samples…";
  refreshButtons();
  try { await send(KEY.IMU_TEST, IMU_TEST_ON); } catch (e) {
    log(`IMU start: ${e.message}`, "err");
    state.imu.on = false;
    refreshButtons();
  }
};
$("imuStop").onclick = imuStop;

// Six-position check: record still positions with each axis pointing up and
// down; per axis, offset = (up + down) / 2 and scale = (up - down) / 2 (1.000 = ideal).
$("imuMark").onclick = () => {
  const imu = state.imu, v = imuVerdict(imu.samples.slice(-50), cpg());
  if (v.status !== "done" || !v.still) return log("IMU position: hold the ring still for 2 s first", "err");
  const m = imuMean(imu.samples, 50, cpg());
  imu.positions.push(m);
  const g = (c) => (c / cpg()).toFixed(3);
  log(`IMU position ${imu.positions.length}: x ${g(m.x)} y ${g(m.y)} z ${g(m.z)} g, |a| ${m.g.toFixed(3)} g (sd ${v.sd.toFixed(3)})`, "on");
  showImuCal();
};
$("imuClearPos").onclick = () => { state.imu.positions = []; showImuCal(); };
function showImuCal() {
  const pos = state.imu.positions;
  if (!pos.length) { $("imuCal").textContent = ""; return; }
  const lines = imuAxisCal(pos, cpg()).map((a) => a.done
    ? `${a.axis.toUpperCase()}: +1 g ${a.hi.toFixed(3)}, -1 g ${a.lo.toFixed(3)} → offset ${(a.offset * 1000).toFixed(0)} mg, scale ${a.scale.toFixed(3)}`
    : `${a.axis.toUpperCase()}: need it pointing up and down (have ${a.lo.toFixed(2)}…${a.hi.toFixed(2)} g)`);
  $("imuCal").textContent = `${pos.length} position(s)\n` + lines.join("\n");
  log(`IMU axes: ${lines.join("; ")}`);
}

// ---- raw command console -----------------------------------------------------

$("send").onclick = async () => {
  const key = Number($("key").value.trim());
  const text = $("payload").value.replace(/\s+/g, "");
  if (!Number.isInteger(key) || key < 0 || key > 0xff) return log("key must be 0..0xff, e.g. 0x03", "err");
  if (!/^([0-9a-fA-F]{2})*$/.test(text) || text.length > 28) return log("payload must be up to 14 hex bytes", "err");
  const payload = text ? Uint8Array.from(text.match(/../g).map((x) => parseInt(x, 16))) : new Uint8Array();
  if (DANGEROUS.has(key) && !confirm(`0x${key.toString(16)} ${DANGEROUS.get(key)}. Send it?`)) return log(`0x${key.toString(16)} not sent`);
  if (NO_REPLY.has(key)) {
    try { await send(key, payload); log(`0x${key.toString(16)} sent (this command has no reply)`, "on"); }
    catch (e) { log(`0x${key.toString(16)} -> ${e.message}`, "err"); }
    return;
  }
  try {
    const d = await command(key, payload);
    log(`0x${key.toString(16)} -> ${hex(d)}`, "on");
  } catch (e) { log(`0x${key.toString(16)} -> ${e.message}`, "err"); }
};

// ---- firmware image ----------------------------------------------------------

function flashAllowed() {
  return imageFlashAllowed(state.fwInfo, state.hw, $("override").checked);
}

function renderImage() {
  const info = state.fwInfo;
  $("image").classList.toggle("hidden", !info);
  if (!info) return refreshButtons();
  $("imgName").textContent = state.fwName;
  $("imgFormat").textContent = info.format;
  $("imgVersion").textContent = info.version || "—";
  $("imgModel").textContent = info.model || "—";
  $("imgRev").textContent = info.fwRevision || "—";
  $("imgSize").textContent = `${info.size.toLocaleString()} bytes`;
  const checks = $("imgChecks");
  checks.textContent = "";
  const line = (text, cls) => {
    const el = document.createElement("div");
    el.className = cls;
    el.textContent = text;
    checks.append(el);
  };
  for (const p of info.problems) line(`✗ ${p}`, "err");
  if (info.ok) line("✓ header, length and checksum", "on");
  // A ring installs only images signed with the key in its bootloader.
  if (info.signer === "colmi") line("• signed with Colmi's RF20 key: installs on a stock ring; a ring re-keyed to HOPE's key turns it away", "dim");
  if (info.signer === "hope") line("• signed with HOPE's key: installs only on a ring re-keyed to HOPE's key (docs/FLEET_REKEY.md); a stock ring turns it away", "dim");
  if (info.signer === "none") line("✗ signed with neither Colmi's nor HOPE's key: no ring installs it (a stock ring turned V1.1 away twice, 2026-11-26)", "err");
  const imuImage = info.fwRevision === HOPE_IMU_FIRMWARE;
  if (imuImage && info.signer !== "hope") {
    line("IMU1 flashing requires a verified HOPE signature. Unsigned candidates and pending or unknown signatures are blocked.", "err");
  }
  let mismatch = false;
  if (!state.write) line("• connect to compare the model with the ring", "dim");
  else if (!state.hw) {
    mismatch = true;
    line("✗ could not read the ring's hardware string; model not checked", "err");
  }
  else if (modelMatches(info, state.hw)) line(`✓ model matches the ring (${state.hw})`, "on");
  else {
    mismatch = true;
    line(`✗ ring runs ${state.hw}; the ring rejects a ${info.model || "different"} image`, "err");
  }
  const failed = !info.ok || mismatch;
  $("overrideRow").classList.toggle("hidden", !failed || imuImage);
  if (!failed) $("override").checked = false;
  refreshButtons();
}
$("override").onchange = refreshButtons;

function setImage(bytes, name) {
  state.fw = bytes;
  state.fwName = name;
  const info = state.fwInfo = inspectImage(bytes);
  imageSigner(bytes).then((who) => {
    if (state.fwInfo !== info) return;
    info.signer = who;
    if (who) log(`${name}: signed with ${{ colmi: "Colmi's RF20 key", hope: "HOPE's key", none: "neither Colmi's nor HOPE's key" }[who]}`, who === "none" ? "err" : "");
    renderImage();
  });
  $("override").checked = false; // an override never carries over to another image
  $("progress").value = 0;
  $("pct").textContent = "";
  log(`loaded ${name}: ${state.fwInfo.version} (${state.fwInfo.model}), ${bytes.length} bytes` +
      (state.fwInfo.ok ? "" : ` — ${state.fwInfo.problems.join("; ")}`), state.fwInfo.ok ? "" : "err");
  renderImage();
}

async function loadUrl(url) {
  try {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    setImage(new Uint8Array(await r.arrayBuffer()), url.split("/").pop());
  } catch (e) { log(`load ${url}: ${e.message}`, "err"); }
}

$("file").onchange = async () => {
  const f = $("file").files[0];
  if (f) setImage(new Uint8Array(await f.arrayBuffer()), f.name);
};
$("loadfw").onclick = () => { const u = $("fwurl").value.trim(); if (u) loadUrl(u); };
$("fwList").onchange = () => {
  const path = $("fwList").value;
  if (path) loadUrl(`fw/${path.split("/").map(encodeURIComponent).join("/")}`);
};

// fw/index.json (tools/serve_app.py): versioned releases first (fw/releases/,
// tools/fw_release.py), then loose fw/*.bin files from earlier experiments.
async function loadFwList() {
  try {
    const r = await fetch("fw/index.json");
    if (!r.ok) return; // old static server: keep the file/URL inputs only
    const items = await r.json();
    const sel = $("fwList");
    const group = (label) => sel.appendChild(Object.assign(document.createElement("optgroup"), { label }));
    const releases = group("Releases");
    const experiments = group("Old experiments and vendor downloads");
    for (const item of items) {
      const o = document.createElement("option");
      o.value = item.path || item.name;
      if (item.group === "release") {
        o.textContent = item.base
          ? `${item.version} — ${item.label} (from ${item.base})`
          : `${item.version} — ${item.label} (known good)`;
        releases.append(o);
      } else {
        const date = new Date(item.mtime * 1000).toISOString().slice(0, 16).replace("T", " ");
        o.textContent = `${item.name} — ${date}`;
        experiments.append(o);
      }
    }
    if (!releases.children.length) releases.remove();
    $("fwListRow").hidden = false;
  } catch {}
}

// ---- did the flashed image start? -------------------------------------------
// After a flash, the next connection compares the ring's DIS firmware string
// with the one inside the image. A ring that keeps its old string did not
// install the image (2026-11-26: V1.1 came back as RF20_2.00.36_260709).

function checkFlashResult(text) {
  let p = null;
  try { p = JSON.parse(localStorage.getItem("aeroExpectFw") || "null"); } catch {}
  if (!p || !p.fw || Date.now() - p.at > 3600e3 || (p.device && state.device && p.device !== state.device.id)) return;
  localStorage.removeItem("aeroExpectFw");
  const out = $("fwResult");
  if (text === p.fw) {
    const same = p.before === p.fw ? " (it was already running this firmware, so this does not prove the update applied)" : "";
    out.textContent = `✓ ${p.name} is running: the ring reports ${text}${same}`;
    out.className = "on";
    log(out.textContent, "on");
  } else {
    out.textContent = `✗ ${p.name} was NOT installed: the ring still reports ${text} (the image would report ${p.fw})`;
    out.className = "err";
    log(out.textContent, "err");
  }
}

// ---- DFU (transfer logic unchanged from the proven flasher) -----------------

function onDfu(ev) {
  const msg = parseDfu(ev.target.value.buffer);
  if (msg) state.dfuState = msg;
}

async function startOta() {
  const raw = state.fw, info = state.fwInfo;
  if (state.busy || capState || recoveringMotion) return;
  if (!raw || !flashAllowed()) return log("load a valid image first", "err");
  const ok = confirm(`Flash ${state.fwName}\n${info.version} (${info.model}), ${raw.length} bytes\n` +
                     `to ${$("name").textContent} (${state.hw || "unknown hardware"})?` +
                     (info.ok && modelMatches(info, state.hw) ? "" : "\n\nWARNING: checks failed."));
  if (!ok) return;

  state.busy = true;
  refreshButtons();
  if (state.hr.on) $("hrStop").onclick();
  if (state.imu.on) await imuStop();
  setStatus("flashing", "on");
  const total = raw.length;
  try {
    const dfuSvc = await state.server.getPrimaryService(SVC_DFU);
    state.dfuWrite = await dfuSvc.getCharacteristic(CH_DFU_WRITE);
    const note = await dfuSvc.getCharacteristic(CH_DFU_NOTIFY);
    note.addEventListener("characteristicvaluechanged", onDfu);
    await note.startNotifications();
    const dfuWrite = (data) => gattWrite(state.dfuWrite, data);
    await new Promise((r) => setTimeout(r, 300));
    try { await command(0x0f, new Uint8Array(), 3000); } catch {}
    await new Promise((r) => setTimeout(r, 1000));

    const chunk = 20;
    state.dfuState = { action: 0, error: 0 };
    const waitAction = async (action, timeout = 10000) => {
      const end = Date.now() + timeout;
      while (state.dfuState.action !== action) {
        if (Date.now() > end) throw new Error("no DFU action " + action);
        await new Promise((r) => setTimeout(r, 20));
      }
      if (state.dfuState.error) throw new Error("device rejected action " + action + " err " + state.dfuState.error);
    };

    for (let i = 0; i < 15; i++) {
      await dfuWrite(dfuFrame(1));
      try { await waitAction(1, 2000); break; } catch { await new Promise((r) => setTimeout(r, 2000)); }
    }
    if (state.dfuState.action !== 1) throw new Error("no DFU start");
    log("DFU start accepted");
    const init = new Uint8Array(9);
    init[0] = 1;
    new DataView(init.buffer).setUint32(1, total, true);
    new DataView(init.buffer).setUint16(5, crc16(raw), true);
    new DataView(init.buffer).setUint16(7, sum8(raw), true);
    await dfuWrite(dfuFrame(2, init));
    await waitAction(2);
    log("DFU init accepted");

    const started = Date.now();
    let sent = 0, index = 0;
    while (sent < total) {
      index++;
      const blk = raw.slice(sent, sent + 1024);
      const packet = new Uint8Array(2 + blk.length);
      new DataView(packet.buffer).setUint16(0, index, true);
      packet.set(blk, 2);
      for (let attempt = 0; attempt < 4; attempt++) {
        state.dfuState = { action: 0, error: 0 };
        const encoded = dfuFrame(3, packet);
        for (let off = 0; off < encoded.length; off += chunk) {
          await dfuWrite(encoded.slice(off, off + chunk));
          await new Promise((r) => setTimeout(r, 5));
        }
        try { await waitAction(3, 15000); break; }
        catch (e) {
          if (state.dfuState.error !== 2 || attempt === 3) throw e;
          log(`block ${index} rejected, retry ${attempt + 1}`, "err");
        }
      }
      sent += blk.length;
      const pct = Math.floor((sent * 100) / total);
      const left = Math.round(((Date.now() - started) / sent) * (total - sent) / 1000);
      $("progress").value = pct;
      $("pct").textContent = `${pct}% · ${left}s left`;
    }
    await dfuWrite(dfuFrame(4));
    await waitAction(4, 20000);
    log("DFU verify accepted");
    state.flashed = true;
    localStorage.setItem("aeroExpectFw", JSON.stringify({
      fw: info.fwRevision, before: state.fwText, name: state.fwName, device: state.device?.id || "", at: Date.now(),
    }));
    $("fwResult").textContent = info.fwRevision ? `waiting to reconnect: the ring should then report ${info.fwRevision}` : "";
    $("fwResult").className = "dim";
    await dfuWrite(dfuFrame(5));
    $("pct").textContent = "done";
    log(`flashed ${state.fwName}; the ring reboots`, "on");
  } catch (e) {
    log(`flash failed: ${e.message || e}`, "err");
  } finally {
    state.busy = false;
    if (state.write) setStatus("connected", "on");
    refreshButtons();
  }
}
$("ota").onclick = startOta;

// ---- fall alert (ours, 0xCB) -------------------------------------------------

function onFall(d) {
  if (d[0] !== 1) return;
  $("fall").classList.remove("hidden");
  navigator.vibrate?.([300, 120, 300, 120, 600]);
  send(KEY.NOTIFY_EVENT, Uint8Array.of(0x09, 1, 2, 3, 0x64, 0x0a)).catch(() => {});
  log(`FALL event, confidence ${d[1]}`, "err");
}
$("fallCancel").onclick = () => {
  $("fall").classList.add("hidden");
  send(KEY.FALL, Uint8Array.of(2, 0, 0, 0)).catch(() => {});
};

// ---- developer raw capture (dev firmware) ----------------------------------
// One sensor stream at a time, logged to CSV on the Mac (serve_app.py POST
// /capture) and offered as a download. Accel (0xC9) is the fast path: 104 Hz on
// the dev build. The 0x69 raw modes add PPG counts (green/red/IR) at the PPG
// rate. Self-test (0xA1) is an experimental one-shot read.
const CAP = {
  accel: { key: 0xc9, start: () => send(0xc9, IMU_TEST_ON), stop: stopCaptureAccel,
    header: "t_ms,ax,ay,az",
    rows: (d, t) => decodeImuTest(d).map((x) => `${t},${x.x},${x.y},${x.z}`) },
  heart: { key: 0x69, start: () => send(0x69, heartRawPayload(600)), stop: () => send(0x6a, measureStopPayload(0x0d)),
    header: "t_ms,type,err,ppg,hr,green,ax,ay,az",
    rows: (d, t) => { const r = decodeHeartRaw(d); return r.type === 0x0d
      ? [`${t},${r.type},${r.err},${r.ppg},${r.hr},${r.green},${r.ax},${r.ay},${r.az}`] : []; } },
  spo2: { key: 0x69, start: () => send(0x69, spo2RawPayload(600)), stop: () => send(0x6a, measureStopPayload(0x0e)),
    header: "t_ms,type,err,count,spo2,red,ir,ax,ay,az",
    rows: (d, t) => { const r = decodeSpo2Raw(d); return r.type === 0x0e
      ? [`${t},${r.type},${r.err},${r.count},${r.spo2},${r.red},${r.ir},${r.ax},${r.ay},${r.az}`] : []; } },
};
let capState = null;
const motionArrival = new WeakMap();
// A dropped Bluetooth connection may leave CTRL2_G powered. Only the same
// device with the same running profile should receive the outstanding stop.
const pendingMotionStops = new Map();
let recoveringMotion = false;

function hasDevCaGyro() {
  return state.hw === "RF20CA_V2.0" && state.fwText === "HOPE_Vdev_CA___260825";
}

function capRefresh() {
  const pending = hasDevCaGyro() && pendingMotionStops.has(state.device?.id);
  const idle = !!state.write && !state.busy && !capState && !recoveringMotion && !pending;
  for (const id of ["capAccel", "capHeart", "capSpo2", "capTemp", "devRename"]) if ($(id)) $(id).disabled = !idle;
  $("capGyro").disabled = $("capAccelGyro").disabled = !idle || !hasDevCaGyro();
  $("capStop").disabled = capState ? !!capState.stopping : !(pending && state.write && !state.busy && !recoveringMotion);
  $("gyroNote").textContent = !state.write ? "Connect your HOPE Dev CA ring to check gyroscope support."
    : !hasDevCaGyro() ? "Gyroscope capture requires the running RF20CA_V2.0 / HOPE_Vdev_CA___260825 developer firmware."
    : pending && !capState ? "A previous recording needs a sensor stop. Select Stop & save to retry."
    : "Gyroscope readings are snapshots in raw counts. The combined CSV labels each sensor and records its browser arrival time.";
}

async function stopMotionSensors(pending) {
  const writer = state.write;
  if (!writer || !hasDevCaGyro() || state.device.id !== pending.id) throw new Error("Reconnect this ring to stop its sensors.");
  // Try the gyro stop even if stopping the accelerometer fails.
  let accelError;
  if (pending.accel) {
    try {
      await stopCaptureAccel();
      pending.accel = false;
    } catch (error) { accelError = error; }
  }
  if (state.write !== writer) throw new Error("Bluetooth disconnected before the gyro stop.");
  if (pending.gyro) {
    await stopDevCa2Gyro(command);
    pending.gyro = false;
  }
  if (accelError) throw accelError;
  pendingMotionStops.delete(pending.id);
}

async function recoverMotion() {
  const pending = pendingMotionStops.get(state.device?.id);
  if (!pending || !state.write || !hasDevCaGyro() || state.busy || recoveringMotion || (capState && !capState.disconnected)) return;
  recoveringMotion = true;
  refreshButtons();
  try { await stopMotionSensors(pending); }
  catch (error) { log(`Sensor stop unconfirmed: ${error.message}`, "err"); }
  finally { recoveringMotion = false; refreshButtons(); }
}

function appendMotion(st, sensor, data) {
  const elapsed = Math.round((motionArrival.get(data) - st.t0) * 1000) / 1000;
  const rows = motionCsvRows(st.kind, sensor, data, elapsed);
  st.rows.push(...rows);
  st.counts[sensor] += rows.length;
  if (sensor === "gyro") st.latestGyro = rows[0].split(",").slice(-3).join(" / ");
}

async function awaitCombinedAccel(st, isActive) {
  const firstFrame = new Promise(resolve => { st.firstAccel = resolve; });
  let timer;
  try {
    if (!state.imu.on) {
      // C9 63 toggles an already-enabled stream off. Establish a known
      // start unless the user already has the Motion sensor card running.
      await send(KEY.IMU_TEST, IMU_TEST_OFF);
      if (!isActive()) return;
      st.pending.accel = true;
      st.listenAccel = true;
      await send(KEY.IMU_TEST, IMU_TEST_ON);
    } else { st.listenAccel = true; }
    if (!isActive()) return;
    timer = setTimeout(() => st.firstAccel(false), 3000);
    if (!await firstFrame && isActive()) {
      const retry = st.pending.accel ? "Retry combined recording." : "Select Stop in Motion sensor, then retry combined recording.";
      throw new Error(`No acceleration packet arrived within 3 seconds. Gyro recording did not start. ${retry}`);
    }
  } finally {
    clearTimeout(timer);
    st.firstAccel = null;
  }
}

function startMotionCapture(st) {
  st.header = motionCsvHeader(st.kind);
  const pending = { id: state.device.id, gyro: false, accel: false };
  pendingMotionStops.set(pending.id, pending);
  st.pending = pending;
  const isActive = () => capState === st && !st.stopping && !st.disconnected && state.write === st.writer;
  st.listener = msg => {
    if (isActive() && st.listenAccel && msg.byte === KEY.IMU_TEST) {
      appendMotion(st, "accel", msg.data);
      st.firstAccel?.(true);
    }
  };
  state.listeners.add(st.listener);
  st.task = (async () => {
    // DEVCA2 sensor initialization can restore accel batching with CTRL2_G
    // powered down. Enable the gyro after accel acquisition is demonstrably live.
    if (st.kind === "accel-gyro") await awaitCombinedAccel(st, isActive);
    if (!isActive()) return;
    pending.gyro = true;
    await recordDevCa2Gyro({
      command, isActive, onEnabled() { st.enabled = true; },
      onSample: data => appendMotion(st, "gyro", data),
      onMiss: () => { st.misses++; },
      onRearm() {
        st.rearmed = true;
        log("No first gyro reading. Retrying gyro enable once.");
      },
    });
  })();
  st.task.catch(error => {
    if (!st.enabled && error.message.includes("not supported by this firmware")) pending.gyro = false;
    if (!st.stopping) void capStop(st, error.message);
  });
}

function showCaptureProgress(st) {
  if (st.stopping || capState !== st) return;
  if (st.motion) {
    let gyro = st.counts.gyro ? `${st.counts.gyro} gyro readings · X / Y / Z: ${st.latestGyro}` : "Waiting for gyroscope readings…";
    if (st.firstAccel) gyro = "Waiting for the first acceleration packet before enabling the gyro…";
    else if (st.rearmed && !st.counts.gyro) gyro = "Checking for gyro readings after retrying enable…";
    const accel = st.kind === "accel-gyro" ? ` · ${st.counts.accel} accel samples` : "";
    $("capOut").textContent = gyro + accel + (st.misses ? ` · ${st.misses} unanswered polls` : "");
  } else {
    $("capOut").textContent = `recording ${st.kind}: ${st.rows.length} rows, ${st.frames} frames · Stop & save`;
  }
}

async function capStartKind(kind) {
  const motion = kind === "gyro" || kind === "accel-gyro";
  if (capState || !state.write || state.busy || recoveringMotion || (hasDevCaGyro() && pendingMotionStops.has(state.device.id))) return;
  if (motion && !hasDevCaGyro()) return;
  const cfg = CAP[kind];
  const st = capState = { kind, motion, cfg, header: cfg?.header, writer: state.write, rows: [], t0: performance.now(), frames: 0,
    counts: { gyro: 0, accel: 0 }, misses: 0, stopping: false, disconnected: false };
  $("capOut").className = "on";
  $("capOut").textContent = `Starting ${kind} recording…`;
  refreshButtons();
  st.timer = setInterval(() => showCaptureProgress(st), 500);
  if (motion) { startMotionCapture(st); return; }
  st.listener = (msg) => {
    if (msg.byte !== cfg.key) return;
    const t = Math.round(performance.now() - st.t0);
    for (const row of cfg.rows(msg.data, t)) st.rows.push(row);
    st.frames++;
  };
  state.listeners.add(st.listener);
  try { await cfg.start(); } catch (e) { if (!st.stopping) await capStop(st, e.message); }
}

function capStop(st, reason = "") {
  if (!st || capState !== st) return;
  if (st.stopping) return st.finished;
  st.stopping = true;
  st.finished = finishCapture(st, reason);
  return st.finished;
}

async function finishCapture(st, reason) {
  clearInterval(st.timer);
  st.firstAccel?.(false);
  state.listeners.delete(st.listener);
  $("capOut").textContent = "Stopping capture…";
  refreshButtons();
  try {
    if (st.task) await st.task.catch(() => {});
    if (!st.disconnected && st.writer === state.write) {
      if (st.motion) {
        if (pendingMotionStops.has(st.pending.id)) await stopMotionSensors(st.pending);
      } else { await st.cfg.stop(); }
    }
  } catch (error) { reason = [reason, `Sensor stop unconfirmed: ${error.message}`].filter(Boolean).join(" · "); }
  if (st.disconnected && !reason) reason = "Bluetooth disconnected";
  if (st.enabled && !st.counts.gyro) reason = [reason, "No gyro readings received"].filter(Boolean).join(" · ");
  if (st.kind === "accel-gyro" && !st.counts.accel) reason = [reason, "No accel samples received"].filter(Boolean).join(" · ");
  if (st.rows.length) {
    const saved = await saveCapture(st);
    $("capOut").textContent = [reason, saved].filter(Boolean).join(" · ");
  } else { $("capOut").textContent = [reason, "No samples to save."].filter(Boolean).join(" · "); }
  $("capOut").className = reason || !st.rows.length ? "err" : "on";
  log($("capOut").textContent, $("capOut").className);
  capState = null;
  refreshButtons();
}

async function saveCapture(st) {
  // A gyro notification can arrive before its Bluetooth write completes.
  // Preserve the actual arrival order alongside the independent accelerometer stream.
  if (st.kind === "accel-gyro") st.rows.sort((a, b) => parseFloat(a) - parseFloat(b));
  const csv = st.header + "\n" + st.rows.join("\n") + "\n";
  const name = `aero-${st.kind}-${new Date().toISOString().replace(/[:.]/g, "-")}.csv`;
  try {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  } catch {}
  let saved = "";
  try {
    const r = await fetch("/capture", { method: "POST", headers: { "Content-Type": "text/csv", "X-Capture-Name": name }, body: csv, signal: AbortSignal.timeout(10000) });
    if (r.ok) saved = (await r.json()).saved;
  } catch {}
  return `${st.kind}: ${st.rows.length} rows (${name})${saved ? ` → saved ${saved}` : " · server copy unavailable"}`;
}

async function capTemp() {
  if (!state.write || capState) return;
  $("capOut").className = "dim";
  $("capOut").textContent = "self-test (0xA1)…";
  try {
    const frames = await collect(0xa1, selfTestPayload(), 2000);
    const txt = frames.map((d) => { const r = decodeSelfTest(d); return `sub ${r.sub} [${r.raw}]`; }).join(" | ") || "no 0xA1 reply";
    $("capOut").className = frames.length ? "on" : "err";
    $("capOut").textContent = `self-test: ${txt}`;
    log(`self-test 0xA1 (experimental; sub-code layout unconfirmed): ${txt}`, frames.length ? "on" : "err");
  } catch (e) { $("capOut").className = "err"; $("capOut").textContent = `self-test: ${e.message}`; }
}

if ($("capAccel")) {
  $("capAccel").onclick = () => capStartKind("accel");
  $("capGyro").onclick = () => capStartKind("gyro");
  $("capAccelGyro").onclick = () => capStartKind("accel-gyro");
  $("capHeart").onclick = () => capStartKind("heart");
  $("capSpo2").onclick = () => capStartKind("spo2");
  $("capStop").onclick = () => capState ? capStop(capState) : recoverMotion();
  $("capTemp").onclick = capTemp;
  $("devRename").onclick = async () => {
    if (!confirm('Rename the ring to "Dev Ring"? (advertises after you disconnect)')) return;
    try {
      const d = await command(0x18, namePayload("Dev Ring"), 5000);
      $("capOut").className = "on";
      $("capOut").textContent = `✓ renamed to "Dev Ring" (reply ${hex(d)})`;
      log("renamed to Dev Ring", "on");
    } catch (e) { $("capOut").className = "err"; $("capOut").textContent = `rename: ${e.message}`; }
  };
}

// ---- automation hooks (adb / remote DevTools) --------------------------------

window.aero = { state, command, send, collect, connectDevice, startOta, loadUrl, readInfo, logBuf };
window.__pick = () => navigator.bluetooth.requestDevice({ acceptAllDevices: true, optionalServices: SERVICES })
  .then((d) => { window.__device = d; });
window.__usePicked = () => connectDevice(window.__device);

if (!navigator.bluetooth) {
  setStatus("no Web Bluetooth", "err");
  log("this browser has no Web Bluetooth; use Chrome on Android", "err");
  $("connect").disabled = $("connectAll").disabled = true;
}
loadFwList();
refreshButtons();
