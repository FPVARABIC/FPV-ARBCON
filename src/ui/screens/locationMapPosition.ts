import type { MspDetailedGps } from '../../core';
import type { WorkspaceProfile } from '../../core/protocol/msp/identification/workspaceProfile';

/** Freshness is checked by the caller. INAV reports 3D fix as 2. */
export function isUsableGpsPosition(
  raw: MspDetailedGps,
  profile: WorkspaceProfile,
): boolean {
  if (!raw.hasFix || raw.coordinatesIncomplete) return false;
  if (
    profile === 'identity' ||
    (profile === 'inav-2.5' && raw.fixFlagRaw !== 2)
  )
    return false;
  return (
    Math.abs(raw.latitudeDegrees) <= 90 && Math.abs(raw.longitudeDegrees) <= 180
  );
}
