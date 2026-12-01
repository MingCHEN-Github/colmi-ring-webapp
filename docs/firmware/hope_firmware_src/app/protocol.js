// Colmi/QRing wire protocol. Portable; no DOM.
//
// Decoders mirror the vendor SDK (`com.oudmon.ble`, decomp/aar). The SDK hands
// every response parser `frame[1..14]` (QCDataParser: copyOfRange(data, 1,
// len - 1)); `parse().data` below is exactly that slice, so SDK `data[i]`
// equals our `data[i]`.
export const SVC_UART = "6e40fff0-b5a3-f393-e0a9-e50e24dcca9e";
export const CH_WRITE = "6e400002-b5a3-f393-e0a9-e50e24dcca9e";
export const CH_NOTIFY = "6e400003-b5a3-f393-e0a9-e50e24dcca9e";
export const SVC_DFU = "de5bf728-d711-4e47-af26-65e3012a5dc7";
export const CH_DFU_WRITE = "de5bf72a-d711-4e47-af26-65e3012a5dc7";
export const CH_DFU_NOTIFY = "de5bf729-d711-4e47-af26-65e3012a5dc7";
export const SVC_DIS = "0000180a-0000-1000-8000-00805f9b34fb";
export const CH_HW = "00002a27-0000-1000-8000-00805f9b34fb";
export const CH_FW = "00002a26-0000-1000-8000-00805f9b34fb";

export const KEY = {
  BATTERY: 0x03,
  REALTIME_HR: 0x1e, // QRing keepalive; RF20 2.00.36 does not implement it (replies 9E EE)
  FEATURES: 0x3c,
  FIND: 0x50,
  NOTIFY_EVENT: 0x51,
  HR_START: 0x69,
  HR_STOP: 0x6a,
  HW_STATUS: 0xa0, // hardware status: which chips answered, battery mV, interrupt lines
  IMU_TEST: 0xc9, // raw accelerometer stream (test mode)
  FALL: 0xcb, // ours
};

// History wipe on Colmi firmware (FUN_000280c8 -> FUN_00028f64): erases every
// history store (HR, temperature, SpO2, HRV, stress, sleep, steps), writes the
// current settings back, keeps BLE pairing, reboots ~2 s later. No reply.
// HOPE builds (V1.1+) block 0xFF.
export const WIPE_HISTORY = Uint8Array.of(0x66, 0x66);

// Keys the RF20 firmware acts on without sending any reply frame (dispatcher
// map, docs/HARDWARE_MAP.md). The console sends these without waiting.
export const NO_REPLY = new Set([0x08, 0x0c, 0x0e, 0x21, 0x50, 0x81, 0xb0, 0xbf,
  0xc0, 0xc3, 0xc4, 0xc5, 0xc7, 0xc8, 0xc9, 0xce, 0xfe, 0xff]);
// Keys that power off, erase, wipe, write memory or fake data. The console asks first.
export const DANGEROUS = new Map([
  [0x08, "powers the ring off or resets it"],
  [0xc4, "erases settings/storage and resets the ring"],
  [0xc6, "with 6C wipes all data and reboots the ring"],
  [0xcd, "reads or writes arbitrary ring memory"],
  [0xfe, "writes fake sleep records"],
  [0xff, "wipes all data on the ring"],
]);

// Ring name: Colmi's OEM naming command 0x18 (FUN_00028678 -> FUN_00029010).
// Payload `sub len name`: sub 0x32 = advertise the name exactly as given
// (0x02/0x12/0x22 add "O_" and/or "_83D1"-style suffixes). The name (1..12
// bytes) goes into the device config (flash 0x115000, which the history wipe
// keeps) and the advertising name is rebuilt at once. An empty name (first
// byte 0) restores the default `R20_` + 4 hex digits of the MAC. Reply: `18 sub len`.
export const RING_NAME = "HOPE Ring";
export function namePayload(name) {
  const b = new TextEncoder().encode(name);
  if (b.length < 1 || b.length > 12) throw new Error("name must be 1..12 bytes");
  return Uint8Array.of(0x32, b.length, ...b);
}
export const NAME_RESTORE = Uint8Array.of(0x32, 0x01, 0x00);

// 0x01 set time: BCD year-2000, month, day, hour, minute, second (FUN_00027a98).
export function setTimePayload(t = new Date()) {
  const bcd = (n) => ((Math.floor(n / 10) << 4) | (n % 10));
  return Uint8Array.of(bcd(t.getFullYear() % 100), bcd(t.getMonth() + 1), bcd(t.getDate()),
    bcd(t.getHours()), bcd(t.getMinutes()), bcd(t.getSeconds()));
}

// 0x48 today's activity (FUN_00055624): data[0..2] steps (24-bit big-endian),
// data[6..8] and data[9..11] two more counters; the SDK names them calories and
// distance, units not confirmed on the ring.
export function decodeTodaySport(d) {
  const u24 = (i) => (d[i] << 16) | (d[i + 1] << 8) | d[i + 2];
  return { steps: u24(0), kcal: u24(6), distance: u24(9) };
}

// Printable text in a reply (0x93 version, 0x9E name).
export const replyText = (d) => String.fromCharCode(...d.filter((x) => x >= 0x20 && x < 0x7f)).trim();

export const sum8 = (b) => b.reduce((a, x) => (a + x) & 0xff, 0);
export const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join(" ");

export function frame(key, payload = new Uint8Array()) {
  if (payload.length > 14) throw new Error("payload > 14");
  const out = new Uint8Array(16);
  out[0] = key;
  out.set(payload, 1);
  out[15] = sum8(out.subarray(0, 15));
  return out;
}

export function parse(buf) {
  const b = new Uint8Array(buf);
  if (b.length !== 16) return null;
  if (sum8(b.subarray(0, 15)) !== b[15]) return null;
  const data = b.slice(1, 15);
  // `error` = bit 7, as in the SDK. The firmware also has commands at 0x80+
  // (0xC9 test stream, 0xA0 status, 0xCB fall), so callers decide: bit 7 is an
  // error only when it answers a pending request for `key`; otherwise `byte`
  // is the key. `unsupported` = the firmware's default reply `EE 00 ...`.
  const unsupported = data[0] === 0xee && data.subarray(1).every((x) => x === 0);
  return { key: b[0] & 0x7f, byte: b[0], error: !!(b[0] & 0x80), unsupported, data };
}

// BatteryRsp: data[0] = percent, data[1] == 1 -> charging.
export function decodeBattery(d) {
  return { percent: d[0], charging: d[1] === 1 };
}

// DeviceSupportFunctionRsp. [byte, bit, name]; data[0] is unused by the SDK.
// Byte 5 is a per-feature "touch" set, only meaningful when non-zero.
const FEATURE_BITS = [
  [1, 0, "touch"], [1, 1, "moslin"], [1, 2, "app revision"], [1, 3, "BLE pairing"],
  [1, 6, "no screen"], [1, 7, "gesture"],
  [2, 0, "music"], [2, 1, "video"], [2, 2, "ebook"], [2, 3, "camera"],
  [2, 4, "phone call"], [2, 5, "game"], [2, 6, "heart"],
  [3, 0, "skin temperature"], [3, 2, "long sit"], [3, 3, "drink"],
  [3, 4, "no single temperature"], [3, 5, "notification"], [3, 7, "AI analysis"],
  [4, 3, "gesture DND"], [4, 4, "TP sleep"], [4, 5, "RT11"], [4, 7, "resume services"],
  [5, 0, "music touch"], [5, 1, "video touch"], [5, 2, "ebook touch"], [5, 3, "camera touch"],
  [5, 4, "phone call touch"], [5, 5, "game touch"], [5, 6, "heart touch"], [5, 7, "moslin touch"],
  [6, 3, "lover space"], [6, 4, "worship"], [6, 5, "new praise"], [6, 6, "alarm"], [6, 7, "do not disturb"],
  [7, 0, "ultraviolet"], [7, 1, "call reminder"], [7, 2, "interval SpO2"], [7, 3, "interval HR"],
  [7, 4, "interval HR remind"], [7, 5, "friends"], [7, 6, "lover interact"], [7, 7, "interval temperature"],
  [9, 1, "ECG"], [9, 4, "audio"], [9, 7, "WiFi import"],
  [10, 0, "audio coding"], [10, 2, "emotion"], [10, 3, "Opus audio"],
];

// Returns { names, unknown, raw }. `unknown` lists set bits the SDK does not
// name (as "byte.bit"), so nothing the firmware reports is hidden.
export function decodeFeatures(d) {
  const names = [], known = new Set();
  for (const [byte, bit, name] of FEATURE_BITS) {
    known.add(byte * 8 + bit);
    if (d[byte] & (1 << bit)) names.push(name);
  }
  const unknown = [];
  for (let byte = 1; byte < d.length; byte++) {
    for (let bit = 0; bit < 8; bit++) {
      if ((d[byte] & (1 << bit)) && !known.has(byte * 8 + bit)) unknown.push(`${byte}.${bit}`);
    }
  }
  return { names, unknown, raw: hex(d) };
}

// StartHeartRateReq (0x69): [type, sub, seconds]. QRing starts HR with
// getSimpleReq(1) = [1, 0, 0] and stops with StopHeartRateReq (0x6A)
// [1, lastBpm, 0]. QRing also sends a 0x1E [3] keepalive every 20 s; the RF20
// firmware has no 0x1E handler (it answers "unsupported"), so we do not.
export const HR_TYPE = 1;
export const hrStartPayload = () => Uint8Array.of(HR_TYPE, 0, 0);
export const hrStopPayload = (bpm = 0) => Uint8Array.of(HR_TYPE, bpm & 0xff, 0);

// StartHeartRateRsp, simple types: data[0] type, data[1] errCode, data[2]
// value. QRing treats errCode 1 as "ring not worn" and 0/2 as in progress.
export function decodeHr(d) {
  const err = d[1];
  const status = err === 0 ? "ok" : err === 1 ? "not worn" : err === 2 ? "measuring" : `error ${err}`;
  return { type: d[0], err, status, bpm: d[2] };
}

// ---- firmware images -------------------------------------------------------

const ascii = (b) => {
  let s = "";
  for (const x of b) { if (!x) break; s += String.fromCharCode(x); }
  return s.trim();
};
const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;

export function crc32(data) {
  let crc = 0xffffffff;
  for (const x of data) {
    crc ^= x;
    for (let i = 0; i < 8; i++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// Colmi OTA container (docs/CONTAINER.md, docs/FIRMWARE.md).
//   nRF54 (Aero): magic e5c3bd81, 0x50 header, 0x0C = additive sum of [0x50:],
//                 MCUboot image (magic 96f3b83d) at 0x50.
//   BlueX (R02):  magic 78563412, 0x100 header, 0x04 = CRC32 of payload.
// Returns { ok, format, version, model, size, problems[] }.
export function inspectImage(raw) {
  const problems = [];
  const out = { ok: false, format: "unknown", version: "", model: "", size: raw.length, problems };
  if (raw.length < 0x100) { problems.push("file too small"); return out; }
  const magic = u32(raw, 0);
  out.version = ascii(raw.subarray(0x10, 0x30));
  out.model = ascii(raw.subarray(0x30, 0x50));
  if (magic === 0x81bdc3e5) {
    out.format = "nRF54 / MCUboot";
    const body = raw.length - 0x50;
    if (u32(raw, 4) !== body || u32(raw, 8) !== body) problems.push("length field does not match file size");
    let sum = 0;
    for (let i = 0x50; i < raw.length; i++) sum = (sum + raw[i]) >>> 0;
    if (u32(raw, 0x0c) !== sum) problems.push("0x0C checksum is wrong (not the additive sum of the body)");
    if (u32(raw, 0x50) !== 0x96f3b83d) problems.push("no plaintext MCUboot header at 0x50 (encrypted A0x image?)");
  } else if (magic === 0x12345678) {
    out.format = "BlueX (R02)";
    const body = raw.length - 0x100;
    if (u32(raw, 8) !== body) problems.push("length field does not match file size");
    if (u32(raw, 4) !== crc32(raw.subarray(0x100))) problems.push("payload CRC32 is wrong");
  } else {
    problems.push("not a Colmi image (unknown magic)");
  }
  if (!out.model) problems.push("empty model string");
  out.ok = problems.length === 0;
  out.fwRevision = imageFwRevision(raw);
  return out;
}

// Image-signing public keys (public halves only). A ring installs only images
// signed with the key in its bootloader (SPKI at 0x92ff): Colmi's on a stock
// ring, HOPE's on a ring re-keyed per docs/FLEET_REKEY.md.
const SIGNING_KEYS = {
  // Colmi RF20, recovered from a stock signature (keys/vendor_rf20/pubkey.der)
  colmi: "3059301306072a8648ce3d020106082a8648ce3d03010703420004bf9746008607ca862e606125e1e8f3c070d2495b3fb71dac0610e67d30db49ade5601414cf5cd5355ce31acd13b66eef540d7f55802eff3a9e6938e2b684718f",
  // HOPE (keys/our_signing_key.pem), as written into fw/bootloader/RF20_2.00.36_bootloader_hopekey.bin
  hope: "3059301306072a8648ce3d020106082a8648ce3d030107034200048519ca217837795fe1828b08a493fa3a788ddb4869cc56772050077cfbddcebd08cd4d1d3693af386f50ad6eb32b877e4d2cbfa46c46dc3f08ff13ec432fd9a0",
};

// MCUboot TLV area right after the payload: 0x10 = SHA-256 and 0x22 = ECDSA
// P-256 signature (DER) over bytes [0x50, tlv).
export function imageTlvs(raw) {
  if (raw.length < 0x60 || u32(raw, 0x50) !== 0x96f3b83d) return null;
  const off = 0x50 + (raw[0x58] | (raw[0x59] << 8)) + u32(raw, 0x5c);
  if (off + 4 > raw.length || (raw[off] | (raw[off + 1] << 8)) !== 0x6907) return null;
  const end = Math.min(raw.length, off + (raw[off + 2] | (raw[off + 3] << 8)));
  const tlvs = new Map();
  for (let q = off + 4; q + 4 <= end;) {
    const t = raw[q] | (raw[q + 1] << 8), n = raw[q + 2] | (raw[q + 3] << 8);
    tlvs.set(t, raw.subarray(q + 4, q + 4 + n));
    q += 4 + ((n + 3) & ~3);
  }
  return { off, tlvs };
}

// Which key signed the image: "colmi", "hope", "none" (neither verifies), or
// null = cannot tell (no WebCrypto, no signature TLV).
export async function imageSigner(raw) {
  const t = imageTlvs(raw), sig = t?.tlvs.get(0x22);
  if (!sig || !globalThis.crypto?.subtle) return null;
  try {
    // DER (30 len 02 lr r 02 ls s) -> raw r || s, 32 bytes each
    const ints = [];
    for (let q = 2; q < sig.length && ints.length < 2;) {
      const n = sig[q + 1];
      let v = sig.subarray(q + 2, q + 2 + n);
      while (v.length > 32 && v[0] === 0) v = v.subarray(1);
      const pad = new Uint8Array(32);
      pad.set(v, 32 - v.length);
      ints.push(pad);
      q += 2 + n;
    }
    const rs = new Uint8Array(64);
    rs.set(ints[0], 0); rs.set(ints[1], 32);
    for (const [who, hexKey] of Object.entries(SIGNING_KEYS)) {
      const spki = Uint8Array.from(hexKey.match(/../g), (h) => parseInt(h, 16));
      const key = await crypto.subtle.importKey("spki", spki, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
      if (await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, rs, raw.subarray(0x50, t.off))) return who;
    }
    return "none";
  } catch { return null; }
}

// The DIS firmware-revision string inside the payload ("RF20_2.00.36_260709",
// "HOPE_V1.1____260709"): what the ring reports once this image is running.
export const HOPE_IMU_FIRMWARE = "HOPE_Vimu1___261201";

export function imageFwRevision(raw) {
  let text = "";
  for (let i = 0x850; i < raw.length; i++) text += raw[i] >= 0x20 && raw[i] < 0x7f ? String.fromCharCode(raw[i]) : "\n";
  const m = /(?:^|\n)(HOPE_Vimu1___261201|HOPE_V(?:dev|\d+\.\d+)[_A-Za-z0-9]*?\d{6}|[A-Z][A-Z0-9]{1,7}_\d+\.\d+\.\d+_\d{6})(?=\n)/m.exec(text);
  return m ? m[1] : "";
}

// The ring rejects an image whose header model differs from the installed
// payload's model (RSP_DATA_CONTENT at the first data packet). The DIS
// hardware string (0x2A27) reports the installed model.
export const modelMatches = (image, ringHardware) =>
  !!ringHardware && image.model === ringHardware.replace(/\0/g, "").trim();

// New IMU1 images require completed HOPE-signature verification. An unsigned
// offline candidate, pending WebCrypto result, or model mismatch cannot be
// overridden. Legacy image policy remains unchanged.
export function imageFlashAllowed(image, ringHardware, override = false) {
  if (!image) return false;
  if (image.fwRevision === HOPE_IMU_FIRMWARE) {
    return image.ok && modelMatches(image, ringHardware) && image.signer === "hope";
  }
  return (image.ok && modelMatches(image, ringHardware)) || override;
}

// ---- DFU (unchanged wire format; proven on R02 and the Aero) -----------------

export function crc16(data) {
  let crc = 0xffff;
  for (const x of data) {
    crc ^= x;
    for (let i = 0; i < 8; i++) crc = crc & 1 ? (crc >> 1) ^ 0xa001 : crc >> 1;
  }
  return crc & 0xffff;
}

export function dfuFrame(action, payload = null) {
  const head = payload
    ? new Uint8Array([0xbc, action, payload.length & 0xff, payload.length >> 8,
                      crc16(payload) & 0xff, crc16(payload) >> 8])
    : new Uint8Array([0xbc, action, 0, 0, 0xff, 0xff]);
  if (!payload) return head;
  const out = new Uint8Array(head.length + payload.length);
  out.set(head);
  out.set(payload, head.length);
  return out;
}

export function parseDfu(buf) {
  const b = new Uint8Array(buf);
  if (b.length < 6 || b[0] !== 0xbc) return null;
  const len = b[2] | (b[3] << 8);
  if (len !== b.length - 6) return null;
  if ((crc16(b.subarray(6)) & 0xffff) !== (b[4] | (b[5] << 8))) return null;
  return { action: b[1], error: b.length > 6 ? b[6] : 1 };
}

// ---- IMU test mode (0xC9) ------------------------------------------------------
// Firmware handler (V1.0 @0x28512): if the flag is 0x63 it is cleared, else it
// takes payload[0]. The accelerometer consumer streams while the flag is 0x63.
// So `C9 63` starts the stream and any further `C9 xx` stops it. No reply frame.
// Each frame carries two raw samples X1 Y1 Z1 X2 Y2 Z2, int16 little-endian,
// before the firmware's axis remap. The driver runs the LSM6DSO at 26 Hz,
// +-4 g, 0.122 mg/LSB (1 g = 8197 counts); its LIS2DW12 fallback is +-4 g,
// 14-bit left-justified (same scale, low 2 bits always 0).
export const IMU_TEST_ON = Uint8Array.of(0x63);
export const IMU_TEST_OFF = Uint8Array.of(0x00);
export const IMU_COUNTS_PER_G = 8197;     // LSM6DSO +-4 g (0.122 mg/LSB), Colmi/V1.1 builds
export const IMU_COUNTS_PER_G_8G = 4098;  // HOPE dev build +-8 g (0.244 mg/LSB, CTRL1_XL 0x4C)

const i16 = (d, o) => ((d[o] | (d[o + 1] << 8)) << 16) >> 16;
export function decodeImuTest(d) {
  return [0, 6].map((o) => ({ x: i16(d, o), y: i16(d, o + 2), z: i16(d, o + 4) }));
}

// ---- raw sensor streams (developer firmware) -------------------------------
// The firmware already carries raw measurement modes; the dev build just makes
// the IMU fast enough (104 Hz) to be useful. `0x69` type 13 (heart raw) and 14
// (SpO2 raw) stream PPG counts + accel; the seconds field is a 16-bit LE
// minimum of 10 s (docs/PROTOCOL.md). Stop with `0x6A [type 0 0]`.
export const heartRawPayload = (secs = 30) => Uint8Array.of(0x0d, secs & 0xff, (secs >> 8) & 0xff);
export const spo2RawPayload = (secs = 30) => Uint8Array.of(0x0e, secs & 0xff, (secs >> 8) & 0xff);
export const measureStopPayload = (type) => Uint8Array.of(type, 0, 0);

// 0x69 type 13: data[2] PPG count, [3] HR, [4..5] green PPG (LE), [8..13] XYZ int16 LE.
export function decodeHeartRaw(d) {
  return { type: d[0], err: d[1], ppg: d[2], hr: d[3], green: d[4] | (d[5] << 8),
    ax: i16(d, 8), ay: i16(d, 10), az: i16(d, 12) };
}
// 0x69 type 14: data[2] count, [3] SpO2, [4..5] red (LE), [6..7] IR (LE), [8..13] XYZ.
export function decodeSpo2Raw(d) {
  return { type: d[0], err: d[1], count: d[2], spo2: d[3], red: d[4] | (d[5] << 8),
    ir: d[6] | (d[7] << 8), ax: i16(d, 8), ay: i16(d, 10), az: i16(d, 12) };
}
// Factory self-test (0xA1): trigger `A1 01` (FUN_0002a6f8 gates on payload==1).
// Replies are `A1 <sub> ...` with 16-bit big-endian fields (temperature*10 and
// raw accel), sub-code layout unconfirmed across builds, so decode generically.
export const selfTestPayload = () => Uint8Array.of(0x01);
const u16be = (d, o) => (d[o] << 8) | d[o + 1];
export function decodeSelfTest(d) {
  return { sub: d[0], f1: u16be(d, 1), f2: u16be(d, 3), f3: u16be(d, 5), f4: u16be(d, 7),
    tempC: u16be(d, 1) / 10, raw: hex(d) };
}

// Classify a run of samples: scale check at rest and which chip produced them.
export function imuVerdict(samples, cpg = IMU_COUNTS_PER_G) {
  const n = samples.length;
  if (n < 40) return { n, status: "collecting" };
  const mags = samples.map((s) => Math.hypot(s.x, s.y, s.z) / cpg);
  const mean = mags.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(mags.reduce((a, m) => a + (m - mean) ** 2, 0) / n);
  const vals = samples.flatMap((s) => [s.x, s.y, s.z]);
  const lowBits = vals.filter((v) => (v & 3) !== 0).length / vals.length;
  const chip = lowBits < 0.02 ? "LIS2DW12 (14-bit, low bits always 0)"
    : lowBits > 0.3 ? "LSM6DSO (16-bit)" : "unclear";
  const still = sd < 0.03;
  const scaleOk = Math.abs(mean - 1) < 0.1;
  return { n, status: "done", g: mean, sd, lowBits, chip, still, scaleOk };
}

// Per-axis offset and scale from still positions (mean counts per position).
// Each axis needs one position near +1 g and one near -1 g on that axis.
export function imuAxisCal(positions, cpg = IMU_COUNTS_PER_G) {
  return ["x", "y", "z"].map((axis) => {
    const v = positions.map((p) => p[axis] / cpg);
    const hi = Math.max(...v), lo = Math.min(...v);
    if (!(hi > 0.7 && lo < -0.7)) return { axis, done: false, hi, lo };
    return { axis, done: true, hi, lo, offset: (hi + lo) / 2, scale: (hi - lo) / 2 };
  });
}

// Mean of the last n samples (counts) and its magnitude in g.
export function imuMean(samples, n = 50, cpg = IMU_COUNTS_PER_G) {
  const s = samples.slice(-n);
  const m = (k) => s.reduce((a, x) => a + x[k], 0) / s.length;
  const x = m("x"), y = m("y"), z = m("z");
  return { n: s.length, x, y, z, g: Math.hypot(x, y, z) / cpg };
}

// 0xA0 hardware status (RF20 FUN_0002a634, docs/HARDWARE_MAP.md). Every field is
// what the chip itself answered at boot, or an interrupt line that has fired
// since boot, so it checks the board, not just the firmware's plan.
const HAPTIC_IDS = { 2: "id 0x00", 4: "id 0x01", 5: "id 0x23", 6: "id 0x24", 7: "id 0x2330", 8: "id 0x2340", 9: "id 0x2350", 10: "id 0x2430", 11: "id 0x2450" };
export function decodeHwStatus(d) {
  const irq = d[12];
  return {
    charger: { ok: d[0] === 0x0e, raw: d[0] },
    imu: { ok: d[1] === 0x23, raw: d[1] },
    ppg: { ok: d[2] === 0x21, raw: d[2] },
    percent: d[3],
    mv: (d[4] << 8) | d[5],
    haptic: { ok: d[9] >= 7 && d[9] <= 9, type: d[9], id: HAPTIC_IDS[d[9]] || null },
    temp: { ok: d[10] === 0x59, raw: d[10] },
    irq: { imu: !!(irq & 1), ppg: !!(irq & 2), charger: !!(irq & 4) },
    unknown: { b6: d[6], u7: (d[7] << 8) | d[8] },
  };
}

// DIS firmware revision: "HOPE_V1.1____260709" (RF20 HOPE build), "HOPE_Vdev_CA___260825"
// (RF20CA dev build) or "RF20_2.00.36_260709" / "RF20CA_2.00.02_260825" (Colmi stock).
export function decodeFwRevision(s) {
  const m = /^HOPE_V(dev|\d+\.\d+)[_A-Za-z0-9]*?(\d{6})$/.exec(s);
  if (m) {
    const dev = m[1] === "dev";
    return { hope: true, dev, version: dev ? "Dev" : `V${m[1]}`, build: m[2] };
  }
  const v = /^RF20_(\d+\.\d+\.\d+)_(\d{6})$/.exec(s);
  return v ? { hope: false, dev: false, version: v[1], build: v[2] }
           : { hope: false, dev: false, version: s, build: "" };
}
