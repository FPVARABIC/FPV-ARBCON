import type { FlightControllerIdentity } from './mspIdentificationTypes';

import { MSP_MIN_REQUIRED_API_VERSION_MINOR } from './mspCompatibility';

export type WorkspaceProfile = 'betaflight' | 'inav-2.5' | 'identity';

export function workspaceProfile(
  identity?: Pick<FlightControllerIdentity, 'apiVersion' | 'firmware'>,
): WorkspaceProfile {
  if (!identity) return 'identity';
  const { firmware, apiVersion } = identity;
  if (
    firmware.knownFamily === 'BETAFLIGHT' &&
    apiVersion.apiVersionMajor === 1 &&
    apiVersion.apiVersionMinor >= MSP_MIN_REQUIRED_API_VERSION_MINOR
  ) {
    return 'betaflight';
  }
  if (
    firmware.knownFamily === 'INAV' &&
    apiVersion.apiVersionMajor === 2 &&
    apiVersion.apiVersionMinor === 5
  ) {
    return 'inav-2.5';
  }
  return 'identity';
}
