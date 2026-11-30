import { Alert } from 'react-native';
import type { MspRequester } from '../../../core/protocol/msp/identification/MspIdentificationService';
import type { MspRequestOptions } from '../../../core/protocol/mspClient';
import { createBoardSaveJournal } from './boardSaveJournal';
import {
  attachBetaflightWriteJournal,
  getBetaflightColdOwner,
  readBetaflightPending,
  withBetaflightClockRecovery,
} from './betaflightWriteJournal.web';

jest.spyOn(Alert, 'alert').mockImplementation(() => {});
const EMPTY = new Uint8Array();
const opts = { wireFormat: 'v1' } as const;
const serialRead = 0x1009,
  serialSet = 0x100a,
  featureRead = 36,
  eeprom = 250;
class Board implements MspRequester {
  configurationWriteFence?: MspRequester['configurationWriteFence'];
  epoch = 0;
  getEpoch() {
    return this.epoch;
  }
  serial = [52, 0];
  features = [0, 0, 0, 0];
  name = [1, 0];
  cold = [52, 0];
  calls: number[] = [];
  failAfterMutation = false;
  constructor(readonly id: number) {}
  async request(
    command: number,
    value: Uint8Array,
    options: MspRequestOptions,
  ) {
    this.configurationWriteFence?.assertRequest(command, options);
    options.beforeFirstDispatch?.();
    this.calls.push(command);
    if (command === serialSet) {
      this.serial = Array.from(value);
      if (this.failAfterMutation) throw new Error('lost acknowledgement');
    }
    if (command === eeprom) this.cold = [...this.serial];
    if (command === 0x3007) {
      this.name = Array.from(value);
      if (this.failAfterMutation) throw new Error('lost name ACK');
    }
    const bytes =
      command === 0x3006
        ? this.name
        : command === 160
        ? [this.id, ...Array(11).fill(0)]
        : command === featureRead
        ? this.features
        : command === serialRead
        ? [1, ...this.serial, 0, 0, 0, 0, 0, 0, 0]
        : [];
    return {
      command,
      wireFormat: options.wireFormat,
      payload: Uint8Array.from(bytes),
      protocolVersion: 'v1',
      direction: 'response',
      flags: 0,
    } as const;
  }
}
async function ports(board: Board, interrupt: boolean) {
  return board.configurationWriteFence!.run('ports', async requester => {
    await requester.request(serialRead, EMPTY, opts);
    await requester.request(featureRead, EMPTY, opts);
    await requester.request(serialSet, Uint8Array.of(52, 1), opts);
    if (interrupt) throw new Error('armed state changed');
    await requester.request(eeprom, EMPTY, opts);
  });
}
async function name(board: Board) {
  return board.configurationWriteFence!.run(
    'configuration',
    async requester => {
      await requester.request(0x3006, Uint8Array.of(1), opts);
      await requester.request(0x3007, Uint8Array.of(1, 1, 65), opts);
      await requester.request(eeprom, EMPTY, opts);
    },
  );
}

// The recovery controller separately tests the physical RTC proof. Model its
// successful callback here to exercise transactions on a qualified live client.
async function qualify(board: Board, journal = createBoardSaveJournal()) {
  attachBetaflightWriteJournal(board, journal);
  const pending = await readBetaflightPending(board, undefined, true);
  if (!pending) throw new Error('missing board qualification ticket');
  await withBetaflightClockRecovery(
    board,
    pending.section,
    pending.token,
    async ({ requester, clearAfterVerifiedRestart }) => {
      await requester.request(247, EMPTY, opts);
      clearAfterVerifiedRestart();
    },
  );
  board.calls.length = 0;
}

test.each([false, true])(
  'abandoned ports cannot be committed by a name-only save (lost SET ACK: %s)',
  async lost => {
    const journal = createBoardSaveJournal();
    const a = new Board(1),
      b = new Board(2);
    await qualify(a, journal);
    a.failAfterMutation = lost;
    await expect(ports(a, true)).rejects.toThrow();
    expect(a.serial).toEqual([52, 1]);
    expect(a.cold).toEqual([52, 0]);
    // A fresh client has no process-local transaction token and sees the same board RAM.
    const reopened = new Board(1);
    reopened.serial = [...a.serial];
    attachBetaflightWriteJournal(reopened, journal);
    await expect(name(reopened)).rejects.toThrow('تعديل سابق');
    expect(reopened.calls).toEqual([160, serialRead, featureRead]);
    await expect(reopened.request(eeprom, EMPTY, opts)).rejects.toThrow();
    await expect(reopened.request(205, EMPTY, opts)).rejects.toThrow();
    await qualify(b, journal);
    await name(b);
    expect(b.calls).toEqual([
      160,
      serialRead,
      featureRead,
      0x3006,
      0x3007,
      eeprom,
    ]);
    reopened.serial = [...a.cold];
    reopened.features[0] = 1;
    await expect(name(reopened)).rejects.toThrow('تعديل سابق');
    reopened.features = [...a.features];
    await expect(name(reopened)).rejects.toThrow('تعديل سابق');
    await qualify(reopened, journal);
    await name(reopened);
    expect(reopened.calls.slice(-2)).toEqual([0x3007, eeprom]);
    expect(reopened.cold).toEqual([52, 0]);
  },
);

test('completed normal port save releases the fence for other configuration writers', async () => {
  const board = new Board(4);
  await qualify(board);
  await ports(board, false);
  expect(board.cold).toEqual([52, 1]);
  await name(board);
  expect(board.calls.slice(-6)).toEqual([
    160,
    serialRead,
    featureRead,
    0x3006,
    0x3007,
    eeprom,
  ]);
});

test('absence of reliable UID blocks mutation and leaves reads available', async () => {
  const board = new Board(0);
  attachBetaflightWriteJournal(board, createBoardSaveJournal());
  await expect(ports(board, false)).rejects.toThrow('هوية');
  await board.request(serialRead, EMPTY, opts);
  expect(board.calls).toEqual([160, serialRead]);
});

test('a prior same-board raw/other writer lock blocks before any SET', async () => {
  const journal = createBoardSaveJournal(),
    board = new Board(1);
  await qualify(board, journal);
  await journal.withLock('BTFL:01' + '00'.repeat(11), async () => {
    await expect(name(board)).rejects.toThrow('عملية إعداد أخرى');
  });
  expect(board.calls).toEqual([160]);
});

test('a lost first name SET ACK cannot be persisted by a later ports save after reload', async () => {
  const journal = createBoardSaveJournal(),
    board = new Board(8);
  await qualify(board, journal);
  board.failAfterMutation = true;
  await expect(name(board)).rejects.toThrow('lost name ACK');
  const fresh = new Board(8);
  fresh.name = [...board.name];
  attachBetaflightWriteJournal(fresh, journal);
  await expect(ports(fresh, false)).rejects.toThrow('تعديل سابق');
  expect(fresh.calls).toEqual([160, 0x3006]);
  fresh.name = [1, 0];
  await expect(ports(fresh, false)).rejects.toThrow('تعديل سابق');
  await qualify(fresh, journal);
  await ports(fresh, false);
  expect(fresh.cold).toEqual([52, 1]);
});

test('an interrupted battery write stops both settings and implicit persistence', async () => {
  const journal = createBoardSaveJournal(),
    board = new Board(5);
  let battery = new Uint8Array(13);
  const send = board.request.bind(board);
  board.request = async (command, payload, options) => {
    const frame = await send(command, payload, options);
    if (command === 32) return { ...frame, payload: battery.slice() };
    if (command === 33) {
      battery[3] = 50;
      throw new Error('first battery acknowledgement lost');
    }
    return frame;
  };
  await qualify(board, journal);
  await expect(
    board.configurationWriteFence!.run('power', async requester => {
      await requester.request(32, EMPTY, opts);
      await requester.request(33, Uint8Array.of(50), opts);
    }),
  ).rejects.toThrow('first battery');
  const first = board.calls.length;
  await expect(name(board)).rejects.toThrow('الطاقة');
  await expect(
    board.configurationWriteFence!.run('sensors', q =>
      q.request(205, EMPTY, opts),
    ),
  ).rejects.toThrow('الطاقة');
  expect(board.calls.slice(first)).toEqual([160, 32, 160, 32]);
  battery = new Uint8Array(13);
  await name(board);
});

test('unknown field preimages and cancelled calibration cannot be saved in another operation', async () => {
  const journal = createBoardSaveJournal(),
    board = new Board(6);
  await qualify(board, journal);
  await board.configurationWriteFence!.run('sensors', q =>
    q.request(206, EMPTY, opts),
  );
  const first = board.calls.length;
  await expect(name(board)).rejects.toThrow('الحساسات');
  expect(board.calls.slice(first)).toEqual([160]);
});

test('a confirmed finished calibration clears only its own write-ahead record', async () => {
  const journal = createBoardSaveJournal(),
    board = new Board(6);
  await qualify(board, journal);
  await board.configurationWriteFence!.run('sensors', async q => {
    await q.request(206, EMPTY, opts);
    q.completeObservedCalibration!();
  });
  await name(board);
  expect(board.calls.slice(-1)).toEqual([250]);
});

test('an unqualified new origin cannot adopt a legacy running board by saving, even after reconnect', async () => {
  const journal = createBoardSaveJournal(),
    warm = new Board(9);
  warm.serial = [52, 1];
  attachBetaflightWriteJournal(warm, journal);
  await expect(name(warm)).rejects.toThrow('قبل أول كتابة');
  expect(warm.calls).toEqual([160]);
  const fresh = new Board(9);
  attachBetaflightWriteJournal(fresh, journal);
  const debt = await readBetaflightPending(fresh);
  expect(debt).toMatchObject({ section: 'adoption' });
  await expect(
    withBetaflightClockRecovery(
      fresh,
      'adoption',
      debt!.token,
      async ({ requester }) => {
        await requester.request(250, EMPTY, opts);
      },
    ),
  ).rejects.toThrow();
  await expect(
    withBetaflightClockRecovery(
      fresh,
      'adoption',
      debt!.token,
      async ({ clearAfterVerifiedRestart }) => {
        clearAfterVerifiedRestart();
      },
    ),
  ).rejects.toThrow();
  await expect(name(fresh)).rejects.toThrow('قبل أول كتابة');
  expect(fresh.calls.filter(c => c !== 160)).toEqual([]);
});

test('legacy port drift after a previous cold qualification demands a new observed restart', async () => {
  const board = new Board(1),
    journal = createBoardSaveJournal();
  await qualify(board, journal);
  await name(board);
  board.serial = [52, 1]; // A separate older configurator changed RAM and left no journal.
  board.calls.length = 0;
  await expect(name(board)).rejects.toThrow('قبل أول كتابة');
  expect(board.calls).toEqual([160, serialRead, featureRead]);
  expect((await readBetaflightPending(board))?.section).toBe('adoption');
});

test.each([false, true])(
  'losing the connection invalidates a cold proof even if port anchors match (new object: %s)',
  async newClient => {
    const first = new Board(1),
      journal = createBoardSaveJournal();
    await qualify(first, journal);
    await name(first);
    const later = newClient ? new Board(1) : first;
    if (newClient) attachBetaflightWriteJournal(later, journal);
    else later.epoch++;
    later.name = [1, 1, 90]; // Old app changed unanchored RAM while the port was free.
    later.calls.length = 0;
    await expect(ports(later, false)).rejects.toThrow('قبل أول كتابة');
    expect(later.calls).toEqual([160]);
    expect((await readBetaflightPending(later))?.section).toBe('adoption');
  },
);

test('clean owner hint reads only current local UID and epoch and issues no MSP commands', async () => {
  const board = new Board(1);
  const journal = createBoardSaveJournal();
  await qualify(board, journal);
  board.calls.length = 0;
  const uid = getBetaflightColdOwner(board);
  expect(uid).toMatch(/^BTFL:/);
  const other = new Board(2);
  attachBetaflightWriteJournal(other, journal);
  expect(getBetaflightColdOwner(other)).toBeUndefined();
  const pending = journal.record(uid!, 'adoption', {
    writes: [],
    reads: [],
    completePreimage: false,
  });
  expect(getBetaflightColdOwner(board)).toBeUndefined();
  journal.clear(uid!, pending.token);
  expect(getBetaflightColdOwner(board)).toBe(uid);
  board.epoch++;
  expect(getBetaflightColdOwner(board)).toBeUndefined();
  expect(board.calls).toEqual([]);
});
