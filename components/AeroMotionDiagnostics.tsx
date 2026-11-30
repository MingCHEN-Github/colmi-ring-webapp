'use client';

import { useEffect, useRef, useState } from 'react';
import type { ColmiRingService } from '../lib/colmi-ring-service';

interface AeroMotionDiagnosticsProps {
  ringService: ColmiRingService;
  isConnected: boolean;
}

export function AeroMotionDiagnostics({ ringService, isConnected }: AeroMotionDiagnosticsProps) {
  const [capture, setCapture] = useState(() => ringService.getPacketCaptureStatus());
  const [gesture, setGesture] = useState(() => ringService.getGestureStatus());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);

  const refresh = () => {
    setCapture(ringService.getPacketCaptureStatus());
    setGesture(ringService.getGestureStatus());
  };

  useEffect(() => {
    mounted.current = true;
    const timer = setInterval(() => {
      setCapture(ringService.getPacketCaptureStatus());
      setGesture(ringService.getGestureStatus());
    }, 500);
    return () => {
      mounted.current = false;
      clearInterval(timer);
    };
  }, [ringService]);

  const run = async (operation: () => unknown | Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await operation();
    } catch (failure) {
      if (mounted.current) setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      if (mounted.current) {
        refresh();
        setBusy(false);
      }
    }
  };

  const download = () => {
    // Read the live service when clicked, rather than a render-time snapshot.
    const snapshot = ringService.exportPacketCapture();
    const url = URL.createObjectURL(new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `colmi-aero-packets-${Date.now()}.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  const button = 'rounded-lg border border-blue-300 px-3 py-2 text-sm text-blue-800 dark:text-blue-200 disabled:opacity-50';
  const gameRunning = gesture.state !== 'idle';
  const hopeSupported = ringService.supportsHopeRawMotion?.() ?? false;
  const hopeState = ringService.getHopeRawStatus?.().state;
  const hopeRunning = Boolean(hopeState && hopeState !== 'idle');

  return (
    <section data-testid="aero-motion-diagnostics" className="rounded-xl border border-blue-200 bg-white p-6 shadow-sm dark:border-blue-800 dark:bg-gray-800">
      <h3 className="text-lg font-semibold text-gray-900 dark:text-white">AERO gesture events and packet recording</h3>
      <p className="mt-2 text-sm text-gray-600 dark:text-gray-300">
        {hopeSupported
          ? 'This panel tests Qring gesture events. Use the separate HOPE raw acceleration test for native XYZ counts.'
          : 'The inspected Qring games use individual ring events. Continuous X/Y/Z acceleration and gyroscope samples have not been established for this firmware. This panel tests that event path and records the original Bluetooth packets.'}
      </p>

      <div className="mt-5 space-y-3">
        <h4 className="font-medium text-gray-900 dark:text-white">Packet recording</h4>
        <p className="text-sm text-gray-600 dark:text-gray-300">
          Recording observes the existing connection and sends no commands. Download before starting a new recording,
          which replaces the previous one. Times describe browser arrival, not sensor sampling time.
        </p>
        <p role="status" className="text-sm text-gray-700 dark:text-gray-200">
          {capture.active ? 'Recording' : 'Stopped'} · {capture.packetCount} packets · {capture.byteCount} bytes
          {capture.stopReason ? ` · ${capture.stopReason}` : ''}
        </p>
        {capture.truncated && <p className="text-sm text-amber-800 dark:text-amber-200">Recording reached its capacity and stopped. Download this session before recording another.</p>}
        <div className="flex flex-wrap gap-2">
          <button type="button" className={button} disabled={!isConnected || capture.active || busy} onClick={() => run(() => ringService.startPacketCapture())}>Start packet recording</button>
          <button type="button" className={button} disabled={!capture.active || busy} onClick={() => run(() => ringService.stopPacketCapture())}>Stop recording</button>
          <button type="button" className={button} disabled={capture.packetCount === 0} onClick={download}>Download packet recording</button>
        </div>
      </div>

      <div className="mt-6 space-y-3 border-t border-gray-200 pt-5 dark:border-gray-700">
        <h4 className="font-medium text-gray-900 dark:text-white">Qring game event test</h4>
        <p className="text-sm text-gray-600 dark:text-gray-300">
          Start recording first, then read capabilities. The test temporarily selects Qring game mode after reading
          the current setting. Stop restores that setting; the test also attempts to stop after 30 seconds.
          Keep this page open until restoration completes.
        </p>
        <p role="status" className="text-sm text-gray-700 dark:text-gray-200">
          Mode: {gesture.state} · Events received: {gesture.eventsReceived} · Last action: {gesture.lastAction ?? '—'} · Device counter: {gesture.lastCounter ?? '—'}
        </p>
        {gesture.capabilities && <p className="text-sm text-gray-600 dark:text-gray-300">
          Reported features — gestures: {gesture.capabilities.gesture ? 'yes' : 'no'}, game: {gesture.capabilities.game ? 'yes' : 'no'}, game touch: {gesture.capabilities.gameTouch ? 'yes' : 'no'}
        </p>}
        <div className="flex flex-wrap gap-2">
          <button type="button" className={button} disabled={!isConnected || busy || gameRunning || hopeRunning} onClick={() => run(() => ringService.readGestureCapabilities())}>Read gesture capabilities</button>
          <button type="button" className={button} disabled={!isConnected || busy || gameRunning || hopeRunning} onClick={() => run(() => ringService.startGameMode())}>Start game event test</button>
          <button type="button" className={button} disabled={!isConnected || busy || !gameRunning} onClick={() => run(() => ringService.stopGameMode())}>Stop and restore gesture mode</button>
        </div>
        <p className="text-xs text-gray-500 dark:text-gray-400">An active mode means the request was sent. Some game actions have no counter and show —. Events and device counters are not acceleration or rotation values.</p>
      </div>

      {(error || gesture.error) && <p role="alert" className="mt-4 text-sm text-red-700 dark:text-red-300">{error || gesture.error}</p>}
    </section>
  );
}

export default AeroMotionDiagnostics;
