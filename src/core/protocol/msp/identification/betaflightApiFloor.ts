/** Minimum API used to read general Betaflight configuration and diagnostics.
 * Mutating editors additionally qualify the exact version and field contract.
 */
/** Betaflight's MSP major version. Anything else is a different protocol. */
export const SUPPORTED_MSP_API_MAJOR = 1;

/**
 * The lowest minor the configuration screens accept.
 *
 * Raising this is a product decision. LOWERING it requires re-verifying
 * every payload against that older contract.
 */
export const MINIMUM_CONFIGURATION_API_MINOR = 47;

/** Firmware identifier this app configures. */
export const SUPPORTED_FIRMWARE_IDENTIFIER = 'BTFL';

/** The shape both callers already have: a settled firmware identity. */
export interface BetaflightApiIdentity {
  readonly firmware: {readonly identifier: string};
  readonly apiVersion: {readonly apiVersionMajor: number; readonly apiVersionMinor: number};
}

export function isSupportedConfigurationIdentity(identity: BetaflightApiIdentity, minimumMinor = MINIMUM_CONFIGURATION_API_MINOR): boolean {
  return (
    identity.firmware.identifier === SUPPORTED_FIRMWARE_IDENTIFIER &&
    identity.apiVersion.apiVersionMajor === SUPPORTED_MSP_API_MAJOR &&
    Number.isInteger(identity.apiVersion.apiVersionMinor) && identity.apiVersion.apiVersionMinor >= minimumMinor
  );
}
