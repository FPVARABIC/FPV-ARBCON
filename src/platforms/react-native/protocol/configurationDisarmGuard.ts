import {MSP_STATUS_EX} from '../../../core/protocol/msp/commands/mspCommands';
import {decodeStatusExDiagnostics, type MspStatusExDiagnostics} from '../../../core/protocol/msp/decoding/decodeStatusExDiagnostics';
import type {MspRequester} from '../../../core/protocol/msp/identification/MspIdentificationService';
import {deriveArmedState} from '../../../core/state/armingBlockers';

// The same 750 ms observation window used by the board safety monitor. Start
// at the request, so a delayed response cannot turn an old sample into proof.
export const CONFIGURATION_DISARM_MAX_AGE_MS = 750;
const EMPTY = new Uint8Array(0);

export async function readConfigurationDisarmGuard(
  requester: MspRequester,
  permanentIds: readonly number[],
  assertLive: () => void,
  reject: (reason: 'FC_ARMED' | 'ARMED_STATE_UNKNOWN') => Error,
  checkStatus?: (status: MspStatusExDiagnostics) => void,
): Promise<() => void> {
  assertLive();
  const startedAt = performance.now();
  let status: MspStatusExDiagnostics;
  try {
    const frame = await requester.request(MSP_STATUS_EX, EMPTY, {wireFormat: 'v1'});
    status = decodeStatusExDiagnostics(frame.payload);
  } catch {
    assertLive();
    throw reject('ARMED_STATE_UNKNOWN');
  }

  assertLive();
  const armed = deriveArmedState(
    status.flightModeFlagsLow32,
    status.readiness.extraFlightModeFlagBytes,
    permanentIds,
  );
  if (armed === 'ARMED') throw reject('FC_ARMED');
  if (armed !== 'DISARMED' || status.readiness.malformedTail) throw reject('ARMED_STATE_UNKNOWN');
  checkStatus?.(status);

  // The MSP client checks this again after any queue wait, immediately
  // before dispatch. MSP status is an observation, not a firmware-side lock.
  return () => {
    assertLive();
    const age = performance.now() - startedAt;
    if (!(age >= 0 && age <= CONFIGURATION_DISARM_MAX_AGE_MS)) {
      throw reject('ARMED_STATE_UNKNOWN');
    }
  };
}
