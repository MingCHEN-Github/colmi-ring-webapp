import { makePacket } from './constants';
import type { HopeRawCapture, HopeRawFirmwareIdentity } from './hope-raw-protocol';

/** Contract for the new research firmware, not a decoder for existing C9 data. */
export const HOPE_IMU_REVISION = 'HOPE_Vimu1___261201';
export const HOPE_IMU_FLAGS = {
  timestampReconstructed: 1, fifoOverrun: 2, pairingGap: 4, txDrop: 8,
  configChanged: 16, clockDiscontinuity: 32, sensorError: 64, warmup: 128,
} as const;

export interface HopeImuMetadata {
  version: 1;
  whoAmI: number;
  ctrl1Xl: number;
  ctrl2G: number;
  fifoCtrl3: number;
  fifoCtrl4: number;
  ctrl10C: number;
  timestampTickNs: number;
  sampleRateHz: number;
  capabilities: number;
  accelGPerCount: number;
  gyroDpsPerCount: number;
}
export interface HopeImuSample {
  sequence: number;
  timestampTicks: number;
  deviceTimeUs: number;
  axRaw: number; ayRaw: number; azRaw: number;
  gxRaw: number; gyRaw: number; gzRaw: number;
  qualityFlags: number;
  sequenceGap: number;
  sessionIndex: number;
}
export interface HopeImuStatus {
  metadata: HopeImuMetadata | null;
  lastSample: HopeImuSample | null;
  sampleCount: number;
  packetCount: number;
  missingSamples: number;
  incompleteRecords: number;
  pendingFragments: number;
  invalidFrames: number;
  error: string | null;
}
interface Fragment {
  kind: 'a' | 'b'; sequence: number; values: number[]; flags: number;
}

export function isHopeImuFirmware(info: HopeRawFirmwareIdentity): boolean {
  return info.hardwareRevision === 'RF20_V2.0' && info.firmwareRevision === HOPE_IMU_REVISION;
}
export function createHopeImuStartPacket(): Uint8Array { return makePacket(0xc9, Uint8Array.of(100)); }
export function createHopeImuStopPacket(): Uint8Array { return makePacket(0xc9, Uint8Array.of(0)); }

function validFrame(bytes: Uint8Array): boolean {
  return bytes.length === 16 && (bytes.slice(0, 15).reduce((sum, value) => sum + value, 0) & 255) === bytes[15];
}
function metadataFromFrame(bytes: Uint8Array): HopeImuMetadata | null {
  if (bytes[1] !== 1 || bytes[2] !== 0x6c) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const timestampTickNs = view.getUint32(8, true);
  const sampleRateHz = view.getUint16(12, true);
  // Version 1 defines matched 104 Hz, uncompressed six-axis acquisition and
  // sensor-clock timestamps. Refuse silent unit/rate guesses on another config.
  if ((bytes[3] >>> 4) !== 4 || (bytes[4] >>> 4) !== 4 || bytes[5] !== 0x44
    || (bytes[6] & 0xc7) !== 0x46
    || !(bytes[7] & 0x20) || timestampTickNs !== 25000 || sampleRateHz !== 104
    || (bytes[14] & 7) !== 7) return null;
  const accelSensitivity = [0.000061, 0.000488, 0.000122, 0.000244][(bytes[3] >>> 2) & 3];
  const gyroSensitivity = bytes[4] & 2 ? 0.004375 : [0.00875, 0.0175, 0.035, 0.07][(bytes[4] >>> 2) & 3];
  return {
    version: 1, whoAmI: bytes[2], ctrl1Xl: bytes[3], ctrl2G: bytes[4], fifoCtrl3: bytes[5],
    fifoCtrl4: bytes[6], ctrl10C: bytes[7], timestampTickNs, sampleRateHz, capabilities: bytes[14],
    accelGPerCount: accelSensitivity, gyroDpsPerCount: gyroSensitivity,
  };
}

/** Bounded fragment assembler. Never supplies missing axes or host-derived time. */
export class HopeImuDecoder {
  private metadata: HopeImuMetadata | null = null;
  private readonly partials = new Map<number, { a?: Fragment; b?: Fragment }>();
  private previousSequence: number | null = null;
  private previousTicks: number | null = null;
  private unwrappedTicks = 0;
  private sessionIndex = -1;
  private sampleCount = 0;
  private packetCount = 0;
  private missingSamples = 0;
  private incompleteRecords = 0;
  private invalidFrames = 0;
  private lastSample: HopeImuSample | null = null;
  private error: string | null = null;

  /** A control boundary invalidates old scales/partials but preserves audit counters. */
  invalidateSession(): void {
    this.incompleteRecords += this.partials.size;
    this.metadata = null; this.partials.clear(); this.previousSequence = null;
    this.previousTicks = null; this.unwrappedTicks = 0; this.lastSample = null;
    this.error = null;
  }

  reset(): void {
    this.metadata = null; this.partials.clear(); this.previousSequence = null;
    this.previousTicks = null; this.unwrappedTicks = 0; this.sessionIndex = -1;
    this.sampleCount = 0; this.packetCount = 0; this.missingSamples = 0;
    this.incompleteRecords = 0; this.invalidFrames = 0; this.lastSample = null; this.error = null;
  }
  getStatus(): HopeImuStatus {
    return {
      metadata: this.metadata ? { ...this.metadata } : null,
      lastSample: this.lastSample ? { ...this.lastSample } : null,
      sampleCount: this.sampleCount, packetCount: this.packetCount,
      missingSamples: this.missingSamples, incompleteRecords: this.incompleteRecords,
      pendingFragments: this.partials.size, invalidFrames: this.invalidFrames, error: this.error,
    };
  }

  push(bytes: Uint8Array): { kind: 'metadata'; metadata: HopeImuMetadata } | { kind: 'sample'; sample: HopeImuSample } | null {
    if (bytes[0] !== 0xd0 && bytes[0] !== 0xd1) return null;
    if (!validFrame(bytes)) {
      this.invalidFrames++;
      if (bytes[0] === 0xd1) {
        this.metadata = null; this.partials.clear();
        this.error = 'Invalid IMU session metadata. Stop and restart the test.';
      }
      return null;
    }
    if (bytes[0] === 0xd1) {
      this.incompleteRecords += this.partials.size;
      this.partials.clear(); this.previousSequence = null; this.previousTicks = null;
      this.unwrappedTicks = 0; this.lastSample = null;
      this.metadata = metadataFromFrame(bytes);
      if (!this.metadata) {
        this.invalidFrames++;
        this.error = 'The ring did not confirm the required six-axis sensor configuration and clock.';
        return null;
      }
      this.error = null; this.sessionIndex++;
      return { kind: 'metadata', metadata: { ...this.metadata } };
    }
    if (!this.metadata) { this.error = 'Waiting for verified IMU metadata. Start recording before the six-axis test.'; return null; }
    if (bytes[1] !== 0x10 && bytes[1] !== 0x11) { this.invalidFrames++; return null; }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const sequence = view.getUint32(2, true);
    if (this.previousSequence !== null) {
      const delta = (sequence - this.previousSequence) >>> 0;
      if (!delta || delta >= 0x80000000) return null;
    }
    const fragment: Fragment = bytes[1] === 0x10
      ? { kind: 'a', sequence, values: [view.getUint32(6, true), view.getInt16(10, true), view.getInt16(12, true)], flags: bytes[14] }
      : { kind: 'b', sequence, values: [6, 8, 10, 12].map(offset => view.getInt16(offset, true)), flags: bytes[14] << 8 };
    this.packetCount++;
    const pair = this.partials.get(sequence) ?? {};
    pair[fragment.kind] = fragment;
    this.partials.set(sequence, pair);
    if (!pair.a || !pair.b) {
      if (this.partials.size > 8) {
        this.partials.delete(this.partials.keys().next().value!);
        this.incompleteRecords++;
      }
      return null;
    }
    this.partials.delete(sequence);
    const ticks = pair.a.values[0];
    const deltaTicks = this.previousTicks === null ? 0 : (ticks - this.previousTicks) >>> 0;
    if (this.previousTicks !== null && (deltaTicks === 0 || deltaTicks >= 0x80000000)) {
      this.error = 'Sensor clock discontinuity: stop and restart capture to establish a new session.';
      this.invalidFrames++; return null;
    }
    this.unwrappedTicks = this.previousTicks === null ? ticks : this.unwrappedTicks + deltaTicks;
    const gap = this.previousSequence === null ? 0 : ((sequence - this.previousSequence) >>> 0) - 1;
    this.missingSamples += gap;
    this.previousSequence = sequence; this.previousTicks = ticks;
    const sample: HopeImuSample = {
      sequence, timestampTicks: ticks, deviceTimeUs: this.unwrappedTicks * this.metadata.timestampTickNs / 1000,
      axRaw: pair.a.values[1], ayRaw: pair.a.values[2], azRaw: pair.b.values[0],
      gxRaw: pair.b.values[1], gyRaw: pair.b.values[2], gzRaw: pair.b.values[3],
      qualityFlags: pair.a.flags | pair.b.flags, sequenceGap: gap, sessionIndex: this.sessionIndex,
    };
    this.sampleCount++; this.lastSample = sample;
    // Completed later records invalidate older orphan fragments, bounding loss.
    for (const pending of this.partials.keys()) {
      if (((sequence - pending) >>> 0) < 0x80000000) { this.partials.delete(pending); this.incompleteRecords++; }
    }
    return { kind: 'sample', sample: { ...sample } };
  }
}

export function hopeImuCaptureToCsv(capture: HopeRawCapture): string {
  if (!capture?.device || !isHopeImuFirmware(capture.device)) throw new Error('Six-axis CSV requires the exact HOPE IMU firmware identity.');
  if (!Array.isArray(capture.records)) throw new Error('Invalid packet recording.');
  const decoder = new HopeImuDecoder();
  const rows = ['session_index,sequence,device_time_us,ax_raw,ay_raw,az_raw,gx_raw,gy_raw,gz_raw,quality_flags,sequence_gap,host_received_at_ms,host_elapsed_ms,packet_index,timestamp_ticks,timestamp_tick_ns,sample_rate_hz,who_am_i,ctrl1_xl,ctrl2_g,accel_g_per_count,gyro_dps_per_count'];
  capture.records.forEach((record, index) => {
    if (!record || typeof record.hex !== 'string') return;
    const tokens = record.hex.trim().split(/\s+/);
    if (tokens.length !== 16 || tokens.some(token => !/^[a-f\d]{2}$/i.test(token))) return;
    const bytes = Uint8Array.from(tokens, token => Number.parseInt(token, 16));
    if (record.direction === 'tx' && validFrame(bytes) && bytes[0] === 0xc9 && bytes[1] === 100) {
      decoder.invalidateSession();
    }
    if (record.direction !== 'rx') return;
    const result = decoder.push(bytes);
    if (result?.kind !== 'sample') return;
    if (!Number.isFinite(record.receivedAt) || !Number.isFinite(record.elapsedMs)) throw new Error('Invalid host packet timestamp.');
    const s = result.sample; const m = decoder.getStatus().metadata!;
    rows.push([s.sessionIndex, s.sequence, s.deviceTimeUs, s.axRaw, s.ayRaw, s.azRaw, s.gxRaw, s.gyRaw, s.gzRaw,
      s.qualityFlags, s.sequenceGap, record.receivedAt, record.elapsedMs, index, s.timestampTicks,
      m.timestampTickNs, m.sampleRateHz, m.whoAmI, m.ctrl1Xl, m.ctrl2G, m.accelGPerCount, m.gyroDpsPerCount].join(','));
  });
  if (rows.length === 1) throw new Error('No complete six-axis samples with verified metadata. Start packet recording before starting the IMU test.');
  return `${rows.join('\n')}\n`;
}
