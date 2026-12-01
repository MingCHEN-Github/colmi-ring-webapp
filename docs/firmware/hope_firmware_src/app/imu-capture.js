import { decodeImuTest } from "./protocol.js";
import { isDevCa2GyroPayload } from "./devca2-gyro.js";

export function motionCsvHeader(mode) {
  if (mode === "gyro") return "host_elapsed_ms,gx_raw,gy_raw,gz_raw";
  if (mode === "accel-gyro") return "host_elapsed_ms,sensor,sample_in_packet,ax_raw,ay_raw,az_raw,gx_raw,gy_raw,gz_raw";
  throw new Error("Unknown motion capture mode.");
}

// On HOPE DEVCA2, CA 02 replies carry three signed little-endian counts.
// Call with the payload of a matched poll reply. Enable/stop acknowledgements
// use the same response key, and zero is a valid reading on all three axes.
function decodeDevCa2Gyro(payload) {
  if (!isDevCa2GyroPayload(payload)) throw new Error("Unexpected DEVCA2 gyro response format.");
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  return { x: view.getInt16(0, true), y: view.getInt16(2, true), z: view.getInt16(4, true) };
}

// The caller supplies the 14-byte payload from a checksum-validated frame and
// the browser's receive time relative to capture start. Each C9 frame carries
// two separate accel samples. CA polls have their own arrival times and carry
// no sequence or sensor time that would align one with either accel sample.
export function motionCsvRows(mode, sensor, payload, hostElapsedMs) {
  if (mode !== "gyro" && mode !== "accel-gyro") throw new Error("Unknown motion capture mode.");
  if (!(payload instanceof Uint8Array) || payload.length !== 14) throw new Error("Expected a 14-byte motion payload.");
  if (!Number.isFinite(hostElapsedMs) || hostElapsedMs < 0) throw new Error("Expected an elapsed receive time in milliseconds.");
  if (sensor === "gyro") {
    const { x, y, z } = decodeDevCa2Gyro(payload);
    return mode === "gyro"
      ? [[hostElapsedMs, x, y, z].join(",")]
      : [[hostElapsedMs, "gyro", 0, "", "", "", x, y, z].join(",")];
  }
  if (sensor !== "accel") throw new Error("Unknown motion sensor.");
  if (mode === "gyro") return [];
  return decodeImuTest(payload).map(({ x, y, z }, index) =>
    [hostElapsedMs, "accel", index, x, y, z, "", "", ""].join(","));
}
