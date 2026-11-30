'use client';

import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Bluetooth, Loader2, AlertCircle, CheckCircle } from 'lucide-react';
import { ColmiRingService } from '../lib/colmi-ring-service';
import { RingConnectorProps, ConnectionStatus, ConnectionError, RingConnectionDiagnostics } from '../lib/types';

const subscribeToBrowserSupport = () => () => {};
const getBrowserSupport = () => typeof navigator !== 'undefined' && Boolean(navigator.bluetooth);
const getServerSupport = () => true;
const getBrowserUserAgent = () => typeof navigator !== 'undefined' ? navigator.userAgent || '' : '';
const getServerUserAgent = () => '';

function releaseConnection(service: ColmiRingService | null) {
  if (service?.disconnect) {
    void service.disconnect().catch(error => console.warn('Failed to release pending ring connection:', error));
  }
}

/**
 * RingConnector Component
 * 
 * Handles Colmi ring device pairing and connection establishment.
 * Provides user interface for initiating connections and displays
 * connection status with appropriate feedback.
 */
export function RingConnector({ onConnect }: RingConnectorProps) {
  const [status, setStatus] = useState<ConnectionStatus>('idle');
  const [error, setError] = useState<ConnectionError | null>(null);
  const isSupported = useSyncExternalStore(subscribeToBrowserSupport, getBrowserSupport, getServerSupport);
  const userAgent = useSyncExternalStore(subscribeToBrowserSupport, getBrowserUserAgent, getServerUserAgent);
  const isVsCodeEmbeddedBrowser = /\bCode\//.test(userAgent) && /\bElectron\//.test(userAgent);
  const [model, setModel] = useState<'auto' | 'aero'>('auto');
  const [showAllDevices, setShowAllDevices] = useState(false);
  const [diagnostics, setDiagnostics] = useState<RingConnectionDiagnostics | null>(null);
  const [recoveryNotice, setRecoveryNotice] = useState<string | null>(null);
  const [isRecovering, setIsRecovering] = useState(false);
  const mounted = useRef(true);
  const ownedService = useRef<ColmiRingService | null>(null);
  const busy = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      const pending = ownedService.current;
      ownedService.current = null;
      releaseConnection(pending);
    };
  }, []);

  const displayedError: ConnectionError | null = isSupported ? error : {
    message: 'Web Bluetooth is not supported in this browser',
    troubleshooting: 'Please use Chrome, Edge, or another Chromium-based browser with Web Bluetooth support.'
  };

  /**
   * Initiates connection to Colmi ring device
   */
  const handleConnect = async (discovery?: 'services' | 'all') => {
    if (!isSupported || busy.current) return;
    busy.current = true;
    const requestedDiscovery = discovery ?? (showAllDevices ? 'all' : 'filtered');

    setStatus('connecting');
    setError(null);
    setRecoveryNotice(null);
    setDiagnostics(null);
    if (discovery === 'all') setShowAllDevices(true);
    const previous = ownedService.current;
    const ringService = new ColmiRingService();
    ownedService.current = ringService;
    releaseConnection(previous);

    try {
      // Invoke connect immediately in this click handler; no awaited recovery
      // operation may consume user activation before its permission chooser.
      const connected = await ringService.connect({
        model,
        discovery: requestedDiscovery
      });
      if (!mounted.current || ownedService.current !== ringService) {
        releaseConnection(ringService);
        return;
      }

      if (connected) {
        setStatus('connected');
        // The page/dashboard now owns this service. Connector unmount must not
        // close a successfully handed-over Bluetooth connection.
        ownedService.current = null;
        onConnect(ringService);
      } else {
        throw new Error(ringService.getLastConnectionError() || 'Failed to establish connection');
      }
    } catch (err) {
      if (!mounted.current || ownedService.current !== ringService) return;
      setDiagnostics(ringService.getConnectionDiagnostics?.() ?? null);
      setStatus('error');
      
      // Provide user-friendly error messages based on error type
      if (err instanceof Error) {
        if (err.message.includes('User cancelled') || err.message.includes('No device selected')) {
          setError({
            message: err.message.includes('User cancelled') ? 'Connection cancelled' : err.message,
            troubleshooting: requestedDiscovery === 'all'
              ? 'No device was selected. This scan already used Show all nearby devices. If your ring was missing, keep it charged and nearby, and disconnect Qring or other apps before retrying.'
              : 'No device was selected. If your ring was missing from the chooser, use Show all nearby devices to scan without name filters. Select only your ring.'
          });
        } else if (err.message.includes('Web Bluetooth API is not supported')) {
          setError({
            message: 'Web Bluetooth not supported',
            troubleshooting: 'Please use Chrome, Edge, or another Chromium-based browser.'
          });
        } else if (err.message.includes('not found')) {
          setError({
            message: err.message,
            troubleshooting: 'Make sure your ring is charged, nearby, and not connected to another device.'
          });
        } else {
          setError({
            message: err.message,
            troubleshooting: isVsCodeEmbeddedBrowser
              ? 'Try this dashboard in standalone Chrome or Edge on this computer to compare. For remote servers, use the local forwarded address from VS Code’s Ports panel. Keep the ring nearby and disconnect Qring or other apps before retrying.'
              : 'Keep the ring charged and nearby, and disconnect Qring or other apps before trying again. If it is missing from the chooser, enable Show all nearby devices.'
          });
        }
      } else {
        setError({
          message: 'Unknown connection error',
          troubleshooting: 'Please try again or restart your browser.'
        });
      }
    } finally {
      busy.current = false;
    }
  };

  const handleForget = async () => {
    const service = ownedService.current;
    if (!service?.forgetSelectedDevice || busy.current) return;
    busy.current = true;
    setIsRecovering(true);
    setRecoveryNotice(null);
    try {
      const forgotten = await service.forgetSelectedDevice();
      if (!mounted.current || ownedService.current !== service) return;
      setDiagnostics(service.getConnectionDiagnostics());
      setStatus('idle');
      setError(null);
      setRecoveryNotice(forgotten
        ? 'Selected ring forgotten. Click Connect Ring to choose it again, or enable Show all nearby devices.'
        : 'This browser could not forget the selected ring. Remove its permission in the site settings, then click Connect Ring.');
    } catch (err) {
      if (!mounted.current || ownedService.current !== service) return;
      setDiagnostics(service.getConnectionDiagnostics());
      setError({ message: err instanceof Error ? err.message : String(err) });
      setStatus('error');
    } finally {
      busy.current = false;
      if (mounted.current) setIsRecovering(false);
    }
  };

  const downloadDiagnostics = () => {
    if (!diagnostics) return;
    const blob = new Blob([JSON.stringify(diagnostics, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'colmi-connection-diagnostics.json';
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  /**
   * Renders the appropriate icon based on connection status
   */
  const renderStatusIcon = () => {
    switch (status) {
      case 'connecting':
        return <Loader2 className="h-6 w-6 animate-spin" />;
      case 'connected':
        return <CheckCircle className="h-6 w-6 text-green-600" />;
      case 'error':
        return <AlertCircle className="h-6 w-6 text-red-600" />;
      default:
        return <Bluetooth className="h-6 w-6" />;
    }
  };

  /**
   * Gets the button text based on current status
   */
  const getButtonText = () => {
    switch (status) {
      case 'connecting':
        return 'Connecting...';
      case 'connected':
        return 'Connected';
      case 'error':
        return 'Retry Connection';
      default:
        return 'Connect Ring';
    }
  };

  /**
   * Determines if the connect button should be disabled
   */
  const isButtonDisabled = () => {
    return !isSupported || isRecovering || status === 'connecting' || status === 'connected';
  };

  return (
    <div className="flex flex-col items-center justify-center min-h-screen bg-gradient-to-br from-blue-50 to-indigo-100 dark:from-gray-900 dark:to-gray-800 p-6">
      <div className="bg-white dark:bg-gray-800 rounded-2xl shadow-xl p-8 w-full max-w-md">
        {/* Header */}
        <div className="text-center mb-8">
          <div className="mx-auto w-16 h-16 bg-blue-100 dark:bg-blue-900 rounded-full flex items-center justify-center mb-4">
            {renderStatusIcon()}
          </div>
          <h1 className="text-2xl font-bold text-gray-900 dark:text-white mb-2">
            Colmi Ring Dashboard
          </h1>
          <p className="text-gray-600 dark:text-gray-300">
            Connect your Colmi smart ring to view health data
          </p>
        </div>

        {isVsCodeEmbeddedBrowser && (
          <div data-testid="embedded-browser-guidance" className="mb-6 rounded-lg border border-blue-200 bg-blue-50 p-3 text-sm text-blue-900 dark:border-blue-800 dark:bg-blue-900/20 dark:text-blue-200">
            This is VS Code’s embedded browser. If Bluetooth connection fails, open this dashboard in standalone Chrome or Edge on this computer to compare. For remote servers, use the local forwarded address from VS Code’s Ports panel.
          </div>
        )}

        <div className="space-y-3 mb-6">
          <label htmlFor="ring-model" className="block text-sm font-medium text-gray-800 dark:text-gray-200">
            Ring model
          </label>
          <select
            id="ring-model"
            value={model}
            onChange={event => setModel(event.target.value as 'auto' | 'aero')}
            disabled={isRecovering || status === 'connecting' || status === 'connected'}
            className="w-full rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 p-2 text-gray-900 dark:text-white"
          >
            <option value="auto">Auto — R-series and AERO</option>
            <option value="aero">COLMI AERO</option>
          </select>
          <p className="text-xs text-gray-600 dark:text-gray-300">
            Select COLMI AERO if your AERO ring has been renamed.
          </p>
          <label className="flex items-start gap-2 text-sm text-gray-700 dark:text-gray-300">
            <input
              type="checkbox"
              checked={showAllDevices}
              onChange={event => setShowAllDevices(event.target.checked)}
              disabled={isRecovering || status === 'connecting' || status === 'connected'}
              className="mt-1"
            />
            <span>Show all nearby devices if my ring is not listed</span>
          </label>
        </div>

        {/* Connection Button */}
        <button
          onClick={() => handleConnect()}
          disabled={isButtonDisabled()}
          className={`
            w-full py-3 px-6 rounded-lg font-medium transition-all duration-200
            ${isButtonDisabled()
              ? 'bg-gray-300 dark:bg-gray-600 text-gray-500 dark:text-gray-400 cursor-not-allowed'
              : status === 'error'
              ? 'bg-red-600 hover:bg-red-700 text-white shadow-lg hover:shadow-xl'
              : 'bg-blue-600 hover:bg-blue-700 text-white shadow-lg hover:shadow-xl'
            }
          `}
        >
          <div className="flex items-center justify-center gap-2">
            {renderStatusIcon()}
            {getButtonText()}
          </div>
        </button>

        {recoveryNotice && (
          <p role="status" className="mt-4 text-sm text-blue-700 dark:text-blue-300">{recoveryNotice}</p>
        )}

        {/* Status Messages */}
        {status === 'connecting' && (
          <div className="mt-4 p-3 bg-blue-50 dark:bg-blue-900/20 rounded-lg">
            <p className="text-sm text-blue-700 dark:text-blue-300 text-center">
              Looking for your Colmi ring...
            </p>
            <p className="mt-2 text-xs text-blue-700 dark:text-blue-300 text-center">
              Select your ring in the browser dialog and click Pair or Connect, even if its entry says Paired.
            </p>
          </div>
        )}

        {status === 'connected' && (
          <div className="mt-4 p-3 bg-green-50 dark:bg-green-900/20 rounded-lg">
            <p className="text-sm text-green-700 dark:text-green-300 text-center">
              Successfully connected to your ring!
            </p>
          </div>
        )}

        {/* Error Display */}
        {displayedError && (
          <div className="mt-4 p-4 bg-red-50 dark:bg-red-900/20 rounded-lg border border-red-200 dark:border-red-800">
            <div className="flex items-start gap-3">
              <AlertCircle className="h-5 w-5 text-red-600 dark:text-red-400 flex-shrink-0 mt-0.5" />
              <div>
                <p className="text-sm font-medium text-red-800 dark:text-red-200">
                  {displayedError.message}
                </p>
                {displayedError.troubleshooting && (
                  <p className="text-sm text-red-600 dark:text-red-300 mt-1">
                    {displayedError.troubleshooting}
                  </p>
                )}
              </div>
            </div>
            {status === 'error' && (
              <div className="mt-4 space-y-2">
                {!showAllDevices && (
                  <button
                    type="button"
                    data-testid="show-all-nearby-devices"
                    onClick={() => handleConnect('all')}
                    disabled={isButtonDisabled()}
                    className="w-full rounded-lg border border-red-300 px-3 py-2 text-sm text-red-800 dark:text-red-200 disabled:opacity-50"
                  >
                    Show all nearby devices
                  </button>
                )}
                <button
                  type="button"
                  data-testid="download-connection-diagnostics"
                  onClick={downloadDiagnostics}
                  disabled={!diagnostics || isRecovering}
                  className="w-full rounded-lg border border-red-300 px-3 py-2 text-sm text-red-800 dark:text-red-200 disabled:opacity-50"
                >
                  Download connection diagnostics
                </button>
                <button
                  type="button"
                  data-testid="scan-qring-services"
                  onClick={() => handleConnect('services')}
                  disabled={isButtonDisabled()}
                  className="w-full rounded-lg border border-red-300 px-3 py-2 text-sm text-red-800 dark:text-red-200 disabled:opacity-50"
                >
                  Scan Qring BLE services
                </button>
                <p className="text-xs text-red-700 dark:text-red-300">
                  This scan uses advertised Qring services. Rings that do not advertise those services may be omitted; use the normal chooser if yours is missing.
                </p>
                <a
                  href="/bluetooth-probe.html"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="block text-sm text-red-800 underline dark:text-red-200"
                >
                  Open isolated Bluetooth test and download its log
                </a>
                {diagnostics?.forgetSupported && (
                  <button
                    type="button"
                    data-testid="forget-selected-ring"
                    onClick={handleForget}
                    disabled={isRecovering}
                    className="w-full rounded-lg border border-red-300 px-3 py-2 text-sm text-red-800 dark:text-red-200 disabled:opacity-50"
                  >
                    {isRecovering ? 'Forgetting selected ring...' : 'Forget selected ring'}
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {/* Browser Compatibility Info */}
        {!isSupported && (
          <div className="mt-6 p-4 bg-yellow-50 dark:bg-yellow-900/20 rounded-lg border border-yellow-200 dark:border-yellow-800">
            <h3 className="text-sm font-medium text-yellow-800 dark:text-yellow-200 mb-2">
              Browser Requirements
            </h3>
            <ul className="text-sm text-yellow-700 dark:text-yellow-300 space-y-1">
              <li>• Chrome 56+ or Edge 79+</li>
              <li>• Web Bluetooth must be enabled</li>
              <li>• HTTPS connection required</li>
            </ul>
          </div>
        )}

        {/* Connection Tips */}
        {status === 'idle' && isSupported && (
          <div className="mt-6 p-4 bg-gray-50 dark:bg-gray-700 rounded-lg">
            <h3 className="text-sm font-medium text-gray-800 dark:text-gray-200 mb-2">
              Connection Tips
            </h3>
            <ul className="text-sm text-gray-600 dark:text-gray-300 space-y-1">
              <li>• Ensure your ring is charged</li>
              <li>• Keep the ring near the computer running this browser</li>
              <li>• Disconnect from other devices first</li>
              <li>• Discovery includes R02–R09 and AERO names</li>
              <li>• AERO raw motion and gyroscope data are not yet verified</li>
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}
