import { withDeadline } from '../../../core/async/deadline';
import { WAIT_FOR_IDLE_TIMEOUT_MILLIS } from '../../../core/protocol/telemetry/MspOperationCoordinator';
import {
  isInavScreenRead,
  type InavRead,
} from '../../../core/firmware-adapters/inavScreenRead';
import { workspaceProfile } from '../../../core/protocol/msp/identification/workspaceProfile';
import {
  mspSessionCoordinator as session,
  type SetupUiSessionKey,
} from './MspSessionCoordinator';
import { acquireConfigurationReadInterlock } from './motorConfigurationInterlock';
import { isMotorTestSessionActive } from './motorTestCapability';
import { setupAppStateTelemetryOwner } from './setupAppStateTelemetryOwner';

export async function readInavScreen<T>(
  key: SetupUiSessionKey,
  visible: () => boolean,
  load: (read: InavRead) => Promise<T>,
): Promise<T> {
  const id = key.sessionId;
  const client = session.getActiveMspClient(id);
  const scheduler = session.getTelemetryScheduler(id);
  if (!client || !scheduler) throw new Error('No active MSP session');
  const epoch = client.getEpoch();
  function check() {
    const identity = session.getIdentificationState(id);
    if (
      !visible() ||
      setupAppStateTelemetryOwner.getPhase() !== 'ACTIVE' ||
      session.getOwnershipState(id) !== 'ACTIVE' ||
      session.getSessionKey(id)?.generation !== key.generation ||
      session.getActiveMspClient(id) !== client ||
      client?.getEpoch() !== epoch ||
      session.getMspRecoveryState(id) !== 'READY' ||
      isMotorTestSessionActive(id) ||
      identity.status !== 'SUCCEEDED' ||
      workspaceProfile(identity.identity) !== 'inav-2.5'
    ) {
      throw new Error('INAV screen read no longer owns the active session');
    }
  }
  check();
  const lease = await acquireConfigurationReadInterlock(client, check);
  try {
    check();
    // Keep configuration writes excluded for the whole snapshot. Periodic
    // reads share the canonical single-flight client: a poll queued while
    // a waypoint is on the wire gets its turn before the next waypoint.
    const result = await load(async (command, payload = new Uint8Array(0)) => {
      check();
      if (!isInavScreenRead(command, payload))
        throw new Error('Unsupported INAV inspection request');

      const idle = await withDeadline(
        scheduler.waitUntilIdle(),
        WAIT_FOR_IDLE_TIMEOUT_MILLIS,
      );
      if (idle.status !== 'SETTLED')
        throw new Error('Telemetry did not settle');
      check();
      const reply = await client.request(command, payload, {
        wireFormat: 'v2',
        beforeFirstDispatch: check,
      });
      check();
      return reply.payload;
    });
    check();
    return result;
  } finally {
    lease.release();
  }
}
