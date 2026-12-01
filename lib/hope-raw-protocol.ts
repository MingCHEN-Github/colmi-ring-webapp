import { makePacket } from './constants';

/**
 * Raw acceleration protocol inspected in HOPE_V1.1_oursigned.bin and
 * HOPE_DEV1_oursigned.bin; their complete SHA256 hashes are exported below.
 * Runtime identities: RF20_V2.0 / HOPE_V1.1____260709 or HOPE_Vdev____260709.
 * DEV1 retains the same C9 control, XYZ layout, checksum and UART path.
 * Its FIFO read timers and some sensor configuration values differ;
 * protocol compatibility does not establish a fixed sensor scale or rate.
 *
 * Static Thumb evidence (virtual addresses, file offset + 0xffb0):
 * - 0x2824c command dispatcher, 0x28512 C9 selector setter;
 * - 0x2da1c sample handler, 0x2db7c sends two XYZ triplets as 12 bytes;
 * - 0x55508 wraps those bytes in a zero-padded 16-byte checksummed frame.
 *
 * C9 control commands have no acknowledgement in the inspected handler. Zero
 * samples and repeated frames must therefore be retained. Values are signed
 * little endian native acceleration counts; this format establishes no gyro,
 * physical scale, sensor timestamps, or sampling frequency. Runtime identity
 * matching is a compatibility guard, not verification of the installed binary.
 */
export const HOPE_RAW_FIRMWARE_SHA256 = '949cc552cead34b65c09fd8cf9c6134e79836d86aaf34be93cf84cc88a568f67';
export const HOPE_DEV_RAW_FIRMWARE_SHA256 = '204b0b8cf9eb75a1c350cae6cd3ce35b4ad6dd74dee2774251e08cb7932873ec';

export interface HopeRawFirmwareIdentity {
  hardwareRevision: string | null;
  firmwareRevision: string | null;
}

export interface HopeRawSample {
  x: number;
  y: number;
  z: number;
}

export interface HopeRawPacket {
  samples: [HopeRawSample, HopeRawSample];
}

export type HopeRawFirmwareProfile = 'inspected' | 'inspected-dev';

/** Exact test profiles, independent of advertised name or general ring model. */
export function getHopeRawFirmwareProfile(info: HopeRawFirmwareIdentity): HopeRawFirmwareProfile | null {
  if (info.hardwareRevision !== 'RF20_V2.0') return null;
  if (info.firmwareRevision === 'HOPE_V1.1____260709') return 'inspected';
  if (info.firmwareRevision === 'HOPE_Vdev____260709') return 'inspected-dev';
  return null;
}

/** Matches inspected runtime profiles; not an attestation of the installed binary. */
export function isHopeRawFirmware(info: HopeRawFirmwareIdentity): boolean {
  return getHopeRawFirmwareProfile(info) !== null;
}

/** Forces the volatile raw selector off, including when already off. */
export function createHopeRawStopPacket(): Uint8Array {
  return makePacket(0xc9, new Uint8Array([0]));
}

/**
 * Send stop before start: another C9 command while selector 0x63 is active
 * switches it off, so repeating this start command toggles streaming off.
 */
export function createHopeRawStartPacket(): Uint8Array {
  return makePacket(0xc9, new Uint8Array([0x63]));
}

export function decodeHopeRawPacket(bytes: Uint8Array): HopeRawPacket | null {
  if (bytes.byteLength !== 16 || bytes[0] !== 0xc9 || bytes[13] !== 0 || bytes[14] !== 0) return null;
  let checksum = 0;
  for (let index = 0; index < 15; index++) checksum += bytes[index];
  if ((checksum & 255) !== bytes[15]) return null;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    samples: [
      { x: view.getInt16(1, true), y: view.getInt16(3, true), z: view.getInt16(5, true) },
      { x: view.getInt16(7, true), y: view.getInt16(9, true), z: view.getInt16(11, true) },
    ],
  };
}

export interface HopeRawCapture {
  device: HopeRawFirmwareIdentity;
  records: Array<{
    direction: string;
    hex: string;
    receivedAt: number;
    elapsedMs: number;
  }>;
}

/**
 * Export received raw samples in wire order, retaining repeated/zero values.
 * packet_index is the zero-based source recording index; sample_in_packet is
 * 0 or 1. Both samples retain the packet's host arrival and elapsed times.
 * Device metadata stays in the original JSON recording, not in this numeric
 * CSV. Host times must not be interpreted as individual sensor sample times.
 */
export function hopeRawCaptureToCsv(capture: HopeRawCapture): string {
  if (!capture || typeof capture !== 'object' || !Array.isArray(capture.records)) {
    throw new Error('Invalid packet capture: a device identity and records array are required.');
  }
  if (!capture.device || !isHopeRawFirmware(capture.device)) {
    throw new Error('Unsupported firmware identity: CSV decoding requires RF20_V2.0 with HOPE_V1.1____260709 or HOPE_Vdev____260709.');
  }

  const rows = ['host_received_at_ms,host_elapsed_ms,packet_index,sample_in_packet,x_counts,y_counts,z_counts'];
  capture.records.forEach((record, packetIndex) => {
    if (!record || typeof record !== 'object') throw new Error('Invalid packet capture record.');
    if (record.direction !== 'rx' || typeof record.hex !== 'string') return;
    const hexBytes = record.hex.trim().split(/\s+/);
    if (hexBytes.length !== 16 || hexBytes.some(hex => !/^[\da-f]{2}$/i.test(hex))) return;
    const packet = decodeHopeRawPacket(Uint8Array.from(hexBytes, hex => Number.parseInt(hex, 16)));
    if (!packet) return;
    if (typeof record.receivedAt !== 'number' || !Number.isFinite(record.receivedAt)
      || typeof record.elapsedMs !== 'number' || !Number.isFinite(record.elapsedMs)) {
      throw new Error('Invalid host timestamp in raw packet capture.');
    }
    packet.samples.forEach((sample, sampleIndex) => {
      rows.push([
        record.receivedAt, record.elapsedMs, packetIndex, sampleIndex,
        sample.x, sample.y, sample.z,
      ].join(','));
    });
  });

  if (rows.length === 1) {
    throw new Error('No valid HOPE raw RX samples found. Start packet recording before starting the raw motion test.');
  }
  return `${rows.join('\n')}\n`;
}
