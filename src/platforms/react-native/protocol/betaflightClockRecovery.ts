import {
  BoxIdsAcquisition,
  createMspOperationCoordinator,
  type MspRequester,
} from '../../../core';
import { decodeFcVersion } from '../../../core/protocol/msp/decoding/decodeFcVersion';
import type { MainTabKey } from '../../../navigation/tabs';
import {
  mspSessionCoordinator,
  type SetupUiSessionKey,
} from './MspSessionCoordinator';
import { setupAppStateTelemetryOwner } from './setupAppStateTelemetryOwner';
import {
  configurationBusyUntil,
  acquireMotorConfigurationInterlock,
} from './motorConfigurationInterlock';
import { isMotorTestSessionActive } from './motorTestCapability';
import { readConfigurationDisarmGuard } from './configurationDisarmGuard';
import {
  getBetaflightColdOwner,
  readBetaflightPending,
  withBetaflightClockRecovery,
} from './betaflightWriteJournal';
import type { PowerSessionCoordinator } from './PowerConfigurationController';

const EMPTY = new Uint8Array();
const YIELD_INSPECTION = new Error('Yield passive inspection to configuration');
const SECTIONS: Readonly<Record<string, MainTabKey>> = {
  adoption: 'SETUP',
  ports: 'PORTS',
  configuration: 'CONFIGURATIONS',
  power: 'POWER',
  gps: 'GPS',
  pid: 'PID',
  blackbox: 'BLACKBOX',
  boardAlignment: 'SETUP',
  receiver: 'RECEIVER',
  failsafe: 'FAILSAFE',
  ledStrip: 'LED',
  modes: 'MODES',
  osd: 'OSD',
  sensors: 'SENSORS',
  'motor-config': 'MOTORS',
  'motor-output-order': 'MOTORS',
  vtx: 'VTX',
  cli: 'CLI',
  restore: 'CLI',
};
const CHANGED =
  'تغيّرت الجلسة أو الشاشة أو المعاملة. افتح القسم مجددًا للتحقق.';
const UNSUPPORTED =
  'تعذّر إثبات حالة الساعة على هذا الإصدار من المتحكم. ما زالت حماية الحفظ مفعّلة.';
const NO_RESTART =
  'لم يثبت انقطاع تغذية المتحكم وإعادة تشغيله. أبقِ الصفحة مفتوحة، ثم افصل جميع مصادر تغذيته وأعد توصيله.';
const CLOCK_STILL_SET =
  'ما زالت ساعة المتحكم مضبوطة. لم يثبت حدوث إعادة التشغيل وقد يعيد GPS أو مصدر آخر ضبط الساعة. بقي الحفظ محميًا.';
const BUSY =
  'توجد عملية أخرى أو أن الاتصال غير جاهز. أعد المحاولة بعد انتهائها.';

function fail(message: string): never {
  throw new Error(message);
}

export interface BetaflightClockTicket {
  readonly section: string;
  readonly token: string;
  readonly tab: MainTabKey;
  readonly stage: 'PREPARE' | 'VERIFY' | 'UNSUPPORTED';
}

type Capture = {
  client: NonNullable<
    ReturnType<PowerSessionCoordinator['getActiveMspClient']>
  >;
  scheduler: NonNullable<
    ReturnType<PowerSessionCoordinator['getTelemetryScheduler']>
  >;
  epoch: number;
  target: string;
  minor: number;
  key: SetupUiSessionKey;
};
type Anchor = {
  uid: string;
  token: string;
  target: string;
  firmware: string;
  key: SetupUiSessionKey;
  clientId: number;
};
type Services = {
  coordinator: PowerSessionCoordinator;
  ready(): boolean;
  motorsActive(session: string): boolean;
  hasRecord(tab: MainTabKey): boolean;
  owner: typeof getBetaflightColdOwner;
  read: typeof readBetaflightPending;
  locked: typeof withBetaflightClockRecovery;
  now(): number;
};

// Only a matching pending section justifies contacting the board. This hint
// never grants access: the authoritative read takes the actual UID's lock.
function hasRecord(tab: MainTabKey) {
  try {
    const store = (
      globalThis as {
        localStorage?: {
          length: number;
          key(index: number): string | null;
          getItem(key: string): string | null;
        };
      }
    ).localStorage;
    if (!store) return false;
    for (let i = 0; i < store.length; i++) {
      const key = store.key(i);
      if (!key?.startsWith('fpv-arabic:pending-save:v1:BTFL:')) continue;
      const record = JSON.parse(store.getItem(key) ?? 'null');
      if (record && SECTIONS[record.section] === tab) return true;
    }
  } catch {
    return false;
  }
  return false;
}

async function firmwareName(r: MspRequester, minor: number, check: () => void) {
  const { payload } = await r.request(3, EMPTY, {
    wireFormat: 'v1',
    beforeFirstDispatch: check,
  });
  check();
  if (
    minor === 46 &&
    payload.length === 3 &&
    payload[0] === 4 &&
    payload[1] === 5 &&
    payload[2] === 2
  )
    return '4.5.2';
  const qualified =
    minor === 47 ? '2025.12.2' : minor === 48 ? '2026.6.2' : undefined;
  if (qualified) {
    try {
      // The strict decoder verifies both the numeric tuple and the full PString.
      if (decodeFcVersion(payload).versionString === qualified)
        return qualified;
    } catch {
      /* fail closed below */
    }
  }
  return fail(UNSUPPORTED);
}

// BF 4.5.2, 2025.12.2 and 2026.6.2 src/main/msp/msp.c: MSP_TX_INFO byte 1
// is 0/1 for unset/set, 0xff for an unsupported RTC. MSP_RTC returns a
// 9-byte UTC calendar when set, or a successful EMPTY frame when unset.
async function clockState(
  r: MspRequester,
  check: () => void,
): Promise<number | undefined> {
  const options = { wireFormat: 'v1' as const, beforeFirstDispatch: check };
  const flag = (await r.request(187, EMPTY, options)).payload;
  check();
  if (flag.length !== 2 || (flag[1] !== 0 && flag[1] !== 1))
    return fail(UNSUPPORTED);
  const clock = (await r.request(247, EMPTY, options)).payload;
  check();
  if (flag[1] === 0 && clock.length === 0) return undefined;
  if (flag[1] !== 1 || clock.length !== 9) return fail(UNSUPPORTED);
  const view = new DataView(clock.buffer, clock.byteOffset, clock.byteLength);
  const year = view.getUint16(0, true),
    month = clock[2],
    day = clock[3];
  const millis = view.getUint16(7, true);
  const stamp = Date.UTC(
    year,
    month - 1,
    day,
    clock[4],
    clock[5],
    clock[6],
    millis,
  );
  const date = new Date(stamp);
  if (
    year < 1970 ||
    month < 1 ||
    month > 12 ||
    date.getUTCMonth() !== month - 1 ||
    day < 1 ||
    date.getUTCDate() !== day ||
    clock[4] >= 24 ||
    clock[5] >= 60 ||
    clock[6] >= 60 ||
    millis >= 1000
  )
    return fail(UNSUPPORTED);
  return stamp;
}

export class BetaflightClockRecovery {
  private readonly tickets = new WeakMap<BetaflightClockTicket, Capture>();
  private readonly anchors = new Map<string, Anchor>();
  private readonly reviewed = new WeakMap<
    object,
    {
      uid: string;
      key: SetupUiSessionKey;
      epoch: number;
    }
  >();
  private readonly clientIds = new WeakMap<object, number>();
  private nextId = 0;
  constructor(private readonly env: Services) {}

  private capture(key: SetupUiSessionKey, visible: () => boolean): Capture {
    const c = this.env.coordinator,
      id = key.sessionId,
      identity = c.getIdentificationState(id);
    const client = c.getActiveMspClient(id),
      scheduler = c.getTelemetryScheduler(id);
    if (
      !visible() ||
      !this.env.ready() ||
      this.env.motorsActive(id) ||
      !client ||
      !scheduler ||
      c.getOwnershipState(id) !== 'ACTIVE' ||
      c.getMspRecoveryState(id) !== 'READY' ||
      c.getSessionKey(id)?.generation !== key.generation ||
      identity.status !== 'SUCCEEDED' ||
      identity.identity.firmware.identifier !== 'BTFL' ||
      identity.identity.apiVersion.apiVersionMajor !== 1
    )
      return fail(CHANGED);
    const board = identity.identity.board;
    const target = JSON.stringify([
      board.boardIdentifier,
      board.targetName,
      board.hardwareRevision,
      board.manufacturerId,
    ]);
    return {
      key,
      client,
      scheduler,
      epoch: client.getEpoch(),
      minor: identity.identity.apiVersion.apiVersionMinor,
      target:
        board.boardIdentifier &&
        board.targetName &&
        !identity.identity.boardInfoUnavailableReason
          ? target
          : '',
    };
  }

  private current(capture: Capture, visible: () => boolean) {
    const now = this.capture(capture.key, visible);
    if (
      now.client !== capture.client ||
      now.epoch !== capture.epoch ||
      now.target !== capture.target ||
      now.minor !== capture.minor
    )
      fail(CHANGED);
  }

  private async run<T>(
    capture: Capture,
    visible: () => boolean,
    work: (check: () => void) => Promise<T>,
  ): Promise<T> {
    const { key, client, scheduler } = capture;
    const check = () => this.current(capture, visible);
    check();
    const lease = acquireMotorConfigurationInterlock(client);
    try {
      const flow = createMspOperationCoordinator(
        client,
        scheduler,
        {
          captureCurrent: () =>
            this.env.coordinator.getSessionKey(key.sessionId),
        },
        {
          getContext: () => ({
            clientState:
              this.env.coordinator.getMspRecoveryState(key.sessionId) ??
              'DISCONNECTED',
            isArmed: false,
          }),
        },
      );
      const result = await flow.execute({
        id: 'bf-clock-recovery',
        sessionEffect: 'KEEP_SESSION',
        validate: state =>
          state.clientState === 'READY'
            ? { allowed: true }
            : { allowed: false, error: new Error(BUSY) },
        execute: async () => {
          check();
          return work(check);
        },
      });
      if (result.status === 'FAILED') throw result.error;
      if (result.status !== 'SUCCEEDED') return fail(CHANGED);
      return result.result;
    } finally {
      lease.release();
    }
  }

  async inspect(
    key: SetupUiSessionKey,
    tab: MainTabKey,
    visible: () => boolean,
  ): Promise<BetaflightClockTicket | undefined> {
    if (!visible() || (tab !== 'SETUP' && !this.env.hasRecord(tab))) return;
    const c = this.capture(key, visible);
    if (![46, 47, 48].includes(c.minor)) return;
    // A clean, already reviewed Setup has no recovery panel. Do not take the
    // configuration interlock for a redundant UID read: the next tab may
    // need that link for its first load. This hint never admits a write.
    const previous = this.reviewed.get(c.client);
    if (
      tab === 'SETUP' &&
      previous?.key.sessionId === key.sessionId &&
      previous.key.generation === key.generation &&
      previous.epoch === c.epoch &&
      this.env.owner(c.client) === previous.uid
    )
      return;
    const check = () => {
      this.current(c, visible);
      if (configurationBusyUntil(c.client)) throw YIELD_INSPECTION;
    };
    // These reads use the MSP FIFO and still validate the journal under its
    // board lock. They must not acquire the configuration interlock or pause
    // telemetry: a different page can start loading before a reply arrives.
    for (;;) {
      this.current(c, visible);
      const busy = configurationBusyUntil(c.client);
      if (busy) {
        await busy;
        continue;
      }
      try {
        check();

        const record = await this.env.read(c.client, check, tab === 'SETUP');
        check();
        if (!record || SECTIONS[record.section] !== tab) return;
        let stage: BetaflightClockTicket['stage'] = 'UNSUPPORTED';
        if (c.target) {
          try {
            stage = await this.env.locked(
              c.client,
              record.section,
              record.token,
              async ({ uid, requester }) => {
                const firmware = await firmwareName(requester, c.minor, check);
                await clockState(requester, check);
                const a = this.anchors.get(record.token);
                return a?.uid === uid &&
                  a.target === c.target &&
                  a.firmware === firmware
                  ? 'VERIFY'
                  : 'PREPARE';
              },
              check,
            );
          } catch (error) {
            if (error === YIELD_INSPECTION) throw error;
            check();
          }
        }
        const ticket = Object.freeze({
          section: record.section,
          token: record.token,
          tab,
          stage,
        });
        check();
        this.tickets.set(ticket, c);
        return ticket;
      } catch (error) {
        if (error !== YIELD_INSPECTION) throw error;
      }
    }
  }

  private getTicket(
    key: SetupUiSessionKey,
    ticket: BetaflightClockTicket,
    stage: BetaflightClockTicket['stage'],
  ) {
    const c = this.tickets.get(ticket);
    if (
      !c ||
      ticket.stage !== stage ||
      key.sessionId !== c.key.sessionId ||
      key.generation !== c.key.generation
    )
      return fail(CHANGED);
    return c;
  }

  private async disarm(
    r: MspRequester,
    c: Capture,
    check: () => void,
  ): Promise<() => void> {
    const mapping = await new BoxIdsAcquisition(r).acquire(
      { physicalGeneration: c.key.generation, mspEpoch: c.epoch },
      () => {
        check();
        return true;
      },
    );
    if (
      mapping.kind !== 'READY' ||
      !mapping.permanentIds.includes(0) ||
      new Set(mapping.permanentIds).size !== mapping.permanentIds.length
    ) {
      return fail('تعذّر التحقق من حالة التسليح.');
    }
    return readConfigurationDisarmGuard(
      r,
      mapping.permanentIds,
      check,
      reason =>
        new Error(
          reason === 'FC_ARMED'
            ? 'المتحكم مسلّح. أُوقف إجراء التحقق.'
            : 'تعذّر التحقق من حالة التسليح.',
        ),
    );
  }

  private clientId(client: object) {
    let id = this.clientIds.get(client);
    if (id === undefined) {
      id = ++this.nextId;
      this.clientIds.set(client, id);
    }
    return id;
  }

  async prepare(
    key: SetupUiSessionKey,
    ticket: BetaflightClockTicket,
    visible: () => boolean,
  ): Promise<void> {
    const c = this.getTicket(key, ticket, 'PREPARE');
    await this.run(c, visible, check =>
      this.env.locked(
        c.client,
        ticket.section,
        ticket.token,
        async ({ requester, uid }) => {
          const firmware = await firmwareName(requester, c.minor, check);
          const initial = await clockState(requester, check);
          const disarmed = await this.disarm(requester, c, check);
          disarmed();
          if (initial === undefined) {
            const time = this.env.now();
            const seconds = Math.floor(time / 1000);
            if (
              !Number.isSafeInteger(time) ||
              seconds <= 0 ||
              seconds > 0x7fffffff
            )
              return fail(UNSUPPORTED);
            const data = new Uint8Array(6),
              view = new DataView(data.buffer);
            view.setUint32(0, seconds, true);
            view.setUint16(4, time % 1000, true);
            const ack = await requester.request(246, data, {
              wireFormat: 'v1',
              beforeFirstDispatch: disarmed,
            });
            if (ack.payload.length) return fail(UNSUPPORTED);
            const actual = await clockState(requester, check);
            const end = this.env.now();
            if (
              actual === undefined ||
              actual < time - 1000 ||
              end < time ||
              actual > end + 1000
            )
              return fail(UNSUPPORTED);
          }
          check();
          this.anchors.set(ticket.token, {
            uid,
            token: ticket.token,
            target: c.target,
            firmware,
            key: { ...key },
            clientId: this.clientId(c.client),
          });
        },
        check,
      ),
    );
  }

  async verify(
    key: SetupUiSessionKey,
    ticket: BetaflightClockTicket,
    visible: () => boolean,
  ): Promise<void> {
    const c = this.getTicket(key, ticket, 'VERIFY');
    const verifiedUid = await this.run(c, visible, check =>
      this.env.locked(
        c.client,
        ticket.section,
        ticket.token,
        async ({ uid, requester, clearAfterVerifiedRestart }) => {
          const a = this.anchors.get(ticket.token);
          if (
            !a ||
            a.uid !== uid ||
            a.target !== c.target ||
            a.clientId === this.clientId(c.client) ||
            (a.key.sessionId === key.sessionId &&
              a.key.generation === key.generation)
          )
            return fail(NO_RESTART);
          if ((await firmwareName(requester, c.minor, check)) !== a.firmware)
            return fail(UNSUPPORTED);
          if ((await clockState(requester, check)) !== undefined)
            return fail(CLOCK_STILL_SET);
          const disarmed = await this.disarm(requester, c, check);
          disarmed();
          clearAfterVerifiedRestart();
          return uid;
        },
        check,
      ),
    );
    this.reviewed.set(c.client, {
      uid: verifiedUid,
      key: { ...key },
      epoch: c.epoch,
    });
    this.anchors.delete(ticket.token);
  }
}

export const betaflightClockRecovery = new BetaflightClockRecovery({
  coordinator: mspSessionCoordinator,
  ready: () => setupAppStateTelemetryOwner.getPhase() === 'ACTIVE',
  motorsActive: isMotorTestSessionActive,
  hasRecord,
  owner: getBetaflightColdOwner,
  read: readBetaflightPending,
  locked: withBetaflightClockRecovery,
  now: Date.now,
});
