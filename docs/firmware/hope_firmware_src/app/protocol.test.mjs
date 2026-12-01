import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import {
  frame, parse, dfuFrame, parseDfu, crc16, crc32, decodeBattery, decodeFeatures,
  decodeHr, hrStartPayload, hrStopPayload, inspectImage, modelMatches,
  decodeImuTest, imuVerdict, IMU_TEST_ON, IMU_COUNTS_PER_G, KEY,
  imuAxisCal, imuMean, NO_REPLY, DANGEROUS, decodeHwStatus, decodeFwRevision,
  namePayload, NAME_RESTORE, RING_NAME, setTimePayload, decodeTodaySport, replyText, imageFwRevision,
  imageSigner, imageTlvs, imageFlashAllowed, HOPE_IMU_FIRMWARE,
  IMU_COUNTS_PER_G_8G, heartRawPayload, spo2RawPayload, measureStopPayload,
  decodeHeartRaw, decodeSpo2Raw, selfTestPayload, decodeSelfTest,
} from "./protocol.js";

const fromHex = (s) => Uint8Array.from(s.replace(/\s+/g, "").match(/../g).map((x) => parseInt(x, 16)));
const withSum = (bytes15) => {
  const b = new Uint8Array(16);
  b.set(bytes15);
  b[15] = b.subarray(0, 15).reduce((a, x) => (a + x) & 255, 0);
  return b;
};

// framing
assert.equal(Buffer.from(frame(3)).toString("hex"), "03000000000000000000000000000003");
assert.equal(crc16(Uint8Array.of(0)), 0x40bf);
assert.equal(Buffer.from(dfuFrame(1)).toString("hex"), "bc010000ffff");
assert.deepEqual(parseDfu(fromHex("bc010100bf4000").buffer), { action: 1, error: 0 });
const bad = withSum(fromHex("03 64 01 00 00 00 00 00 00 00 00 00 00 00 00"));
bad[15] ^= 1;
assert.equal(parse(bad.buffer), null);

// battery: real Aero reply captured by tools/capture_aero.py ("00 64 01 ..." is
// aeroctl's [error flag] + frame[1:], so the frame is 03 64 01 ...).
const bat = parse(withSum(fromHex("03 64 01 00 00 00 00 00 00 00 00 00 00 00 00")).buffer);
assert.deepEqual(decodeBattery(bat.data), { percent: 100, charging: true });
assert.equal(bat.data[1], 1, "the old app read data[1] as percent, which is the charging flag -> '1%'");
assert.deepEqual(decodeBattery(parse(withSum(fromHex("03 3b 00"  + " 00".repeat(12))).buffer).data),
  { percent: 59, charging: false });

// feature bitmap: real Aero reply (RF20CA_2.00.02 factory build)
const feat = decodeFeatures(parse(withSum(fromHex("3c 00 ac 27 b0 00 00 00 10 00 48 00 00 00 00")).buffer).data);
assert.deepEqual(feat.names, [
  "app revision", "BLE pairing", "gesture", "music", "video", "ebook", "game",
  "no single temperature", "notification", "AI analysis", "interval HR remind",
]);
assert.deepEqual(feat.unknown, ["1.5", "9.3", "9.6"]);
assert.ok(!feat.names.includes("heart"), "heart bit is clear in the factory bitmap");

// heart rate (0x69 flow)
assert.deepEqual([...hrStartPayload()], [1, 0, 0]);
assert.deepEqual([...hrStopPayload(72)], [1, 72, 0]);
assert.deepEqual(decodeHr(Uint8Array.of(1, 0, 72)), { type: 1, err: 0, status: "ok", bpm: 72 });
assert.equal(decodeHr(Uint8Array.of(1, 1, 0)).status, "not worn");
assert.equal(decodeHr(Uint8Array.of(1, 2, 0)).status, "measuring");

// images on disk
assert.equal(crc32(new TextEncoder().encode("123456789")), 0xcbf43926);
const fw = (n) => new URL(`../fw/${n}`, import.meta.url);
if (existsSync(fw("RF20_V2.0.bin"))) {
  const stock = inspectImage(new Uint8Array(readFileSync(fw("RF20_V2.0.bin"))));
  assert.equal(stock.ok, true, stock.problems.join("; "));
  assert.equal(stock.model, "RF20_V2.0");
  assert.equal(stock.format, "nRF54 / MCUboot");
  assert.ok(modelMatches(stock, "RF20_V2.0\0"));
  assert.ok(!modelMatches(stock, "RF20CA_V2.0"));
  assert.ok(!modelMatches(stock, ""));
}
if (existsSync(fw("plain_test_10000.bin"))) {
  const plain = inspectImage(new Uint8Array(readFileSync(fw("plain_test_10000.bin"))));
  assert.equal(plain.ok, false, "the broken plaintext test must be flagged");
}
if (existsSync(fw("R02_V3.0.bin"))) {
  const r02 = inspectImage(new Uint8Array(readFileSync(fw("R02_V3.0.bin"))));
  assert.equal(r02.format, "BlueX (R02)");
}

// Bit 7: error flag for replies to keys < 0x80, but also native high keys.
{
  const err = parse(withSum(fromHex("bc ee 00 00 00 00 00 00 00 00 00 00 00 00 00")));
  assert.equal(err.key, 0x3c); assert.equal(err.byte, 0xbc); assert.ok(err.error && err.unsupported);
  const c9 = parse(withSum(fromHex("c9 78 00 c4 ff fe 1f 79 00 c3 ff 00 20 00 00")));
  assert.equal(c9.byte, 0xc9); assert.ok(c9.error && !c9.unsupported, "C9 stream frame is not an EE reply");
}

// IMU test mode 0xC9: two int16 LE triplets; on = C9 63.
{
  assert.equal(KEY.IMU_TEST, 0xc9);
  assert.deepEqual([...IMU_TEST_ON], [0x63]);
  const m = parse(withSum(fromHex("c9 78 00 c4 ff fe 1f 79 00 c3 ff 00 20 00 00")));
  const [a, b] = decodeImuTest(m.data);
  assert.deepEqual(a, { x: 120, y: -60, z: 8190 });
  assert.deepEqual(b, { x: 121, y: -61, z: 8192 });

  let seed = 1;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) - 0.5;
  const still = (q) => Array.from({ length: 120 }, () => {
    const v = (c) => Math.round(c + rnd() * 30);
    const s = { x: v(120), y: v(-60), z: v(IMU_COUNTS_PER_G) };
    return q ? { x: s.x & ~3, y: s.y & ~3, z: s.z & ~3 } : s;
  });
  assert.equal(imuVerdict(still(false).slice(0, 10)).status, "collecting");
  const lsm = imuVerdict(still(false));
  assert.ok(lsm.chip.startsWith("LSM6DSO") && lsm.still && lsm.scaleOk, JSON.stringify(lsm));
  assert.ok(Math.abs(lsm.g - 1) < 0.01);
  const lis = imuVerdict(still(true));
  assert.ok(lis.chip.startsWith("LIS2DW12"), JSON.stringify(lis));
  const half = imuVerdict(still(false).map((s) => ({ x: s.x >> 1, y: s.y >> 1, z: s.z >> 1 })));
  assert.ok(!half.scaleOk, "0.5 g at rest must fail the scale check");
  const moving = imuVerdict(still(false).map((s, i) => ({ ...s, z: s.z + (i % 2 ? 2000 : -2000) })));
  assert.ok(!moving.still, "moving ring must not pass as still");
}

// Six-position check and the no-reply / dangerous key lists.
{
  const G = IMU_COUNTS_PER_G;
  const pos = [{ x: 0.02 * G, y: 0, z: 1.01 * G }, { x: 0.02 * G, y: 0, z: -0.99 * G },
    { x: 1.02 * G, y: 0, z: 0.01 * G }, { x: -0.98 * G, y: 0, z: 0 }];
  const [x, y, z] = imuAxisCal(pos);
  assert.ok(x.done && Math.abs(x.offset - 0.02) < 1e-9 && Math.abs(x.scale - 1.0) < 1e-9, JSON.stringify(x));
  assert.ok(!y.done);
  assert.ok(z.done && Math.abs(z.offset - 0.01) < 1e-9 && Math.abs(z.scale - 1.0) < 1e-9, JSON.stringify(z));
  const m = imuMean([{ x: 0, y: 0, z: G }, { x: 0, y: 0, z: G }, { x: 100, y: 0, z: 0 }], 2);
  assert.equal(m.n, 2);
  assert.ok(Math.abs(m.x - 50) < 1e-9);
  assert.ok(NO_REPLY.has(0x50) && NO_REPLY.has(0xc9) && !NO_REPLY.has(0x03));
  assert.ok(DANGEROUS.has(0xff) && DANGEROUS.has(0xcd) && !DANGEROUS.has(0x50));
}

// 0xA0 hardware status and the HOPE firmware tag.
{
  const m = parse(withSum(fromHex("a0 0e 23 21 64 10 04 00 00 00 08 59 00 07 00")));
  assert.equal(m.byte, 0xa0);
  const h = decodeHwStatus(m.data);
  assert.ok(h.charger.ok && h.imu.ok && h.ppg.ok && h.temp.ok && h.haptic.ok);
  assert.equal(h.mv, 4100);
  assert.equal(h.percent, 100);
  assert.equal(h.haptic.id, "id 0x2340");
  assert.deepEqual(h.irq, { imu: true, ppg: true, charger: true });
  const bad = decodeHwStatus(parse(withSum(fromHex("a0 00 00 00 32 0e 74 00 00 00 00 00 00 00 00"))).data);
  assert.ok(!bad.charger.ok && !bad.imu.ok && !bad.temp.ok && !bad.haptic.ok && bad.mv === 3700);
  assert.deepEqual(decodeFwRevision("HOPE_V1.1____260709"), { hope: true, dev: false, version: "V1.1", build: "260709" });
  assert.deepEqual(decodeFwRevision("HOPE_V1.12___260709"), { hope: true, dev: false, version: "V1.12", build: "260709" });
  assert.deepEqual(decodeFwRevision("RF20_2.00.36_260709"), { hope: false, dev: false, version: "2.00.36", build: "260709" });
  assert.deepEqual(decodeFwRevision("HOPE_Vdev____260709"), { hope: true, dev: true, version: "Dev", build: "260709" });
  assert.deepEqual(decodeFwRevision("HOPE_Vdev_CA___260825"), { hope: true, dev: true, version: "Dev", build: "260825" });
}

// ring name (0x18), clock (0x01), today's activity (0x48), version text (0x93)
{
  const hx = (b) => Buffer.from(b).toString("hex");
  assert.equal(RING_NAME, "HOPE Ring");
  assert.equal(hx(frame(0x18, namePayload(RING_NAME))).slice(0, 24), "18320948 4f50452052696e67".replace(" ", ""));
  assert.equal(hx(NAME_RESTORE), "320100");
  assert.throws(() => namePayload(""));
  assert.throws(() => namePayload("x".repeat(13)));
  assert.equal(namePayload("x".repeat(12)).length, 14); // fits one frame
  assert.ok(!NO_REPLY.has(0x18)); // FUN_00028678 always replies `18 sub len`
  assert.equal(hx(setTimePayload(new Date(2026, 10, 27, 9, 5, 59))), "261127090559");
  assert.deepEqual(decodeTodaySport(fromHex("0004d2000000000037000315 0000")), { steps: 1234, kcal: 55, distance: 789 });
  assert.equal(replyText(fromHex("322e30302e33365f323630373039")), "2.00.36_260709");
  assert.equal(replyText(new Uint8Array(14)), "");
}

// release images: DIS string inside the payload, Colmi signature
{
  assert.equal(HOPE_IMU_FIRMWARE, "HOPE_Vimu1___261201");
  const raw = new Uint8Array(0x900);
  raw.set(new TextEncoder().encode(`${HOPE_IMU_FIRMWARE}\0`), 0x850);
  assert.equal(imageFwRevision(raw), HOPE_IMU_FIRMWARE);
  const imu = { ok: true, model: "RF20_V2.0", fwRevision: HOPE_IMU_FIRMWARE };
  for (const signer of [undefined, null, "none", "colmi"]) {
    assert.equal(imageFlashAllowed({ ...imu, signer }, "RF20_V2.0", false), false);
    assert.equal(imageFlashAllowed({ ...imu, signer }, "RF20_V2.0", true), false,
      "pending/unsigned/unknown IMU1 images cannot be forced through override");
  }
  assert.equal(imageFlashAllowed({ ...imu, signer: "hope" }, "RF20_V2.0"), true);
  assert.equal(imageFlashAllowed({ ...imu, signer: "hope" }, "RF20CA_V2.0", true), false);
  assert.equal(imageFlashAllowed({ ...imu, signer: "hope", ok: false }, "RF20_V2.0", true), false);
  assert.equal(imageFlashAllowed(null, "RF20_V2.0", true), false);
  const legacy = { ok: true, model: "RF20_V2.0", fwRevision: "HOPE_Vdev____260709", signer: null };
  assert.equal(imageFlashAllowed(legacy, "RF20_V2.0"), true);
  assert.equal(imageFlashAllowed({ ...legacy, ok: false }, "RF20_V2.0", true), true);
}

for (const [path, rev, signer] of [
  ["fw/releases/V1.0/RF20_V2.0_2.00.36_260709.bin", "RF20_2.00.36_260709", "colmi"],
  ["fw/releases/V1.1/HOPE_V1.1.bin", "HOPE_V1.1____260709", "none"],
  ["fw/HOPE_V1.1_oursigned.bin", "HOPE_V1.1____260709", "hope"],
  ["fw/HOPE_DEVCA1_oursigned.bin", "HOPE_Vdev_CA___260825", "hope"],
]) {
  const file = new URL(`../${path}`, import.meta.url);
  if (!existsSync(file)) continue;
  const raw = new Uint8Array(readFileSync(file));
  assert.equal(imageFwRevision(raw), rev, path);
  assert.equal(inspectImage(raw).fwRevision, rev);
  assert.ok(imageTlvs(raw).tlvs.has(0x10) && imageTlvs(raw).tlvs.has(0x22));
  assert.equal(await imageSigner(raw), signer, path);
  const bent = raw.slice();
  bent[0x900] ^= 1;
  assert.equal(await imageSigner(bent), "none"); // one flipped payload bit breaks a good signature
}

// developer firmware: raw sensor decoders, payloads, +-8 g IMU scale
{
  // 0x69 type 13 heart raw: ppg, hr, green PPG (LE), XYZ int16 LE
  const hr = decodeHeartRaw(fromHex("0d 00 2a 48 34 12 00 00 0a 00 f6 ff 64 00"));
  assert.deepEqual(hr, { type: 0x0d, err: 0, ppg: 0x2a, hr: 0x48, green: 0x1234, ax: 10, ay: -10, az: 100 });
  // 0x69 type 14 SpO2 raw: count, spo2, red (LE), IR (LE), XYZ
  const sp = decodeSpo2Raw(fromHex("0e 00 05 62 11 00 22 00 0a 00 00 00 00 00"));
  assert.deepEqual(sp, { type: 0x0e, err: 0, count: 5, spo2: 0x62, red: 0x11, ir: 0x22, ax: 10, ay: 0, az: 0 });

  // request/stop payloads: 16-bit LE seconds; stop carries the type
  assert.deepEqual([...heartRawPayload(30)], [0x0d, 30, 0]);
  assert.deepEqual([...heartRawPayload(600)], [0x0d, 0x58, 0x02]); // 600 = 0x258
  assert.deepEqual([...spo2RawPayload(30)], [0x0e, 30, 0]);
  assert.deepEqual([...measureStopPayload(0x0d)], [0x0d, 0, 0]);
  assert.deepEqual([...selfTestPayload()], [0x01]);

  // 0xA1 self-test: 16-bit big-endian fields; field1/10 is the candidate temp
  const st = decodeSelfTest(fromHex("05 01 5e 00 64 fe d4 00 00 00 00 00 00 00"));
  assert.equal(st.sub, 5);
  assert.equal(st.tempC, 35); // 0x015e = 350 -> 35.0 C
  assert.equal(st.f2, 0x0064);

  // +-8 g scale: 1 g at rest reads ~1.0 when decoded with the dev counts/g
  assert.equal(IMU_COUNTS_PER_G_8G, 4098);
  const still8 = Array.from({ length: 40 }, () => ({ x: 20, y: -10, z: IMU_COUNTS_PER_G_8G }));
  const v8 = imuVerdict(still8, IMU_COUNTS_PER_G_8G);
  assert.ok(v8.scaleOk && Math.abs(v8.g - 1) < 0.05, `dev +-8 g scale: g=${v8.g}`);
  const m8 = imuMean([{ x: 0, y: 0, z: IMU_COUNTS_PER_G_8G }], 1, IMU_COUNTS_PER_G_8G);
  assert.ok(Math.abs(m8.g - 1) < 0.01);

  // the Firmware card / flash-verify must read the dev DIS string out of an image
  const img = new Uint8Array(0x900);
  img.set(new TextEncoder().encode("\0HOPE_Vdev____260709\0"), 0x860);
  assert.equal(imageFwRevision(img), "HOPE_Vdev____260709");
  const imgCa = new Uint8Array(0x900);
  imgCa.set(new TextEncoder().encode("\0RF20CA_V2.0\0HOPE_Vdev_CA___260825\0"), 0x860);
  assert.equal(imageFwRevision(imgCa), "HOPE_Vdev_CA___260825");
}

console.log("protocol tests pass");
