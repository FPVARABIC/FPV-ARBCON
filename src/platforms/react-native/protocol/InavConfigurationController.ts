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
import { createBoardSaveJournal } from './boardSaveJournal';
import { createInavColdBaseline } from './inavColdBaseline';
import {
  InavColdStartRequired,
  type InavColdBaseline,
} from './inavColdBaselineGuard';
import {
  BoardSaveJournalError,
  type BoardSaveJournal,
  type BoardSaveRecord,
} from './boardSaveJournalTypes';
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
  | 'COLD_START'
  | 'BOARD_ID'
  | 'JOURNAL'
  | 'REVIEW'
  | 'FAILED';
export type InavEditorResult =
  | {
      kind: 'LOADED' | 'VERIFIED' | 'NO_CHANGES';
      snapshot: InavConfiguration;
      pendingSection?: InavSection;
      writeBlocked?: 'BOARD_ID' | 'JOURNAL' | 'COLD_START';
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
  if (error instanceof InavColdStartRequired) return 'COLD_START';
  if (
    error instanceof Blocked ||
    error instanceof InavConfigurationError ||
    error instanceof BoardSaveJournalError
  )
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
  private readonly journal: BoardSaveJournal;
  private readonly coldBaseline?: InavColdBaseline;
  private readonly reviewed = new WeakMap<InavConfiguration, string>();
  private readonly uidCache = new WeakMap<
    Client,
    { epoch: number; generation: number; uid?: string }
  >();
  private readonly pending = new WeakMap<Client, Promise<void>>();

  constructor(
    options: ModesConfigurationControllerOptions & {
      journal?: BoardSaveJournal;
      coldBaseline?: InavColdBaseline;
    } = {},
  ) {
    this.journal = options.journal ?? createBoardSaveJournal();
    this.coldBaseline = options.coldBaseline ?? createInavColdBaseline();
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
    let validReplySize = true;
    try {
      const { payload } = await requester.request(
        INAV_CONFIG.uid,
        new Uint8Array(0),
        { wireFormat: 'v2' },
      );
      validReplySize = payload.length === 12;
      if (
        validReplySize &&
        !payload.every(b => b === 0) &&
        !payload.every(b => b === 255)
      )
        uid =
          'INAV:' +
          Array.from(payload, b => b.toString(16).padStart(2, '0')).join('');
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
    if (!uid && validReplySize)
      uid = this.journal.sessionKeyWithoutUid?.(
        captured.client,
        key.generation,
      );
    this.uidCache.set(captured.client, {
      epoch: captured.epoch,
      generation: key.generation,
      uid,
    });
    return uid;
  }

  private readPending(
    uid: string,
  ): (BoardSaveRecord & { section: InavSection }) | undefined {
    const record = this.journal.read(uid);
    if (!record) return;
    const { section, token } = record;
    if (
      section !== 'CONFIGURATIONS' &&
      section !== 'PORTS' &&
      section !== 'MODES'
    )
      throw new BoardSaveJournalError();
    return { section, token };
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
    if (
      !cached?.uid ||
      cached.generation !== key.generation ||
      cached.epoch !== client.getEpoch()
    )
      return;
    try {
      // The link may be recovering after an ACK loss. A known board's review
      // notice can still be displayed while the asynchronous read is pending.
      return this.readPending(cached.uid)?.section;
    } catch {
      return;
    }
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
        let pending: ReturnType<InavConfigurationController['readPending']>;
        let writeBlocked: 'JOURNAL' | 'BOARD_ID' | 'COLD_START' | undefined;
        const snapshot = await this.exclusive(
          key,
          captured,
          'inav:read:' + section,
          async requester => {
            const uid = await this.boardUid(key, captured, requester);
            if (uid) {
              try {
                pending = this.readPending(uid);
                const guard = this.coldBaseline;
                if (guard && !guard.hasBaseline(uid)) {
                  const known = await this.journal.withLock(uid, () =>
                    guard.observe(
                      uid,
                      captured.client,
                      key.generation,
                      requester,
                      check,
                    ),
                  );
                  if (!known) writeBlocked = 'COLD_START';
                }
              } catch (error) {
                if (!(error instanceof BoardSaveJournalError)) throw error;
                writeBlocked = 'JOURNAL';
              }
            } else {
              writeBlocked = 'BOARD_ID';
            }
            return readInavConfiguration(section, requester, check);
          },
          check,
        );
        if (pending) this.reviewed.set(snapshot, pending.token);
        return {
          kind: 'LOADED',
          snapshot,
          pendingSection: pending?.section,
          writeBlocked,
        };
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
    let dispatched = false;
    let stage = '';
    try {
      const captured = this.capture(key);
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
            const uid = await this.boardUid(key, captured, requester);
            if (!uid) throw new Blocked('BOARD_ID');
            return this.journal.withLock(uid, async () => {
              check();
              const debt = this.readPending(uid);
              if (
                (debt &&
                  (!confirmCurrent ||
                    debt.section !== base.kind ||
                    this.reviewed.get(base) !== debt.token)) ||
                (confirmCurrent && !debt)
              )
                throw new Blocked('REVIEW');
              const guard = this.coldBaseline;
              const known = await guard?.observe(
                uid,
                captured.client,
                key.generation,
                requester,
                check,
              );
              if (guard) {
                if (!known) throw new InavColdStartRequired();
                await guard.verify(uid, known, requester, check, debt?.section);
              }
              let transaction: BoardSaveRecord | undefined;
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
                // Persist intent BEFORE the first command can be put on the wire.
                // A reload can interrupt execution without running a catch/finally.
                if (!transaction)
                  transaction = this.journal.record(uid, base.kind);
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
                return transaction.token;
              };
              try {
                if (!inavConfigEqual(await read(), base))
                  throw new Blocked('STALE');
                for (const item of writes)
                  await write(item.command, item.payload, item.stage);
                // A SET ACK alone cannot prove every field was accepted without normalization.
                stage = 'ram-readback';
                if (!inavConfigEqual(await read(), draft))
                  throw new Blocked('STALE');
                if (guard && known)
                  await guard.verify(uid, known, requester, check, base.kind);
                const persistedToken = await write(
                  INAV_CONFIG.eeprom,
                  new Uint8Array(0),
                  'eeprom',
                );
                stage = 'flash-readback';
                const after = await read();
                if (!inavConfigEqual(after, draft)) throw new Blocked('STALE');
                check();
                if (guard && known) await guard.saved(uid, known, after, check);
                this.journal.clear(uid, persistedToken);
                return after;
              } catch (error) {
                // A definitive refusal of the first mutation leaves RAM untouched.
                // If this was recovery, retain the original obligation even then.
                if (
                  transaction &&
                  !debt &&
                  !dispatched &&
                  !ledger.hasMutated &&
                  !ledger.persisted
                )
                  this.journal.clear(uid, transaction.token);
                throw error;
              }
            });
          },
        );
        return { kind: 'VERIFIED', snapshot };
      });
    } catch (error) {
      const stages = ledger.acknowledgedStages;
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
