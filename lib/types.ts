/**
 * TypeScript interfaces for the Colmi Ring Dashboard application
 */

import type { ColmiRingService } from './colmi-ring-service';
import type { HopeImuStatus } from './hope-imu-protocol';

/** Discovery choices apply to one user-initiated Bluetooth chooser. */
export interface RingConnectionOptions {
  discovery?: 'filtered' | 'all' | 'services';
  /** Explicit AERO selection also covers rings with a customized BLE name. */
  model?: 'auto' | 'aero';
}

export interface RingDeviceInfo {
  name: string;
  model: 'aero' | 'r-series' | 'unknown';
  hardwareRevision: string | null;
  firmwareRevision: string | null;
  softwareRevision: string | null;
}

/** Bounded session evidence; receivedAt is host arrival time, not sensor time. */
export interface RingConnectionDiagnostics {
  device: RingDeviceInfo;
  /** Choices for the last chooser request, including attempts without a selection. */
  connectionRequest: Required<RingConnectionOptions> | null;
  /** Opaque browser identifier; it is not the address shown by Qring. */
  browserDeviceId: string | null;
  browser: {
    userAgent: string | null;
    platform: string | null;
    secureContext: boolean | null;
    bluetoothAvailable: boolean;
  };
  connectionStage: string;
  lastConnectionFailure: { stage: string; name: string; message: string } | null;
  forgetSupported: boolean;
  connected: boolean;
  protocol: BLEConfig;
  writeProperties: { write: boolean; writeWithoutResponse: boolean } | null;
  notifyProperties: { notify: boolean; indicate: boolean } | null;
  lastConnectionError: string | null;
  recentNotifications: Array<{ receivedAt: number; hex: string }>;
  /** Present for the exact six-axis research firmware, including readback and loss counters. */
  hopeImu?: HopeImuStatus;
}

/**
 * Raw accelerometer data from Colmi ring
 * Based on @atc1441's MIDI Ring implementation
 */
export interface AccelerometerData {
  /** Raw 12-bit X-axis value */
  rawX: number;
  /** Raw 12-bit Y-axis value */
  rawY: number;
  /** Raw 12-bit Z-axis value */
  rawZ: number;
  /** G-force X-axis value (±4G range) */
  gX: number;
  /** G-force Y-axis value (±4G range) */
  gY: number;
  /** G-force Z-axis value (±4G range) */
  gZ: number;
  /** X-axis rotation angle in radians */
  rotateX: number;
  /** Y-axis rotation angle in radians */
  rotateY: number;
  /** Z-axis rotation angle in radians */
  rotateZ: number;
  /** Unix timestamp of when data was collected */
  timestamp: number;
}

/**
 * Health metrics data structure from Colmi smart ring
 */
export interface RingData {
  /** Heart rate in beats per minute, null if unavailable */
  heartRate: number | null;
  /** Step count, null if unavailable */
  steps: number | null;
  /** Battery percentage (0-100), null if unavailable */
  battery: number | null;
  /** Blood oxygen saturation percentage (0-100), null if unavailable */
  spO2: number | null;
  /** Raw accelerometer data, null if unavailable */
  accelerometer: AccelerometerData | null;
  /** Unix timestamp of when data was collected */
  timestamp: number;
  /** Optional detailed activity data */
  activityData?: ActivityData;
}

/**
 * Detailed activity data from Colmi ring (15-minute intervals)
 * Based on Python client's SportDetail structure
 */
export interface ActivityData {
  /** Year (e.g., 2024) */
  year: number;
  /** Month (1-12) */
  month: number;
  /** Day (1-31) */
  day: number;
  /** Time index representing 15-minute intervals within a day (0-95) */
  timeIndex: number;
  /** Calories burned in this interval */
  calories: number;
  /** Steps taken in this interval */
  steps: number;
  /** Distance traveled in meters */
  distance: number;
  /** Calculated timestamp for this interval */
  timestamp: Date;
}

/**
 * Props for the RingConnector component
 */
export interface RingConnectorProps {
  /** Callback function called when ring connection is established */
  onConnect: (service: ColmiRingService) => void;
}

/**
 * Props for the DataDashboard component
 */
export interface DataDashboardProps {
  /** Instance of the ring service for data communication */
  ringService: ColmiRingService;
}

/**
 * Connection states for the ring connector
 */
export type ConnectionStatus = 'idle' | 'connecting' | 'connected' | 'error' | 'disconnected';

/**
 * Error information for connection failures
 */
export interface ConnectionError {
  /** Error message to display to user */
  message: string;
  /** Optional troubleshooting guidance */
  troubleshooting?: string;
}

/**
 * Bluetooth Low Energy configuration for Colmi rings
 */
export interface BLEConfig {
  /** Primary service UUID for Colmi ring communication */
  serviceUUID: string;
  /** Characteristic UUID for writing commands to ring */
  writeCharacteristicUUID: string;
  /** Characteristic UUID for receiving notifications from ring */
  notifyCharacteristicUUID: string;
}

/**
 * Recorded accelerometer sample with timestamp
 */
export interface RecordedSample {
  /** Unix timestamp when sample was recorded */
  timestamp: number;
  /** Accelerometer data at this point in time */
  data: AccelerometerData;
}

/**
 * Saved gesture data for gesture recognition
 */
export interface SavedGesture {
  /** User-friendly name for the gesture */
  name: string;
  /** Array of recorded samples for this gesture */
  samples: RecordedSample[];
  /** Average values across all samples (for quick matching) */
  averages: number[];
  /** Range of values for each axis (for normalization) */
  ranges: number[];
  /** Timestamp when gesture was created */
  createdAt: Date;
}

// ColmiRingService is now exported from ./colmi-ring-service
