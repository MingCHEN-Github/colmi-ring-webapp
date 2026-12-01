import assert from "node:assert/strict";
import test from "node:test";
import { recordDevCa2Gyro, stopDevCa2Gyro } from "./devca2-gyro.js";

const payload = (...bytes) => {
  const result = new Uint8Array(14);
  result.set(bytes);
  return result;
};
const timeout = () => {
  throw Object.assign(new Error("no reply to 0xca"), { code: "DEVCA2_POLL_NO_REPLY" });
};

test("matched enable, one outstanding poll at a time, and confirmed stop", async () => {
  const calls = [];
  const samples = [];
  let enabled = false, active = true, outstanding = false;
  const command = async (key, data, ms, raw) => {
    assert.equal(key, 0xca);
    assert.equal(outstanding, false);
    outstanding = true;
    const sub = data[0];
    calls.push(sub);
    await Promise.resolve();
    outstanding = false;
    if (sub === 2) {
      assert.ok(enabled);
      assert.equal(raw, true);
      assert.equal(ms, 650);
      return samples.length ? payload(0) : payload(0xee);
    }
    assert.ok(!raw);
    return payload(sub);
  };
  await recordDevCa2Gyro({command, isActive: () => active, onEnabled: () => { enabled = true; },
    onSample: p => { samples.push(p[0]); if (samples.length === 2) active = false; }});
  assert.deepEqual(calls, [1, 2, 2]);
  assert.deepEqual(samples, [238, 0]);
  await stopDevCa2Gyro(command);
  assert.deepEqual(calls, [1, 2, 2, 0]);
});

test("control ACKs are mode-specific with zero padding", async () => {
  for (const ack of [payload(0), payload(0xee), payload(1, 0, 1), Uint8Array.of(1)]) {
    await assert.rejects(recordDevCa2Gyro({command: async () => ack, isActive: () => true,
      onEnabled: assert.fail, onSample: assert.fail}), /acknowledge enabling/);
  }
  await assert.rejects(stopDevCa2Gyro(async () => payload(1)), /acknowledge stopping/);
  await assert.rejects(stopDevCa2Gyro(async () => payload(0, 1)), /acknowledge stopping/);
});

test("only three consecutive poll timeouts terminate acquisition; valid samples reset the count", async () => {
  const misses = [], samples = [];
  const replies = [timeout, timeout, () => payload(1), timeout, timeout, timeout];
  const command = async (_, request) => request[0] === 1 ? payload(1) : replies.shift()();
  await assert.rejects(recordDevCa2Gyro({command, isActive: () => true, onEnabled: () => {},
    onMiss: count => misses.push(count), onSample: p => samples.push(p[0])}), /three consecutive gyro polls/i);
  assert.deepEqual(misses, [1, 2, 1, 2, 3]);
  assert.deepEqual(samples, [1]);
  assert.equal(replies.length, 0);
});

test("three silent startup polls re-enable once, then zero samples after six polls explain the failure", async () => {
  const requests = [], misses = [];
  let starts = 0, rearmed = 0;
  const command = async (_, data) => {
    requests.push(data[0]);
    if (data[0] === 1) return payload(1);
    return timeout();
  };
  await assert.rejects(recordDevCa2Gyro({ command, isActive: () => true, onEnabled: () => { starts++; },
    onMiss: n => misses.push(n), onRearm: () => { rearmed++; }, onSample: assert.fail }),
  /acknowledged.*zero gyro snapshots.*diagnostic/i);
  assert.deepEqual(requests, [1, 2, 2, 2, 1, 2, 2, 2]);
  assert.deepEqual(misses, [1, 2, 3, 1, 2, 3]);
  assert.equal(starts, 1);
  assert.equal(rearmed, 1);
});

test("a first post-rearm sample identical to enable ACK is confirmed with another poll", async () => {
  let polls = 0, active = true;
  const rows = [];
  const command = async (_, data) => {
    if (data[0] === 1) return payload(1);
    if (++polls <= 3) return timeout();
    return payload(1);
  };
  await recordDevCa2Gyro({ command, isActive: () => active, onEnabled() {},
    onSample(p) { rows.push(p[0]); active = false; } });
  assert.equal(polls, 5);
  assert.deepEqual(rows, [1]);
});

test("late data during re-enable cannot acknowledge it or become a gyro sample", async () => {
  let enables = 0;
  const command = async (_, data) => {
    if (data[0] === 2) return timeout();
    return ++enables === 1 ? payload(1) : payload(13, 0, 9);
  };
  await assert.rejects(recordDevCa2Gyro({ command, isActive: () => true, onEnabled() {},
    onRearm: assert.fail, onSample: assert.fail }), /acknowledge.*enabl/i);
  assert.equal(enables, 2);
});

test("stopping after the third timeout prevents a second enable", async () => {
  let active = true;
  const requests = [];
  const command = async (_, data) => {
    requests.push(data[0]);
    if (data[0] === 1) return payload(1);
    return timeout();
  };
  await recordDevCa2Gyro({ command, isActive: () => active, onEnabled() {},
    onMiss(n) { if (n === 3) active = false; }, onRearm: assert.fail, onSample: assert.fail });
  assert.deepEqual(requests, [1, 2, 2, 2]);
});

test("malformed samples and GATT failures abort immediately", async () => {
  for (const [reply, message] of [
    [() => payload(0, 0, 1, 2, 3, 4, 5), /response format/],
    [() => { throw new Error("disconnected"); }, /disconnected/],
    [() => { throw new DOMException("ATT write timeout", "TimeoutError"); }, /ATT write timeout/],
  ]) {
    const command = async (_, request) => request[0] === 1 ? payload(1) : reply();
    await assert.rejects(recordDevCa2Gyro({command, isActive: () => true, onEnabled: () => {},
      onMiss: assert.fail, onSample: assert.fail}), message);
  }
});

test("cancellation discards in-flight polls and does not initiate more sensor commands", async () => {
  let active = true;
  const calls = [];
  const command = async (_, request) => {
    calls.push(request[0]);
    if (request[0] === 2) active = false;
    return payload(request[0] === 1 ? 1 : 0);
  };
  await recordDevCa2Gyro({ command, isActive: () => active, onEnabled: () => {}, onSample: assert.fail });
  assert.deepEqual(calls, [1, 2]);
  await recordDevCa2Gyro({ command, isActive: () => false, onEnabled: assert.fail, onSample: assert.fail });
  assert.deepEqual(calls, [1, 2]);
});
