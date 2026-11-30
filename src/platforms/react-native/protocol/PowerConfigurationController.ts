import {MSP_STATUS_EX, decodeStatusExDiagnostics, MSP_BATTERY_CONFIG, MSP_CURRENT_METER_CONFIG, MSP_EEPROM_WRITE, MSP_SET_BATTERY_CONFIG, MSP_SET_CURRENT_METER_CONFIG, MSP_SET_VOLTAGE_METER_CONFIG, MSP_VOLTAGE_METER_CONFIG, BoxIdsAcquisition, MspOperationOutcomeUnknownError, createMspOperationCoordinator, createPowerConfigurationDraft, decodeBatteryConfiguration, decodeCurrentMeterConfiguration, decodeVoltageMeterConfiguration, encodeChangedPowerConfiguration, powerDraftsEqual, powerSnapshotsEqual, validatePowerDraft, type BoxIdsOwnerIdentity, type MspPowerConfigurationSnapshot, type MspRequester, type MspTelemetryScheduler, type PowerConfigurationDraft, type PowerWriteGroup} from '../../../core';
import type {MspClientState} from '../../../core/protocol/mspClient'; import {readConfigurationDisarmGuard} from './configurationDisarmGuard';
import {
  isOwnedByConfigurationSession,
  rememberConfigurationSession,
} from '../../../core/state/configurationSessionOwnership'; import {isMotorTestSessionActive} from './motorTestCapability'; import {mspSessionCoordinator, type MspIdentificationState, type MspSessionOwnershipState, type SetupUiSessionKey} from './MspSessionCoordinator'; import {setupAppStateTelemetryOwner, type SetupAppStatePhase} from './setupAppStateTelemetryOwner'; import {acquireConfigurationReadInterlock, acquireMotorConfigurationInterlock, MotorConfigurationTransactionInProgressError} from './motorConfigurationInterlock';
import {MutationLedger, MutationStoppedError, type PartialApplyEvidence} from './configurationSaveLedger';
import {hasQualifiedMeterLayout} from '../../../core/protocol/msp/decoding/decodePowerConfiguration';
import {hasQualifiedConfigurationWriteApi, isSupportedConfigurationApi} from './betaflightApiSupport';
const EMPTY = new Uint8Array(0); const DEFINITELY_NOT_SENT = new Set(['MSP_ENCODE_FAILED', 'MSP_QUEUE_FULL', 'MSP_TRANSPORT_QUEUE_FULL', 'MSP_RECOVERY_REQUIRED', 'MSP_RECOVERING', 'MSP_REMOTE_ERROR']);
interface PowerClient extends MspRequester {getEpoch(): number}
export interface PowerSessionCoordinator {getOwnershipState(sessionId: string): MspSessionOwnershipState; getIdentificationState(sessionId: string): MspIdentificationState; getSessionKey(sessionId: string): SetupUiSessionKey | undefined; getActiveMspClient(sessionId: string): PowerClient | undefined; getTelemetryScheduler(sessionId: string): MspTelemetryScheduler | undefined; getMspRecoveryState(sessionId: string): MspClientState | undefined}
export interface PowerAppStateOwner {getPhase(): SetupAppStatePhase}
export type PowerBlockReason = 'DISCONNECTED' | 'IDENTIFYING' | 'UNSUPPORTED_FIRMWARE' | 'APP_BACKGROUNDED' | 'LINK_RECOVERING' | 'FC_ARMED' | 'ARMED_STATE_UNKNOWN' | 'MOTOR_TEST_ACTIVE' | 'CONFIGURATION_BUSY' | 'STALE_BASE' | 'INVALID_CONFIGURATION' | 'WRITE_CONTRACT_UNVERIFIED' | 'SESSION_CHANGED';
export type PowerSaveStage = {readonly group: PowerWriteGroup; readonly id?: number} | {readonly group: 'EEPROM'};
export type PowerLoadOutcome = {readonly kind: 'CANCELLED'} | {readonly kind: 'LOADED'; readonly snapshot: MspPowerConfigurationSnapshot} | {readonly kind: 'REJECTED'; readonly reason: PowerBlockReason} | {readonly kind: 'SESSION_ENDED'} | {readonly kind: 'FAILED'; readonly error: unknown};
export type PowerSaveOutcome = {readonly kind: 'NO_CHANGES'; readonly snapshot: MspPowerConfigurationSnapshot} | {readonly kind: 'SAVED_VERIFIED'; readonly snapshot: MspPowerConfigurationSnapshot} | {readonly kind: 'SAVED_UNVERIFIED'; readonly error: unknown} | {readonly kind: 'REJECTED'; readonly reason: PowerBlockReason} | {readonly kind: 'UNCONFIRMED'; readonly stage: PowerSaveStage; readonly confirmedStages: readonly PowerSaveStage[]}
  /** U-R1. At least one RAM write was ACKNOWLEDGED and the sequence then
   *  stopped before EEPROM was acknowledged. Nothing is persisted, but
   *  the aircraft's RAM has already moved. No rollback, no retry: see
   *  `configurationSaveLedger.ts`. */
  | {readonly kind: 'PARTIAL_UNPERSISTED'; readonly confirmedStages: readonly PowerSaveStage[]; readonly failedStage: PowerSaveStage; readonly definitelyNotSent: boolean}
  | {readonly kind: 'SESSION_ENDED'} | {readonly kind: 'FAILED'; readonly error: unknown};
export interface PowerConfigurationControllerOptions {readonly coordinator?: PowerSessionCoordinator; readonly appStateOwner?: PowerAppStateOwner; readonly isMotorTestActive?: (sessionId: string) => boolean}
class PowerPreflightError extends Error {constructor(readonly reason: PowerBlockReason) {super(`Power preflight rejected: ${reason}`); this.name = 'PowerPreflightError';}}
interface AmbiguousPowerCause extends PartialApplyEvidence<PowerSaveStage> {readonly kind: 'POWER_AMBIGUOUS_WRITE'; readonly stage: PowerSaveStage}
class AmbiguousPowerWriteError extends MspOperationOutcomeUnknownError {constructor(error: unknown, stage: PowerSaveStage, confirmedStages: readonly PowerSaveStage[] = [], partial = false, definitelyNotSent = false) {super(Object.freeze({kind: 'POWER_AMBIGUOUS_WRITE', stage, error, confirmedStages: Object.freeze([...confirmedStages]), partial, definitelyNotSent}));}}
function errorCode(error: unknown): string | undefined {return error !== null && typeof error === 'object' && 'code' in error ? String((error as {code: unknown}).code) : undefined;} function ambiguousCause(value: unknown): value is AmbiguousPowerCause {return value !== null && typeof value === 'object' && 'kind' in value && value.kind === 'POWER_AMBIGUOUS_WRITE';}

export class PowerConfigurationController {
  private readonly coordinator: PowerSessionCoordinator; private readonly appStateOwner: PowerAppStateOwner; private readonly isMotorTestActive: (sessionId: string) => boolean; private readonly boxIds = new Map<string, {client: PowerClient; acquisition: BoxIdsAcquisition}>();
  constructor(options: PowerConfigurationControllerOptions = {}) {this.coordinator = options.coordinator ?? mspSessionCoordinator; this.appStateOwner = options.appStateOwner ?? setupAppStateTelemetryOwner; this.isMotorTestActive = options.isMotorTestActive ?? isMotorTestSessionActive;}
  async load(key: SetupUiSessionKey, signal?: AbortSignal): Promise<PowerLoadOutcome> {
    if (signal?.aborted) return {kind: 'CANCELLED'};
    const captured = this.capture(key);
    if ('reason' in captured) return {kind: 'REJECTED', reason: captured.reason};
    const {client, scheduler, epoch} = captured;
    const check = () => {
      if (signal?.aborted) throw new Error('Power screen read cancelled');
      this.assertLive(key, client, epoch);
    };
    let interlock;
    try {
      interlock = await acquireConfigurationReadInterlock(client, check);
      check();
      const result = await this.operations(key.sessionId, client, scheduler).execute<MspPowerConfigurationSnapshot>({
        id: `power:load:${key.sessionId}:${key.generation}`,
        sessionEffect: 'KEEP_SESSION',
        validate: context => context.clientState === 'READY'
          ? {allowed: true}
          : {allowed: false, error: new PowerPreflightError('LINK_RECOVERING')},
        execute: requester => this.readSnapshot({
          request: async (command, payload, options) => {
            check();
            const frame = await requester.request(command, payload, {...options, beforeFirstDispatch: check});
            check();
            return frame;
          },
        }, captured.apiMinor),
      });
      if (signal?.aborted) return {kind: 'CANCELLED'};
      if (result.status === 'SUCCEEDED') return {kind: 'LOADED', snapshot: rememberConfigurationSession(result.result, key)};
      if (result.status === 'SESSION_ENDED' || result.status === 'OUTCOME_UNKNOWN') return {kind: 'SESSION_ENDED'};
      return result.error instanceof PowerPreflightError
        ? {kind: 'REJECTED', reason: result.error.reason}
        : {kind: 'FAILED', error: result.error};
    } catch (error) {
      if (signal?.aborted) return {kind: 'CANCELLED'};
      return error instanceof PowerPreflightError ? {kind: 'REJECTED', reason: error.reason} : {kind: 'FAILED', error};
    } finally {
      interlock?.release();
    }
  }
  async save(key: SetupUiSessionKey, original: MspPowerConfigurationSnapshot, draft: PowerConfigurationDraft): Promise<PowerSaveOutcome> {
    /* SESSION-BOUND DRAFT OWNERSHIP.
       FIRST, before the no-op check, before capture(), before any wire
       access at all: a baseline produced under a DIFFERENT session may
       not be written under this one. Two byte-identical boards defeat
       every other guard here - stale-base compares configuration, and
       assertLive compares liveness; neither asks which aircraft the
       operator was editing. See core/state/configurationSessionOwnership. */
    if (!isOwnedByConfigurationSession(original, key)) return {kind: 'REJECTED', reason: 'SESSION_CHANGED'};
    if (powerDraftsEqual(createPowerConfigurationDraft(original), draft)) return {kind: 'NO_CHANGES', snapshot: original}; if (validatePowerDraft(draft, original).length > 0) return {kind: 'REJECTED', reason: 'INVALID_CONFIGURATION'}; const captured = this.capture(key, 'WRITE'); if ('reason' in captured) return {kind: 'REJECTED', reason: captured.reason}; const {client, scheduler, epoch} = captured; let interlock; try {interlock = acquireMotorConfigurationInterlock(client);} catch (error) {return error instanceof MotorConfigurationTransactionInProgressError ? {kind: 'REJECTED', reason: 'CONFIGURATION_BUSY'} : {kind: 'FAILED', error};} try {const acquisition = this.boxIdsFor(key.sessionId, client); const identity: BoxIdsOwnerIdentity = {physicalGeneration: key.generation, mspEpoch: epoch}; const result = await this.operations(key.sessionId, client, scheduler).execute<{snapshot?: MspPowerConfigurationSnapshot; readbackError?: unknown}>({
      writesConfiguration: 'power',
      id: `power:save:${key.sessionId}:${key.generation}`, sessionEffect: 'KEEP_SESSION', validate: context => context.clientState === 'READY' ? {allowed: true} : {allowed: false, error: new PowerPreflightError('LINK_RECOVERING')}, execute: async requester => {this.assertLive(key, client, epoch); const fresh = await this.readSnapshot(requester, captured.apiMinor); if (fresh.writeContractUnverified || original.writeContractUnverified) throw new PowerPreflightError('WRITE_CONTRACT_UNVERIFIED'); if (!powerSnapshotsEqual(fresh, original)) throw new PowerPreflightError('STALE_BASE');
      const readGuard = () => this.readDisarmGuard(key, client, epoch, requester, acquisition, identity, original.batteryProfile, captured.apiMinor);
      const ledger = new MutationLedger<PowerSaveStage>();
      for (const write of encodeChangedPowerConfiguration(original, draft)) {
        const command = write.group === 'BATTERY_CONFIG' ? MSP_SET_BATTERY_CONFIG
          : write.group === 'VOLTAGE_METER_CONFIG' ? MSP_SET_VOLTAGE_METER_CONFIG : MSP_SET_CURRENT_METER_CONFIG;
        await this.writeOnce(requester, command, write.payload, {group: write.group, id: write.id}, readGuard, ledger);
      }
      await this.writeOnce(requester, MSP_EEPROM_WRITE, EMPTY, {group: 'EEPROM'}, readGuard, ledger);
      try {const snapshot = await this.readSnapshot(requester, captured.apiMinor); if (snapshot.writeContractUnverified || snapshot.batteryProfile?.index !== original.batteryProfile?.index || snapshot.batteryProfile?.count !== original.batteryProfile?.count || !powerDraftsEqual(createPowerConfigurationDraft(snapshot), draft)) throw new Error('Power readback does not match saved values.'); return {snapshot};} catch (error) {return {readbackError: error};}}}); if (result.status === 'SUCCEEDED') return result.result.snapshot !== undefined ? {kind: 'SAVED_VERIFIED', snapshot: rememberConfigurationSession(result.result.snapshot, key)} : {kind: 'SAVED_UNVERIFIED', error: result.result.readbackError}; if (result.status === 'OUTCOME_UNKNOWN') {
        if (!ambiguousCause(result.reason)) return {kind: 'SESSION_ENDED'};
        if (result.reason.partial) return {kind: 'PARTIAL_UNPERSISTED', confirmedStages: result.reason.confirmedStages, failedStage: result.reason.stage, definitelyNotSent: result.reason.definitelyNotSent};
        return {kind: 'UNCONFIRMED', stage: result.reason.stage, confirmedStages: result.reason.confirmedStages};
      } if (result.status === 'SESSION_ENDED') return {kind: 'SESSION_ENDED'}; return result.error instanceof PowerPreflightError ? {kind: 'REJECTED', reason: result.error.reason} : {kind: 'FAILED', error: result.error};} finally {interlock.release();}}
  /**
   * THE SINGLE FUNNEL EVERY MUTATION PASSES THROUGH.
   *
   * U-R1. Liveness is asserted HERE, in the same synchronous turn as the
   * request it authorises - no `await` sits between the check and the
   * submission it guards. The ledger is what lets a stop at any stage
   * name the groups the board actually acknowledged, instead of an
   * ordinary failure that reads as "nothing happened".
   */
  private async writeOnce(
    requester: MspRequester, command: number, payload: Uint8Array, stage: PowerSaveStage,
    readGuard: () => Promise<() => void>, ledger: MutationLedger<PowerSaveStage>,
  ): Promise<void> {
    let guard: () => void;
    try {
      guard = await readGuard();
      guard();
    } catch (error) {
      if (!ledger.hasMutated) throw error;
      throw new AmbiguousPowerWriteError(new MutationStoppedError(stage, ledger.acknowledgedStages, error), stage, ledger.acknowledgedStages, true, true);
    }
    try {
      await requester.request(command, payload, {wireFormat: 'v1', beforeFirstDispatch: guard});
    } catch (error) {
      const code = errorCode(error);
      if (error instanceof PowerPreflightError || (code !== undefined && DEFINITELY_NOT_SENT.has(code))) {
        if (!ledger.hasMutated) throw error;
        throw new AmbiguousPowerWriteError(error, stage, ledger.acknowledgedStages, true, true);
      }
      throw new AmbiguousPowerWriteError(error, stage, ledger.acknowledgedStages, false, false);
    }
    ledger.acknowledge(stage);
  }
  private capture(key: SetupUiSessionKey, intent: 'READ' | 'WRITE' = 'READ'): {client: PowerClient; scheduler: MspTelemetryScheduler; epoch: number; apiMinor: number} | {reason: PowerBlockReason} {if (this.appStateOwner.getPhase() !== 'ACTIVE') return {reason: 'APP_BACKGROUNDED'}; if (this.isMotorTestActive(key.sessionId)) return {reason: 'MOTOR_TEST_ACTIVE'}; const identification = this.coordinator.getIdentificationState(key.sessionId); if (identification.status === 'IDLE' || identification.status === 'RUNNING') return {reason: 'IDENTIFYING'}; if (!isSupportedConfigurationApi(identification, intent)) return {reason: 'UNSUPPORTED_FIRMWARE'}; const client = this.coordinator.getActiveMspClient(key.sessionId); const scheduler = this.coordinator.getTelemetryScheduler(key.sessionId); if (this.coordinator.getOwnershipState(key.sessionId) !== 'ACTIVE' || this.coordinator.getSessionKey(key.sessionId)?.generation !== key.generation || client === undefined || scheduler === undefined) return {reason: 'DISCONNECTED'}; if (this.coordinator.getMspRecoveryState(key.sessionId) !== 'READY') return {reason: 'LINK_RECOVERING'}; return {client, scheduler, epoch: client.getEpoch(), apiMinor: identification.identity.apiVersion.apiVersionMinor};}
  private assertLive(key: SetupUiSessionKey, client: PowerClient, epoch: number): void {if (this.appStateOwner.getPhase() !== 'ACTIVE') throw new PowerPreflightError('APP_BACKGROUNDED'); if (this.isMotorTestActive(key.sessionId)) throw new PowerPreflightError('MOTOR_TEST_ACTIVE'); if (this.coordinator.getOwnershipState(key.sessionId) !== 'ACTIVE' || this.coordinator.getSessionKey(key.sessionId)?.generation !== key.generation || this.coordinator.getActiveMspClient(key.sessionId) !== client || client.getEpoch() !== epoch) throw new PowerPreflightError('DISCONNECTED'); if (this.coordinator.getMspRecoveryState(key.sessionId) !== 'READY') throw new PowerPreflightError('LINK_RECOVERING');}
  private operations(sessionId: string, client: PowerClient, scheduler: MspTelemetryScheduler) {return createMspOperationCoordinator(client, scheduler, {captureCurrent: () => this.coordinator.getSessionKey(sessionId)}, {getContext: () => ({clientState: this.coordinator.getMspRecoveryState(sessionId) ?? 'DISCONNECTED', isArmed: false})});}
  private boxIdsFor(sessionId: string, client: PowerClient): BoxIdsAcquisition {const existing = this.boxIds.get(sessionId); if (existing?.client === client) return existing.acquisition; const acquisition = new BoxIdsAcquisition(client); this.boxIds.set(sessionId, {client, acquisition}); return acquisition;}
  private async readDisarmGuard(
    key: SetupUiSessionKey, client: PowerClient, epoch: number, requester: MspRequester,
    acquisition: BoxIdsAcquisition, identity: BoxIdsOwnerIdentity,
    expectedBatteryProfile: MspPowerConfigurationSnapshot['batteryProfile'],
    expectedMinor: number,
  ): Promise<() => void> {
    const assertLive = () => {
      this.assertLive(key, client, epoch);
      const identification = this.coordinator.getIdentificationState(key.sessionId);
      if (!isSupportedConfigurationApi(identification, 'WRITE') || identification.identity.apiVersion.apiVersionMinor !== expectedMinor)
        throw new PowerPreflightError('WRITE_CONTRACT_UNVERIFIED');
    };
    assertLive();
    const mapping = await acquisition.acquire(identity, () =>
      this.coordinator.getSessionKey(key.sessionId)?.generation === key.generation &&
      this.coordinator.getActiveMspClient(key.sessionId) === client && client.getEpoch() === epoch);
    assertLive();
    if (mapping.kind !== 'READY') throw new PowerPreflightError('ARMED_STATE_UNKNOWN');
    return readConfigurationDisarmGuard(requester, mapping.permanentIds, assertLive, reason => new PowerPreflightError(reason), status => {
      if (expectedBatteryProfile !== undefined && (
        status.readiness.batteryProfileIndex !== expectedBatteryProfile.index ||
        status.readiness.batteryProfileCount !== expectedBatteryProfile.count
      )) throw new PowerPreflightError('STALE_BASE');
    });
  }
  private async readBatteryProfile(requester: MspRequester): Promise<MspPowerConfigurationSnapshot['batteryProfile']> {
    const {payload} = await requester.request(MSP_STATUS_EX, EMPTY, {wireFormat: 'v1'});
    if (payload.length < 13) return undefined;
    const {batteryProfileIndex: index, batteryProfileCount: count} = decodeStatusExDiagnostics(payload).readiness;
    return count !== undefined && index !== undefined && index < count ? {index, count} : undefined;
  }

  private async readSnapshot(requester: MspRequester, apiMinor: number): Promise<MspPowerConfigurationSnapshot> {
    // Since API 1.48 the voltage thresholds and capacity belong to the active
    // battery profile. Bracket the reads so a profile switch invalidates the draft.
    const before = apiMinor === 48 ? await this.readBatteryProfile(requester) : undefined;
    const battery = await requester.request(MSP_BATTERY_CONFIG, EMPTY, {wireFormat: 'v1'});
    const voltage = await requester.request(MSP_VOLTAGE_METER_CONFIG, EMPTY, {wireFormat: 'v1'});
    const current = await requester.request(MSP_CURRENT_METER_CONFIG, EMPTY, {wireFormat: 'v1'});
    const after = apiMinor === 48 ? await this.readBatteryProfile(requester) : undefined;
    const qualified = hasQualifiedConfigurationWriteApi(apiMinor) && battery.payload.length === 13 &&
      hasQualifiedMeterLayout(voltage.payload, 'VOLTAGE') && hasQualifiedMeterLayout(current.payload, 'CURRENT') &&
      (apiMinor !== 48 || (before !== undefined && before.index === after?.index && before.count === after.count));
    return Object.freeze({
      battery: decodeBatteryConfiguration(battery.payload),
      voltageMeters: decodeVoltageMeterConfiguration(voltage.payload),
      currentMeters: decodeCurrentMeterConfiguration(current.payload),
      ...(before === undefined ? {} : {batteryProfile: before}),
      ...(qualified ? {} : {writeContractUnverified: true as const}),
    });
  }
}
export const powerConfigurationController = new PowerConfigurationController();
