'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import { Activity, Heart, TrendingUp, Zap, Settings, Target, Paintbrush, MousePointer } from 'lucide-react';
import { AccelerometerData, DataDashboardProps, RingData } from '../lib/types';
import { DashboardHeader } from './DashboardHeader';
import { ConnectionAlert } from './ConnectionAlert';
import { HeartRateCard } from './HeartRateCard';
import { StepsCard } from './StepsCard';
import { BatteryCard } from './BatteryCard';
import { ConnectionStatusCard } from './ConnectionStatusCard';
import { DataQualityCard } from './DataQualityCard';
import { ActivityCard } from './ActivityCard';
import { DailyStepsCard } from './DailyStepsCard';
import { LiveStepsCard } from './LiveStepsCard';
import { AccelerometerCard } from './AccelerometerCard';
import { GestureTrainer } from './GestureTrainer';
import { DrawingCanvas } from './DrawingCanvas';
import { PointerControl } from './PointerControl';
import { SpO2Card } from './SpO2Card';
import { StatusFooter } from './StatusFooter';
import { DebugInfo } from './DebugInfo';
import { Tabs } from './Tabs';
import { AeroMotionDiagnostics } from './AeroMotionDiagnostics';
import { HopeRawMotionPanel } from './HopeRawMotionPanel';

type ConnectionState = 'connected' | 'disconnected' | 'reconnecting' | 'low-power' | 'out-of-range';
type TabId = 'overview' | 'health' | 'activity' | 'sensors' | 'gestures' | 'drawing' | 'pointer' | 'settings';

/**
 * DataDashboard Component
 *
 * Displays real-time health metrics from the connected Colmi ring
 * in a responsive grid layout with automatic data polling.
 */
export function DataDashboard({ ringService, onDisconnect }: DataDashboardProps & { onDisconnect?: () => void }) {
  const [ringData, setRingData] = useState<RingData>(() => ({
    heartRate: null,
    steps: null,
    battery: null,
    spO2: null,
    accelerometer: null,
    timestamp: Date.now()
  }));
  const [isConnected, setIsConnected] = useState<boolean>(true);
  const [connectionState, setConnectionState] = useState<ConnectionState>('connected');
  const [signalStrength, setSignalStrength] = useState<number>(100);
  const [lastSeen, setLastSeen] = useState<Date>(new Date());
  const [lastUpdate, setLastUpdate] = useState<Date>(new Date());
  const isPolling = false;
  const [isHeartRateMonitoring, setIsHeartRateMonitoring] = useState<boolean>(false);
  const [isSpO2Monitoring, setIsSpO2Monitoring] = useState<boolean>(false);
  const [reconnectGeneration, setReconnectGeneration] = useState(0);
  const [message, setMessage] = useState<string | null>(null);
  const connectionBusy = useRef(false);
  const intentionalDisconnect = useRef(false);
  const resumeRawData = useRef(false);
  const [accelerometerData, setAccelerometerData] = useState<AccelerometerData | null>(null);
  const [isRawDataMode, setIsRawDataMode] = useState<boolean>(false);
  const [isGameModeActive, setIsGameModeActive] = useState(false);
  const [activeTab, setActiveTab] = useState<TabId>('overview');
  const deviceInfo = ringService.getDeviceInfo?.();
  const rawDataSupported = ringService.isRawDataSupported?.() ?? true;
  const hopeRawSupported = ringService.supportsHopeRawMotion?.() ?? false;
  const hopeImuSupported = ringService.supportsHopeImuMotion?.() ?? false;
  const modelLabel = deviceInfo?.model === 'aero' ? 'COLMI AERO'
    : deviceInfo?.model === 'r-series' ? 'COLMI R-series' : 'Qring-compatible ring';

  const reportError = useCallback((context: string, error?: unknown) => {
    const detail = error instanceof Error ? error.message : error ? String(error) : '';
    setMessage(detail ? `${context}: ${detail}` : context);
    console.warn(context, error ?? '');
  }, []);

  /**
   * Handles incoming data from the ring service
   */
  const handleDataUpdate = useCallback((data: RingData) => {
    console.log('Dashboard received data update:', data);
    setRingData(prevData => {
      const newData = {
        ...prevData,
        // A packet usually contains one metric. Null means this packet has no
        // update for that metric, rather than clearing a previous reading.
        heartRate: data.heartRate ?? prevData.heartRate,
        steps: data.steps ?? prevData.steps,
        battery: data.battery ?? prevData.battery,
        spO2: data.spO2 ?? prevData.spO2,
        accelerometer: data.accelerometer ?? prevData.accelerometer,
        activityData: data.activityData ?? prevData.activityData,
        timestamp: data.timestamp
      };
      console.log('Updated ring data:', newData);
      return newData;
    });
    setLastUpdate(new Date(data.timestamp));
  }, []);

  /**
   * Handles incoming accelerometer data from the ring service
   */
  const handleAccelerometerUpdate = useCallback((data: AccelerometerData) => {
    console.log('Dashboard received accelerometer update:', data);
    setAccelerometerData(data);
  }, []);

  /**
   * Keep the dashboard and paired device across temporary disconnections.
   * This effect owns all retry timers so unmounting or restarting cancels them.
   */
  useEffect(() => {
    let cancelled = false;
    let streamReady = false;
    let attempts = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;

    const canContinue = () => !cancelled && !intentionalDisconnect.current;

    const scheduleReconnect = (delay: number) => {
      if (!canContinue() || retryTimer !== undefined || connectionBusy.current) return;
      if (attempts >= 5) {
        setConnectionState('disconnected');
        setMessage('Could not reconnect after 5 attempts. Check that the ring is charged and nearby, then select Reconnect.');
        return;
      }
      setConnectionState('reconnecting');
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        void connectStream(false);
      }, delay);
    };

    const connectStream = async (initial: boolean) => {
      if (!canContinue() || connectionBusy.current) return;
      connectionBusy.current = true;
      if (!initial) attempts += 1;

      try {
        // Reuse the authorized device; never open a Bluetooth chooser from a timer.
        if (!initial && !await ringService.reconnect()) {
          throw new Error('The paired ring is not available');
        }
        if (!canContinue()) return;

        await ringService.startNotifications(
          data => { if (canContinue()) handleDataUpdate(data); },
          data => { if (canContinue()) handleAccelerometerUpdate(data); }
        );
        if (!canContinue()) return;

        if (!(ringService.isRawDataSupported?.() ?? true)) resumeRawData.current = false;
        if (resumeRawData.current) {
          await ringService.startRawDataMode();
          if (!canContinue()) return;
          if (!resumeRawData.current) await ringService.stopRawDataMode();
          if (!canContinue()) return;
        }

        streamReady = true;
        attempts = 0;
        setIsConnected(true);
        setConnectionState('connected');
        setIsRawDataMode(ringService.getRawDataMode());
        setLastSeen(new Date());
        if (!initial) setMessage(null);
        try {
          await ringService.requestSteps();
        } catch (error) {
          if (canContinue()) reportError('Failed to request initial data', error);
        }
      } catch (error) {
        if (canContinue()) {
          streamReady = false;
          setIsConnected(false);
          reportError(initial ? 'Failed to initialize data stream' : 'Reconnection failed', error);
        }
      } finally {
        connectionBusy.current = false;
        if (canContinue() && !streamReady) scheduleReconnect(3000);
      }
    };

    const checkStatus = () => {
      if (!canContinue()) return;
      const connected = ringService.isConnected();
      setIsHeartRateMonitoring(ringService.isHeartRateMonitoring());
      setIsSpO2Monitoring(ringService.isSpO2Monitoring());
      setIsRawDataMode(ringService.getRawDataMode());
      const gestureState = ringService.getGestureStatus?.().state;
      setIsGameModeActive(Boolean(gestureState && gestureState !== 'idle'));

      if (connected && streamReady) {
        setIsConnected(true);
        setConnectionState('connected');
        setLastSeen(new Date());
        // Web Bluetooth does not expose RSSI; preserve the existing indicator.
        setSignalStrength(100);
      } else {
        setIsConnected(false);
        if (!connected) streamReady = false;
        scheduleReconnect(2000);
      }
    };

    if (ringService.isConnected()) {
      void connectStream(true);
    } else {
      scheduleReconnect(2000);
    }
    const statusCheck = setInterval(checkStatus, 1000);

    return () => {
      cancelled = true;
      clearInterval(statusCheck);
      if (retryTimer !== undefined) clearTimeout(retryTimer);
      ringService.stopNotifications();
    };
  }, [ringService, handleDataUpdate, handleAccelerometerUpdate, reportError, reconnectGeneration]);

  const handleManualReconnect = useCallback(() => {
    if (connectionBusy.current) return;
    intentionalDisconnect.current = false;
    setMessage(null);
    setConnectionState('reconnecting');
    setReconnectGeneration(generation => generation + 1);
  }, []);

  const cancelReconnection = () => {
    intentionalDisconnect.current = true;
    resumeRawData.current = false;
    setReconnectGeneration(generation => generation + 1);
  };

  /**
   * Starts heart rate monitoring manually
   */
  const handleStartHeartRate = async () => {
    if (!ringService.isConnected()) {
      reportError('Ring is not connected');
      return;
    }

    try {
      await ringService.startRealTimeHeartRate();
      setIsHeartRateMonitoring(true);
      console.log('Heart rate monitoring started manually');
    } catch (error) {
      reportError('Failed to start heart rate monitoring', error);
    }
  };

  /**
   * Stops heart rate monitoring manually
   */
  const handleStopHeartRate = async () => {
    if (!ringService.isConnected()) {
      reportError('Ring is not connected');
      return;
    }

    try {
      await ringService.stopRealTimeHeartRate();
      setIsHeartRateMonitoring(false);
      console.log('Heart rate monitoring stopped manually');
    } catch (error) {
      reportError('Failed to stop heart rate monitoring', error);
    }
  };

  /**
   * Refreshes battery information manually
   */
  const handleRefreshBattery = async () => {
    if (!ringService.isConnected()) {
      reportError('Ring is not connected');
      return;
    }

    try {
      await ringService.requestBattery();
      console.log('Battery refresh requested manually');
    } catch (error) {
      reportError('Failed to refresh battery', error);
    }
  };

  /**
   * Refreshes steps information manually
   */
  const handleRefreshSteps = async () => {
    if (!ringService.isConnected()) {
      reportError('Ring is not connected');
      return;
    }

    try {
      await ringService.requestSteps();
      console.log('Steps refresh requested manually');
    } catch (error) {
      reportError('Failed to refresh steps', error);
    }
  };

  /**
   * Requests detailed step data with 15-minute intervals
   */
  const handleRequestDetailedSteps = async () => {
    if (!ringService.isConnected()) {
      reportError('Ring is not connected');
      return;
    }

    try {
      await ringService.requestDetailedSteps(0); // 0 = today
      console.log('Detailed steps data requested - watch for multiple packets');
    } catch (error) {
      reportError('Failed to request detailed steps', error);
    }
  };

  /**
   * Starts SpO2 monitoring manually
   */
  const handleStartSpO2 = async () => {
    if (!ringService.isConnected()) {
      reportError('Ring is not connected');
      return;
    }

    try {
      await ringService.startRealTimeSpO2();
      setIsSpO2Monitoring(true);
      console.log('SpO2 monitoring started manually');
    } catch (error) {
      reportError('Failed to start SpO2 monitoring', error);
    }
  };

  /**
   * Stops SpO2 monitoring manually
   */
  const handleStopSpO2 = async () => {
    if (!ringService.isConnected()) {
      reportError('Ring is not connected');
      return;
    }

    try {
      await ringService.stopRealTimeSpO2();
      setIsSpO2Monitoring(false);
      console.log('SpO2 monitoring stopped manually');
    } catch (error) {
      reportError('Failed to stop SpO2 monitoring', error);
    }
  };

  /**
   * Starts raw accelerometer data mode
   */
  const handleStartRawData = async () => {
    if (!(ringService.isRawDataSupported?.() ?? true)) {
      resumeRawData.current = false;
      reportError('Raw motion is unavailable: this ring\'s packet format and units have not been verified');
      return;
    }
    if (!ringService.isConnected()) {
      reportError('Ring is not connected');
      return;
    }

    resumeRawData.current = true;
    try {
      await ringService.startRawDataMode();
      if (!resumeRawData.current) {
        if (ringService.isConnected()) await ringService.stopRawDataMode();
        return;
      }
      setIsRawDataMode(true);
      console.log('Raw data mode started - accelerometer data incoming');
    } catch (error) {
      resumeRawData.current = false;
      reportError('Failed to start raw data mode', error);
    }
  };

  /**
   * Stops raw accelerometer data mode
   */
  const handleStopRawData = async () => {
    resumeRawData.current = false;
    if (!ringService.isConnected()) {
      reportError('Ring is not connected');
      return;
    }

    try {
      await ringService.stopRawDataMode();
      setIsRawDataMode(false);
      setAccelerometerData(null); // Clear accelerometer data
      console.log('Raw data mode stopped');
    } catch (error) {
      reportError('Failed to stop raw data mode', error);
    }
  };

  /**
   * Emergency stop all monitoring modes (stops ring flashing)
   */
  const handleStopAll = async () => {
    resumeRawData.current = false;
    if (!ringService.isConnected()) {
      reportError('Ring is not connected');
      return;
    }

    try {
      console.log('🛑 Emergency Stop All - Stopping all monitoring modes...');

      // Stop all monitoring modes simultaneously
      const stopPromises = [];

      if (isHeartRateMonitoring) {
        stopPromises.push(ringService.stopRealTimeHeartRate());
      }

      if (isSpO2Monitoring) {
        stopPromises.push(ringService.stopRealTimeSpO2());
      }

      if (isRawDataMode || ringService.getRawDataMode()) {
        stopPromises.push(ringService.stopRawDataMode());
      }
      const gestureState = ringService.getGestureStatus?.().state;
      if (gestureState && gestureState !== 'idle') {
        stopPromises.push(ringService.stopGameMode());
      }

      // Wait for all stop commands to complete
      await Promise.all(stopPromises);

      // Update states
      setIsHeartRateMonitoring(false);
      setIsSpO2Monitoring(false);
      setIsRawDataMode(false);
      setAccelerometerData(null);
      setIsGameModeActive(false);

      console.log('✅ All monitoring stopped - Ring should stop flashing');

    } catch (error) {
      reportError('Error stopping all monitoring', error);
      // Even if there's an error, update the states to reflect stopped status
      setIsHeartRateMonitoring(false);
      setIsSpO2Monitoring(false);
      setIsRawDataMode(false);
      setAccelerometerData(null);
    }
  };

  /**
   * Reboots the ring (restarts the device)
   */
  const handleRebootRing = async () => {
    if (!ringService.isConnected()) {
      reportError('Ring is not connected');
      return;
    }

    // Confirm reboot action
    const confirmed = window.confirm(
      '⚠️ Ring Reboot Confirmation\n\n' +
      'This will restart your ring device:\n' +
      '• Ring will disconnect and stop flashing\n' +
      '• Device will take 10-30 seconds to restart\n' +
      '• You will need to reconnect after reboot\n\n' +
      'Continue with reboot?'
    );

    if (!confirmed) {
      return;
    }

    cancelReconnection();
    try {
      console.log('🔄 Rebooting ring...');

      // Stop all monitoring first
      await handleStopAll();

      // Wait a moment for stop commands to process
      await new Promise(resolve => setTimeout(resolve, 1000));

      // Send reboot command
      await ringService.rebootRing();

      // Update connection state
      setIsConnected(false);
      setConnectionState('disconnected');

      console.log('✅ Ring reboot command sent - device is restarting');
      onDisconnect?.();

    } catch (error) {
      reportError('Error rebooting ring', error);
      // Update connection state even if reboot failed
      setIsConnected(false);
      setConnectionState('disconnected');
    }
  };

  /**
   * Handles manual disconnect
   */
  const handleDisconnect = async () => {
    cancelReconnection();
    try {
      // Stop all monitoring first
      await handleStopAll();
      // Then disconnect
      await ringService.disconnect();
      setIsConnected(false);
      setConnectionState('disconnected');
      onDisconnect?.();
    } catch (error) {
      reportError('Error disconnecting', error);
    }
  };

  /**
   * Handles calibration adjustments
   */
  const handleCalibration = useCallback((type: 'heartRate' | 'steps', offset: number) => {
    console.log(`Applying ${type} calibration: ${offset}`);
    // In a real implementation, you would store these calibration values
    // and apply them to incoming data
    localStorage.setItem(`colmi-calibration-${type}`, offset.toString());
  }, []);

  const rawDataUnavailable = (
    <div role="status" data-testid="raw-data-unavailable" className="rounded-xl border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-900/20 p-6">
      <h3 className="font-semibold text-amber-900 dark:text-amber-200">Raw motion unavailable</h3>
      <p className="mt-2 text-sm text-amber-800 dark:text-amber-300">
        {hopeImuSupported
          ? 'Use the HOPE six-axis IMU test in Sensors to record acceleration, angular velocity and device timestamps. The motion trainer, drawing and pointer tools need a separately validated orientation pipeline.'
          : hopeRawSupported
          ? 'Use the HOPE raw acceleration test in Sensors. The motion trainer, drawing, and pointer tools require verified scale, axis conventions, and sample timing. Gyroscope output has not been established.'
          : 'This ring’s continuous acceleration and gyroscope formats have not been verified. The motion trainer, drawing, and pointer tools need those samples. Health and battery requests remain available. AERO gesture events can be investigated separately with the event test and packet recorder.'}
      </p>
    </div>
  );

  const aeroMotionTools = deviceInfo?.model === 'aero'
    ? (typeof ringService.getPacketCaptureStatus === 'function' && typeof ringService.getGestureStatus === 'function'
      ? <AeroMotionDiagnostics ringService={ringService} isConnected={isConnected} />
      : <p role="status" data-testid="motion-tools-reconnect" className="rounded-lg bg-blue-50 p-4 text-sm text-blue-800 dark:bg-blue-900/20 dark:text-blue-200">Refresh the page and reconnect the ring to load the motion diagnostic tools.</p>)
    : null;
  const hopeRawTools = hopeRawSupported
    ? <HopeRawMotionPanel ringService={ringService} isConnected={isConnected} />
    : null;

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-gray-900 p-4 md:p-6">
      <div className="max-w-7xl mx-auto">
        <DashboardHeader
          isConnected={isConnected}
          lastUpdate={lastUpdate}
          isPolling={isPolling}
          onDisconnect={handleDisconnect}
          onStopAll={handleStopAll}
          onRebootRing={handleRebootRing}
          isAnyMonitoringActive={isHeartRateMonitoring || isSpO2Monitoring || isRawDataMode || isGameModeActive}
        />

        {deviceInfo && (
          <div className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-gray-600 dark:text-gray-300">
            <span className="font-medium text-gray-900 dark:text-white">{deviceInfo.name || modelLabel}</span>
            <span>{modelLabel} · Qring connection</span>
          </div>
        )}

        {deviceInfo?.model === 'aero' && (
          <p className="mb-4 text-sm text-gray-600 dark:text-gray-300">
            Request one health measurement at a time, and use Stop before starting another.
            An active indicator tracks the request; a value appears when the ring returns a valid reading.
          </p>
        )}

        <ConnectionAlert isConnected={isConnected} message={message} onDismiss={() => setMessage(null)} />

        {/* Connection Status - Only show when disconnected or issues */}
        {(!isConnected || connectionState !== 'connected') && (
          <div className="mb-6">
            <ConnectionStatusCard
              isConnected={isConnected}
              connectionState={connectionState}
              signalStrength={signalStrength}
              lastSeen={!isConnected ? lastSeen : undefined}
              onReconnect={handleManualReconnect}
              deviceName={deviceInfo?.name}
              modelLabel={modelLabel}
            />
          </div>
        )}

        {/* Tabbed Navigation */}
        <Tabs
          tabs={[
            { id: 'overview', label: 'Overview', icon: <Activity /> },
            { id: 'health', label: 'Health Metrics', icon: <Heart /> },
            { id: 'activity', label: 'Activity', icon: <TrendingUp /> },
            { id: 'sensors', label: 'Sensors', icon: <Zap /> },
            { id: 'gestures', label: 'Gestures', icon: <Target /> },
            { id: 'drawing', label: 'Drawing', icon: <Paintbrush /> },
            { id: 'pointer', label: '3D Pointer', icon: <MousePointer /> },
            { id: 'settings', label: 'Advanced', icon: <Settings /> },
          ]}
          activeTab={activeTab}
          onChange={(tab) => setActiveTab(tab as TabId)}
        />

        {/* Overview Tab */}
        {activeTab === 'overview' && (
          <div className="space-y-6 tab-content">
            {/* Quick Stats - Compact 4-column grid */}
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
              <HeartRateCard
                heartRate={ringData.heartRate}
                isConnected={isConnected}
                isHeartRateMonitoring={isHeartRateMonitoring}
                onStartHeartRate={handleStartHeartRate}
                onStopHeartRate={handleStopHeartRate}
              />
              <SpO2Card
                spO2={ringData.spO2}
                isConnected={isConnected}
                isSpO2Monitoring={isSpO2Monitoring}
                onStartSpO2={handleStartSpO2}
                onStopSpO2={handleStopSpO2}
              />
              <StepsCard
                steps={ringData.steps}
                isConnected={isConnected}
                onRefreshSteps={handleRefreshSteps}
              />
              <BatteryCard
                battery={ringData.battery}
                isConnected={isConnected}
                onRefreshBattery={handleRefreshBattery}
              />
            </div>

            {/* Today's Activity Summary */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <LiveStepsCard
                steps={ringData.steps}
                isConnected={isConnected}
                onRefreshSteps={handleRefreshSteps}
              />
              <ActivityCard
                steps={ringData.steps}
                isConnected={isConnected}
                onRefreshActivity={handleRefreshSteps}
                onRequestDetailedSteps={handleRequestDetailedSteps}
              />
            </div>
          </div>
        )}

        {/* Health Metrics Tab */}
        {activeTab === 'health' && (
          <div className="space-y-6 tab-content">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              <HeartRateCard
                heartRate={ringData.heartRate}
                isConnected={isConnected}
                isHeartRateMonitoring={isHeartRateMonitoring}
                onStartHeartRate={handleStartHeartRate}
                onStopHeartRate={handleStopHeartRate}
              />
              <SpO2Card
                spO2={ringData.spO2}
                isConnected={isConnected}
                isSpO2Monitoring={isSpO2Monitoring}
                onStartSpO2={handleStartSpO2}
                onStopSpO2={handleStopSpO2}
              />
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              <BatteryCard
                battery={ringData.battery}
                isConnected={isConnected}
                onRefreshBattery={handleRefreshBattery}
              />
              <DataQualityCard
                heartRate={ringData.heartRate}
                steps={ringData.steps}
                battery={ringData.battery}
                onCalibrate={handleCalibration}
                spO2={ringData.spO2}
              />
            </div>
          </div>
        )}

        {/* Activity Tab */}
        {activeTab === 'activity' && (
          <div className="space-y-6 tab-content">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              <StepsCard
                steps={ringData.steps}
                isConnected={isConnected}
                onRefreshSteps={handleRefreshSteps}
              />
              <LiveStepsCard
                steps={ringData.steps}
                isConnected={isConnected}
                onRefreshSteps={handleRefreshSteps}
              />
            </div>
            <ActivityCard
              steps={ringData.steps}
              isConnected={isConnected}
              onRefreshActivity={handleRefreshSteps}
              onRequestDetailedSteps={handleRequestDetailedSteps}
            />
            <DailyStepsCard
              isConnected={isConnected}
              currentSteps={ringData.steps}
              ringService={ringService}
              onRequestDailyData={handleRequestDetailedSteps}
            />
          </div>
        )}

        {/* Sensors Tab */}
        {activeTab === 'sensors' && (
          <div className="space-y-6 tab-content">
            {hopeRawTools ?? (rawDataSupported ? <AccelerometerCard
              isConnected={isConnected}
              isRawDataMode={isRawDataMode}
              accelerometerData={accelerometerData}
              onStartRawData={handleStartRawData}
              onStopRawData={handleStopRawData}
            /> : rawDataUnavailable)}
            {aeroMotionTools}
            <DataQualityCard
              heartRate={ringData.heartRate}
              steps={ringData.steps}
              battery={ringData.battery}
              onCalibrate={handleCalibration}
              spO2={ringData.spO2}
            />
          </div>
        )}

        {/* Gestures Tab */}
        {activeTab === 'gestures' && (
          <div className="space-y-6 tab-content">
            {rawDataSupported ? <GestureTrainer
              isConnected={isConnected}
              isRawDataMode={isRawDataMode}
              accelerometerData={accelerometerData}
              onStartRawData={handleStartRawData}
              onStopRawData={handleStopRawData}
            /> : rawDataUnavailable}
            {aeroMotionTools}
          </div>
        )}

        {/* Drawing Tab */}
        {activeTab === 'drawing' && (
          <div className="space-y-6 tab-content">
            {rawDataSupported ? <DrawingCanvas
              isConnected={isConnected}
              isRawDataMode={isRawDataMode}
              accelerometerData={accelerometerData}
              onStartRawData={handleStartRawData}
              onStopRawData={handleStopRawData}
            /> : rawDataUnavailable}
          </div>
        )}

        {/* 3D Pointer Tab */}
        {activeTab === 'pointer' && (
          <div className="space-y-6 tab-content">
            {rawDataSupported ? <PointerControl
              isConnected={isConnected}
              isRawDataMode={isRawDataMode}
              accelerometerData={accelerometerData}
              onStartRawData={handleStartRawData}
              onStopRawData={handleStopRawData}
            /> : rawDataUnavailable}
          </div>
        )}

        {/* Advanced/Settings Tab */}
        {activeTab === 'settings' && (
          <div className="space-y-6 tab-content">
            {hopeRawTools}
            <DataQualityCard
              heartRate={ringData.heartRate}
              steps={ringData.steps}
              battery={ringData.battery}
              onCalibrate={handleCalibration}
              spO2={ringData.spO2}
            />
            <DebugInfo
              isConnected={isConnected}
              isPolling={isPolling}
              deviceInfo={deviceInfo}
              rawDataSupported={rawDataSupported}
              hopeRawSupported={hopeRawSupported}
              diagnostics={ringService.getConnectionDiagnostics?.()}
              getDiagnostics={ringService.getConnectionDiagnostics ? () => ringService.getConnectionDiagnostics() : undefined}
            />
            {aeroMotionTools}
          </div>
        )}

        <StatusFooter lastUpdate={lastUpdate} />
      </div>
    </div>
  );
}
