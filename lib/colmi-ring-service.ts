/**
 * ColmiRingService - Bluetooth Low Energy service for Colmi smart rings
 *
 * Discovers COLMI R-series/AERO rings and validates the shared Qring UART
 * service before communicating. Legacy g decoding and the inspected HOPE
 * firmware's native acceleration counts use separate, gated paths.
 */

import { AccelerometerData, RingConnectionDiagnostics, RingConnectionOptions, RingData, RingDeviceInfo } from './types';
import {
  COLMI_BLE_CONFIG,
  DEVICE_INFO_CONFIG,
  createRingRequestOptions,
  COLMI_COMMANDS,
  REAL_TIME_READINGS,
  BATTERY_PACKET,
  createRealTimeHeartRatePacket,
  createQringMeasurementPacket,
  createTodayStepsPacket,
  createRealTimeHeartRateStopPacket,
  createRealTimeSpO2Packet,
  createRealTimeSpO2StopPacket,
  createRawDataEnablePacket,
  createRawDataDisablePacket,
  createStepsPacket,
  createRebootPacket
} from './constants';
import { BlePacketCapture } from './ble-packet-capture';
import {
  isHopeRawFirmware, createHopeRawStartPacket, createHopeRawStopPacket, decodeHopeRawPacket
} from './hope-raw-protocol';
import { HopeImuDecoder, isHopeImuFirmware, createHopeImuStartPacket } from './hope-imu-protocol';
import {
  createGestureCapabilitiesPacket, createGestureSettingsReadPacket,
  createGestureModePacket, decodeQringGesturePacket, QringGesturePacket
} from './qring-gesture-protocol';

type GestureCapabilities = { gesture: boolean; game: boolean; gameTouch: boolean };
type GestureSettings = { mode: number; strength: number };
type GestureReply = Extract<QringGesturePacket, { kind: 'capabilities' | 'settings' }>;
type GestureQuery = {
  promise: Promise<GestureReply>;
  resolve: (reply: GestureReply) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export interface RingGestureStatus {
  capabilities: GestureCapabilities | null;
  state: 'idle' | 'starting' | 'active' | 'restoring' | 'restore-pending';
  eventsReceived: number;
  lastCounter: number | null;
  lastEventAt: number | null;
  lastAction: string | null;
  error: string | null;
}

export interface HopeRawStatus {
  supported: boolean;
  state: 'idle' | 'starting' | 'waiting' | 'streaming' | 'stopping' | 'stop-pending';
  packetCount: number;
  sampleCount: number;
  lastSamples: Array<{ x: number; y: number; z: number }>;
  lastPacketAt: number | null;
  error: string | null;
}

export class ColmiRingService {
  private device: BluetoothDevice | null = null;
  private server: BluetoothRemoteGATTServer | null = null;
  private service: BluetoothRemoteGATTService | null = null;
  private writeCharacteristic: BluetoothRemoteGATTCharacteristic | null = null;
  private notifyCharacteristic: BluetoothRemoteGATTCharacteristic | null = null;
  private connected: boolean = false;
  private isPollingHeartRate: boolean = false;
  private isPollingSpO2: boolean = false;
  private isRawDataMode: boolean = false;
  private heartRatePollingInterval: NodeJS.Timeout | null = null;
  private lastHeartRatePacketTime: number = 0;
  private lastSpO2PacketTime: number = 0;
  private heartRateTimeoutCheck: NodeJS.Timeout | null = null;
  private spO2TimeoutCheck: NodeJS.Timeout | null = null;
  private accelerometerCallback: ((data: AccelerometerData) => void) | undefined;
  private notificationHandler: EventListener | null = null;
  private readonly disconnectionHandler = () => this.handleDisconnection();
  private connectionAttempt: Promise<boolean> | null = null;
  private connectionGeneration = 0;
  private commandQueue: Promise<void> = Promise.resolve();
  private deviceInfo: RingDeviceInfo = {
    name: '', model: 'unknown', hardwareRevision: null, firmwareRevision: null, softwareRevision: null
  };
  private lastConnectionError: string | null = null;
  private recentNotifications: RingConnectionDiagnostics['recentNotifications'] = [];
  private browserDeviceId: string | null = null;
  private connectionStage = 'Idle';
  private lastConnectionFailure: RingConnectionDiagnostics['lastConnectionFailure'] = null;
  private connectionRequest: Required<RingConnectionOptions> | null = null;
  private readonly packetCapture = new BlePacketCapture();
  private captureGeneration = 0;
  private captureContext: {
    device: RingDeviceInfo; protocol: typeof COLMI_BLE_CONFIG; browserDeviceId: string | null
  } | null = null;
  private internalNotificationHandler: EventListener | null = null;
  private notificationsStarted = false;
  private notificationStartAttempt: Promise<void> | null = null;
  private gestureStatus: RingGestureStatus = {
    capabilities: null, state: 'idle', eventsReceived: 0,
    lastCounter: null, lastEventAt: null, lastAction: null, error: null
  };
  private readonly gestureQueries = new Map<GestureReply['kind'], GestureQuery>();
  private gameStartAttempt: Promise<void> | null = null;
  private gameStopAttempt: Promise<void> | null = null;
  private gameOperation = 0;
  private gameAutoStop: ReturnType<typeof setTimeout> | null = null;
  private savedGestureSettings: (GestureSettings & { device: BluetoothDevice; browserDeviceId: string | null }) | null = null;
  private hopeRawStatus: Omit<HopeRawStatus, 'supported'> = {
    state: 'idle', packetCount: 0, sampleCount: 0, lastSamples: [], lastPacketAt: null, error: null
  };
  private hopeRawDevice: { device: BluetoothDevice; browserDeviceId: string | null } | null = null;
  private hopeRawOperation = 0;
  private hopeRawStartAttempt: Promise<void> | null = null;
  private hopeRawStopAttempt: Promise<void> | null = null;
  private hopeRawAutoStop: ReturnType<typeof setTimeout> | null = null;
  private readonly hopeImuDecoder = new HopeImuDecoder();

  /**
   * Initiates device discovery and establishes GATT connection to Colmi ring
   * @returns Promise<boolean> - true if connection successful, false otherwise
   */
  async connect(options: RingConnectionOptions = {}): Promise<boolean> {
    if (this.isConnected()) return true;

    try {
      const request: Required<RingConnectionOptions> = {
        model: options.model ?? 'auto', discovery: options.discovery ?? 'filtered'
      };
      this.connectionRequest = request;
      // Check if Web Bluetooth is supported
      if (!navigator.bluetooth) {
        throw new Error('Web Bluetooth API is not supported in this browser');
      }

      // Only call this method from a click handler. A cancelled chooser must not
      // open another chooser after the browser's user activation has expired.
      this.cleanup(false);
      this.lastConnectionError = null;
      this.lastConnectionFailure = null;
      this.browserDeviceId = null;
      this.recentNotifications = [];
      this.deviceInfo = {
        name: '', model: 'unknown', hardwareRevision: null, firmwareRevision: null, softwareRevision: null
      };
      const generation = this.connectionGeneration;
      this.connectionStage = 'Selecting device';
      const device = await navigator.bluetooth.requestDevice(createRingRequestOptions(request));
      if (generation !== this.connectionGeneration) return false;
      this.device = device;
      this.browserDeviceId = device.id ?? null;
      const name = device.name ?? '';
      this.deviceInfo = {
        ...this.deviceInfo,
        name,
        model: request.model === 'aero' || /aero|areo/i.test(name)
          ? 'aero'
          : /(?:^|[\s_-])r0[1-9](?:$|[\s_-])/i.test(name) ? 'r-series' : 'unknown'
      };
      device.addEventListener('gattserverdisconnected', this.disconnectionHandler);
      return await this.reconnect();

    } catch (error) {
      this.lastConnectionError = error instanceof Error ? error.message : String(error);
      this.lastConnectionFailure = {
        stage: this.connectionStage,
        name: error instanceof Error ? error.name : 'Error',
        message: this.lastConnectionError
      };
      console.warn('Connection failed:', error);

      // Provide specific error messages for common issues
      if (error instanceof Error) {
        if (error.message.includes('User cancelled')) {
          console.log('User cancelled device selection');
        } else if (error.message.includes('not found') || error.message.includes('No device selected')) {
          console.log('No compatible device found or selected');
        } else if (error.message.includes('GATT Server is disconnected')) {
          console.log('Device is not available for connection (may be connected to another app)');
        } else if (error.message.includes('Invalid Service name')) {
          console.log('Service UUID format error - this should be fixed now');
        }
      }

      this.cleanup(false);
      return false;
    }
  }

  /** Reconnects the selected device without opening a permission chooser. */
  async reconnect(): Promise<boolean> {
    if (this.isConnected()) return true;
    if (!this.device?.gatt) return false;
    if (this.connectionAttempt) return this.connectionAttempt;

    const attempt = this.connectGatt(this.device, this.connectionGeneration);
    this.connectionAttempt = attempt;
    try {
      return await attempt;
    } finally {
      if (this.connectionAttempt === attempt) this.connectionAttempt = null;
    }
  }

  private async connectGatt(device: BluetoothDevice, generation: number): Promise<boolean> {
    let stage = 'Connecting to ring';
    this.connectionStage = stage;
    try {
      const server = await device.gatt!.connect();
      const isCurrent = () => {
        if (generation === this.connectionGeneration && device === this.device) return true;
        if (device !== this.device && server.connected) server.disconnect();
        return false;
      };
      if (!isCurrent()) return false;
      stage = `Finding Qring command service ${COLMI_BLE_CONFIG.serviceUUID}`;
      this.connectionStage = stage;
      const service = await server.getPrimaryService(COLMI_BLE_CONFIG.serviceUUID);
      if (!isCurrent()) return false;
      // GATT attributes are invalidated by disconnection; always fetch them again.
      stage = `Finding Qring write characteristic ${COLMI_BLE_CONFIG.writeCharacteristicUUID}`;
      this.connectionStage = stage;
      const writeCharacteristic = await service.getCharacteristic(COLMI_BLE_CONFIG.writeCharacteristicUUID);
      if (!isCurrent()) return false;
      stage = `Finding Qring notification characteristic ${COLMI_BLE_CONFIG.notifyCharacteristicUUID}`;
      this.connectionStage = stage;
      const notifyCharacteristic = await service.getCharacteristic(COLMI_BLE_CONFIG.notifyCharacteristicUUID);
      if (!isCurrent()) return false;
      stage = 'Validating Qring characteristic capabilities';
      this.connectionStage = stage;
      if (!writeCharacteristic.properties.write && !writeCharacteristic.properties.writeWithoutResponse) {
        throw new Error('Command characteristic does not support writes');
      }
      if (!notifyCharacteristic.properties.notify && !notifyCharacteristic.properties.indicate) {
        throw new Error('Data characteristic does not support notifications or indications');
      }
      stage = 'Reading device information';
      this.connectionStage = stage;
      const revisions = await this.readDeviceInformation(server, isCurrent);
      if (!isCurrent()) return false;
      if (!server.connected) throw new Error('Ring disconnected during connection setup');

      this.deviceInfo = { ...this.deviceInfo, ...revisions };
      if (/aero|areo/i.test(`${this.deviceInfo.hardwareRevision ?? ''} ${this.deviceInfo.firmwareRevision ?? ''}`)) {
        this.deviceInfo.model = 'aero';
      }
      this.server = server;
      this.service = service;
      this.writeCharacteristic = writeCharacteristic;
      this.notifyCharacteristic = notifyCharacteristic;
      this.connected = true;
      this.attachInternalNotifications(notifyCharacteristic);
      // A write may have reached the ring immediately before the old link failed.
      // C9 00 safely clears that stream; never repeat the toggling C9 63 enable.
      if (this.isHopeRawDevice()) {
        stage = 'Stopping previous HOPE raw motion test';
        this.connectionStage = stage;
        await this.stopHopeRawMotion();
        if (!isCurrent() || !this.isConnected()) return false;
      }
      // A previous diagnostic session may have lost its link before restoring.
      // Complete that restoration before the dashboard sends normal commands.
      if (this.savedGestureSettings && this.isSavedGestureDevice()) {
        stage = 'Restoring previous gesture settings';
        this.connectionStage = stage;
        await this.stopGameMode();
        if (!isCurrent() || !this.isConnected()) return false;
      }
      this.lastConnectionError = null;
      this.lastConnectionFailure = null;
      this.connectionStage = 'Connected';
      console.log('Ring identification:', this.getDeviceInfo());
      console.log('Ring GATT write capabilities:', {
        write: writeCharacteristic.properties.write,
        writeWithoutResponse: writeCharacteristic.properties.writeWithoutResponse
      });
      return true;
    } catch (error) {
      if (generation === this.connectionGeneration) {
        const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
        this.lastConnectionError = `${stage} failed. ${detail}`;
        this.lastConnectionFailure = {
          stage,
          name: error instanceof Error ? error.name : 'Error',
          message: error instanceof Error ? error.message : String(error)
        };
        console.warn('GATT connection failed:', error);
        this.cleanup();
        if (device.gatt?.connected) device.gatt.disconnect();
      } else if (device !== this.device && device.gatt?.connected) {
        device.gatt.disconnect();
      }
      return false;
    }
  }

  /** Device Information is optional: absent or unreadable revisions do not block UART. */
  private async readDeviceInformation(
    server: BluetoothRemoteGATTServer,
    isCurrent: () => boolean
  ): Promise<Partial<RingDeviceInfo>> {
    const revisions: Partial<RingDeviceInfo> = {};
    try {
      const service = await server.getPrimaryService(DEVICE_INFO_CONFIG.serviceUUID);
      if (!isCurrent()) return revisions;
      const fields = [
        ['hardwareRevision', DEVICE_INFO_CONFIG.hardwareRevisionUUID],
        ['firmwareRevision', DEVICE_INFO_CONFIG.firmwareRevisionUUID],
        ['softwareRevision', DEVICE_INFO_CONFIG.softwareRevisionUUID],
      ] as const;
      for (const [field, uuid] of fields) {
        if (!isCurrent()) return revisions;
        try {
          const characteristic = await service.getCharacteristic(uuid);
          if (!isCurrent()) return revisions;
          const value = await characteristic.readValue();
          if (!isCurrent()) return revisions;
          revisions[field] = new TextDecoder().decode(value).replace(/\0+$/g, '').trim() || null;
        } catch {
          // Individual optional characteristics can be absent or require pairing.
        }
      }
    } catch {
      // Some ring firmware does not expose the standard Device Information service.
    }
    return revisions;
  }

  getDeviceInfo(): RingDeviceInfo {
    return { ...this.deviceInfo };
  }

  getLastConnectionError(): string | null {
    return this.lastConnectionError;
  }

  /** Revokes only the selected ring's browser permission; never opens a chooser. */
  async forgetSelectedDevice(): Promise<boolean> {
    const device = this.device;
    await this.disconnect();
    if (!device || typeof device.forget !== 'function') return false;
    await device.forget();
    this.browserDeviceId = null;
    this.lastConnectionError = null;
    this.lastConnectionFailure = null;
    this.connectionStage = 'Device permission cleared';
    return true;
  }

  getConnectionDiagnostics(): RingConnectionDiagnostics {
    return {
      device: this.getDeviceInfo(),
      connectionRequest: this.connectionRequest ? { ...this.connectionRequest } : null,
      browserDeviceId: this.browserDeviceId,
      browser: {
        userAgent: typeof navigator === 'undefined' ? null : navigator.userAgent ?? null,
        platform: typeof navigator === 'undefined' ? null : navigator.platform ?? null,
        secureContext: typeof isSecureContext === 'undefined' ? null : isSecureContext,
        bluetoothAvailable: typeof navigator !== 'undefined' && Boolean(navigator.bluetooth)
      },
      connectionStage: this.connectionStage,
      lastConnectionFailure: this.lastConnectionFailure ? { ...this.lastConnectionFailure } : null,
      forgetSupported: typeof this.device?.forget === 'function',
      connected: this.isConnected(),
      protocol: { ...COLMI_BLE_CONFIG },
      writeProperties: this.writeCharacteristic ? {
        write: this.writeCharacteristic.properties.write,
        writeWithoutResponse: this.writeCharacteristic.properties.writeWithoutResponse
      } : null,
      notifyProperties: this.notifyCharacteristic ? {
        notify: this.notifyCharacteristic.properties.notify,
        indicate: this.notifyCharacteristic.properties.indicate
      } : null,
      lastConnectionError: this.lastConnectionError,
      recentNotifications: this.recentNotifications.map(packet => ({ ...packet })),
      ...(this.supportsHopeImuMotion() ? { hopeImu: this.getHopeImuStatus() } : {})
    };
  }

  /** A shared UART UUID is not evidence of a shared accelerometer wire format. */
  isRawDataSupported(): boolean {
    return this.deviceInfo.model === 'r-series' && !this.supportsHopeRawMotion();
  }

  supportsHopeRawMotion(): boolean {
    return isHopeRawFirmware(this.deviceInfo) || this.supportsHopeImuMotion();
  }

  supportsHopeImuMotion(): boolean { return isHopeImuFirmware(this.deviceInfo); }

  getHopeImuStatus() { return this.hopeImuDecoder.getStatus(); }

  getHopeRawStatus(): HopeRawStatus {
    return {
      ...this.hopeRawStatus, supported: this.supportsHopeRawMotion(),
      lastSamples: this.hopeRawStatus.lastSamples.map(sample => ({ ...sample }))
    };
  }

  private isHopeRawDevice(): boolean {
    const saved = this.hopeRawDevice;
    return Boolean(saved && this.device && (saved.device === this.device ||
      (saved.browserDeviceId && saved.browserDeviceId === this.browserDeviceId)));
  }

  /** A bounded, firmware-specific count stream. No g conversion or gyro inference. */
  async startHopeRawMotion(): Promise<void> {
    if (!this.isConnected()) throw new Error('Connect to the HOPE ring first');
    if (!this.supportsHopeRawMotion()) throw new Error('Raw motion test requires a supported exact HOPE firmware revision on RF20_V2.0');
    if (this.hopeRawStartAttempt) return this.hopeRawStartAttempt;
    if (this.isHopeRawDevice() && ['waiting', 'streaming'].includes(this.hopeRawStatus.state)) return;
    if (this.hopeRawStopAttempt || this.hopeRawDevice) throw new Error('Stop the previous HOPE raw motion test first');
    const operation = ++this.hopeRawOperation;
    const generation = this.connectionGeneration;
    const isCurrent = () => operation === this.hopeRawOperation && generation === this.connectionGeneration && this.isConnected();
    const assertCurrent = () => {
      if (!isCurrent()) throw new Error('HOPE raw motion start cancelled or connection lost');
    };
    this.hopeRawStatus = { state: 'starting', packetCount: 0, sampleCount: 0, lastSamples: [], lastPacketAt: null, error: null };
    this.hopeImuDecoder.reset();
    const attempt = (async () => {
      try {
        await this.stopGameMode();
        assertCurrent();
        // Finish starts already queued before this test took ownership. Their
        // monitoring flags are set after GATT completion, so inspect them only
        // after this barrier rather than missing an in-flight measurement.
        await this.enqueueGattOperation(async () => {});
        assertCurrent();
        await this.stopRealTimeHeartRate();
        assertCurrent();
        await this.stopRealTimeSpO2();
        assertCurrent();
        if (this.isPollingHeartRate || this.isPollingSpO2) throw new Error('Stop health measurements before starting HOPE raw motion');
        await this.ensureNotificationsStarted();
        assertCurrent();
        // Preserve a stop obligation even if a GATT write rejects after delivery.
        this.hopeRawDevice = { device: this.device!, browserDeviceId: this.browserDeviceId };
        await this.sendCommand(createHopeRawStopPacket(), 'reset HOPE raw motion', isCurrent, false, true);
        assertCurrent();
        await this.sendCommand(this.supportsHopeImuMotion() ? createHopeImuStartPacket() : createHopeRawStartPacket(), 'start HOPE raw motion', isCurrent, false, true);
        assertCurrent();
        if (this.hopeRawStatus.state !== 'streaming') this.hopeRawStatus.state = 'waiting';
        this.hopeRawAutoStop = setTimeout(() => {
          this.hopeRawAutoStop = null;
          void this.stopHopeRawMotion().catch(() => { /* Pending stop is shown in status. */ });
        }, 30000);
      } catch (error) {
        if (operation === this.hopeRawOperation) {
          this.hopeRawStatus.state = this.hopeRawDevice ? 'stop-pending' : 'idle';
          this.hopeRawStatus.error = error instanceof Error ? error.message : String(error);
        }
        throw error;
      }
    })();
    this.hopeRawStartAttempt = attempt;
    const clear = () => { if (this.hopeRawStartAttempt === attempt) this.hopeRawStartAttempt = null; };
    void attempt.then(clear, clear);
    return attempt;
  }

  /** C9 00 is idempotent and is retained across a lost or ambiguous write. */
  async stopHopeRawMotion(): Promise<void> {
    if (this.hopeRawStopAttempt) return this.hopeRawStopAttempt;
    ++this.hopeRawOperation;
    if (this.hopeRawAutoStop) clearTimeout(this.hopeRawAutoStop);
    this.hopeRawAutoStop = null;
    const saved = this.hopeRawDevice;
    if (!saved) {
      this.hopeRawStatus.state = 'idle';
      return;
    }
    if (!this.isConnected() || !this.isHopeRawDevice() || !this.supportsHopeRawMotion()) {
      this.hopeRawStatus.state = 'stop-pending';
      this.hopeRawStatus.error = 'HOPE raw motion needs a stop when the same HOPE ring reconnects';
      throw new Error(this.hopeRawStatus.error);
    }
    const generation = this.connectionGeneration;
    this.hopeRawStatus.state = 'stopping';
    const attempt = (async () => {
      try {
        await this.sendCommand(createHopeRawStopPacket(), 'stop HOPE raw motion',
          () => this.hopeRawDevice === saved && generation === this.connectionGeneration, false, true);
        if (generation !== this.connectionGeneration || !this.isConnected()) throw new Error('Connection lost while stopping HOPE raw motion');
        this.hopeRawDevice = null;
        this.hopeRawStatus.state = 'idle';
        this.hopeRawStatus.error = null;
      } catch (error) {
        if (this.hopeRawDevice === saved) {
          this.hopeRawStatus.state = 'stop-pending';
          this.hopeRawStatus.error = error instanceof Error ? error.message : String(error);
        }
        throw error;
      }
    })();
    this.hopeRawStopAttempt = attempt;
    const clear = () => { if (this.hopeRawStopAttempt === attempt) this.hopeRawStopAttempt = null; };
    void attempt.then(clear, clear);
    return attempt;
  }

  /** Starts a passive host capture; it sends no GATT request or notification enable. */
  startPacketCapture(): void {
    if (!this.isConnected()) throw new Error('Connect to a ring before starting packet capture');
    if (this.packetCapture.getStatus().active) return;
    this.captureContext = {
      device: this.getDeviceInfo(), protocol: { ...COLMI_BLE_CONFIG }, browserDeviceId: this.browserDeviceId
    };
    this.captureGeneration += 1;
    this.packetCapture.start();
  }

  stopPacketCapture(): void {
    this.packetCapture.stop('manual');
    this.captureGeneration += 1;
  }

  getPacketCaptureStatus() {
    return this.packetCapture.getStatus();
  }

  exportPacketCapture() {
    return {
      schemaVersion: 1 as const,
      device: { ...(this.captureContext?.device ?? this.getDeviceInfo()) },
      protocol: { ...(this.captureContext?.protocol ?? COLMI_BLE_CONFIG) },
      browserDeviceId: this.captureContext ? this.captureContext.browserDeviceId : this.browserDeviceId,
      timestampMeaning: 'Host RX arrival and TX write completion/failure; these are not ring sample or over-air timestamps.',
      ...this.packetCapture.getSnapshot()
    };
  }

  getGestureStatus(): RingGestureStatus {
    return {
      ...this.gestureStatus,
      capabilities: this.gestureStatus.capabilities ? { ...this.gestureStatus.capabilities } : null
    };
  }

  private requireAeroGestureConnection(): void {
    if (!this.isConnected()) throw new Error('Connect to the AERO ring first');
    if (this.deviceInfo.model !== 'aero') throw new Error('These Qring gesture diagnostics are available for AERO only');
  }

  async readGestureCapabilities(): Promise<GestureCapabilities> {
    this.requireAeroGestureConnection();
    const reply = await this.queryGesture('capabilities', createGestureCapabilitiesPacket());
    if (reply.kind !== 'capabilities') throw new Error('Invalid gesture capability response');
    return { gesture: reply.gesture, game: reply.game, gameTouch: reply.gameTouch };
  }

  /** Read and retain settings before touching mode 7. This is a discrete-event test. */
  async startGameMode(): Promise<void> {
    this.requireAeroGestureConnection();
    if (this.hopeRawStatus.state !== 'idle') throw new Error('Stop HOPE raw motion before starting the game event test');
    if (this.gameStartAttempt) return this.gameStartAttempt;
    if (this.gestureStatus.state === 'active') return;
    if (this.gameStopAttempt || this.savedGestureSettings) {
      throw new Error('Restore the previous gesture settings before starting another game test');
    }
    const operation = ++this.gameOperation;
    const generation = this.connectionGeneration;
    const isCurrent = () => operation === this.gameOperation && generation === this.connectionGeneration && this.isConnected();
    const assertCurrent = () => {
      if (!isCurrent()) throw new Error('Game mode start cancelled or connection lost');
    };
    this.gestureStatus.state = 'starting';
    this.gestureStatus.error = null;
    const attempt = (async () => {
      try {
        const capabilities = this.gestureStatus.capabilities ?? await this.readGestureCapabilities();
        assertCurrent();
        if (!capabilities.game && !capabilities.gameTouch) throw new Error('This ring does not report Qring game support');
        const settings = await this.queryGesture('settings', createGestureSettingsReadPacket());
        assertCurrent();
        if (settings.kind !== 'settings') throw new Error('Invalid gesture settings response');
        // Save even before the write finishes: a failed host write may have
        // reached the device, and restoring is safer than discarding its state.
        this.savedGestureSettings = {
          mode: settings.mode, strength: settings.strength,
          device: this.device!, browserDeviceId: this.browserDeviceId
        };
        if (settings.mode !== 7) {
          // Match Qring GameListActivity: game mode uses strength 1. Preserve
          // the previously read strength independently for exact restoration.
          await this.sendCommand(createGestureModePacket(7, 1), 'start Qring game mode', isCurrent);
        }
        assertCurrent();
        // Active means the write completed, not that motion/IMU was verified.
        this.gestureStatus.state = 'active';
        this.gameAutoStop = setTimeout(() => {
          this.gameAutoStop = null;
          void this.stopGameMode().catch(() => { /* Restoration error remains visible in status. */ });
        }, 30000);
      } catch (error) {
        if (operation === this.gameOperation) {
          this.gestureStatus.state = this.savedGestureSettings ? 'restore-pending' : 'idle';
          this.gestureStatus.error = error instanceof Error ? error.message : String(error);
        }
        throw error;
      }
    })();
    this.gameStartAttempt = attempt;
    const clear = () => { if (this.gameStartAttempt === attempt) this.gameStartAttempt = null; };
    void attempt.then(clear, clear);
    return attempt;
  }

  /** Restores exactly the settings received before entering diagnostic mode. */
  async stopGameMode(): Promise<void> {
    if (this.gameStopAttempt) return this.gameStopAttempt;
    ++this.gameOperation;
    this.cancelGestureQueries(new Error('Gesture request cancelled by game stop'));
    if (this.gameAutoStop) clearTimeout(this.gameAutoStop);
    this.gameAutoStop = null;
    const saved = this.savedGestureSettings;
    if (!saved) {
      this.gestureStatus.state = 'idle';
      return;
    }
    if (!this.isConnected() || !this.isSavedGestureDevice()) {
      this.gestureStatus.state = 'restore-pending';
      this.gestureStatus.error = 'Previous gesture settings need restoration when the same ring reconnects';
      throw new Error(this.gestureStatus.error);
    }
    const generation = this.connectionGeneration;
    this.gestureStatus.state = 'restoring';
    const attempt = (async () => {
      try {
        if (saved.mode !== 7) {
          await this.sendCommand(createGestureModePacket(saved.mode, saved.strength), 'restore Qring gesture settings',
            () => this.savedGestureSettings === saved && generation === this.connectionGeneration, true);
        }
        if (generation !== this.connectionGeneration || !this.isConnected()) throw new Error('Connection lost during gesture restoration');
        this.savedGestureSettings = null;
        this.gestureStatus.state = 'idle';
        this.gestureStatus.error = null;
      } catch (error) {
        if (this.savedGestureSettings === saved) {
          this.gestureStatus.state = 'restore-pending';
          this.gestureStatus.error = error instanceof Error ? error.message : String(error);
        }
        throw error;
      }
    })();
    this.gameStopAttempt = attempt;
    const clear = () => { if (this.gameStopAttempt === attempt) this.gameStopAttempt = null; };
    void attempt.then(clear, clear);
    return attempt;
  }

  private isSavedGestureDevice(): boolean {
    const saved = this.savedGestureSettings;
    return Boolean(saved && this.device && (saved.device === this.device ||
      (saved.browserDeviceId && saved.browserDeviceId === this.browserDeviceId)));
  }

  /** One listener owns diagnostics; replacing a health subscriber never removes it. */
  private attachInternalNotifications(characteristic: BluetoothRemoteGATTCharacteristic): void {
    this.internalNotificationHandler = (event) => {
      const value = (event.target as BluetoothRemoteGATTCharacteristic).value;
      if (!value) return;
      const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      this.packetCapture.record('rx', bytes, characteristic.uuid ?? COLMI_BLE_CONFIG.notifyCharacteristicUUID);
      this.recentNotifications.push({
        receivedAt: Date.now(),
        hex: Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join(' ')
      });
      if (this.recentNotifications.length > 32) this.recentNotifications.shift();
      if (this.supportsHopeImuMotion() && (bytes[0] === 0xd0 || bytes[0] === 0xd1)) {
        const result = this.hopeImuDecoder.push(bytes);
        const status = this.hopeImuDecoder.getStatus();
        this.hopeRawStatus.packetCount = status.packetCount;
        this.hopeRawStatus.sampleCount = status.sampleCount;
        if (result?.kind === 'sample') {
          const sample = result.sample;
          this.hopeRawStatus.lastSamples = [{ x: sample.axRaw, y: sample.ayRaw, z: sample.azRaw }];
          this.hopeRawStatus.lastPacketAt = Date.now();
          if (this.isHopeRawDevice() && ['starting', 'waiting', 'streaming'].includes(this.hopeRawStatus.state)) {
            this.hopeRawStatus.state = 'streaming';
          }
        }
        return;
      }
      if (this.supportsHopeRawMotion()) {
        const raw = decodeHopeRawPacket(bytes);
        if (raw) {
          this.hopeRawStatus.packetCount += 1;
          this.hopeRawStatus.sampleCount += raw.samples.length;
          this.hopeRawStatus.lastSamples = raw.samples.map(sample => ({ ...sample }));
          this.hopeRawStatus.lastPacketAt = Date.now();
          if (this.isHopeRawDevice() && ['starting', 'waiting', 'streaming'].includes(this.hopeRawStatus.state)) {
            this.hopeRawStatus.state = 'streaming';
          }
          return;
        }
      }
      if (this.deviceInfo.model !== 'aero') return;
      const reply = decodeQringGesturePacket(bytes);
      if (!reply) return;
      if (reply.kind === 'event' || reply.kind === 'music-event') {
        this.gestureStatus.eventsReceived += 1;
        this.gestureStatus.lastEventAt = Date.now();
        this.gestureStatus.lastAction = reply.kind === 'event' ? 'game-event' : reply.action;
        if (reply.kind === 'event') this.gestureStatus.lastCounter = reply.counter;
      } else {
        if (reply.kind === 'capabilities') {
          this.gestureStatus.capabilities = { gesture: reply.gesture, game: reply.game, gameTouch: reply.gameTouch };
        }
        const pending = this.gestureQueries.get(reply.kind);
        if (pending) {
          clearTimeout(pending.timer);
          this.gestureQueries.delete(reply.kind);
          pending.resolve(reply);
        }
      }
    };
    characteristic.addEventListener('characteristicvaluechanged', this.internalNotificationHandler);
  }

  private async ensureNotificationsStarted(): Promise<void> {
    if (this.notificationsStarted) return;
    if (this.notificationStartAttempt) return this.notificationStartAttempt;
    const characteristic = this.notifyCharacteristic;
    if (!characteristic) throw new Error('Ring notification characteristic is unavailable');
    const attempt = this.enqueueGattOperation(async () => {
      await characteristic.startNotifications();
    });
    this.notificationStartAttempt = attempt;
    try {
      await attempt;
      if (characteristic === this.notifyCharacteristic) this.notificationsStarted = true;
    } finally {
      if (this.notificationStartAttempt === attempt) this.notificationStartAttempt = null;
    }
  }

  private queryGesture(kind: GestureReply['kind'], packet: Uint8Array): Promise<GestureReply> {
    this.requireAeroGestureConnection();
    const existing = this.gestureQueries.get(kind);
    if (existing) return existing.promise;
    let resolve!: GestureQuery['resolve'];
    let reject!: GestureQuery['reject'];
    const promise = new Promise<GestureReply>((done, fail) => { resolve = done; reject = fail; });
    const pending: GestureQuery = {
      promise, resolve, reject,
      timer: setTimeout(() => {
        if (this.gestureQueries.get(kind) !== pending) return;
        this.gestureQueries.delete(kind);
        reject(new Error(`Qring gesture ${kind} response timed out after 3 seconds`));
      }, 3000)
    };
    // Register before enabling notifications/writing, including synchronous replies.
    this.gestureQueries.set(kind, pending);
    void (async () => {
      try {
        await this.ensureNotificationsStarted();
        if (this.gestureQueries.get(kind) !== pending) return;
        await this.sendCommand(packet, `read Qring gesture ${kind}`, () => this.gestureQueries.get(kind) === pending);
      } catch (error) {
        if (this.gestureQueries.get(kind) !== pending) return;
        clearTimeout(pending.timer);
        this.gestureQueries.delete(kind);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    })();
    return promise;
  }

  private cancelGestureQueries(error: Error): void {
    for (const pending of this.gestureQueries.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.gestureQueries.clear();
  }

  /**
   * Cleanly terminates the connection to the ring
   * @returns Promise<void>
   */
  async disconnect(): Promise<void> {
    const gatt = this.device?.gatt;
    try {
      await this.stopHopeRawMotion();
    } catch {
      // The same ring must receive C9 00 on its next successful connection.
    }
    try {
      await this.stopGameMode();
    } catch {
      // The pending restoration remains visible and survives this cleanup.
    }
    // Invalidate queued work and detach the listener before an intentional drop.
    this.cleanup(false);
    try {
      if (gatt?.connected) gatt.disconnect();
    } catch (error) {
      console.error('Error during disconnect:', error);
    }
  }

  /**
   * Returns the current connection status
   * @returns boolean - true if connected, false otherwise
   */
  isConnected(): boolean {
    return this.connected && this.server?.connected === true;
  }

  /**
   * Returns the current heart rate monitoring status
   * @returns boolean - true if monitoring, false otherwise
   */
  isHeartRateMonitoring(): boolean {
    return this.isPollingHeartRate;
  }

  /**
   * Returns the current SpO2 monitoring status
   * @returns boolean - true if monitoring, false otherwise
   */
  isSpO2Monitoring(): boolean {
    return this.isPollingSpO2;
  }

  /**
   * Returns the current raw data mode status
   * @returns boolean - true if raw data mode is active, false otherwise
   */
  getRawDataMode(): boolean {
    return this.isRawDataMode || this.hopeRawStatus.state !== 'idle';
  }

  /**
   * Enables data notifications from the ring
   * @param callback - Function to call when new data is received
   * @param accelerometerCallback - Optional function to call when accelerometer data is received
   * @returns Promise<void>
   */
  async startNotifications(
    callback: (data: RingData) => void,
    accelerometerCallback?: (data: AccelerometerData) => void
  ): Promise<void> {
    if (!this.notifyCharacteristic) {
      throw new Error('Not connected to ring or notification characteristic not available');
    }

    this.stopNotifications();
    const characteristic = this.notifyCharacteristic;
    this.accelerometerCallback = accelerometerCallback;

    // Set up notification handler
    const handler: EventListener = (event) => {
      const characteristic = event.target as BluetoothRemoteGATTCharacteristic;
      if (!characteristic.value) return;
      const data = this.parseData(characteristic.value);
      if (data) {
        callback(data);
      }
    };
    this.notificationHandler = handler;
    characteristic.addEventListener('characteristicvaluechanged', handler);

    try {
      await this.ensureNotificationsStarted();
    } catch (error) {
      if (this.notificationHandler === handler) this.stopNotifications();
      throw error;
    }
  }

  /** Detaches local subscribers; the next start replaces them without duplicates. */
  stopNotifications(): void {
    if (this.notificationHandler && this.notifyCharacteristic) {
      this.notifyCharacteristic.removeEventListener('characteristicvaluechanged', this.notificationHandler);
    }
    this.notificationHandler = null;
    this.accelerometerCallback = undefined;
  }

  /**
   * Requests battery information from the ring
   * @returns Promise<void>
   */
  async requestBattery(): Promise<void> {
    if (!this.isConnected()) {
      throw new Error('Ring is not connected');
    }

    try {
      await this.sendCommand(BATTERY_PACKET, 'battery request');
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      throw new Error(`Failed to request battery: ${errorMessage}`);
    }
  }

  /**
   * Starts real-time heart rate monitoring
   * Based on Python client approach - no continue commands needed
   * @returns Promise<void>
   */
  async startRealTimeHeartRate(): Promise<void> {
    if (this.hopeRawStatus.state !== 'idle') throw new Error('Stop HOPE raw motion before starting a health measurement');
    if (!this.isConnected()) {
      throw new Error('Ring is not connected');
    }

    if (this.isPollingHeartRate) {
      return; // Already polling
    }

    try {
      const startPacket = this.deviceInfo.model === 'aero'
        ? createQringMeasurementPacket(REAL_TIME_READINGS.HEART_RATE)
        : createRealTimeHeartRatePacket();
      await this.sendCommand(startPacket, 'start real-time heart rate');
      this.isPollingHeartRate = true;
      this.lastHeartRatePacketTime = Date.now();

      // Start monitoring for timeout (if no packets received for 10 seconds)
      this.startHeartRateTimeoutMonitoring();

      console.log('Heart rate monitoring started - ring will send readings automatically');
      console.log('Make sure ring is properly positioned on your finger for best results');

    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      throw new Error(`Failed to start real-time heart rate: ${errorMessage}`);
    }
  }

  /**
   * Monitors for heart rate timeout and provides feedback
   */
  private startHeartRateTimeoutMonitoring(): void {
    if (this.heartRateTimeoutCheck) {
      clearInterval(this.heartRateTimeoutCheck);
    }

    this.heartRateTimeoutCheck = setInterval(() => {
      if (!this.isPollingHeartRate) {
        this.stopHeartRateTimeoutMonitoring();
        return;
      }

      const timeSinceLastPacket = Date.now() - this.lastHeartRatePacketTime;

      if (timeSinceLastPacket > 10000) { // 10 seconds without packets
        console.warn('⚠️ Heart rate monitoring may have stopped - no packets received for 10 seconds');
        console.log('💡 Try repositioning the ring or restart monitoring if needed');
      }
    }, 5000); // Check every 5 seconds
  }

  /**
   * Stops heart rate timeout monitoring
   */
  private stopHeartRateTimeoutMonitoring(): void {
    if (this.heartRateTimeoutCheck) {
      clearInterval(this.heartRateTimeoutCheck);
      this.heartRateTimeoutCheck = null;
    }
  }

  /**
   * Stops real-time heart rate monitoring
   * @returns Promise<void>
   */
  async stopRealTimeHeartRate(): Promise<void> {
    if (!this.isConnected()) {
      return;
    }

    if (!this.isPollingHeartRate) {
      return; // Not polling
    }

    try {
      // Stop timeout monitoring first
      this.stopHeartRateTimeoutMonitoring();

      const stopPacket = createRealTimeHeartRateStopPacket();
      await this.sendCommand(stopPacket, 'stop real-time heart rate');
      this.isPollingHeartRate = false;
      console.log('Heart rate monitoring stopped');
    } catch (error) {
      console.error('Failed to stop real-time heart rate:', error);
    }
  }

  /**
   * Starts real-time SpO2 monitoring
   * Based on Python client approach for SPO2 readings
   * @returns Promise<void>
   */
  async startRealTimeSpO2(): Promise<void> {
    if (this.hopeRawStatus.state !== 'idle') throw new Error('Stop HOPE raw motion before starting a health measurement');
    if (!this.isConnected()) {
      throw new Error('Ring is not connected');
    }

    if (this.isPollingSpO2) {
      return; // Already polling
    }

    try {
      const startPacket = this.deviceInfo.model === 'aero'
        ? createQringMeasurementPacket(REAL_TIME_READINGS.SPO2)
        : createRealTimeSpO2Packet();
      await this.sendCommand(startPacket, 'start real-time SpO2');
      this.isPollingSpO2 = true;
      this.lastSpO2PacketTime = Date.now();

      // Start monitoring for timeout
      this.startSpO2TimeoutMonitoring();

      console.log('SpO2 monitoring started - ring will send readings automatically');
      console.log('Keep ring still on finger for accurate SpO2 readings');

    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      throw new Error(`Failed to start real-time SpO2: ${errorMessage}`);
    }
  }

  /**
   * Monitors for SpO2 timeout and provides feedback
   */
  private startSpO2TimeoutMonitoring(): void {
    if (this.spO2TimeoutCheck) {
      clearInterval(this.spO2TimeoutCheck);
    }

    this.spO2TimeoutCheck = setInterval(() => {
      if (!this.isPollingSpO2) {
        this.stopSpO2TimeoutMonitoring();
        return;
      }

      const timeSinceLastPacket = Date.now() - this.lastSpO2PacketTime;

      if (timeSinceLastPacket > 15000) { // 15 seconds without packets
        console.warn('⚠️ SpO2 monitoring may have stopped - no packets received for 15 seconds');
        console.log('💡 SpO2 readings take longer than heart rate - keep ring still');
      }
    }, 5000); // Check every 5 seconds
  }

  /**
   * Stops SpO2 timeout monitoring
   */
  private stopSpO2TimeoutMonitoring(): void {
    if (this.spO2TimeoutCheck) {
      clearInterval(this.spO2TimeoutCheck);
      this.spO2TimeoutCheck = null;
    }
  }

  /**
   * Stops real-time SpO2 monitoring
   * @returns Promise<void>
   */
  async stopRealTimeSpO2(): Promise<void> {
    if (!this.isConnected()) {
      return;
    }

    if (!this.isPollingSpO2) {
      return; // Not polling
    }

    try {
      // Stop timeout monitoring first
      this.stopSpO2TimeoutMonitoring();

      const stopPacket = createRealTimeSpO2StopPacket();
      await this.sendCommand(stopPacket, 'stop real-time SpO2');
      this.isPollingSpO2 = false;
      console.log('SpO2 monitoring stopped');
    } catch (error) {
      console.error('Failed to stop real-time SpO2:', error);
    }
  }

  /**
   * Enables raw accelerometer data mode
   * Based on MIDI Ring demo implementation
   * @returns Promise<void>
   */
  async startRawDataMode(): Promise<void> {
    if (!this.isConnected()) {
      throw new Error('Ring is not connected');
    }
    if (!this.isRawDataSupported()) {
      throw new Error('Raw motion is not verified for this ring. AERO uses a different sensor; its raw packet format and scaling must be established before streaming.');
    }

    try {
      const enablePacket = createRawDataEnablePacket();
      await this.sendCommand(enablePacket, 'enable raw data mode');
      this.isRawDataMode = true;
      console.log('Raw data mode enabled - ring will send accelerometer data');
      console.log('Data type 3 packets will contain X/Y/Z accelerometer values');
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      throw new Error(`Failed to enable raw data mode: ${errorMessage}`);
    }
  }

  /**
   * Disables raw accelerometer data mode
   * @returns Promise<void>
   */
  async stopRawDataMode(): Promise<void> {
    if (this.hopeRawDevice || this.hopeRawStatus.state !== 'idle') {
      await this.stopHopeRawMotion();
      return;
    }
    if (!this.isConnected()) {
      return;
    }

    if (!this.isRawDataMode) {
      return; // Not in raw mode
    }

    try {
      const disablePacket = createRawDataDisablePacket();
      await this.sendCommand(disablePacket, 'disable raw data mode');
      this.isRawDataMode = false;
      console.log('Raw data mode disabled');
    } catch (error) {
      console.error('Failed to disable raw data mode:', error);
    }
  }

  /**
   * Requests step data for today
   * @returns Promise<void>
   */
  async requestSteps(): Promise<void> {
    if (!this.isConnected()) {
      console.warn('Cannot request steps: Ring is not connected');
      return; // Fail silently to avoid crashing the UI
    }

    try {
      const stepsPacket = this.deviceInfo.model === 'aero'
        ? createTodayStepsPacket()
        : createStepsPacket(0);
      await this.sendCommand(stepsPacket, 'steps request');
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      // Log error but don't throw - this prevents UI crashes from transient connection issues
      console.warn(`Failed to request steps: ${errorMessage}`);
      // Connection might be weak or temporarily lost, will retry on next poll
    }
  }

  /**
   * Requests detailed step data with 15-minute intervals
   * Based on Python client's get_steps() method
   * @param dayOffset - Days back from today (0 = today, 1 = yesterday, etc.)
   * @returns Promise<void>
   */
  async requestDetailedSteps(dayOffset: number = 0): Promise<void> {
    if (!this.isConnected()) {
      throw new Error('Ring is not connected');
    }

    try {
      const stepsPacket = createStepsPacket(dayOffset);
      await this.sendCommand(stepsPacket, `detailed steps request (${dayOffset} days back)`);
      console.log(`Requesting detailed step data for ${dayOffset === 0 ? 'today' : `${dayOffset} days ago`}`);
      console.log('This will return multiple packets with 15-minute interval data');
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      throw new Error(`Failed to request detailed steps: ${errorMessage}`);
    }
  }

  /**
   * Reboots the ring (restarts the device)
   * Based on Python client's reboot() method
   * @returns Promise<void>
   */
  async rebootRing(): Promise<void> {
    if (!this.isConnected()) {
      throw new Error('Ring is not connected');
    }

    try {
      const rebootPacket = createRebootPacket();
      await this.sendCommand(rebootPacket, 'ring reboot');
      console.log('🔄 Ring reboot command sent - device will restart');
      console.log('⚠️ Ring will disconnect and may take 10-30 seconds to become available again');

      // The ring will disconnect after reboot, so clean up our connection state
      const generation = this.connectionGeneration;
      setTimeout(() => {
        if (generation === this.connectionGeneration) void this.disconnect();
      }, 2000); // Give the command time to be processed before cleanup

    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      throw new Error(`Failed to reboot ring: ${errorMessage}`);
    }
  }

  /** Serializes GATT operations and rejects work left over from a lost link. */
  private enqueueGattOperation(operation: () => Promise<void>): Promise<void> {
    const generation = this.connectionGeneration;
    const result = this.commandQueue.then(async () => {
      if (generation !== this.connectionGeneration || !this.isConnected()) {
        throw new Error('Connection lost before GATT operation');
      }
      await operation();
      if (generation !== this.connectionGeneration || !this.isConnected()) {
        throw new Error('Connection lost during GATT operation');
      }
    });
    // A failed command must not prevent later commands on the same live link.
    this.commandQueue = result.catch(() => {});
    return result;
  }

  /**
   * Sends a command to the ring with error handling
   * @param command - Command bytes to send
   * @param commandName - Human-readable command name for error messages
   * @returns Promise<void>
   * @throws Error if command transmission fails
   */
  private async sendCommand(
    command: Uint8Array, commandName: string, shouldSend?: () => boolean, isGestureRestoration = false,
    isHopeRawCommand = false
  ): Promise<void> {
    if (!this.writeCharacteristic) {
      throw new Error('Write characteristic not available');
    }

    try {
      // Validate command format
      if (!command) {
        throw new Error('Invalid command format');
      }

      // Validate command length
      if (command.length === 0) {
        throw new Error('Invalid command format');
      }

      // Ensure we're still connected before sending
      if (!this.isConnected()) {
        throw new Error('Connection lost before sending command');
      }

      // Send command with proper error handling
      // Create a new Uint8Array with proper ArrayBuffer to satisfy TypeScript
      const buffer = new ArrayBuffer(command.length);
      const view = new Uint8Array(buffer);
      view.set(command);
      const characteristic = this.writeCharacteristic;
      await this.enqueueGattOperation(async () => {
        if (shouldSend && !shouldSend()) throw new Error('Command cancelled before GATT write');
        if (!isHopeRawCommand && this.isHopeRawDevice() &&
          ['starting', 'stopping', 'stop-pending'].includes(this.hopeRawStatus.state)) {
          throw new Error('Stop previous HOPE raw motion before sending another ring command');
        }
        if (!isGestureRestoration && this.isSavedGestureDevice() &&
          (this.gestureStatus.state === 'restoring' || this.gestureStatus.state === 'restore-pending')) {
          throw new Error('Restore previous gesture settings before sending another ring command');
        }
        const captureGeneration = this.captureGeneration;
        // Avoid the platform-dependent writeValue() choice. Some ring firmware
        // only exposes writes without response on the command characteristic.
        try {
          if (this.deviceInfo.model === 'aero' && characteristic.properties.write) {
            // Qring's inspected WriteRequest defaults to acknowledged writes.
            await characteristic.writeValueWithResponse(view);
          } else if (characteristic.properties.writeWithoutResponse) {
            await characteristic.writeValueWithoutResponse(view);
          } else if (characteristic.properties.write) {
            await characteristic.writeValueWithResponse(view);
          } else {
            throw new Error('Ring command characteristic does not advertise a supported write mode');
          }
          if (captureGeneration === this.captureGeneration) {
            this.packetCapture.record('tx', view, characteristic.uuid ?? COLMI_BLE_CONFIG.writeCharacteristicUUID);
          }
        } catch (error) {
          if (captureGeneration === this.captureGeneration) {
            this.packetCapture.record('tx', view, characteristic.uuid ?? COLMI_BLE_CONFIG.writeCharacteristicUUID,
              error instanceof Error ? `${error.name}: ${error.message}` : String(error));
          }
          throw error;
        }
      });

      // Log successful command transmission
      console.log(`Successfully sent ${commandName} command:`, Array.from(command).map(b => `0x${b.toString(16).padStart(2, '0')}`).join(' '));

    } catch (error) {
      // Handle different types of BLE errors
      if (error instanceof DOMException) {
        switch (error.name) {
          case 'NetworkError':
            throw new Error(`Network error while sending ${commandName}: Device may be out of range`);
          case 'InvalidStateError':
            throw new Error(`Invalid state error while sending ${commandName}: Connection may be lost`);
          case 'NotSupportedError':
            throw new Error(`GATT write not supported while sending ${commandName}: ${error.message}`);
          default:
            throw new Error(`BLE error while sending ${commandName}: ${error.message}`);
        }
      }

      // Re-throw other errors with context
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      throw new Error(`Command transmission failed for ${commandName}: ${errorMessage}`);
    }
  }

  /**
   * Parses raw data received from the ring into RingData format
   * @param dataView - Raw data from BLE characteristic
   * @returns RingData | null - Parsed data or null if parsing fails
   */
  private parseData(dataView: DataView): RingData | null {
    try {
      if (dataView.byteLength !== 16) {
        console.warn('Invalid packet length:', dataView.byteLength);
        return null;
      }

      // Convert DataView to Uint8Array for easier processing
      const packet = new Uint8Array(dataView.buffer, dataView.byteOffset, dataView.byteLength);

      // Validate packet checksum
      if (!this.validatePacket(packet)) {
        console.warn('Invalid packet checksum:', packet);
        return null;
      }

      const wireCommand = packet[0];
      // C9 has its own exact-firmware decoder in the internal listener. It must
      // never enter the legacy accelerometer/g-force or health decoding paths.
      if (wireCommand === 0xc9 || (this.supportsHopeImuMotion() && (wireCommand === 0xd0 || wireCommand === 0xd1))) return null;
      // Qring's QCDataParser routes replies after masking bit 7. Keep the raw
      // opcode in diagnostics and retain the legacy raw-mode 0xA1 exception.
      // A health reply's payload error byte is still validated by its decoder.
      const command = this.deviceInfo.model === 'aero' && wireCommand !== 0xA1
        ? wireCommand & 0x7f
        : wireCommand;

      // Log received packet for debugging
      console.log('Received packet:', Array.from(packet).map(b => `0x${b.toString(16).padStart(2, '0')}`).join(' '));

      // Note: 0xA1 (161) is NOT an error - it's raw data mode!
      // Only commands with bit 7 set AND not 0xA1 are errors
      if (command >= 127 && command !== 0xA1) {
        console.warn('Error response from ring:', packet);
        return null;
      }

      const data: RingData = {
        heartRate: null,
        steps: null,
        battery: null,
        spO2: null,
        accelerometer: null,
        timestamp: Date.now()
      };

      switch (command) {
        case COLMI_COMMANDS.BATTERY:
          data.battery = this.parseBattery(packet);
          break;

        case COLMI_COMMANDS.REAL_TIME_START:
          const realTimeData = this.parseRealTimeReading(packet);
          if (realTimeData !== null) {
            if (realTimeData.type === 'heartRate') {
              data.heartRate = realTimeData.value;
            } else if (realTimeData.type === 'spO2') {
              data.spO2 = realTimeData.value;
            }
          }
          break;

        case COLMI_COMMANDS.STEPS:
          const steps = this.parseSteps(packet);
          if (steps !== null) {
            data.steps = steps;
          }
          break;

        case COLMI_COMMANDS.TODAY_STEPS:
          // TodaySportDataRsp.acceptData(): three-byte big-endian total.
          data.steps = (packet[1] << 16) | (packet[2] << 8) | packet[3];
          break;

        case 0xA1: // Raw data packets (from MIDI Ring demo)
          // Qring also uses 0xA1 for app/device revision. AERO's ST IMU is
          // different; never interpret its payload using the old STK8321 layout.
          if (!this.isRawDataSupported()) return null;
          const rawData = this.parseRawAccelerometerData(packet);
          if (rawData) {
            // Add raw accelerometer data to the response
            data.accelerometer = rawData;

            // Also call the dedicated accelerometer callback if provided
            if (this.accelerometerCallback) {
              this.accelerometerCallback(rawData);
            }

            console.log('Raw accelerometer data:', rawData);
          }
          break;

        default:
          console.log('Unhandled command:', command, 'packet:', packet);
          return null;
      }

      return data;

    } catch (error) {
      console.error('Error parsing ring data:', error);
      return null;
    }
  }

  /**
   * Validates a received packet's checksum
   */
  private validatePacket(packet: Uint8Array): boolean {
    if (packet.length !== 16) {
      return false;
    }

    let checksum = 0;
    for (let i = 0; i < 15; i++) {
      checksum += packet[i];
    }

    return (checksum & 255) === packet[15];
  }

  /**
   * Parses battery data from packet
   * Based on Python client: battery.py parse_battery()
   * Format: [CMD, BATTERY_LEVEL, CHARGING_STATUS, ...]
   */
  private parseBattery(packet: Uint8Array): number | null {
    try {
      // Battery level is in byte 1 (0-100) - Python client: packet[1]
      const batteryLevel = packet[1];
      // Charging status in byte 2 - Python client: bool(packet[2])
      const charging = packet[2] !== 0;

      console.log(`Battery info - Level: ${batteryLevel}%, Charging: ${charging}`);

      // Validate battery level range (0-100%)
      if (batteryLevel < 0 || batteryLevel > 100) {
        console.warn('Invalid battery level received:', batteryLevel);
        return null;
      }

      return batteryLevel;
    } catch (error) {
      console.error('Error parsing battery data:', error);
      return null;
    }
  }

  /**
   * Parses real-time reading data from packet
   * Format: [CMD, READING_TYPE, ERROR_CODE, VALUE, ...]
   * Based on Python client: real_time.py parse_real_time_reading()
   */
  private parseRealTimeReading(packet: Uint8Array): { type: 'heartRate' | 'spO2', value: number } | null {
    try {
      const readingType = packet[1];
      const errorCode = packet[2];
      const value = packet[3];

      // Log additional bytes that might contain sensor data
      const sensorData1 = packet[6];
      const sensorData2 = packet[7];

      console.log(`Real-time reading - Type: ${readingType}, Error: ${errorCode}, Value: ${value}, SensorData: [${sensorData1}, ${sensorData2}]`);

      // Check for errors first
      if (errorCode !== 0) {
        console.warn('Real-time reading error code:', errorCode, 'for type:', readingType);
        return null;
      }

      // Process heart rate readings
      if (readingType === REAL_TIME_READINGS.HEART_RATE || readingType === REAL_TIME_READINGS.REALTIME_HEART_RATE) {
        // Update last packet time for timeout monitoring
        this.lastHeartRatePacketTime = Date.now();

        // The Python client accepts any non-zero value as valid
        if (value > 0 && value < 255) {
          console.log(`✅ Heart rate detected: ${value} BPM (sensor locked on)`);
          return { type: 'heartRate', value };
        } else if (value === 0) {
          // Check sensor mode based on byte 7 pattern observed
          if (sensorData2 === 3) {
            console.log(`🔍 HR sensor in pulse detection mode but reading 0 - may have lost contact`);
          } else if (sensorData2 === 2) {
            console.log(`🔍 HR sensor searching for pulse (data: ${sensorData1}) - keep ring still`);
          } else {
            console.log('💤 HR sensor initializing - make sure ring is on finger with good contact');
          }
          return null;
        } else {
          console.warn('Invalid heart rate value:', value);
          return null;
        }
      }

      // Process SpO2 readings
      else if (readingType === REAL_TIME_READINGS.SPO2) {
        // Update last packet time for timeout monitoring
        this.lastSpO2PacketTime = Date.now();

        // SpO2 values should be between 70-100% typically
        if (value > 0 && value <= 100) {
          console.log(`✅ SpO2 detected: ${value}% (oxygen saturation)`);
          return { type: 'spO2', value };
        } else if (value === 0) {
          console.log('🔍 SpO2 sensor measuring - readings may take 10-30 seconds');
          return null;
        } else {
          console.warn('Invalid SpO2 value:', value);
          return null;
        }
      }

      else {
        console.log('Unhandled reading type:', readingType, 'value:', value);
        return null;
      }

    } catch (error) {
      console.error('Error parsing real-time reading:', error);
      return null;
    }
  }

  // Store daily step intervals for accumulation
  private dailyStepIntervals: Map<number, { steps: number; calories: number; distance: number }> = new Map();

  /**
   * Parses steps data from packet
   * Based on Python client: steps.py SportDetailParser
   * Steps data comes in multiple packets - this accumulates daily total
   */
  private parseSteps(packet: Uint8Array): number | null {
    try {
      console.log('Steps packet received:', Array.from(packet).map(b => `0x${b.toString(16).padStart(2, '0')}`).join(' '));

      // Check for "no data" response (Python client checks packet[1] === 255)
      if (packet[1] === 255) {
        console.log('No steps data available for requested day');
        return 0; // Return 0 instead of null to show in UI
      }

      // Check for initial metadata packet (Python client checks packet[1] === 240)
      if (packet[1] === 240) {
        console.log('Steps metadata packet received - waiting for data packets');
        return null; // Wait for actual data packets
      }

      // Parse actual step data packet
      // Format from Python client: [CMD, year_bcd, month_bcd, day_bcd, time_index, ?, ?, calories_low, calories_high, steps_low, steps_high, distance_low, distance_high, ?, ?, checksum]
      try {
        // Convert BCD to decimal for date (Python client: bcd_to_decimal)
        const year = this.bcdToDecimal(packet[1]) + 2000;
        const month = this.bcdToDecimal(packet[2]);
        const day = this.bcdToDecimal(packet[3]);
        const timeIndex = packet[4]; // 15-minute intervals within a day

        // Extract step count (little-endian 16-bit)
        const steps = packet[9] | (packet[10] << 8);
        const calories = packet[7] | (packet[8] << 8);
        const distance = packet[11] | (packet[12] << 8);

        console.log(`Steps data - Date: ${year}-${month}-${day}, Time: ${timeIndex}, Steps: ${steps}, Calories: ${calories}, Distance: ${distance}m`);

        if (steps >= 0 && steps < 65535) {
          // Store this interval's data
          this.dailyStepIntervals.set(timeIndex, { steps, calories, distance });

          // Calculate total daily steps by summing all intervals
          let totalDailySteps = 0;
          for (const intervalData of this.dailyStepIntervals.values()) {
            totalDailySteps += intervalData.steps;
          }

          console.log(`📊 Daily step accumulation: ${totalDailySteps} total steps from ${this.dailyStepIntervals.size} intervals`);

          // Return the accumulated daily total
          return totalDailySteps;
        }
      } catch (parseError) {
        console.log('Could not parse step count from packet:', parseError);
      }

      return null;
    } catch (error) {
      console.error('Error parsing steps data:', error);
      return null;
    }
  }

  /**
   * Gets the current daily step breakdown
   * @returns Map of time intervals to step data
   */
  getDailyStepBreakdown(): Map<number, { steps: number; calories: number; distance: number }> {
    return new Map(this.dailyStepIntervals);
  }

  /**
   * Gets total daily steps accumulated so far
   * @returns Total steps for the day
   */
  getTotalDailySteps(): number {
    let total = 0;
    for (const intervalData of this.dailyStepIntervals.values()) {
      total += intervalData.steps;
    }
    return total;
  }

  /**
   * Parses raw accelerometer data from packet
   * Based on @atc1441's MIDI Ring implementation
   * @param packet Raw data packet from ring
   * @returns Parsed accelerometer data or null
   */
  private parseRawAccelerometerData(packet: Uint8Array): AccelerometerData | null {
    try {
      // Check if this is accelerometer data (data type 3)
      if (packet.length < 8 || packet[1] !== 3) {
        return null;
      }

      // Convert 12-bit signed integer (from @atc1441's code)
      const int12 = (uint12: number): number => {
        return uint12 > 2047 ? uint12 - 4096 : uint12;
      };

      // Extract 12-bit values using bit shifting (from @atc1441)
      const rawY = int12((((packet[2] << 4) | (packet[3] & 0xf)) & 0xfff));
      const rawZ = int12((((packet[4] << 4) | (packet[5] & 0xf)) & 0xfff));
      const rawX = int12((((packet[6] << 4) | (packet[7] & 0xf)) & 0xfff));

      // Convert to G-force values (±4G accelerometer)
      const convertRawToG = (rawValue: number): number => {
        const rangeG = 4; // ±4G
        return (rawValue / 2048) * rangeG;
      };

      const gX = convertRawToG(rawX);
      const gY = convertRawToG(rawY);
      const gZ = convertRawToG(rawZ);

      // Calculate rotation angles (orientation)
      const rotateX = Math.atan2(gX, Math.sqrt(gY * gY + gZ * gZ));
      const rotateY = Math.atan2(gY, Math.sqrt(gX * gX + gZ * gZ));
      const rotateZ = Math.atan2(gZ, Math.sqrt(gX * gX + gY * gY));

      console.log(`🎯 Raw accelerometer - X:${rawX} Y:${rawY} Z:${rawZ} | G-force X:${gX.toFixed(2)} Y:${gY.toFixed(2)} Z:${gZ.toFixed(2)} | Rotation X:${(rotateX * 180/Math.PI).toFixed(1)}° Y:${(rotateY * 180/Math.PI).toFixed(1)}° Z:${(rotateZ * 180/Math.PI).toFixed(1)}°`);

      return {
        rawX,
        rawY,
        rawZ,
        gX,
        gY,
        gZ,
        rotateX,
        rotateY,
        rotateZ,
        timestamp: Date.now()
      };
    } catch (error) {
      console.error('Error parsing raw accelerometer data:', error);
      return null;
    }
  }

  /**
   * Converts BCD (Binary Coded Decimal) to decimal
   * Used for date parsing in steps data
   */
  private bcdToDecimal(bcd: number): number {
    return (((bcd >> 4) & 15) * 10) + (bcd & 15);
  }

  /**
   * Handles disconnection events from the device
   */
  private handleDisconnection(): void {
    console.log('Ring disconnected');
    this.cleanup();
  }

  /**
   * Cleans up connection resources
   */
  private cleanup(retainDevice: boolean = true): void {
    // A lost link cannot accept stop commands. Only release local resources.
    this.connectionGeneration += 1;
    this.connectionAttempt = null;
    this.commandQueue = Promise.resolve();
    this.stopNotifications();
    if (this.internalNotificationHandler && this.notifyCharacteristic) {
      this.notifyCharacteristic.removeEventListener('characteristicvaluechanged', this.internalNotificationHandler);
    }
    this.internalNotificationHandler = null;
    this.notificationsStarted = false;
    this.notificationStartAttempt = null;
    this.packetCapture.stop('disconnected');
    this.captureGeneration += 1;
    ++this.hopeRawOperation;
    if (this.hopeRawAutoStop) clearTimeout(this.hopeRawAutoStop);
    this.hopeRawAutoStop = null;
    this.hopeRawStartAttempt = null;
    this.hopeRawStopAttempt = null;
    this.hopeImuDecoder.reset();
    if (this.hopeRawDevice) {
      this.hopeRawStatus.state = 'stop-pending';
      this.hopeRawStatus.error = 'Connection lost; HOPE raw motion will be stopped when the same ring reconnects';
    } else {
      this.hopeRawStatus.state = 'idle';
    }
    ++this.gameOperation;
    this.cancelGestureQueries(new Error('Ring disconnected during gesture request'));
    if (this.gameAutoStop) clearTimeout(this.gameAutoStop);
    this.gameAutoStop = null;
    this.gameStartAttempt = null;
    this.gameStopAttempt = null;
    this.gestureStatus.capabilities = null;
    if (this.savedGestureSettings) {
      this.gestureStatus.state = 'restore-pending';
      this.gestureStatus.error = 'Connection lost; previous gesture settings will be restored when the same ring reconnects';
    } else {
      this.gestureStatus.state = 'idle';
    }

    // Clear any polling intervals
    if (this.heartRatePollingInterval) {
      clearInterval(this.heartRatePollingInterval);
      this.heartRatePollingInterval = null;
    }

    // Clear timeout monitoring
    this.stopHeartRateTimeoutMonitoring();
    this.stopSpO2TimeoutMonitoring();

    this.connected = false;
    this.isPollingHeartRate = false;
    this.isPollingSpO2 = false;
    this.isRawDataMode = false;
    // Clear daily step data on disconnect
    this.dailyStepIntervals.clear();
    if (!retainDevice) {
      this.device?.removeEventListener('gattserverdisconnected', this.disconnectionHandler);
      this.device = null;
    }
    this.server = null;
    this.service = null;
    this.writeCharacteristic = null;
    this.notifyCharacteristic = null;
  }
}
