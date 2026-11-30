import { makePacket } from './constants';

/**
 * Discrete Qring gesture/game protocol from the supplied Android APK 1.0.1.180.
 * Evidence under colmi_qring/derived/jadx-1.0.1.180/sources/:
 * - com/oudmon/ble/base/communication/req/TouchControlReq.java:29-45
 * - com/oudmon/ble/base/communication/rsp/{TouchControlResp,DeviceSupportFunctionRsp}.java
 * - com/oudmon/ble/base/communication/rsp/MusicCommandRsp.java:10-12
 * - com/oudmon/ble/base/communication/responseImpl/MusicCommandListener.java:36-52
 * - com/qcwireless/smart/ui/home/healthy/HealthyFragment.java:538-542,736-738
 * - com/qcwireless/smart/ui/device/game/GameWebActivity.java:99,107-110,259
 *
 * Qring converts these game notifications into taps. They contain no verified
 * XYZ samples, units, or sample timing. The RF20CA AERO firmware must still be
 * checked against physical replies; Android source is not an iOS packet capture.
 */
export type QringMusicAction = 'play-pause' | 'previous-track' | 'next-track' | 'volume-up' | 'volume-down';

export type QringGesturePacket =
  | { kind: 'capabilities'; gesture: boolean; game: boolean; gameTouch: boolean }
  | { kind: 'settings'; mode: number; strength: number }
  | { kind: 'event'; counter: number | null }
  | { kind: 'music-event'; action: QringMusicAction };

const musicActions: Record<number, QringMusicAction> = {
  1: 'play-pause',
  2: 'previous-track',
  3: 'next-track',
  4: 'volume-up',
  5: 'volume-down',
};

export function createGestureCapabilitiesPacket(): Uint8Array {
  return makePacket(0x3c);
}

export function createGestureSettingsReadPacket(): Uint8Array {
  return makePacket(0x3b, new Uint8Array([1, 1]));
}

export function createGestureModePacket(mode: number, strength: number): Uint8Array {
  for (const [label, value] of [['mode', mode], ['strength', strength]] as const) {
    if (!Number.isInteger(value) || value < 0 || value > 255) {
      throw new RangeError(`Gesture ${label} must be an integer byte`);
    }
  }
  return makePacket(0x3b, new Uint8Array([2, 1, mode, strength]));
}

export function decodeQringGesturePacket(bytes: Uint8Array): QringGesturePacket | null {
  if (bytes.length !== 16) return null;
  let checksum = 0;
  for (let index = 0; index < 15; index++) checksum += bytes[index];
  if ((checksum & 255) !== bytes[15]) return null;

  // Qring validates the original wire checksum, then masks command bit 7.
  const command = bytes[0] & 0x7f;
  if (command === 0x3c) {
    // DeviceSupportFunctionRsp consumes frame[1..14] and skips payload[0].
    return {
      kind: 'capabilities',
      gesture: Boolean(bytes[2] & 0x80),
      game: Boolean(bytes[3] & 0x20),
      gameTouch: Boolean(bytes[6] & 0x20),
    };
  }
  if (command === 0x3b && bytes[1] === 1 && bytes[2] === 1) {
    return { kind: 'settings', mode: bytes[3], strength: bytes[4] };
  }
  if (command === 0x73 && bytes[1] === 0x25) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { kind: 'event', counter: view.getUint32(2, false) };
  }
  if (command === 0x73 && bytes[1] === 0x29) {
    // Qring posts the same game action for subtype 41 without reading a
    // counter. This variant was captured from RF20CA_2.00.02_260825.
    return { kind: 'event', counter: null };
  }
  if (command === 0x1d) {
    const action = musicActions[bytes[1]];
    if (action) return { kind: 'music-event', action };
  }
  return null;
}
