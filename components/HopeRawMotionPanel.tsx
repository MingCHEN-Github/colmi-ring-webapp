'use client';

import { useEffect, useRef, useState } from 'react';
import type { ColmiRingService } from '../lib/colmi-ring-service';
import { getHopeRawFirmwareProfile, hopeRawCaptureToCsv } from '../lib/hope-raw-protocol';

export function HopeRawMotionPanel({ ringService, isConnected }: { ringService: ColmiRingService; isConnected: boolean }) {
  const [raw, setRaw] = useState(() => ringService.getHopeRawStatus());
  const [capture, setCapture] = useState(() => ringService.getPacketCaptureStatus());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const deviceInfo = ringService.getDeviceInfo();
  const firmwareFile = getHopeRawFirmwareProfile(deviceInfo) === 'inspected-dev'
    ? 'HOPE_DEV1_oursigned.bin' : 'HOPE_V1.1_oursigned.bin';
  const mounted = useRef(true);
  const operation = useRef(0);

  const refresh = () => {
    setRaw(ringService.getHopeRawStatus());
    setCapture(ringService.getPacketCaptureStatus());
  };

  useEffect(() => {
    mounted.current = true;
    const timer = setInterval(() => {
      setRaw(ringService.getHopeRawStatus());
      setCapture(ringService.getPacketCaptureStatus());
    }, 500);
    return () => { mounted.current = false; clearInterval(timer); };
  }, [ringService]);

  const run = async (callback: () => unknown | Promise<unknown>, cancelPending = false) => {
    if (busy && !cancelPending) return;
    const token = ++operation.current;
    setBusy(true);
    setError(null);
    try {
      await callback();
    } catch (failure) {
      if (mounted.current && token === operation.current) setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      if (mounted.current && token === operation.current) { refresh(); setBusy(false); }
    }
  };

  const download = (format: 'json' | 'csv') => {
    try {
      const snapshot = ringService.exportPacketCapture();
      const content = format === 'csv' ? hopeRawCaptureToCsv(snapshot) : JSON.stringify(snapshot, null, 2);
      const url = URL.createObjectURL(new Blob([content], { type: format === 'csv' ? 'text/csv' : 'application/json' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = `hope-raw-${Date.now()}.${format}`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      setError(null);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  };

  const running = raw.state !== 'idle';
  const button = 'rounded-lg border border-blue-300 px-3 py-2 text-sm text-blue-800 dark:text-blue-200 disabled:opacity-50';

  return (
    <section data-testid="hope-raw-motion" className="rounded-xl border border-blue-300 bg-white p-6 shadow-sm dark:border-blue-700 dark:bg-gray-800">
      <h3 className="text-lg font-semibold text-gray-900 dark:text-white">HOPE custom firmware: raw acceleration test</h3>
      <p className="mt-2 text-sm text-gray-600 dark:text-gray-300">
        Connected firmware: {deviceInfo.hardwareRevision} / {deviceInfo.firmwareRevision}.
      </p>
      <p role="status" className="mt-2 text-sm text-blue-800 dark:text-blue-200">
        C9 protocol confirmed by static analysis of {firmwareFile}.
        Physical reception still needs verification on your ring. Record the original packets and compare
        values during stillness and controlled movement.
      </p>
      <p className="mt-2 text-sm text-gray-600 dark:text-gray-300">
        Both inspected builds contain a C9 stream with two signed XYZ acceleration samples per packet.
        This test decodes that format as native sensor counts. Scale, axis orientation, sensor sampling time,
        and gyroscope output have not been verified.
      </p>
      <ol className="mt-4 list-decimal space-y-1 pl-5 text-sm text-gray-700 dark:text-gray-200">
        <li>Download any previous recording, then start packet recording.</li>
        <li>Start the HOPE raw test. Hold the ring still briefly, then gently rotate and move it.</li>
        <li>Stop the raw test and recording. Download both packet JSON and XYZ CSV.</li>
      </ol>
      <p className="mt-3 text-sm text-gray-600 dark:text-gray-300">
        Start sends C9 00 followed by C9 63 because repeating C9 63 can toggle the stream off in the inspected firmware.
        The test attempts to stop after 30 seconds. Keep this page open until stopping completes.
        Received packets matching the C9 format establish reception; a completed start request alone does not.
      </p>

      <p role="status" className="mt-4 text-sm text-gray-800 dark:text-gray-100">
        Raw state: {raw.state} · C9 packets: {raw.packetCount} · Acceleration samples: {raw.sampleCount}
      </p>
      {raw.state === 'waiting' && <p className="mt-1 text-sm text-blue-800 dark:text-blue-200">Waiting for motion packets. Gently move the ring while the test is active.</p>}
      <div className="mt-3 flex flex-wrap gap-2">
        <button type="button" className={button} disabled={!isConnected || busy || running} onClick={() => run(() => ringService.startHopeRawMotion())}>Start HOPE raw test</button>
        <button type="button" className={button} disabled={!isConnected || (!running && !busy) || raw.state === 'stopping'} onClick={() => run(() => ringService.stopHopeRawMotion(), true)}>Stop HOPE raw test</button>
      </div>

      <table className="mt-5 w-full text-left text-sm text-gray-800 dark:text-gray-100">
        <caption className="mb-2 text-left text-gray-600 dark:text-gray-300">Latest packet — native counts, no g or angular-rate conversion</caption>
        <thead><tr><th>Sample in packet</th><th>X counts</th><th>Y counts</th><th>Z counts</th></tr></thead>
        <tbody>
          {raw.lastSamples.map((sample, index) => <tr key={index}><td>{index}</td><td>{sample.x}</td><td>{sample.y}</td><td>{sample.z}</td></tr>)}
          {raw.lastSamples.length === 0 && <tr><td colSpan={4} className="py-2">No decoded C9 samples received yet.</td></tr>}
        </tbody>
      </table>

      <div className="mt-5 border-t border-gray-200 pt-4 dark:border-gray-700">
        <p role="status" className="text-sm text-gray-700 dark:text-gray-200">{capture.active ? 'Recording' : 'Recording stopped'} · {capture.packetCount} packets · {capture.byteCount} bytes</p>
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">Recording is passive. CSV uses recorded RX frames and repeats the packet arrival time for its two samples; it does not invent individual sensor timestamps. JSON retains firmware identity and original bytes.</p>
        {capture.truncated && <p className="mt-2 text-sm text-amber-800 dark:text-amber-200">Recording reached capacity and stopped. Download before starting another recording.</p>}
        <div className="mt-3 flex flex-wrap gap-2">
          <button type="button" className={button} disabled={!isConnected || busy || capture.active} onClick={() => run(() => ringService.startPacketCapture())}>Start packet recording</button>
          <button type="button" className={button} disabled={busy || !capture.active} onClick={() => run(() => ringService.stopPacketCapture())}>Stop recording</button>
          <button type="button" className={button} disabled={capture.packetCount === 0} onClick={() => download('json')}>Download packet JSON</button>
          <button type="button" className={button} disabled={capture.packetCount === 0} onClick={() => download('csv')}>Download XYZ CSV</button>
        </div>
      </div>
      {(error || raw.error) && <p role="alert" className="mt-4 text-sm text-red-700 dark:text-red-300">{error || raw.error}</p>}
    </section>
  );
}

export default HopeRawMotionPanel;
