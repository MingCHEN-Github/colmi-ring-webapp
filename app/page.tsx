'use client';

import { useState } from 'react';
import { RingConnector, DataDashboard } from '../components';
import { ColmiRingService } from '../lib/colmi-ring-service';

/**
 * Main application page for the Colmi Ring Dashboard
 * 
 * Manages the application state and transitions between connection
 * and dashboard views based on ring connection status.
 */
export default function Home() {
  const [ringService, setRingService] = useState<ColmiRingService | null>(null);

  /**
   * Handles successful ring connection
   * @param service - The connected ColmiRingService instance
   */
  const handleConnect = (service: ColmiRingService) => {
    setRingService(service);
  };

  /**
   * Handles ring disconnection
   */
  const handleDisconnect = () => {
    setRingService(null);
  };

  return (
    <div className="min-h-screen">
      {ringService ? (
        <DataDashboard ringService={ringService} onDisconnect={handleDisconnect} />
      ) : (
        <RingConnector onConnect={handleConnect} />
      )}
    </div>
  );
}
