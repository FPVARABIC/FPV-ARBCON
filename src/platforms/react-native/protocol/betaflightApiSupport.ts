/** Read compatible replies from newer APIs. Mutations require a source-reviewed
 * field contract: Betaflight API 1.47 / 1.48, plus API 1.46 for Ports and GPS.
 * Individual editors retain their own stricter field and capability checks.
 */
import {
  isSupportedConfigurationIdentity,
  MINIMUM_CONFIGURATION_API_MINOR,
  SUPPORTED_FIRMWARE_IDENTIFIER,
  SUPPORTED_MSP_API_MAJOR,
} from '../../../core/protocol/msp/identification/betaflightApiFloor';
import type {MspIdentificationState} from './MspSessionCoordinator';

/**
 * The numbers live in core/protocol/msp/identification/betaflightApiFloor
 * because core's own setup diagnostics need the same verdict and must not
 * import from platform. Re-exported here so the eight controllers and the
 * matrix keep one import site.
 */
export {MINIMUM_CONFIGURATION_API_MINOR, SUPPORTED_FIRMWARE_IDENTIFIER, SUPPORTED_MSP_API_MAJOR};

export function isSupportedConfigurationApi(
  identification: MspIdentificationState,
  intent: 'READ' | 'WRITE' = 'READ',
  minimumMinor = MINIMUM_CONFIGURATION_API_MINOR,
): identification is Extract<MspIdentificationState, {status: 'SUCCEEDED'}> {
  if (identification.status !== 'SUCCEEDED') return false;
  return isSupportedConfigurationIdentity(identification.identity, minimumMinor) &&
    (intent === 'READ' || hasQualifiedConfigurationWriteApi(identification.identity.apiVersion.apiVersionMinor));
}

/** Source-reviewed field contracts. A future minor may change an existing field in place. */
export function hasQualifiedConfigurationWriteApi(minor: number): boolean {
  return minor === 46 || minor === 47 || minor === 48;
}

/**
 * Whether this board's MSP_PID_ADVANCED still carries a meaningful
 * absolute-control gain.
 *
 * At 1.48 the firmware turned that byte into a discarded reserved slot.
 * The value we decode from a 1.48 board is therefore not a setting, and
 * a screen must not present it as one. The byte is still WRITTEN at its
 * fixed offset on every version - the firmware ignores it at 1.48 - so
 * the payload length and every other field's offset are unchanged.
 */
export function supportsAbsoluteControlGain(
  identification: MspIdentificationState,
): boolean {
  if (identification.status !== 'SUCCEEDED') {
    return false;
  }
  const {apiVersion} = identification.identity;
  return apiVersion.apiVersionMajor === 1 && apiVersion.apiVersionMinor < 48;
}
