import {
  createMspOperationCoordinator,
  type MspRequester,
  type MspTelemetryScheduler,
} from '../../../core';
import { workspaceProfile } from '../../../core/protocol/msp/identification/workspaceProfile';
import {
  isOwnedByConfigurationSession,
  rememberConfigurationSession,
} from '../../../core/state/configurationSessionOwnership';
import {
  INAV_CONFIG,
  InavConfigurationError,
  inavConfigEqual,
  inavIsArmed,
  planInavWrites,
  readInavConfiguration,
  type InavConfiguration,
  type InavSection,
  type InavValidation,
} from '../../../core/firmware-adapters/inavConfiguration';
import {
  mspSessionCoordinator,
  type SetupUiSessionKey,
} from './MspSessionCoordinator';
import { setupAppStateTelemetryOwner } from './setupAppStateTelemetryOwner';
import {
  acquireConfigurationReadInterlock,
  acquireMotorConfigurationInterlock,
  MotorConfigurationTransactionInProgressError,
} from './motorConfigurationInterlock';
import { isMotorTestSessionActive } from './motorTestCapability';
import { MutationLedger } from './configurationSaveLedger';
import type {
  ModesConfigurationControllerOptions,
  ModesSessionCoordinator,
} from './ModesConfigurationController';

type Client = NonNullable<
  ReturnType<ModesSessionCoordinator['getActiveMspClient']>
>;
interface Connection {
  client: Client;
  scheduler: MspTelemetryScheduler;
  epoch: number;
}
type Reason =
  | InavValidation
  | 'SESSION'
  | 'RECOVERING'
  | 'RECONNECT'
  | 'FIRMWARE'
  | 'BUSY'
  | 'INACTIVE'
  | 'ARMED'
  | 'ARM_UNKNOWN'
  | 'STALE'
  | 'REVIEW'
  | 'FAILED';
export type InavEditorResult =
  | {
      kind: 'LOADED' | 'VERIFIED' | 'NO_CHANGES';
      snapshot: InavConfiguration;
      pendingSection?: InavSection;
    }
  | { kind: 'REJECTED'; reason: Reason }
  | {
      kind:
        | 'RAM_UNCONFIRMED'
        | 'RAM_PARTIAL'
        | 'EEPROM_UNCONFIRMED'
        | 'SAVED_UNVERIFIED';
      stages: readonly string[];
      stage: string;
    };

class Blocked extends Error {
  constructor(readonly reason: Reason) {
    super(reason);
  }
}
function reasonFor(error: unknown): Reason {
  if (error instanceof Blocked || error instanceof InavConfigurationError)
    return error.reason;
  if (error instanceof MotorConfigurationTransactionInProgressError)
    return 'BUSY';
  return 'FAILED';
}
const definiteRejections = new Set([
  'MSP_REMOTE_ERROR',
  'MSP_QUEUE_FULL',
  'MSP_ENCODE_FAILED',
  'MSP_TRANSPORT_QUEUE_FULL',
  'MSP_RECOVERING',
  'MSP_RECOVERY_REQUIRED',
]);
function definitelyRefused(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    definiteRejections.has(String(error.code))
  );
}

export class InavConfigurationController {
  private readonly coordinator;
  private readonly app;
  private readonly motors;
  private readonly owners = new WeakMap<InavConfiguration, Connection>();
  // EEPROM commits the whole board. An interrupted editor must be reviewed
  // before another editor is allowed to persist its leftover RAM changes.
  private readonly debtByUid = new Map<string, { section: InavSection }>();
  private readonly debtByClient = new WeakMap<
    Client,
    { section: InavSection; generation: number }
  >();
  private readonly reviewed = new WeakMap<
    InavConfiguration,
    { section: InavSection }
  >();
  private readonly uidCache = new WeakMap<
    Client,
    { epoch: number; generation: number; uid?: string }
  >();
  private readonly pending = new WeakMap<Client, Promise<void>>();

  constructor(options: ModesConfigurationControllerOptions = {}) {
    this.coordinator = options.coordinator ?? mspSessionCoordinator;
    this.app = options.appStateOwner ?? setupAppStateTelemetryOwner;
    this.motors = options.isMotorTestActive ?? isMotorTestSessionActive;
  }

  private capture(key: SetupUiSessionKey): Connection {
    const id = key.sessionId;
    const identity = this.coordinator.getIdentificationState(id);
    if (
      identity.status !== 'SUCCEEDED' ||
      workspaceProfile(identity.identity) !== 'inav-2.5'
    )
      throw new Blocked('FIRMWARE');
    if (this.app.getPhase() !== 'ACTIVE') throw new Blocked('INACTIVE');
    if (this.motors(id)) throw new Blocked('BUSY');
    const client = this.coordinator.getActiveMspClient(id);
    const scheduler = this.coordinator.getTelemetryScheduler(id);
    if (
      !client ||
      !scheduler ||
      this.coordinator.getOwnershipState(id) !== 'ACTIVE' ||
      this.coordinator.getSessionKey(id)?.generation !== key.generation
    )
      throw new Blocked('SESSION');
    const state = this.coordinator.getMspRecoveryState(id);
    if (
      state === 'DESYNCHRONIZED' ||
      state === 'RESTARTING_READER' ||
      state === 'PROBING'
    )
      throw new Blocked('RECOVERING');
    if (state !== 'READY') throw new Blocked('RECONNECT');
    return { client, scheduler, epoch: client.getEpoch() };
  }

  private assertCurrent(key: SetupUiSessionKey, captured: Connection) {
    const now = this.capture(key);
    if (now.client !== captured.client || now.epoch !== captured.epoch)
      throw new Blocked('SESSION');
  }

  private async boardUid(
    key: SetupUiSessionKey,
    captured: Connection,
    requester: MspRequester,
  ): Promise<string | undefined> {
    const cached = this.uidCache.get(captured.client);
    if (
      cached &&
      cached.epoch === captured.epoch &&
      cached.generation === key.generation
    )
      return cached.uid;
    this.assertCurrent(key, captured);
    let uid: string | undefined;
    try {
      const { payload } = await requester.request(
        INAV_CONFIG.uid,
        new Uint8Array(0),
        { wireFormat: 'v2' },
      );
      if (payload.length !== 12) throw new Blocked('INVALID');
      if (!payload.every(b => b === 0) && !payload.every(b => b === 255))
        uid = Array.from(payload, b => b.toString(16).padStart(2, '0')).join(
          '',
        );
    } catch (error) {
      if (
        !(
          typeof error === 'object' &&
          error &&
          'code' in error &&
          error.code === 'MSP_REMOTE_ERROR'
        )
      )
        throw error;
    }
    this.assertCurrent(key, captured);
    this.uidCache.set(captured.client, {
      epoch: captured.epoch,
      generation: key.generation,
      uid,
    });
    return uid;
  }

  private debt(client: Client, generation: number, uid?: string) {
    if (uid) return this.debtByUid.get(uid);
    const debt = this.debtByClient.get(client);
    return debt?.generation === generation ? debt : undefined;
  }

  private async exclusive(
    key: SetupUiSessionKey,
    captured: Connection,
    id: string,
    run: (requester: MspRequester) => Promise<InavConfiguration>,
    checkRead?: () => void,
  ): Promise<InavConfiguration> {
    this.assertCurrent(key, captured);
    const lock = checkRead
      ? await acquireConfigurationReadInterlock(captured.client, checkRead)
      : acquireMotorConfigurationInterlock(captured.client);
    try {
      const operations = createMspOperationCoordinator(
        captured.client,
        captured.scheduler,
        { captureCurrent: () => this.coordinator.getSessionKey(key.sessionId) },
        {
          getContext: () => ({
            clientState:
              this.coordinator.getMspRecoveryState(key.sessionId) ??
              'DISCONNECTED',
            isArmed: false,
          }),
        },
      );
      const result = await operations.execute({
        id,
        sessionEffect: 'KEEP_SESSION',
        validate: state =>
          state.clientState === 'READY'
            ? { allowed: true }
            : { allowed: false, error: new Blocked('SESSION') },
        execute: run,
      });
      if (result.status === 'FAILED') throw result.error;
      if (result.status !== 'SUCCEEDED') throw new Blocked('SESSION');
      this.assertCurrent(key, captured);
      this.owners.set(result.result, captured);
      return rememberConfigurationSession(result.result, key);
    } finally {
      lock.release();
    }
  }

  private schedule(
    client: Client,
    work: () => Promise<InavEditorResult>,
  ): Promise<InavEditorResult> {
    const previous = this.pending.get(client) ?? Promise.resolve();
    const result = previous.then(work);
    const drained = result.then(
      () => {},
      () => {},
    );
    this.pending.set(client, drained);
    void drained.then(() => {
      if (this.pending.get(client) === drained) this.pending.delete(client);
    });
    return result;
  }

  pendingSection(key: SetupUiSessionKey): InavSection | undefined {
    if (
      this.coordinator.getSessionKey(key.sessionId)?.generation !==
      key.generation
    )
      return;
    const client = this.coordinator.getActiveMspClient(key.sessionId);
    if (!client) return;
    const cached = this.uidCache.get(client);
    return this.debt(
      client,
      key.generation,
      cached?.generation === key.generation ? cached.uid : undefined,
    )?.section;
  }

  async load(
    key: SetupUiSessionKey,
    section: InavSection,
    visible = () => true,
  ): Promise<InavEditorResult> {
    try {
      const captured = this.capture(key);
      return await this.schedule(captured.client, async () => {
        const check = () => {
          if (!visible()) throw new Blocked('INACTIVE');
          this.assertCurrent(key, captured);
        };
        check();
        let pending: { section: InavSection } | undefined;
        const snapshot = await this.exclusive(
          key,
          captured,
          'inav:read:' + section,
          async requester => {
            const uid = this.debtByUid.size
              ? await this.boardUid(key, captured, requester)
              : undefined;
            pending = this.debt(captured.client, key.generation, uid);
            return readInavConfiguration(section, requester, check);
          },
          check,
        );
        if (pending) this.reviewed.set(snapshot, pending);
        return { kind: 'LOADED', snapshot, pendingSection: pending?.section };
      });
    } catch (error) {
      return { kind: 'REJECTED', reason: reasonFor(error) };
    }
  }

  async save(
    key: SetupUiSessionKey,
    base: InavConfiguration,
    draft: InavConfiguration,
    confirmCurrent = false,
  ): Promise<InavEditorResult> {
    const ledger = new MutationLedger<string>();
    let connection: Connection | undefined;
    let uid: string | undefined;
    let dispatched = false;
    let stage = '';
    try {
      const captured = this.capture(key);
      connection = captured;
      const owner = this.owners.get(base);
      if (
        !isOwnedByConfigurationSession(base, key) ||
        owner?.client !== captured.client ||
        owner.epoch !== captured.epoch
      )
        throw new Blocked('SESSION');
      const writes = planInavWrites(base, draft);
      if (writes.length === 0 && !confirmCurrent)
        return { kind: 'NO_CHANGES', snapshot: base };
      if (this.pending.has(captured.client)) throw new Blocked('BUSY');
      const check = () => this.assertCurrent(key, captured);
      return await this.schedule(captured.client, async () => {
        const snapshot = await this.exclusive(
          key,
          captured,
          'inav:save:' + base.kind,
          async requester => {
            const read = () =>
              readInavConfiguration(base.kind, requester, check);
            const write = async (
              command: number,
              payload: Uint8Array,
              label: string,
            ) => {
              stage = label;
              check();
              const status = await requester.request(
                INAV_CONFIG.status,
                new Uint8Array(0),
                { wireFormat: 'v2' },
              );
              let armed: boolean;
              try {
                armed = inavIsArmed(status.payload);
              } catch {
                throw new Blocked('ARM_UNKNOWN');
              }
              if (armed) throw new Blocked('ARMED');
              check();
              dispatched = true;
              try {
                const ack = await requester.request(command, payload, {
                  wireFormat: 'v2',
                });
                if (ack.payload.length !== 0)
                  throw new Error('Unexpected SET acknowledgement');
              } catch (error) {
                if (definitelyRefused(error)) dispatched = false;
                throw error;
              }
              dispatched = false;
              if (command === INAV_CONFIG.eeprom) ledger.markPersisted();
              else ledger.acknowledge(label);
              check();
            };
            uid = await this.boardUid(key, captured, requester);
            const debt = this.debt(captured.client, key.generation, uid);
            if (
              (debt &&
                (debt.section !== base.kind ||
                  this.reviewed.get(base) !== debt)) ||
              (confirmCurrent && !debt)
            )
              throw new Blocked('REVIEW');
            if (!inavConfigEqual(await read(), base))
              throw new Blocked('STALE');
            for (const item of writes)
              await write(item.command, item.payload, item.stage);
            // A SET ACK alone cannot prove every field was accepted without normalization.
            stage = 'ram-readback';
            if (!inavConfigEqual(await read(), draft))
              throw new Blocked('STALE');
            await write(INAV_CONFIG.eeprom, new Uint8Array(0), 'eeprom');
            stage = 'flash-readback';
            const after = await read();
            if (!inavConfigEqual(after, draft)) throw new Blocked('STALE');
            return after;
          },
        );
        if (uid) this.debtByUid.delete(uid);
        this.debtByClient.delete(captured.client);
        return { kind: 'VERIFIED', snapshot };
      });
    } catch (error) {
      const stages = ledger.acknowledgedStages;
      if (connection && (dispatched || ledger.hasMutated || ledger.persisted)) {
        const debt = { section: base.kind };
        if (uid) this.debtByUid.set(uid, debt);
        else
          this.debtByClient.set(connection.client, {
            ...debt,
            generation: key.generation,
          });
      }
      if (ledger.persisted) return { kind: 'SAVED_UNVERIFIED', stages, stage };
      if (dispatched && stage === 'eeprom')
        return { kind: 'EEPROM_UNCONFIRMED', stages, stage };
      if (ledger.hasMutated) return { kind: 'RAM_PARTIAL', stages, stage };
      if (dispatched) return { kind: 'RAM_UNCONFIRMED', stages, stage };
      return { kind: 'REJECTED', reason: reasonFor(error) };
    }
  }
}
export const inavConfigurationController = new InavConfigurationController();
