import { Alert } from 'react-native';
import type { MspRequester } from '../../../core/protocol/msp/identification/MspIdentificationService';
import type { MspRequestOptions } from '../../../core/protocol/mspClient';
import {
  betaflightPersistenceEffect,
  MSP2_COMMON_SERIAL_CONFIG,
  MSP2_GET_TEXT,
  MSP_BATTERY_CONFIG,
  MSP_BOXIDS,
  MSP_FC_VERSION,
  MSP_FEATURE_CONFIG,
  MSP_STATUS_EX,
  MSP_TX_INFO,
} from '../../../core/protocol/msp/commands/mspCommands';
import { decodeSerialPorts } from '../../../core/protocol/msp/decoding/decodeSerialPorts';
import { createBoardSaveJournal } from './boardSaveJournal.web';
import {
  BoardSaveJournalError,
  type BoardSaveJournal,
  type BoardSaveRecord,
  type BetaflightPendingChanges,
} from './boardSaveJournalTypes';

type Reading = BetaflightPendingChanges['reads'][number];
type Write = BetaflightPendingChanges['writes'][number];
const EMPTY = new Uint8Array();
const MSP_UID = 160;
const uncertain = 'تعذّر التحقق من سجل الحفظ أو هوية المتحكم. أُوقفت الكتابة.';
const busy = 'هناك عملية إعداد أخرى قيد التنفيذ على هذا المتحكم.';
const groups: Record<string, string> = {
  adoption: 'الإعداد',
  ports: 'المنافذ',
  configuration: 'الإعدادات العامة',
  power: 'الطاقة',
  gps: 'GPS',
  pid: 'معاملات PID',
  blackbox: 'الصندوق الأسود',
  boardAlignment: 'محاذاة اللوحة',
  receiver: 'المستقبل',
  failsafe: 'أمان الانقطاع',
  ledStrip: 'شريط الإضاءة',
  modes: 'الأوضاع',
  osd: 'شاشة العرض',
  sensors: 'الحساسات',
  'motor-config': 'إعدادات المحركات',
  'motor-output-order': 'ترتيب المخارج',
  vtx: 'مرسل الفيديو',
  cli: 'CLI',
  restore: 'استعادة النسخة الاحتياطية',
};
const storage = createBoardSaveJournal();
function notifyJournal() {
  if (
    typeof window !== 'undefined' &&
    typeof window.dispatchEvent === 'function'
  )
    window.dispatchEvent(new Event('fpv-betaflight-save-journal'));
}
const journals = new WeakMap<MspRequester, BoardSaveJournal>();
// A persistent UID marker cannot certify what a previous application changed
// after it owned the transport. Only the post-cold client in this document is
// admitted; losing the physical connection or MSP epoch invalidates that proof.
const owners = new WeakMap<
  MspRequester,
  { uid: string; epoch: number | undefined }
>();
const epochOf = (client: MspRequester) =>
  (client as MspRequester & { getEpoch?(): number }).getEpoch?.();
function ownsColdBoard(client: MspRequester, uid: string): boolean {
  const owner = owners.get(client);
  return owner?.uid === uid && owner.epoch === epochOf(client);
}

function hex(value: Uint8Array): string {
  return Array.from(value, b => b.toString(16).padStart(2, '0')).join('');
}
function bytes(encoded: string): Uint8Array {
  return Uint8Array.from(encoded.match(/../g) ?? [], b => parseInt(b, 16));
}
function blocked(message: string): never {
  Alert.alert('تعذّر بدء الحفظ', message);
  throw new Error(message);
}
async function boardId(
  client: MspRequester,
  check?: () => void,
  quiet = false,
): Promise<string> {
  check?.();
  const { payload } = await client.request(MSP_UID, EMPTY, {
    wireFormat: 'v1',
    beforeFirstDispatch: check,
  });
  check?.();
  if (
    payload.length !== 12 ||
    payload.every(b => b === 0) ||
    payload.every(b => b === 255)
  ) {
    if (quiet) throw new Error(uncertain);
    return blocked(uncertain);
  }
  return 'BTFL:' + hex(payload);
}
function guardError(error: unknown): never {
  if (error instanceof BoardSaveJournalError)
    return blocked(error.reason === 'BUSY' ? busy : uncertain);
  throw error;
}
const readable = new Set<number>([
  MSP2_COMMON_SERIAL_CONFIG,
  MSP_FEATURE_CONFIG,
  MSP2_GET_TEXT,
  MSP_BATTERY_CONFIG,
]);
const qualificationKey = (uid: string) => 'qualified-v1:' + uid;
const isHex = (s: unknown): s is string =>
  typeof s === 'string' && /^(?:[a-f0-9]{2})*$/.test(s);
function validate(record: BoardSaveRecord): BetaflightPendingChanges {
  const changes = record.betaflight;
  if (
    !changes ||
    !Object.hasOwn(groups, record.section) ||
    !Array.isArray(changes.writes) ||
    (record.section !== 'adoption' && !changes.writes.length) ||
    !Array.isArray(changes.reads) ||
    typeof changes.completePreimage !== 'boolean' ||
    changes.writes.some(
      w => !w || !Number.isInteger(w.command) || !isHex(w.payload),
    ) ||
    changes.reads.some(
      r =>
        !r ||
        !readable.has(r.command) ||
        !isHex(r.payload) ||
        !isHex(r.value) ||
        (r.wireFormat !== 'v1' && r.wireFormat !== 'v2'),
    )
  )
    return blocked(uncertain);
  return changes;
}
function key(command: number, payload = '') {
  return command + ':' + payload;
}

// Only qualified, whole-field preimages may automatically discharge a debt.
// Profile-indexed data, compound setters and CLI text require original-section review.
function preimageKeys(w: Write): string[] | undefined {
  const effect = betaflightPersistenceEffect(w.command);
  if (effect === 'ports')
    return [key(MSP2_COMMON_SERIAL_CONFIG), key(MSP_FEATURE_CONFIG)];
  if (effect === 'features') return [key(MSP_FEATURE_CONFIG)];
  if (effect === 'battery') return [key(MSP_BATTERY_CONFIG)];
  if (effect === 'text' && w.payload.length >= 4) {
    const selector = w.payload.slice(0, 2);
    // 1/2: pilot and craft. PID/rate names depend on the active profile.
    if (selector === '01' || selector === '02')
      return [key(MSP2_GET_TEXT, selector)];
  }
  return undefined;
}
function expectedReads(changes: BetaflightPendingChanges): boolean {
  const indexed = new Map(
    changes.reads.map(r => [key(r.command, r.payload), r]),
  );
  return changes.writes.every(w =>
    preimageKeys(w)?.every(id => indexed.has(id)),
  );
}
async function readAnchor(
  client: MspRequester,
  check?: () => void,
): Promise<Reading[]> {
  check?.();
  const serial = (
    await client.request(MSP2_COMMON_SERIAL_CONFIG, EMPTY, {
      wireFormat: 'v2',
      beforeFirstDispatch: check,
    })
  ).payload;
  check?.();
  const features = (
    await client.request(MSP_FEATURE_CONFIG, EMPTY, {
      wireFormat: 'v1',
      beforeFirstDispatch: check,
    })
  ).payload;
  check?.();
  const ports = decodeSerialPorts(serial),
    count = serial[0];
  if (
    !count ||
    count !== ports.length ||
    (serial.length - 1) % count ||
    new Set(ports.map(port => port.identifier)).size !== count ||
    features.length !== 4
  )
    return blocked(uncertain);
  return [
    {
      command: MSP2_COMMON_SERIAL_CONFIG,
      payload: '',
      wireFormat: 'v2',
      value: hex(serial),
    },
    {
      command: MSP_FEATURE_CONFIG,
      payload: '',
      wireFormat: 'v1',
      value: hex(features),
    },
  ];
}
async function certify(
  client: MspRequester,
  journal: BoardSaveJournal,
  uid: string,
  check?: () => void,
): Promise<void> {
  const reads = await readAnchor(client, check);
  check?.();
  journal.record(qualificationKey(uid), 'verified-cold-boot', {
    writes: [],
    reads,
    completePreimage: true,
  });
}
async function anchorMatches(
  client: MspRequester,
  qualified: BoardSaveRecord,
  check?: () => void,
): Promise<boolean> {
  const expected = qualified.betaflight?.reads;
  if (expected?.length !== 2) return false;
  const actual = await readAnchor(client, check);
  return actual.every(
    (r, i) =>
      expected[i].command === r.command &&
      expected[i].value === r.value &&
      expected[i].wireFormat === r.wireFormat &&
      expected[i].payload === '',
  );
}
async function remaining(
  client: MspRequester,
  journal: BoardSaveJournal,
  uid: string,
  check?: () => void,
  ensureAdoption = true,
  onChange?: () => void,
): Promise<BoardSaveRecord | undefined> {
  check?.();
  const record = journal.read(uid);
  // A previous configurator may have left unjournaled changes in live RAM.
  // A first connection (or erased storage) therefore begins read-only.
  const qualified = journal.read(qualificationKey(uid));
  if (qualified && qualified.section !== 'verified-cold-boot')
    return blocked(uncertain);
  const createAdoption = () => {
    const adoption = journal.record(uid, 'adoption', {
      writes: [],
      reads: [],
      completePreimage: false,
    });
    onChange?.();
    return adoption;
  };
  if (!record) {
    if (!ensureAdoption) return;
    if (
      qualified &&
      ownsColdBoard(client, uid) &&
      (await anchorMatches(client, qualified, check))
    )
      return;
    return createAdoption();
  }
  const changes = validate(record);
  if (record.section === 'adoption' || !qualified) return record;
  if (!changes.completePreimage || !expectedReads(changes)) return record;
  let restored = true;
  for (const r of changes.reads) {
    const response = await client.request(r.command, bytes(r.payload), {
      wireFormat: r.wireFormat,
      beforeFirstDispatch: check,
    });
    check?.();
    if (hex(response.payload) !== r.value) restored = false;
  }
  // Retain the original token across loss of port ownership, even if this
  // particular preimage matches. A previous client could have changed other fields.
  if (!restored || !ownsColdBoard(client, uid)) return record;
  if (ensureAdoption && !(await anchorMatches(client, qualified, check)))
    return createAdoption();
  journal.clear(uid, record.token);
  onChange?.();
  return;
}
function otherEditor(record: BoardSaveRecord): never {
  if (record.section === 'adoption')
    return blocked(
      'يلزم التحقق من إعادة تشغيل هذه اللوحة قبل أول كتابة. افتح مراجعة الحفظ في شاشة الإعداد واتبع خطوات التحقق من فصل التغذية.',
    );
  const cold = record.betaflight?.completePreimage
    ? 'يمكن إعادة تشغيل المتحكم بعد فصل تغذيته ثم التحقق من عودة القيم الأصلية.'
    : '';
  return blocked(
    'يوجد تعديل سابق في قسم «' +
      groups[record.section] +
      '» قد يكون وصل إلى ذاكرة المتحكم. ' +
      (record.section === 'restore'
        ? 'أعد الاتصال وافتح مراجعة الحفظ في قسم CLI. '
        : 'افتح القسم الأصلي لمراجعة التعديل. ') +
      cold,
  );
}

export function attachBetaflightWriteJournal(
  client: MspRequester,
  journal = storage,
): void {
  const admitted = new WeakSet<MspRequestOptions>();
  journals.set(client, journal);
  client.configurationWriteFence = {
    assertRequest(command, options) {
      if (
        betaflightPersistenceEffect(command) !== 'none' &&
        !admitted.has(options)
      ) {
        throw new Error(uncertain);
      }
    },
    async run(section, operation) {
      const uid = await boardId(client);
      let changed = false;
      try {
        return await journal.withLock(uid, async () => {
          const pending = await remaining(
            client,
            journal,
            uid,
            undefined,
            true,
            () => {
              changed = true;
            },
          );
          if (pending) return otherEditor(pending);
          const observed = new Map<string, Reading>();
          const original = new Map<string, Reading>();
          const written = new Map<string, Write>();
          let complete = true;
          let record: BoardSaveRecord | undefined;
          let active = true;
          const stillOwned = () => {
            if (
              !active ||
              !ownsColdBoard(client, uid) ||
              journal.read(uid)?.token !== record?.token
            )
              throw new Error(uncertain);
          };
          try {
            return await operation({
              completeObservedCalibration() {
                if (
                  record &&
                  record.betaflight?.writes.every(
                    w =>
                      betaflightPersistenceEffect(w.command) === 'calibration',
                  )
                ) {
                  journal.clear(uid, record.token);
                  record = undefined;
                }
              },
              async request(command, payload, options) {
                if (!active) throw new Error(uncertain);
                const effect = betaflightPersistenceEffect(command);
                const scoped = { ...options };
                admitted.add(scoped);
                if (effect === 'globalCommit') {
                  const prior = scoped.beforeFirstDispatch;
                  scoped.beforeFirstDispatch = () => {
                    prior?.();
                    stillOwned();
                  };
                }
                if (effect !== 'none' && effect !== 'globalCommit') {
                  const w = { command, payload: hex(payload) };
                  const before = scoped.beforeFirstDispatch;
                  scoped.beforeFirstDispatch = () => {
                    before?.();
                    stillOwned();
                    if (!Object.hasOwn(groups, section))
                      throw new Error(uncertain);
                    const keys = preimageKeys(w);
                    if (!keys) complete = false;
                    for (const id of keys ?? []) {
                      const read = observed.get(id);
                      if (!read) complete = false;
                      else if (!original.has(id)) original.set(id, read);
                    }
                    written.set(key(w.command, w.payload), w);
                    changed = true;
                    record = journal.record(uid, section, {
                      writes: [...written.values()],
                      reads: [...original.values()],
                      completePreimage: complete,
                    });
                  };
                }
                try {
                  const frame = await client.request(command, payload, scoped);
                  if (readable.has(command)) {
                    const request = hex(payload);
                    // Keep only structurally qualified inputs used by the public editors.
                    const valid =
                      command === MSP2_GET_TEXT
                        ? payload.length === 1 &&
                          frame.payload[0] === payload[0] &&
                          frame.payload.length === (frame.payload[1] ?? -3) + 2
                        : command === MSP_FEATURE_CONFIG
                        ? frame.payload.length === 4
                        : command === MSP_BATTERY_CONFIG
                        ? frame.payload.length === 13
                        : frame.payload.length > 0;
                    if (valid && options.wireFormat !== 'v2-over-v1')
                      observed.set(key(command, request), {
                        command,
                        payload: request,
                        wireFormat: options.wireFormat,
                        value: hex(frame.payload),
                      });
                  }
                  if (effect === 'globalCommit' && record) {
                    if (frame.payload.length) throw new Error(uncertain);
                    if (
                      record.betaflight?.writes.some(w => {
                        const setting = betaflightPersistenceEffect(w.command);
                        return setting === 'ports' || setting === 'features';
                      })
                    ) {
                      const token = record.token;
                      await certify(client, journal, uid, () => {
                        if (journal.read(uid)?.token !== token)
                          throw new Error(uncertain);
                      });
                    }
                    journal.clear(uid, record.token);
                    record = undefined;
                  }
                  return frame;
                } finally {
                  admitted.delete(scoped);
                }
              },
            });
          } finally {
            active = false;
          }
        });
      } catch (error) {
        return guardError(error);
      } finally {
        if (changed) notifyJournal();
      }
    },
  };
}
// Passive display hint only. Saves always acquire the board lock and check
// the on-board anchor. A missing marker, debt, or lost epoch needs inspection.
export function getBetaflightColdOwner(
  client: MspRequester,
): string | undefined {
  const owner = owners.get(client);
  const journal = journals.get(client);
  if (!owner || owner.epoch !== epochOf(client) || !journal) return;
  try {
    if (
      !journal.read(owner.uid) &&
      journal.read(qualificationKey(owner.uid))?.section ===
        'verified-cold-boot'
    )
      return owner.uid;
  } catch {
    // Fall back to the normal inspection when storage is unavailable.
  }
}

export async function readBetaflightPending(
  client: MspRequester,
  check?: () => void,
  ensureAdoption = false,
): Promise<BoardSaveRecord | undefined> {
  const journal = journals.get(client);
  if (!journal) return;
  const uid = await boardId(client, check, true);
  let changed = false;
  try {
    return await journal.withLock(uid, () =>
      remaining(client, journal, uid, check, ensureAdoption, () => {
        changed = true;
      }),
    );
  } finally {
    if (changed) notifyJournal();
  }
}
// The recovery operation can establish/observe a volatile clock witness. It
// cannot issue a configuration setter, EEPROM write, reboot or CLI command.
export async function withBetaflightClockRecovery<T>(
  client: MspRequester,
  section: string,
  token: string,
  operation: (context: {
    requester: MspRequester;
    uid: string;
    clearAfterVerifiedRestart: () => void;
  }) => Promise<T>,
  check?: () => void,
): Promise<T> {
  const journal = journals.get(client);
  if (!journal) throw new Error(uncertain);
  const uid = await boardId(client, check);
  let cleared = false;
  try {
    return await journal.withLock(uid, async () => {
      const current = () => {
        check?.();
        const pending = journal.read(uid);
        if (!pending || pending.section !== section || pending.token !== token)
          throw new Error(uncertain);
        validate(pending);
      };
      current();
      let wroteClock = false,
        readClock = false,
        discharge = false,
        active = true;
      const requester: MspRequester = {
        async request(command, payload, options) {
          if (!active) throw new Error(uncertain);
          if (command === 246) {
            if (
              wroteClock ||
              discharge ||
              !options.beforeFirstDispatch ||
              payload.length !== 6
            )
              throw new Error(uncertain);
            wroteClock = true;
          } else if (
            (command !== 247 &&
              command !== MSP_TX_INFO &&
              command !== MSP_FC_VERSION &&
              command !== MSP_BOXIDS &&
              command !== MSP_STATUS_EX) ||
            payload.length
          ) {
            throw new Error(uncertain);
          }
          const prior = options.beforeFirstDispatch;
          const frame = await client.request(command, payload, {
            ...options,
            beforeFirstDispatch: () => {
              if (!active) throw new Error(uncertain);
              current();
              prior?.();
            },
          });
          if (command === 247) readClock = true;
          return frame;
        },
      };
      try {
        const result = await operation({
          uid,
          requester,
          clearAfterVerifiedRestart: () => {
            if (!active || wroteClock || !readClock) throw new Error(uncertain);
            discharge = true;
          },
        });
        if (discharge) {
          current();
          await certify(client, journal, uid, current);
          current();
          journal.clear(uid, token);
          owners.set(client, { uid, epoch: epochOf(client) });
          cleared = true;
        }
        return result;
      } finally {
        active = false;
      }
    });
  } finally {
    if (cleared) notifyJournal();
  }
}

export type BetaflightRawLease = ((result?: 'uncertain' | 'clean') => void) & {
  beforeMutation?(): void;
  pendingRaw?: boolean;
};
export async function acquireBetaflightRawLease(
  client: MspRequester,
  section: 'cli' | 'restore' = 'cli',
  reviewInterruptedRaw = false,
): Promise<BetaflightRawLease> {
  const uid = await boardId(client);
  return new Promise((resolve, reject) => {
    let changed = false;
    storage
      .withLock(uid, async () => {
        const pending = await remaining(
          client,
          storage,
          uid,
          undefined,
          true,
          () => {
            changed = true;
          },
        );
        if (pending) {
          if (!ownsColdBoard(client, uid)) return otherEditor(pending);
          if (
            section !== 'cli' ||
            (pending.section !== 'cli' && pending.section !== 'restore')
          )
            return otherEditor(pending);
          if (!reviewInterruptedRaw) {
            throw Object.assign(
              new Error('يحتاج تعديل سابق عبر الطرفية إلى مراجعة صريحة.'),
              { code: 'RAW_REVIEW_REQUIRED' },
            );
          }
        }
        return new Promise<void>(finish => {
          let record: BoardSaveRecord | undefined = pending,
            ended = false;
          const release: BetaflightRawLease = result => {
            if (ended) return;
            ended = true;
            try {
              if (record && result === 'clean') {
                storage.clear(uid, record.token);
                changed = true;
              }
            } finally {
              finish();
            }
          };
          release.pendingRaw = !!pending;
          release.beforeMutation = () => {
            if (
              ended ||
              !ownsColdBoard(client, uid) ||
              storage.read(uid)?.token !== record?.token
            )
              throw new Error(uncertain);
            changed = true;
            record ??= storage.record(uid, section, {
              writes: [{ command: -1, payload: '' }],
              reads: [],
              completePreimage: false,
            });
          };
          resolve(release);
        });
      })
      .catch(reject)
      .finally(() => {
        if (changed) notifyJournal();
      });
  });
}
