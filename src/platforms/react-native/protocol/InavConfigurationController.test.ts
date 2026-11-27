import type { MspFrame } from '../../../core/protocol/mspTypes';
import type { MspRequestOptions } from '../../../core/protocol/mspClient';
import type { MspTelemetryScheduler } from '../../../core/protocol/telemetry';
import {
  INAV_CONFIG as C,
  displayInavName,
  encodeInavName,
  inavIsArmed,
  planInavWrites,
  type InavConfiguration,
  type InavSection,
} from '../../../core/firmware-adapters/inavConfiguration';
import { createBoardSaveJournal } from './boardSaveJournal';
import { BoardSaveJournalError } from './boardSaveJournalTypes';
import { InavConfigurationController } from './InavConfigurationController';
import { acquireMotorConfigurationInterlock } from './motorConfigurationInterlock';
import type { ModesSessionCoordinator } from './ModesConfigurationController';
import type { MspIdentificationState } from './MspSessionCoordinator';

const key = { sessionId: 'inav', generation: 5 };
const bytes = (...b: number[]) => Uint8Array.from(b);
const mutationCommands = [
  C.setPort,
  C.setName,
  C.setAlignment,
  C.setTimezone,
  C.setRange,
  C.eeprom,
] as number[];
function fixture(journal = createBoardSaveJournal()) {
  const input = new Map<number, Uint8Array>([
    [C.uid, bytes(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12)],
    [C.name, bytes(65)],
    [C.alignment, bytes(0, 0, 0, 0, 0, 0)],
    [C.timezone, bytes(0, 0, 0)],
    [C.status, new Uint8Array(22)],
    [C.boxNames, bytes(...Buffer.from('ARM;BEEPER;ANGLE;'))],
    [C.boxIds, bytes(0, 13, 1)],
    [C.ranges, bytes(0, 0, 0, 0, 216, 99, 4, 31, 0, 0, 0, 0)],
    [
      C.ports,
      bytes(
        20,
        1,
        0,
        0,
        0,
        8,
        8,
        0,
        8,
        2,
        0,
        0,
        0,
        128,
        8,
        8,
        0,
        8,
        4,
        0,
        0,
        0,
        0,
        8,
        8,
        0,
        8,
      ),
    ],
  ]);
  const state = {
    epoch: 3,
    generation: 5,
    family: 'INAV',
    api: 5,
    active: true,
    motor: false,
  };
  const calls: number[] = [];
  const inject = {
    before: (_command: number) => {},
    after: (_command: number) => {},
  };
  const client = {
    getEpoch: () => state.epoch,
    async request(
      command: number,
      payload: Uint8Array,
      options: MspRequestOptions,
    ): Promise<MspFrame> {
      expect(options.wireFormat).toBe('v2');
      calls.push(command);
      inject.before(command);
      if (
        [C.setName, C.setAlignment, C.setTimezone].includes(
          command as typeof C.setName,
        )
      ) {
        input.set(
          command === C.setName
            ? C.name
            : command === C.setAlignment
            ? C.alignment
            : C.timezone,
          payload.slice(),
        );
      } else if (command === C.setRange)
        input.get(C.ranges)!.set(payload.slice(1), payload[0] * 4);
      else if (command === C.setPort) {
        const table = input.get(C.ports)!;
        const record = table.findIndex(
          (id, i) => i % 9 === 0 && id === payload[0],
        );
        expect(record).toBeGreaterThanOrEqual(0);
        table.set(payload, record);
      }
      inject.after(command);
      return {
        protocolVersion: 'v2',
        wireFormat: 'v2',
        direction: 'response',
        command,
        flags: 0,
        payload: input.get(command)?.slice() ?? bytes(),
      };
    },
  };
  const scheduler = {
    acquirePauseLease: () => ({ release() {} }),
    discardPendingDemands() {},
    waitUntilIdle: async () => {},
  } as unknown as MspTelemetryScheduler;
  const coordinator: ModesSessionCoordinator = {
    getOwnershipState: () => (state.active ? 'ACTIVE' : 'INACTIVE'),
    getActiveMspClient: () => client,
    getTelemetryScheduler: () => scheduler,
    getMspRecoveryState: () => 'READY',
    getSessionKey: () => ({ ...key, generation: state.generation }),
    getIdentificationState: () =>
      ({
        status: 'SUCCEEDED',
        identity: {
          firmware: { knownFamily: state.family },
          apiVersion: { apiVersionMajor: 2, apiVersionMinor: state.api },
        },
      } as MspIdentificationState),
  };
  const freshController = () =>
    new InavConfigurationController({
      journal,
      coordinator,
      appStateOwner: { getPhase: () => 'ACTIVE' },
      isMotorTestActive: () => state.motor,
    });
  const controller = freshController();
  async function load<K extends InavSection>(
    kind: K,
  ): Promise<Extract<InavConfiguration, { kind: K }>> {
    const result = await controller.load(key, kind);
    if (result.kind !== 'LOADED') throw new Error(JSON.stringify(result));
    return result.snapshot as Extract<InavConfiguration, { kind: K }>;
  }
  const changes = () => calls.filter(c => mutationCommands.includes(c));
  return {
    controller,
    freshController,
    client,
    load,
    calls,
    input,
    state,
    changes,
    inject,
  };
}

function twoChanges(base: InavConfiguration): InavConfiguration {
  switch (base.kind) {
    case 'PORTS':
      return {
        ...base,
        ports: base.ports.map((p, i) =>
          i === 0 ? p : { ...p, baud: [8, 7, 0, 8] },
        ),
      };
    case 'CONFIGURATIONS':
      return { ...base, name: [66], alignment: ['-10.5', '0', '0'] };
    case 'MODES':
      return {
        ...base,
        slots: base.slots.map((slot, i) =>
          i === 1 ? slot : { mode: 13, aux: i, start: 5, end: 30 },
        ),
      };
  }
}

describe('INAV shared configuration editors', () => {
  it('reads the exact native-v2 layouts, including a nonzero high mask and unrecognized slots', async () => {
    const h = fixture();
    const ports = await h.load('PORTS');
    const modes = await h.load('MODES');
    expect(ports.ports[1]).toEqual({
      id: 2,
      mask: 0x80000000,
      baud: [8, 8, 0, 8],
    });
    expect(modes.slots[1]).toEqual({ mode: 216, aux: 99, start: 4, end: 31 });
    expect(h.calls).toEqual([C.uid, C.ports, C.boxNames, C.boxIds, C.ranges]);
    expect(h.changes()).toEqual([]);
  });
  it('writes just the altered UART, preserving unknown mask bits and every other record', async () => {
    const h = fixture();
    const base = await h.load('PORTS');
    const before = h.input.get(C.ports)!.slice();
    const draft = {
      ...base,
      ports: base.ports.map((p, i) =>
        i === 1 ? { ...p, baud: [8, 7, 0, 8] } : p,
      ),
    };
    expect(await h.controller.save(key, base, draft)).toMatchObject({
      kind: 'VERIFIED',
    });
    before[9 + 6] = 7;
    expect(h.input.get(C.ports)).toEqual(before);
    expect(h.calls).toEqual([
      C.uid,
      C.ports,
      C.ports,
      C.status,
      C.setPort,
      C.ports,
      C.status,
      C.eeprom,
      C.ports,
    ]);
  });
  it('rejects duplicate GPS, invalid sharing, erased upper bits and loss of every MSP port before any SET', async () => {
    const h = fixture();
    const base = await h.load('PORTS');
    for (const [masks, reason] of [
      [[0, 0x80000000, 0], 'PORT_COUNT'],
      [[3, 0x80000000, 0], 'PORT_SHARE'],
      [[1, 0, 0], 'PORT_UNKNOWN'],
    ] as const) {
      const draft = {
        ...base,
        ports: base.ports.map((p, i) => ({ ...p, mask: masks[i] })),
      };
      expect(await h.controller.save(key, base, draft)).toEqual({
        kind: 'REJECTED',
        reason,
      });
    }
    const table = h.input.get(C.ports)!;
    table[10] = 2;
    table[13] = 0;
    const gpsBase = await h.load('PORTS');
    expect(
      await h.controller.save(key, gpsBase, {
        ...gpsBase,
        ports: gpsBase.ports.map((p, i) => (i === 2 ? { ...p, mask: 2 } : p)),
      }),
    ).toEqual({ kind: 'REJECTED', reason: 'PORT_UNIQUE' });
    expect(h.changes()).toEqual([]);
  });
  it('only changes the chosen slot in firmware order and keeps hidden assignments byte for byte', async () => {
    const h = fixture();
    const base = await h.load('MODES');
    const draft = {
      ...base,
      slots: base.slots.map((s, i) =>
        i === 2 ? { mode: 13, aux: 29, start: 0, end: 48 } : s,
      ),
    };
    expect(planInavWrites(base, draft)[0].payload).toEqual(
      bytes(2, 13, 29, 0, 48),
    );
    expect(await h.controller.save(key, base, draft)).toMatchObject({
      kind: 'VERIFIED',
    });
    expect(h.input.get(C.ranges)).toEqual(
      bytes(0, 0, 0, 0, 216, 99, 4, 31, 13, 29, 0, 48),
    );
    expect(h.changes()).toEqual([C.setRange, C.eeprom]);
  });
  it('checks byte length, signed tenths and timezone layout, including a controller exposing only the offset', async () => {
    const h = fixture();
    h.input.set(C.name, bytes(0xff));
    h.input.set(C.timezone, bytes(0, 0));
    const base = await h.load('CONFIGURATIONS');
    const draft = {
      ...base,
      alignment: ['-12.3', '360', '٠٫١'],
      clock: { offset: '-60' },
    };
    expect(planInavWrites(base, draft).map(x => x.payload)).toEqual([
      bytes(133, 255, 16, 14, 1, 0),
      bytes(196, 255),
    ]);
    expect(await h.controller.save(key, base, draft)).toMatchObject({
      kind: 'VERIFIED',
    });
    expect(h.input.get(C.name)).toEqual(bytes(0xff));
    expect(displayInavName(encodeInavName('طائرة'))).toBe('طائرة');
    expect(() =>
      planInavWrites(base, { ...base, name: encodeInavName('ط'.repeat(9)) }),
    ).toThrow('NAME');
    expect(() =>
      planInavWrites(base, { ...base, alignment: ['1.23', '0', '0'] }),
    ).toThrow('ALIGNMENT');
    expect(() =>
      planInavWrites(base, { ...base, clock: { offset: '' } }),
    ).toThrow('CLOCK');
  });
  it('rejects truncated tables and inconsistent lists before the editor is writable', async () => {
    const h = fixture();
    h.input.set(C.boxIds, bytes(0, 1));
    expect(await h.controller.load(key, 'MODES')).toEqual({
      kind: 'REJECTED',
      reason: 'INVALID',
    });
    h.input.set(C.ports, new Uint8Array(10));
    expect(await h.controller.load(key, 'PORTS')).toEqual({
      kind: 'REJECTED',
      reason: 'INVALID',
    });
  });
  it('revalidates the family, API, connection generation and client epoch before writing', async () => {
    const h = fixture();
    const base = await h.load('CONFIGURATIONS');
    const draft = { ...base, name: [66] };
    for (const field of ['epoch', 'generation', 'api'] as const) {
      h.state[field]++;
      expect((await h.controller.save(key, base, draft)).kind).toBe('REJECTED');
      h.state[field]--;
    }
    h.state.family = 'BETAFLIGHT';
    expect(await h.controller.load(key, 'MODES')).toEqual({
      kind: 'REJECTED',
      reason: 'FIRMWARE',
    });
    expect(h.changes()).toEqual([]);
  });
  it('ignores stale reads after hiding and cancels an unchanged draft without a wire mutation', async () => {
    const h = fixture();
    const base = await h.load('CONFIGURATIONS');
    expect((await h.controller.save(key, base, base)).kind).toBe('NO_CHANGES');
    h.calls.length = 0;
    let visible = true;
    h.inject.after = command => {
      if (command === C.boxNames) visible = false;
    };
    expect(await h.controller.load(key, 'MODES', () => visible)).toEqual({
      kind: 'REJECTED',
      reason: 'INACTIVE',
    });
    expect(h.calls).toEqual([C.boxNames]);
  });
  it('prevents a stale editor overwriting intervening board changes', async () => {
    const h = fixture();
    const base = await h.load('CONFIGURATIONS');
    h.input.set(C.name, bytes(67));
    expect(await h.controller.save(key, base, { ...base, name: [66] })).toEqual(
      { kind: 'REJECTED', reason: 'STALE' },
    );
    expect(h.changes()).toEqual([]);
  });
  it('reads the real INAV armed flag before every mutation and rejects truncated evidence', async () => {
    const h = fixture();
    const base = await h.load('CONFIGURATIONS');
    const status = h.input.get(C.status)!;
    status[9] = 3;
    expect(inavIsArmed(status)).toBe(false);
    status[9] = 4;
    expect(inavIsArmed(status)).toBe(true);
    expect(await h.controller.save(key, base, { ...base, name: [66] })).toEqual(
      { kind: 'REJECTED', reason: 'ARMED' },
    );
    h.input.set(C.status, status.slice(0, 13));
    expect(await h.controller.save(key, base, { ...base, name: [66] })).toEqual(
      { kind: 'REJECTED', reason: 'ARM_UNKNOWN' },
    );
    expect(h.changes()).toEqual([]);
  });
  it.each(['set', 'set2', 'eeprom', 'verified-flash'] as const)(
    'reports loss at %s without retrying the command',
    async point => {
      const h = fixture();
      const base = await h.load('CONFIGURATIONS');
      const target = {
        set: C.setName,
        set2: C.setAlignment,
        eeprom: C.eeprom,
        'verified-flash': C.name,
      }[point];
      const kind = {
        set: 'RAM_UNCONFIRMED',
        set2: 'RAM_PARTIAL',
        eeprom: 'EEPROM_UNCONFIRMED',
        'verified-flash': 'SAVED_UNVERIFIED',
      }[point];
      h.inject.after = cmd => {
        if (
          cmd === target &&
          (point !== 'verified-flash' || h.calls.includes(C.eeprom))
        )
          throw new Error('reply lost');
      };
      const result = await h.controller.save(key, base, {
        ...base,
        name: [66],
        alignment: ['0', '1', '0'],
      });
      expect(result.kind).toBe(kind);
      expect(h.changes().filter(c => c === C.eeprom).length).toBe(
        point === 'eeprom' || point === 'verified-flash' ? 1 : 0,
      );
    },
  );
  it('stops immediately on epoch change after a proven RAM write', async () => {
    const h = fixture();
    const base = await h.load('CONFIGURATIONS');
    h.inject.after = cmd => {
      if (cmd === C.setName) h.state.epoch++;
    };
    expect(
      await h.controller.save(key, base, {
        ...base,
        name: [66],
        alignment: ['1', '0', '0'],
      }),
    ).toMatchObject({ kind: 'RAM_PARTIAL', stages: ['name'] });
    expect(h.changes()).toEqual([C.setName]);
  });
  it('withholds EEPROM when a board acknowledges a value but reads back a different one', async () => {
    const h = fixture();
    const base = await h.load('CONFIGURATIONS');
    h.inject.after = cmd => {
      if (cmd === C.setName) h.input.set(C.name, bytes(67));
    };
    expect(
      await h.controller.save(key, base, { ...base, name: [66] }),
    ).toMatchObject({ kind: 'RAM_PARTIAL', stage: 'ram-readback' });
    expect(h.changes()).toEqual([C.setName]);
  });
  it('protects board-wide EEPROM across editors and requires an explicit reconciliation of the original section', async () => {
    const h = fixture();
    const base = await h.load('CONFIGURATIONS');
    const modes = await h.load('MODES');
    h.inject.after = cmd => {
      if (cmd === C.eeprom) throw new Error('ack lost');
    };
    expect(
      (await h.controller.save(key, base, { ...base, name: [66] })).kind,
    ).toBe('EEPROM_UNCONFIRMED');
    h.inject.after = () => {};
    h.calls.length = 0;
    const editMode = {
      ...modes,
      slots: modes.slots.map((s, i) =>
        i === 0 ? { mode: 1, aux: 1, start: 2, end: 40 } : s,
      ),
    };
    expect(await h.controller.save(key, modes, editMode)).toEqual({
      kind: 'REJECTED',
      reason: 'REVIEW',
    });
    expect(await h.controller.load(key, 'PORTS')).toMatchObject({
      kind: 'LOADED',
      pendingSection: 'CONFIGURATIONS',
    });
    expect(await h.controller.save(key, base, { ...base, name: [67] })).toEqual(
      { kind: 'REJECTED', reason: 'REVIEW' },
    );
    expect(h.changes()).toEqual([]);
    const reviewed = await h.load('CONFIGURATIONS');
    expect((await h.controller.save(key, reviewed, reviewed, true)).kind).toBe(
      'VERIFIED',
    );
    expect(h.changes()).toEqual([C.eeprom]);
    expect((await h.controller.save(key, modes, editMode)).kind).toBe(
      'VERIFIED',
    );
  });
  it('preserves a recovery notice across a new epoch for the same board and isolates a different board UID', async () => {
    const h = fixture();
    const base = await h.load('CONFIGURATIONS');
    h.inject.after = cmd => {
      if (cmd === C.setName) throw new Error('unplug');
    };
    expect(
      (await h.controller.save(key, base, { ...base, name: [66] })).kind,
    ).toBe('RAM_UNCONFIRMED');
    h.inject.after = () => {};
    h.state.epoch++;
    expect(await h.controller.load(key, 'MODES')).toMatchObject({
      pendingSection: 'CONFIGURATIONS',
    });
    h.state.epoch++;
    h.input.get(C.uid)![0] = 84;
    expect(await h.controller.load(key, 'MODES')).toMatchObject({
      kind: 'LOADED',
      pendingSection: undefined,
    });
  });
  it('reacts to arming between acknowledged changes and reports an explicit refusal without replay', async () => {
    const h = fixture();
    const base = await h.load('CONFIGURATIONS');
    h.inject.after = cmd => {
      if (cmd === C.setName) h.input.get(C.status)![9] = 4;
    };
    expect(
      await h.controller.save(key, base, {
        ...base,
        name: [66],
        alignment: ['1', '0', '0'],
      }),
    ).toMatchObject({ kind: 'RAM_PARTIAL', stages: ['name'] });
    expect(h.changes()).toEqual([C.setName]);
    const other = fixture();
    const fresh = await other.load('CONFIGURATIONS');
    other.inject.before = cmd => {
      if (cmd === C.setName) throw { code: 'MSP_REMOTE_ERROR' };
    };
    expect(
      await other.controller.save(key, fresh, { ...fresh, name: [66] }),
    ).toEqual({ kind: 'REJECTED', reason: 'FAILED' });
    expect(other.changes()).toEqual([C.setName]);
  });
  describe.each<InavSection>(['PORTS', 'CONFIGURATIONS', 'MODES'])(
    '%s interrupted saves',
    section => {
      it('attributes the first acknowledged write and sends nothing more after physical disconnect', async () => {
        const h = fixture();
        const base = await h.load(section);
        const draft = twoChanges(base);
        const [first] = planInavWrites(base, draft);
        h.inject.after = command => {
          if (command === first.command) h.state.active = false;
        };
        expect(await h.controller.save(key, base, draft)).toMatchObject({
          kind: 'RAM_PARTIAL',
          stages: [first.stage],
        });
        expect(h.changes()).toEqual([first.command]);
      });
      it('marks an acknowledged EEPROM as unverified if its readback is interrupted', async () => {
        const h = fixture();
        const base = await h.load(section);
        const draft = twoChanges(base);
        const writes = planInavWrites(base, draft);
        h.inject.before = () => {
          if (
            h.calls.includes(C.eeprom) &&
            h.calls[h.calls.length - 1] !== C.eeprom
          )
            throw new Error('readback lost');
        };
        expect(await h.controller.save(key, base, draft)).toMatchObject({
          kind: 'SAVED_UNVERIFIED',
          stages: writes.map(w => w.stage),
        });
        expect(h.changes()).toEqual([...writes.map(w => w.command), C.eeprom]);
      });
    },
  );
  it('requires a new modes baseline if advertised modes have been reordered', async () => {
    const h = fixture();
    const base = await h.load('MODES');
    h.input.set(C.boxNames, bytes(...Buffer.from('ANGLE;ARM;BEEPER;')));
    h.input.set(C.boxIds, bytes(1, 0, 13));
    expect(await h.controller.save(key, base, twoChanges(base))).toEqual({
      kind: 'REJECTED',
      reason: 'STALE',
    });
    expect(h.changes()).toEqual([]);
  });
  it('opens a shared editor after the preceding inspection releases its client', async () => {
    const h = fixture();
    const lease = acquireMotorConfigurationInterlock(h.client);
    const opening = h.controller.load(key, 'CONFIGURATIONS');
    await Promise.resolve();
    expect(h.calls).toEqual([]);
    lease.release();
    expect((await opening).kind).toBe('LOADED');
    expect(h.calls).toEqual([C.uid, C.name, C.alignment, C.timezone]);
  });

  it('serializes read-only navigation and rejects overlapping saves on the same client', async () => {
    const h = fixture();
    const [general, modes] = await Promise.all([
      h.load('CONFIGURATIONS'),
      h.load('MODES'),
    ]);
    expect(h.calls).toEqual([
      C.uid,
      C.name,
      C.alignment,
      C.timezone,
      C.boxNames,
      C.boxIds,
      C.ranges,
    ]);
    const saving = h.controller.save(key, general, { ...general, name: [66] });
    const second = await h.controller.save(key, modes, {
      ...modes,
      slots: modes.slots.map((s, i) =>
        i === 0 ? { mode: 13, aux: 1, start: 5, end: 20 } : s,
      ),
    });
    expect(second).toEqual({ kind: 'REJECTED', reason: 'BUSY' });
    expect((await saving).kind).toBe('VERIFIED');
  });
});

describe('board-wide write-ahead recovery', () => {
  it('retains the marker before the first SET, across reload, and isolates A from B', async () => {
    const journal = createBoardSaveJournal();
    const a = fixture(journal);
    const base = await a.load('CONFIGURATIONS');
    const boardA = 'INAV:0102030405060708090a0b0c';
    let recordedBeforeWire = false;
    a.inject.before = command => {
      if (command === C.setName)
        recordedBeforeWire = journal.read(boardA)?.section === 'CONFIGURATIONS';
    };
    a.inject.after = command => {
      if (command === C.setName) throw new Error('lost reply');
    };
    expect(
      (await a.controller.save(key, base, { ...base, name: [66] })).kind,
    ).toBe('RAM_UNCONFIRMED');
    expect(recordedBeforeWire).toBe(true);
    expect(a.changes()).toEqual([C.setName]);

    a.inject.after = () => {};
    a.calls.length = 0;
    const reopened = a.freshController();
    const modes = await reopened.load(key, 'MODES');
    expect(modes).toMatchObject({
      kind: 'LOADED',
      pendingSection: 'CONFIGURATIONS',
    });
    if (modes.kind !== 'LOADED') throw new Error('Cannot read modes');
    expect(
      await reopened.save(key, modes.snapshot, twoChanges(modes.snapshot)),
    ).toEqual({
      kind: 'REJECTED',
      reason: 'REVIEW',
    });
    expect(a.changes()).toEqual([]);

    const b = fixture(journal);
    b.input.get(C.uid)![0] = 84;
    const ports = await b.load('PORTS');
    expect(
      await b.controller.save(key, ports, twoChanges(ports)),
    ).toMatchObject({ kind: 'VERIFIED' });
    expect(journal.read(boardA)?.section).toBe('CONFIGURATIONS');

    const review = await reopened.load(key, 'CONFIGURATIONS');
    if (review.kind !== 'LOADED' || review.snapshot.kind !== 'CONFIGURATIONS')
      throw new Error('Cannot review');
    expect(review.snapshot.name).toEqual([66]);
    // An ordinary save of an unrelated field of the same editor is not consent
    // to persist the previously uncertain name.
    expect(
      await reopened.save(key, review.snapshot, {
        ...review.snapshot,
        alignment: ['1', '0', '0'],
      }),
    ).toEqual({ kind: 'REJECTED', reason: 'REVIEW' });
    expect(a.changes()).toEqual([]);
    expect(
      (await reopened.save(key, review.snapshot, review.snapshot, true)).kind,
    ).toBe('VERIFIED');
    expect(a.changes()).toEqual([C.eeprom]);
    expect(journal.read(boardA)).toBeUndefined();
  });

  it.each([bytes(), new Uint8Array(12), new Uint8Array(12).fill(255)])(
    'preserves reads and refuses all writes without a unique board identifier',
    async invalidUid => {
      const journal = createBoardSaveJournal();
      delete journal.sessionKeyWithoutUid;
      const h = fixture(journal);
      // Web has no process-local fallback for a UID that cannot survive reload.
      h.input.set(C.uid, invalidUid);
      const outcome = await h.controller.load(key, 'CONFIGURATIONS');
      expect(outcome).toMatchObject({
        kind: 'LOADED',
        writeBlocked: 'BOARD_ID',
      });
      if (outcome.kind !== 'LOADED') throw new Error('Expected snapshot');
      expect(
        await h.controller.save(
          key,
          outcome.snapshot,
          twoChanges(outcome.snapshot),
        ),
      ).toEqual({ kind: 'REJECTED', reason: 'BOARD_ID' });
      expect(h.changes()).toEqual([]);
    },
  );

  it.each(['read', 'record'] as const)(
    'rejects unavailable storage at %s before any wire mutation',
    async step => {
      const journal = createBoardSaveJournal();
      journal[step] = () => {
        throw new BoardSaveJournalError();
      };
      const h = fixture(journal);
      const result = await h.controller.load(key, 'CONFIGURATIONS');
      expect(result.kind).toBe('LOADED');
      if (result.kind !== 'LOADED') throw new Error('Expected snapshot');
      if (step === 'read') expect(result.writeBlocked).toBe('JOURNAL');
      expect(
        await h.controller.save(
          key,
          result.snapshot,
          twoChanges(result.snapshot),
        ),
      ).toEqual({ kind: 'REJECTED', reason: 'JOURNAL' });
      expect(h.changes()).toEqual([]);
    },
  );

  it('rejects another window during a save, and a reviewed record superseded before dispatch', async () => {
    const journal = createBoardSaveJournal();
    const h = fixture(journal);
    const uid = 'INAV:0102030405060708090a0b0c';
    const base = await h.load('CONFIGURATIONS');
    await journal.withLock(uid, async () => {
      expect(await h.controller.save(key, base, twoChanges(base))).toEqual({
        kind: 'REJECTED',
        reason: 'BUSY',
      });
    });
    journal.record(uid, 'CONFIGURATIONS');
    const reviewed = await h.load('CONFIGURATIONS');
    journal.record(uid, 'CONFIGURATIONS');
    expect(await h.controller.save(key, reviewed, reviewed, true)).toEqual({
      kind: 'REJECTED',
      reason: 'REVIEW',
    });
    expect(h.changes()).toEqual([]);
  });

  it('removes only a definitely refused first attempt and retains any previous obligation', async () => {
    const journal = createBoardSaveJournal();
    const h = fixture(journal);
    const uid = 'INAV:0102030405060708090a0b0c';
    const base = await h.load('CONFIGURATIONS');
    h.inject.before = command => {
      if (command === C.setName) throw { code: 'MSP_REMOTE_ERROR' };
    };
    expect((await h.controller.save(key, base, twoChanges(base))).kind).toBe(
      'REJECTED',
    );
    expect(journal.read(uid)).toBeUndefined();

    journal.record(uid, 'CONFIGURATIONS');
    const reviewed = await h.load('CONFIGURATIONS');
    expect(
      (await h.controller.save(key, reviewed, twoChanges(reviewed), true)).kind,
    ).toBe('REJECTED');
    expect(journal.read(uid)?.section).toBe('CONFIGURATIONS');
  });

  it('retains the native session-only fallback for controllers without a usable UID', async () => {
    const journal = createBoardSaveJournal();
    const a = fixture(journal);
    a.input.set(C.uid, new Uint8Array(12));
    const base = await a.load('CONFIGURATIONS');
    a.inject.after = command => {
      if (command === C.setName) throw new Error('lost reply');
    };
    expect((await a.controller.save(key, base, twoChanges(base))).kind).toBe(
      'RAM_UNCONFIRMED',
    );
    expect(await a.controller.load(key, 'PORTS')).toMatchObject({
      pendingSection: 'CONFIGURATIONS',
    });
    const b = fixture(journal);
    b.input.set(C.uid, new Uint8Array(12));
    expect(await b.controller.load(key, 'PORTS')).toMatchObject({
      kind: 'LOADED',
      pendingSection: undefined,
    });
  });
});
