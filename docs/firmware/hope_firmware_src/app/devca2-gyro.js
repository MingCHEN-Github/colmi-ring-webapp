// Native gyroscope interface on HOPE_Vdev_CA___260825. Control responses
// and angular-rate samples share command 0xCA, with no subtype in the reply.
const gyroCommand = 0xca;
const controlTimeoutMs = 3000;
const pollTimeoutMs = 650;
const maxMisses = 3;
const settleMs = 250;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function isControlAck(payload, value) {
  return payload instanceof Uint8Array && payload.length === 14 && payload[0] === value
    && payload.subarray(1).every(byte => byte === 0);
}

export function isDevCa2GyroPayload(payload) {
  return payload instanceof Uint8Array && payload.length === 14 && payload.subarray(6).every(byte => byte === 0);
}

async function enableGyro(command, isActive) {
  const ack = await command(gyroCommand, Uint8Array.of(1), controlTimeoutMs);
  if (isActive() && !isControlAck(ack, 1)) throw new Error("Ring did not acknowledge enabling the DEVCA2 gyroscope.");
}

/** Call stopDevCa2Gyro on the same device after the loop settles (including
 * failures). The owner coordinates that stop with any accelerometer capture.
 */
export async function recordDevCa2Gyro({ command, isActive, onEnabled, onSample, onMiss, onRearm }) {
  if (!isActive()) return;
  await enableGyro(command, isActive);
  if (!isActive()) return;
  await onEnabled();

  let misses = 0;
  let receivedSample = false;
  let rearmed = false;
  let firstPollAfterRearm = false;
  let pauseMs = settleMs;
  while (isActive()) {
    await delay(pauseMs);
    if (!isActive()) return;
    pauseMs = 30;
    let payload;
    try {
      // EE followed by zeros is a valid gyro triple (238, 0, 0). The raw
      // reply is required here after the firmware acknowledged gyro mode.
      payload = await command(gyroCommand, Uint8Array.of(2), pollTimeoutMs, true);
    } catch (error) {
      if (!isActive()) return;
      if (error?.code !== "DEVCA2_POLL_NO_REPLY") throw error;
      misses++;
      onMiss?.(misses);
      if (misses < maxMisses || !isActive()) continue;
      if (receivedSample) throw new Error("Three consecutive gyro polls received no reply.");
      if (rearmed) {
        throw new Error("The ring acknowledged enabling the gyro twice. Zero gyro snapshots were confirmed. Save the diagnostic log for your firmware teammate.");
      }

      // Every poll write has completed. Leave a window with no CA waiter so
      // a delayed poll response can drain before switching to a control ACK.
      await delay(pollTimeoutMs);
      if (!isActive()) return;
      await enableGyro(command, isActive);
      if (!isActive()) return;
      rearmed = true;
      firstPollAfterRearm = true;
      misses = 0;
      pauseMs = settleMs;
      onRearm?.();
      continue;
    }
    if (!isActive()) return;
    if (!isDevCa2GyroPayload(payload)) throw new Error("Unexpected DEVCA2 gyro response format.");
    misses = 0;
    if (firstPollAfterRearm) {
      firstPollAfterRearm = false;
      // A late enable ACK is byte-identical to gyro (1, 0, 0). Discard the
      // first ambiguous reply and request a fresh snapshot before exporting.
      if (isControlAck(payload, 1)) continue;
    }
    receivedSample = true;
    onSample(payload);
  }
}

export async function stopDevCa2Gyro(command) {
  const ack = await command(gyroCommand, Uint8Array.of(0), controlTimeoutMs);
  if (!isControlAck(ack, 0)) throw new Error("Ring did not acknowledge stopping the gyroscope.");
}
