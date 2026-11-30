import {unknownSerialFunctionMask} from '../../../core/state/serialPortsModel';
import {hasQualifiedConfigurationWriteApi, isSupportedConfigurationApi} from './betaflightApiSupport';
import {
  MSP2_COMMON_SERIAL_CONFIG,
  MSP2_COMMON_SET_SERIAL_CONFIG,
  MSP_BUILD_INFO,
  MSP_EEPROM_WRITE,
  MSP_FEATURE_CONFIG,
  MSP_REBOOT,
  MSP_RX_CONFIG,
  MSP_SET_FEATURE_CONFIG,
  MSP_VTX_CONFIG,
  BoxIdsAcquisition,
  createMspOperationCoordinator,
  decodeBuildOptions,
  decodeFeatureConfig,
  decodeSerialPorts,
  decodeSerialRxProvider,
  decodeVtxTableStatus,
  encodeSerialPorts,
  MspOperationOutcomeUnknownError,
  type BoxIdsOwnerIdentity,
  type MspRequester,
  type MspSerialPortRecord,
  type MspTelemetryScheduler,
} from '../../../core';
import {readConfigurationDisarmGuard} from './configurationDisarmGuard';
import {
  isOwnedByConfigurationSession,
  rememberConfigurationSession,
} from '../../../core/state/configurationSessionOwnership';
import {
  MutationLedger,
  MutationStoppedError,
  type PartialApplyEvidence,
} from './configurationSaveLedger';
import {
  normalizeSerialPortsForSave,
  deriveSerialPortsFeatureMask,
  refusalsForUnverifiedEvidence,
  serialPortsEqual,
  validateSerialPorts,
  observedEvidence,
  EVIDENCE_READ_FAILED,
  type SerialEvidence,
  type SerialPortsEvidenceRefusal,
  type SerialPortsSnapshot,
  type SerialPortsValidationIssue,
  type VtxTableEvidence,
} from '../../../core/state/serialPortsModel';
import type { MspClientState } from '../../../core/protocol/mspClient';
import {
  isMotorTestSessionActive,
} from './motorTestCapability';
import {
  mspSessionCoordinator,
  type MspIdentificationState,
  type MspSessionOwnershipState,
  type SetupUiSessionKey,
} from './MspSessionCoordinator';
import {
  setupAppStateTelemetryOwner,
  type SetupAppStatePhase,
} from './setupAppStateTelemetryOwner';
import {
  acquireMotorConfigurationInterlock,
  acquireConfigurationReadInterlock,
  MotorConfigurationTransactionInProgressError,
} from './motorConfigurationInterlock';

const EMPTY = new Uint8Array(0);
const DEFINITELY_NOT_SENT = new Set([
  'MSP_ENCODE_FAILED',
  'MSP_QUEUE_FULL',
  'MSP_TRANSPORT_QUEUE_FULL',
  'MSP_RECOVERY_REQUIRED',
  'MSP_RECOVERING',
  'MSP_REMOTE_ERROR',
]);

interface PortsClient extends MspRequester {
  getEpoch(): number;
}

export interface PortsSessionCoordinator {
  getOwnershipState(sessionId: string): MspSessionOwnershipState;
  getIdentificationState(sessionId: string): MspIdentificationState;
  getSessionKey(sessionId: string): SetupUiSessionKey | undefined;
  getActiveMspClient(sessionId: string): PortsClient | undefined;
  getTelemetryScheduler(sessionId: string): MspTelemetryScheduler | undefined;
  getMspRecoveryState(sessionId: string): MspClientState | undefined;
}

export interface PortsAppStateOwner {
  getPhase(): SetupAppStatePhase;
}

export type PortsBlockReason =
  | 'SESSION_CHANGED'
  | 'DISCONNECTED'
  | 'IDENTIFYING'
  | 'UNSUPPORTED_FIRMWARE'
  | 'APP_BACKGROUNDED'
  | 'LINK_RECOVERING'
  | 'FC_ARMED'
  | 'ARMED_STATE_UNKNOWN'
  | 'MOTOR_TEST_ACTIVE'
  | 'CONFIGURATION_BUSY'
  | 'STALE_BASE'
  | 'INVALID_CONFIGURATION'
  /** The write depends on optional evidence that could not be obtained. */
  | 'EVIDENCE_NOT_VERIFIED'
  | 'WRITE_CONTRACT_UNVERIFIED';

export type PortsLoadOutcome =
  | { readonly kind: 'LOADED'; readonly snapshot: SerialPortsSnapshot }
  | { readonly kind: 'REJECTED'; readonly reason: PortsBlockReason }
  | { readonly kind: 'SESSION_ENDED' }
  | { readonly kind: 'FAILED'; readonly error: unknown };

export type PortsSaveOutcome =
  | { readonly kind: 'NO_CHANGES'; readonly snapshot: SerialPortsSnapshot }
  | {
      readonly kind: 'SAVED_VERIFIED';
      readonly snapshot: SerialPortsSnapshot;
      readonly rebootAcknowledged: boolean;
      readonly rebootWithheld?: boolean;
    }
  | {
      readonly kind: 'SAVED_UNVERIFIED';
      readonly rebootAcknowledged: boolean;
      readonly rebootWithheld?: boolean;
      readonly error: unknown;
    }
  | {
      readonly kind: 'REJECTED';
      readonly reason: PortsBlockReason;
      readonly issues?: readonly SerialPortsValidationIssue[];
      /** Present only with reason EVIDENCE_NOT_VERIFIED. */
      readonly refusals?: readonly SerialPortsEvidenceRefusal[];
    }
  | {
      readonly kind: 'UNCONFIRMED';
      readonly stage: PortsWriteStage;
      /** RAM writes the board acknowledged before the doubt began. */
      readonly confirmedStages: readonly PortsWriteStage[];
    }
  /**
   * At least one RAM write was ACKNOWLEDGED and the sequence then
   * stopped - because a later frame was provably refused, or because the
   * session/epoch changed under it - before EEPROM was acknowledged.
   *
   * Nothing is persisted: the flight controller's STORED configuration
   * is untouched. But its RAM has already moved, and the aircraft flies
   * on RAM. Reporting this as an ordinary failure would tell the
   * operator nothing happened, and something did.
   *
   * No rollback and no retry - see `configurationSaveLedger.ts`.
   */
  | {
      readonly kind: 'PARTIAL_UNPERSISTED';
      readonly confirmedStages: readonly PortsWriteStage[];
      readonly failedStage: PortsWriteStage;
      readonly definitelyNotSent: boolean;
    }
  | { readonly kind: 'SESSION_ENDED' }
  | { readonly kind: 'FAILED'; readonly error: unknown };

/** The ordered mutating stages of a Ports save. EEPROM is persistence,
 *  not another configuration group - see §18 of the repair brief. */
export type PortsWriteStage = 'SERIAL_CONFIG' | 'FEATURE_CONFIG' | 'EEPROM';

export interface PortsConfigurationControllerOptions {
  readonly coordinator?: PortsSessionCoordinator;
  readonly appStateOwner?: PortsAppStateOwner;
  readonly isMotorTestActive?: (sessionId: string) => boolean;
}

class PortsPreflightError extends Error {
  constructor(readonly reason: PortsBlockReason) {
    super(`Ports preflight rejected: ${reason}`);
    this.name = 'PortsPreflightError';
  }
}

/**
 * Refused because the evidence this specific write depends on never
 * arrived - distinct from "the configuration is invalid", which is a
 * claim about the configuration itself.
 */
class PortsEvidenceError extends Error {
  constructor(readonly refusals: readonly SerialPortsEvidenceRefusal[]) {
    super(
      `Ports save refused for want of evidence: ${refusals
        .map(refusal => refusal.reason)
        .join(',')}`,
    );
    this.name = 'PortsEvidenceError';
  }
}

interface AmbiguousPortsWriteCause extends PartialApplyEvidence<PortsWriteStage> {
  readonly kind: 'PORTS_AMBIGUOUS_WRITE';
  readonly stage: PortsWriteStage;
}

class AmbiguousPortsWriteError extends MspOperationOutcomeUnknownError {
  constructor(
    error: unknown,
    stage: PortsWriteStage,
    confirmedStages: readonly PortsWriteStage[] = [],
    partial = false,
    definitelyNotSent = false,
  ) {
    super(
      Object.freeze({
        kind: 'PORTS_AMBIGUOUS_WRITE',
        stage,
        error,
        confirmedStages: Object.freeze([...confirmedStages]),
        partial,
        definitelyNotSent,
      }),
    );
  }
}

function errorCode(error: unknown): string | undefined {
  return error !== null && typeof error === 'object' && 'code' in error
    ? String((error as { code: unknown }).code)
    : undefined;
}

function definitelyNotApplied(error: unknown): boolean {
  const code = errorCode(error);
  return code !== undefined && DEFINITELY_NOT_SENT.has(code);
}

function ambiguousCause(value: unknown): value is AmbiguousPortsWriteCause {
  return (
    value !== null &&
    typeof value === 'object' &&
    'kind' in value &&
    value.kind === 'PORTS_AMBIGUOUS_WRITE'
  );
}

/** The ONE shared liveness predicate - see
 * motorTestCapability.ts's own isMotorTestSessionActive() for why a
 * per-controller copy that read `mayHaveReachedFc` as liveness blocked
 * every configuration screen until the cable was replugged. */
const defaultMotorTestActive = isMotorTestSessionActive;

export class PortsConfigurationController {
  private readonly coordinator: PortsSessionCoordinator;
  private readonly appStateOwner: PortsAppStateOwner;
  private readonly isMotorTestActive: (sessionId: string) => boolean;
  private readonly boxIds = new Map<
    string,
    { client: PortsClient; acquisition: BoxIdsAcquisition }
  >();

  constructor(options: PortsConfigurationControllerOptions = {}) {
    this.coordinator = options.coordinator ?? mspSessionCoordinator;
    this.appStateOwner = options.appStateOwner ?? setupAppStateTelemetryOwner;
    this.isMotorTestActive =
      options.isMotorTestActive ?? defaultMotorTestActive;
  }

  async load(sessionKey: SetupUiSessionKey): Promise<PortsLoadOutcome> {
    const captured = this.capture(sessionKey);
    if ('reason' in captured)
      return { kind: 'REJECTED', reason: captured.reason };
    const { client, scheduler, epoch, identity } = captured;
    let interlock;
    try {
      interlock = await acquireConfigurationReadInterlock(client, () => this.assertLive(sessionKey, client, epoch));
    } catch (error) {
      if (error instanceof PortsPreflightError) return {kind: 'REJECTED', reason: error.reason};
      return error instanceof MotorConfigurationTransactionInProgressError
        ? { kind: 'REJECTED', reason: 'CONFIGURATION_BUSY' }
        : { kind: 'FAILED', error };
    }
    try {
      const result = await this.operations(
        sessionKey.sessionId,
        client,
        scheduler,
      ).execute<SerialPortsSnapshot>({
        id: `ports:load:${sessionKey.sessionId}:${sessionKey.generation}`,
        sessionEffect: 'KEEP_SESSION',
        validate: context =>
          context.clientState === 'READY'
            ? { allowed: true }
            : {
                allowed: false,
                error: new PortsPreflightError('LINK_RECOVERING'),
              },
        execute: async requester => {
          this.assertLive(sessionKey, client, epoch);
          return this.readSnapshot(
            requester,
            identity.apiVersion.apiVersionMajor,
            identity.apiVersion.apiVersionMinor,
          );
        },
      });
      if (result.status === 'SUCCEEDED')
        return {
          kind: 'LOADED',
          snapshot: rememberConfigurationSession(result.result, sessionKey),
        };
      if (
        result.status === 'SESSION_ENDED' ||
        result.status === 'OUTCOME_UNKNOWN'
      )
        return { kind: 'SESSION_ENDED' };
      return result.error instanceof PortsPreflightError
        ? { kind: 'REJECTED', reason: result.error.reason }
        : { kind: 'FAILED', error: result.error };
    } finally {
      interlock.release();
    }
  }

  async save(
    sessionKey: SetupUiSessionKey,
    original: SerialPortsSnapshot,
    desiredPorts: readonly MspSerialPortRecord[],
  ): Promise<PortsSaveOutcome> {
    /* SESSION-BOUND DRAFT OWNERSHIP.
       FIRST, before the no-op check, before capture(), before any wire
       access at all: a baseline produced under a DIFFERENT session may
       not be written under this one. Two byte-identical boards defeat
       every other guard here - stale-base compares configuration, and
       assertLive compares liveness; neither asks which aircraft the
       operator was editing. See core/state/configurationSessionOwnership. */
    if (!isOwnedByConfigurationSession(original, sessionKey))
      return { kind: 'REJECTED', reason: 'SESSION_CHANGED' };
    if (serialPortsEqual(original.ports, desiredPorts))
      return { kind: 'NO_CHANGES', snapshot: original };
    // A replacement table must preserve the identifiers, unknown flags and all
    // opaque bytes. Only its recognized role and baud fields are editable.
    if (original.writeContractUnverified || desiredPorts.length !== original.ports.length ||
        desiredPorts.some((port, index) => {
          const base = original.ports[index];
          return base.identifier !== port.identifier ||
            unknownSerialFunctionMask(base) !== unknownSerialFunctionMask(port) ||
            base.extensionBytes.length !== port.extensionBytes.length ||
            !base.extensionBytes.every((byte, offset) => byte === port.extensionBytes[offset]);
        })) return {kind: 'REJECTED', reason: 'WRITE_CONTRACT_UNVERIFIED'};
    const normalized = normalizeSerialPortsForSave(desiredPorts);
    const desiredFeatureMask = deriveSerialPortsFeatureMask(
      original.featureMaskRaw,
      normalized,
    );
    const desired: SerialPortsSnapshot = Object.freeze({
      ...original,
      ports: normalized,
      featureMaskRaw: desiredFeatureMask,
    });
    const issues = validateSerialPorts(desired);
    if (issues.length > 0)
      return { kind: 'REJECTED', reason: 'INVALID_CONFIGURATION', issues };

    const captured = this.capture(sessionKey, 'WRITE');
    if ('reason' in captured)
      return { kind: 'REJECTED', reason: captured.reason };
    const { client, scheduler, epoch, identity } = captured;
    let interlock;
    try {
      interlock = acquireMotorConfigurationInterlock(client);
    } catch (error) {
      return error instanceof MotorConfigurationTransactionInProgressError
        ? { kind: 'REJECTED', reason: 'CONFIGURATION_BUSY' }
        : { kind: 'FAILED', error };
    }
    try {
      const acquisition = this.boxIdsFor(sessionKey.sessionId, client);
      const ownerIdentity: BoxIdsOwnerIdentity = {
        physicalGeneration: sessionKey.generation,
        mspEpoch: epoch,
      };
      const result = await this.operations(
        sessionKey.sessionId,
        client,
        scheduler,
      ).execute<{
        snapshot?: SerialPortsSnapshot;
        readbackError?: unknown;
        rebootAcknowledged: boolean;
        rebootWithheld: boolean;
      }>({
        writesConfiguration: 'ports',
        id: `ports:save:${sessionKey.sessionId}:${sessionKey.generation}`,
        sessionEffect: 'EXPECT_REBOOT',
        validate: context =>
          context.clientState === 'READY'
            ? { allowed: true }
            : {
                allowed: false,
                error: new PortsPreflightError('LINK_RECOVERING'),
              },
        execute: async requester => {
          this.assertLive(sessionKey, client, epoch);
          const {ports: freshPorts, featureMaskRaw: freshFeatureMask, qualified} =
            await this.readPortConfiguration(requester);
          if (!qualified) throw new PortsPreflightError('WRITE_CONTRACT_UNVERIFIED');
          if (
            !serialPortsEqual(freshPorts, original.ports) ||
            freshFeatureMask !== original.featureMaskRaw
          ) {
            throw new PortsPreflightError('STALE_BASE');
          }
          const readDisarmGuard = () => this.readDisarmGuard(
            sessionKey, client, epoch, requester, acquisition, ownerIdentity, identity.apiVersion.apiVersionMinor,
          );
          // Preserve the initial armed refusal ahead of optional evidence reads.
          const initialGuard = await readDisarmGuard();
          initialGuard();
          /*
           * THE CONTROLLER IS THE FINAL AUTHORITY ON UNPROVEN EVIDENCE.
           *
           * MSP2_COMMON_SET_SERIAL_CONFIG replaces the WHOLE table, so
           * "the operator only touched another card" is not a safety
           * argument - the bytes are. Any port whose validity rests on
           * evidence we never obtained must come out of normalisation
           * byte-identical, or this write is asserting something it
           * cannot support.
           *
           * Evidence is RE-READ here rather than trusted from page load:
           * a provider read that timed out ten minutes ago is not a
           * reason to refuse an edit the board can answer for now. Only
           * the evidence the proposed delta actually needs is fetched.
           *
           * This gate sits LAST in the preflight chain, after stale-base
           * and after the armed proof. It is a new refusal and it does
           * not get to pre-empt an older one: an armed board is told it
           * is armed, which is the more urgent thing to say, and the
           * extra reads are not spent on a save that was refused anyway.
           */
          const needsEvidence = refusalsForUnverifiedEvidence(
            original,
            normalized,
          );
          if (needsEvidence.length > 0) {
            const refreshed: SerialPortsSnapshot = Object.freeze({
              ...original,
              serialRxProvider: needsEvidence.some(
                r => r.reason === 'RX_PROVIDER_REQUIRED_FOR_SHARING_VALIDATION',
              )
                ? await this.readRxProvider(requester)
                : original.serialRxProvider,
              buildOptionIds: needsEvidence.some(
                r => r.reason === 'BUILD_CAPABILITY_NOT_VERIFIED',
              )
                ? await this.readBuildOptions(requester)
                : original.buildOptionIds,
            });
            this.assertLive(sessionKey, client, epoch);
            const stillUnproven = refusalsForUnverifiedEvidence(
              refreshed,
              normalized,
            );
            if (stillUnproven.length > 0)
              throw new PortsEvidenceError(stillUnproven);
            /* Fresh evidence can also reveal the edit is genuinely
               invalid - that is an ordinary validation failure, not an
               uncertainty. */
            const freshIssues = validateSerialPorts(
              Object.freeze({
                ...refreshed,
                ports: normalized,
                featureMaskRaw: desiredFeatureMask,
              }),
            );
            if (freshIssues.length > 0)
              throw new PortsPreflightError('INVALID_CONFIGURATION');
          }
          const ledger = new MutationLedger<PortsWriteStage>();
          const writeStage = async (
            stage: PortsWriteStage,
            command: number,
            payload: Uint8Array,
            wireFormat: 'v1' | 'v2',
            initial?: () => void,
          ) => {
            let guard: () => void;
            try {
              guard = initial ?? await readDisarmGuard();
              guard();
            } catch (error) {
              throw this.stoppedBeforeWrite(error, stage, ledger);
            }
            try {
              await requester.request(command, payload, {wireFormat, beforeFirstDispatch: guard});
            } catch (error) {
              if (error instanceof PortsPreflightError) {
                throw this.stoppedBeforeWrite(error, stage, ledger);
              }
              throw this.writeFailure(error, stage, ledger);
            }
            if (stage === 'EEPROM') ledger.markPersisted();
            else ledger.acknowledge(stage);
          };

          await writeStage('SERIAL_CONFIG', MSP2_COMMON_SET_SERIAL_CONFIG, encodeSerialPorts(normalized), 'v2',
            needsEvidence.length === 0 ? initialGuard : undefined);
          if (desiredFeatureMask !== original.featureMaskRaw) {
            const featurePayload = new Uint8Array(4);
            new DataView(featurePayload.buffer).setUint32(0, desiredFeatureMask, true);
            await writeStage('FEATURE_CONFIG', MSP_SET_FEATURE_CONFIG, featurePayload, 'v1');
          }
          await writeStage('EEPROM', MSP_EEPROM_WRITE, EMPTY, 'v1');

          let snapshot: SerialPortsSnapshot | undefined;
          let readbackError: unknown;
          try {
            snapshot = await this.readSnapshot(
              requester,
              identity.apiVersion.apiVersionMajor,
              identity.apiVersion.apiVersionMinor,
            );
            if (
              snapshot.writeContractUnverified || !serialPortsEqual(snapshot.ports, normalized) ||
              snapshot.featureMaskRaw !== desiredFeatureMask
            ) {
              readbackError = new Error(
                'Ports readback does not match saved configuration.',
              );
              snapshot = undefined;
            }
          } catch (error) {
            readbackError = error;
          }
          let rebootAcknowledged = false;
          let rebootWithheld = true;
          try {
            const guard = await readDisarmGuard();
            guard();
            rebootWithheld = false;
            await requester.request(MSP_REBOOT, EMPTY, {wireFormat: 'v1', beforeFirstDispatch: guard});
            rebootAcknowledged = true;
          } catch (error) {
            if (error instanceof PortsPreflightError) rebootWithheld = true;
            // EEPROM is already acknowledged. A disappearing link can be the
            // requested reboot, so never lie that the durable save failed.
          }
          return { snapshot, readbackError, rebootAcknowledged, rebootWithheld };
        },
      });
      if (result.status === 'SUCCEEDED') {
        return result.result.snapshot !== undefined
          ? {
              kind: 'SAVED_VERIFIED',
              snapshot: rememberConfigurationSession(
                result.result.snapshot,
                sessionKey,
              ),
              rebootAcknowledged: result.result.rebootAcknowledged,
              ...(result.result.rebootWithheld && {rebootWithheld: true}),
            }
          : {
              kind: 'SAVED_UNVERIFIED',
              rebootAcknowledged: result.result.rebootAcknowledged,
              ...(result.result.rebootWithheld && {rebootWithheld: true}),
              error: result.result.readbackError,
            };
      }
      if (result.status === 'OUTCOME_UNKNOWN') {
        if (!ambiguousCause(result.reason)) return { kind: 'SESSION_ENDED' };
        /* "Some of it landed and none of it was saved" is its own
           answer, never an ordinary failure. */
        if (result.reason.partial) {
          return {
            kind: 'PARTIAL_UNPERSISTED',
            confirmedStages: result.reason.confirmedStages,
            failedStage: result.reason.stage,
            definitelyNotSent: result.reason.definitelyNotSent,
          };
        }
        return {
          kind: 'UNCONFIRMED',
          stage: result.reason.stage,
          confirmedStages: result.reason.confirmedStages,
        };
      }
      if (result.status === 'SESSION_ENDED') return { kind: 'SESSION_ENDED' };
      /* A refusal for want of evidence is NOT the same answer as
         "your configuration is wrong", and it carries which resource. */
      if (result.error instanceof PortsEvidenceError)
        return {
          kind: 'REJECTED',
          reason: 'EVIDENCE_NOT_VERIFIED',
          refusals: result.error.refusals,
        };
      return result.error instanceof PortsPreflightError
        ? { kind: 'REJECTED', reason: result.error.reason }
        : { kind: 'FAILED', error: result.error };
    } finally {
      interlock.release();
    }
  }

  private capture(
    sessionKey: SetupUiSessionKey,
    intent: 'READ' | 'WRITE' = 'READ',
  ):
    | {
        client: PortsClient;
        scheduler: MspTelemetryScheduler;
        epoch: number;
        identity: Extract<
          MspIdentificationState,
          { status: 'SUCCEEDED' }
        >['identity'];
      }
    | { reason: PortsBlockReason } {
    if (this.appStateOwner.getPhase() !== 'ACTIVE')
      return { reason: 'APP_BACKGROUNDED' };
    if (this.isMotorTestActive(sessionKey.sessionId))
      return { reason: 'MOTOR_TEST_ACTIVE' };
    const identification = this.coordinator.getIdentificationState(
      sessionKey.sessionId,
    );
    if (identification.status === 'IDLE' || identification.status === 'RUNNING')
      return { reason: 'IDENTIFYING' };
    if (
      !isSupportedConfigurationApi(identification, intent, 46)
    ) {
      return { reason: 'UNSUPPORTED_FIRMWARE' };
    }
    const currentKey = this.coordinator.getSessionKey(sessionKey.sessionId);
    const client = this.coordinator.getActiveMspClient(sessionKey.sessionId);
    const scheduler = this.coordinator.getTelemetryScheduler(
      sessionKey.sessionId,
    );
    if (
      this.coordinator.getOwnershipState(sessionKey.sessionId) !== 'ACTIVE' ||
      currentKey?.generation !== sessionKey.generation ||
      client === undefined ||
      scheduler === undefined
    ) {
      return { reason: 'DISCONNECTED' };
    }
    if (this.coordinator.getMspRecoveryState(sessionKey.sessionId) !== 'READY')
      return { reason: 'LINK_RECOVERING' };
    return {
      client,
      scheduler,
      epoch: client.getEpoch(),
      identity: identification.identity,
    };
  }

  private assertLive(
    sessionKey: SetupUiSessionKey,
    client: PortsClient,
    epoch: number,
  ): void {
    if (this.appStateOwner.getPhase() !== 'ACTIVE')
      throw new PortsPreflightError('APP_BACKGROUNDED');
    if (this.isMotorTestActive(sessionKey.sessionId))
      throw new PortsPreflightError('MOTOR_TEST_ACTIVE');
    if (
      this.coordinator.getOwnershipState(sessionKey.sessionId) !== 'ACTIVE' ||
      this.coordinator.getSessionKey(sessionKey.sessionId)?.generation !==
        sessionKey.generation ||
      this.coordinator.getActiveMspClient(sessionKey.sessionId) !== client ||
      client.getEpoch() !== epoch
    ) {
      throw new PortsPreflightError('DISCONNECTED');
    }
    if (this.coordinator.getMspRecoveryState(sessionKey.sessionId) !== 'READY')
      throw new PortsPreflightError('LINK_RECOVERING');
  }

  private stoppedBeforeWrite(
    error: unknown,
    stage: PortsWriteStage,
    ledger: MutationLedger<PortsWriteStage>,
  ): unknown {
    if (!ledger.hasMutated) return error;
    return new AmbiguousPortsWriteError(
      new MutationStoppedError(stage, ledger.acknowledgedStages, error),
      stage, ledger.acknowledgedStages, true, true,
    );
  }

  /**
   * Classify a failed mutation against what this save has already
   * written.
   *
   * DEFINITELY-NOT-APPLIED after an acknowledged write is a PARTIAL
   * application: the earlier groups are in RAM, this one is not, and
   * nothing is persisted. Before any acknowledged write it stays an
   * ordinary failure, because nothing happened.
   *
   * AMBIGUOUS stays ambiguous at every stage - it is never upgraded to
   * acknowledged and never downgraded to definitely-not-applied. The
   * ledger rides along so `UNCONFIRMED` can still say which groups are
   * known to have landed.
   */
  private writeFailure(
    error: unknown,
    stage: PortsWriteStage,
    ledger: MutationLedger<PortsWriteStage>,
  ): unknown {
    if (definitelyNotApplied(error)) {
      if (!ledger.hasMutated) return error;
      return new AmbiguousPortsWriteError(
        error,
        stage,
        ledger.acknowledgedStages,
        true,
        true,
      );
    }
    return new AmbiguousPortsWriteError(
      error,
      stage,
      ledger.acknowledgedStages,
      false,
      false,
    );
  }

  private operations(
    sessionId: string,
    client: PortsClient,
    scheduler: MspTelemetryScheduler,
  ) {
    return createMspOperationCoordinator(
      client,
      scheduler,
      { captureCurrent: () => this.coordinator.getSessionKey(sessionId) },
      {
        getContext: () => ({
          clientState:
            this.coordinator.getMspRecoveryState(sessionId) ?? 'DISCONNECTED',
          isArmed: false,
        }),
      },
    );
  }

  private boxIdsFor(sessionId: string, client: PortsClient): BoxIdsAcquisition {
    const existing = this.boxIds.get(sessionId);
    if (existing?.client === client) return existing.acquisition;
    const acquisition = new BoxIdsAcquisition(client);
    this.boxIds.set(sessionId, { client, acquisition });
    return acquisition;
  }

  private async readDisarmGuard(
    key: SetupUiSessionKey,
    client: PortsClient,
    epoch: number,
    requester: MspRequester,
    acquisition: BoxIdsAcquisition,
    identity: BoxIdsOwnerIdentity,
    expectedMinor: number,
  ): Promise<() => void> {
    this.assertLive(key, client, epoch);
    const stillOwned = () =>
      this.coordinator.getSessionKey(key.sessionId)?.generation ===
        key.generation &&
      this.coordinator.getActiveMspClient(key.sessionId) === client &&
      client.getEpoch() === epoch;
    const mapping = await acquisition.acquire(identity, stillOwned);
    this.assertLive(key, client, epoch);
    if (mapping.kind !== 'READY')
      throw new PortsPreflightError('ARMED_STATE_UNKNOWN');
    return readConfigurationDisarmGuard(
      requester, mapping.permanentIds,
      () => {
        this.assertLive(key, client, epoch);
        const identification = this.coordinator.getIdentificationState(key.sessionId);
        if (!isSupportedConfigurationApi(identification, 'WRITE', 46) ||
            identification.identity.apiVersion.apiVersionMinor !== expectedMinor)
          throw new PortsPreflightError('WRITE_CONTRACT_UNVERIFIED');
      },
      reason => new PortsPreflightError(reason),
    );
  }

  private async readPortConfiguration(requester: MspRequester) {
    const serial = await requester.request(MSP2_COMMON_SERIAL_CONFIG, EMPTY, {wireFormat: 'v2'});
    const features = await requester.request(MSP_FEATURE_CONFIG, EMPTY, {wireFormat: 'v1'});
    const ports = decodeSerialPorts(serial.payload);
    const featureMaskRaw = decodeFeatureConfig(features.payload).enabledFeaturesRaw;
    // Betaflight defines uniform table rows and explicitly skips opaque extension
    // bytes in SET. Its handler never consumes a remainder after the final row.
    const count = serial.payload[0];
    const qualified = count > 0 && ports.length === count && (serial.payload.length - 1) % count === 0 &&
      new Set(ports.map(port => port.identifier)).size === count && features.payload.length === 4;
    return {ports, featureMaskRaw, qualified};
  }

  private async readSnapshot(
    requester: MspRequester,
    apiVersionMajor: number,
    apiVersionMinor: number,
  ): Promise<SerialPortsSnapshot> {
    const {ports, featureMaskRaw, qualified} = await this.readPortConfiguration(requester);
    return Object.freeze({
      ports,
      featureMaskRaw,
      apiVersionMajor,
      apiVersionMinor,
      ...(qualified && hasQualifiedConfigurationWriteApi(apiVersionMinor) ? {} : {writeContractUnverified: true as const}),
      serialRxProvider: await this.readRxProvider(requester),
      buildOptionIds: await this.readBuildOptions(requester),
      vtxTable: await this.readVtxTable(requester),
    });
  }

  /*
   * THE THREE OPTIONAL READS.
   *
   * Each one answers with what it OBSERVED or says it failed. None of
   * them substitutes a plausible value: a failed MSP_RX_CONFIG used to
   * become provider 0, which is a real provider (SERIALRX_NONE) and one
   * that happens to fail the RX/telemetry sharing rule - so a single
   * timed-out read reported a working board as misconfigured and blocked
   * every save on the page. A failed MSP_BUILD_INFO used to become
   * "no build gating", presenting every gated role as compiled.
   *
   * The transport CAN distinguish MSP_REMOTE_ERROR from MSP_TIMEOUT from
   * MSP_DEVICE_DETACHED, and that distinction is deliberately NOT
   * carried here. Calling an error frame "unsupported" would be an
   * inference - a board can refuse a frame for other reasons - and the
   * three produce the same consequence for every consumer: we did not
   * learn the thing. READ_FAILED is what is actually known.
   */
  private async readRxProvider(
    requester: MspRequester,
  ): Promise<SerialEvidence<number>> {
    try {
      const frame = await requester.request(MSP_RX_CONFIG, EMPTY, {
        wireFormat: 'v1',
      });
      return observedEvidence(decodeSerialRxProvider(frame.payload));
    } catch {
      return EVIDENCE_READ_FAILED;
    }
  }

  /* No API-version branch here: capture() already refuses anything below
     1.46, so a version guard in this method could never run and could
     never be tested. A firmware that does not know the command answers
     with an error frame, which is READ_FAILED like any other silence. */
  private async readBuildOptions(
    requester: MspRequester,
  ): Promise<SerialEvidence<ReadonlySet<number>>> {
    try {
      const frame = await requester.request(MSP_BUILD_INFO, EMPTY, {
        wireFormat: 'v1',
      });
      return observedEvidence(decodeBuildOptions(frame.payload).optionIds);
    } catch {
      return EVIDENCE_READ_FAILED;
    }
  }

  private async readVtxTable(
    requester: MspRequester,
  ): Promise<SerialEvidence<VtxTableEvidence>> {
    try {
      const frame = await requester.request(MSP_VTX_CONFIG, EMPTY, {
        wireFormat: 'v1',
      });
      const status = decodeVtxTableStatus(frame.payload);
      return observedEvidence({
        tableAvailable: status.tableAvailable,
        tableConfigured:
          status.tableAvailable &&
          status.bands > 0 &&
          status.channels > 0 &&
          status.powerLevels > 0,
      });
    } catch {
      return EVIDENCE_READ_FAILED;
    }
  }
}

export const portsConfigurationController = new PortsConfigurationController();
