'use client';

import { isHopeImuFirmware } from '../lib/hope-imu-protocol';

interface DebugInfoProps {
  isConnected: boolean;
  isPolling: boolean;
  deviceInfo?: {
    name: string;
    model: string;
    hardwareRevision: string | null;
    firmwareRevision: string | null;
    softwareRevision: string | null;
  };
  rawDataSupported?: boolean;
  hopeRawSupported?: boolean;
  diagnostics?: unknown;
  getDiagnostics?: () => unknown;
}

export function DebugInfo({ isConnected, isPolling, deviceInfo, rawDataSupported = true, hopeRawSupported = false, diagnostics, getDiagnostics }: DebugInfoProps) {
  const downloadDiagnostics = () => {
    const snapshot = getDiagnostics ? getDiagnostics() : diagnostics;
    if (!snapshot) return;
    const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'colmi-bluetooth-diagnostics.json';
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="mt-4 bg-gray-100 dark:bg-gray-700 rounded-lg p-3">
      <h4 className="text-sm font-medium text-gray-800 dark:text-gray-200 mb-2">
        Protocol Information
      </h4>
      <div className="text-xs text-gray-600 dark:text-gray-300 space-y-1">
        <div>Device: {deviceInfo?.name || 'Not reported'}</div>
        <div>Profile: {deviceInfo?.model === 'aero' ? 'COLMI AERO' : deviceInfo?.model === 'r-series' ? 'COLMI R-series' : 'Unknown model'}</div>
        <div>Hardware revision: {deviceInfo?.hardwareRevision || 'Not reported'}</div>
        <div>Firmware revision: {deviceInfo?.firmwareRevision || 'Not reported'}</div>
        <div>Software revision: {deviceInfo?.softwareRevision || 'Not reported'}</div>
        <div>Service UUID: 6E40FFF0-B5A3-F393-E0A9-E50E24DCCA9E</div>
        <div>Protocol: Qring UART (16-byte commands with checksum validation)</div>
        <div>Automatic polling: {isPolling ? 'Active' : 'Inactive'}</div>
        <div>Connection status: {isConnected ? 'Connected' : 'Disconnected'}</div>
        <div>Raw motion: {deviceInfo && isHopeImuFirmware(deviceInfo) ? 'HOPE six-axis research format — see Sensors for received samples and configuration' : hopeRawSupported ? 'HOPE C9 native acceleration counts — scale and timing unverified' : rawDataSupported ? 'Legacy R-series format enabled' : 'Unavailable — packet format and units not verified'}</div>
        <div className="text-blue-600 dark:text-blue-400">
          📊 Commands: Battery(3), Heart Rate(105), Steps({deviceInfo?.model === 'aero' ? 72 : 67})
        </div>
        <div className="text-yellow-600 dark:text-yellow-400">
          💡 Open browser console (F12) for detailed protocol logs
        </div>
        <div className="text-green-600 dark:text-green-400">
          ✅ Packet validation: Checksum verification enabled
        </div>
        <button
          type="button"
          onClick={downloadDiagnostics}
          disabled={!diagnostics && !getDiagnostics}
          className="mt-3 rounded-lg bg-blue-600 px-3 py-2 text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
        >
          Download Bluetooth diagnostics
        </button>
        <p>Includes device revisions, connection details, and recent received packets for troubleshooting.</p>
      </div>
    </div>
  );
}
