export type BlePacketCaptureDirection = 'rx' | 'tx';
export type BlePacketCaptureStopReason = 'manual' | 'disconnected' | 'limit-reached';

export interface BlePacketCaptureRecord {
  direction: BlePacketCaptureDirection;
  characteristicUUID: string;
  hex: string;
  /** Host wall-clock time for this event, including transmitted packets. */
  receivedAt: number;
  /** Host monotonic elapsed time, not a ring sample timestamp or sampling rate. */
  elapsedMs: number;
  error?: string;
}

export interface BlePacketCaptureStatus {
  active: boolean;
  startedAt: number | null;
  endedAt: number | null;
  stopReason: BlePacketCaptureStopReason | null;
  packetCount: number;
  /** Raw byte count; excludes hex expansion and record metadata. */
  byteCount: number;
  maxPackets: number;
  maxBytes: number;
  /** Recording stopped at its configured capacity; no later loss count is inferred. */
  truncated: boolean;
}

export interface BlePacketCaptureSnapshot extends BlePacketCaptureStatus {
  records: BlePacketCaptureRecord[];
}

export interface BlePacketCaptureOptions {
  maxPackets?: number;
  maxBytes?: number;
  now?: () => number;
  monotonicNow?: () => number;
}

/**
 * A passive recorder: never opens, writes to, or changes a Bluetooth connection.
 * Preserve complete event boundaries, stop at capacity, and export copied data.
 */
export class BlePacketCapture {
  private readonly maxPackets: number;
  private readonly maxBytes: number;
  private readonly now: () => number;
  private readonly monotonicNow: () => number;
  private active = false;
  private startedAt: number | null = null;
  private startedMonotonic = 0;
  private endedAt: number | null = null;
  private stopReason: BlePacketCaptureStopReason | null = null;
  private records: BlePacketCaptureRecord[] = [];
  private byteCount = 0;
  private truncated = false;

  constructor(options: BlePacketCaptureOptions = {}) {
    this.maxPackets = options.maxPackets ?? 10000;
    this.maxBytes = options.maxBytes ?? 1024 * 1024;
    for (const [name, value] of [['maxPackets', this.maxPackets], ['maxBytes', this.maxBytes]] as const) {
      if (!Number.isSafeInteger(value) || value <= 0) {
        throw new RangeError(`${name} must be a positive safe integer`);
      }
    }
    this.now = options.now ?? Date.now;
    this.monotonicNow = options.monotonicNow ?? (() =>
      typeof performance !== 'undefined' ? performance.now() : this.now());
  }

  start(): void {
    this.records = [];
    this.byteCount = 0;
    this.startedAt = this.now();
    this.startedMonotonic = this.monotonicNow();
    this.endedAt = null;
    this.stopReason = null;
    this.truncated = false;
    this.active = true;
  }

  stop(reason: BlePacketCaptureStopReason = 'manual'): void {
    if (!this.active) return;
    this.active = false;
    this.endedAt = this.now();
    this.stopReason = reason;
    this.truncated = reason === 'limit-reached';
  }

  record(
    direction: BlePacketCaptureDirection,
    bytes: Uint8Array,
    characteristicUUID: string,
    error?: string
  ): void {
    if (!this.active) return;
    if (this.records.length >= this.maxPackets || bytes.byteLength > this.maxBytes - this.byteCount) {
      this.stop('limit-reached');
      return;
    }

    this.records.push({
      direction,
      characteristicUUID,
      hex: Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join(' '),
      receivedAt: this.now(),
      elapsedMs: Math.max(0, this.monotonicNow() - this.startedMonotonic),
      ...(error === undefined ? {} : { error }),
    });
    this.byteCount += bytes.byteLength;

    if (this.records.length >= this.maxPackets || this.byteCount >= this.maxBytes) {
      this.stop('limit-reached');
    }
  }

  getStatus(): BlePacketCaptureStatus {
    return {
      active: this.active,
      startedAt: this.startedAt,
      endedAt: this.endedAt,
      stopReason: this.stopReason,
      packetCount: this.records.length,
      byteCount: this.byteCount,
      maxPackets: this.maxPackets,
      maxBytes: this.maxBytes,
      truncated: this.truncated,
    };
  }

  getSnapshot(): BlePacketCaptureSnapshot {
    return { ...this.getStatus(), records: this.records.map(record => ({ ...record })) };
  }
}
