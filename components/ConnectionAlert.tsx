'use client';

import { BluetoothOff } from 'lucide-react';

interface ConnectionAlertProps {
  isConnected: boolean;
  message?: string | null;
  onDismiss?: () => void;
}

export function ConnectionAlert({ isConnected, message, onDismiss }: ConnectionAlertProps) {
  if (isConnected && !message) return null;

  return (
    <div role="alert" className="bg-red-50 dark:bg-red-900/20 border border-red-300 dark:border-red-700 rounded-lg p-4 mb-6">
      <div className="flex items-center gap-2">
        <BluetoothOff className="h-5 w-5 text-red-600" />
        <p className="text-red-800 dark:text-red-200 font-medium">
          {isConnected ? 'Ring request failed' : 'Connection lost to your Colmi ring'}
        </p>
      </div>
      <p className="text-red-600 dark:text-red-300 text-sm mt-1">
        {message || 'Reconnecting to your paired ring. Keep it charged and nearby. If reconnecting stops, use Reconnect below.'}
      </p>
      {message && onDismiss && (
        <button type="button" onClick={onDismiss} className="text-sm underline mt-2 text-red-800 dark:text-red-200">
          Dismiss message
        </button>
      )}
    </div>
  );
}
