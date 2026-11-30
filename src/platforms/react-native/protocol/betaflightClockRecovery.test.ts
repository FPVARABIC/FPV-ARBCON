import {
  acquireMotorConfigurationInterlock,
  isMotorConfigurationTransactionActive,
} from './motorConfigurationInterlock';
import { BetaflightClockRecovery } from './betaflightClockRecovery';
import type { MspRequester } from '../../../core';
import type { MspRequestOptions } from '../../../core/protocol/mspClient';
import type { PowerSessionCoordinator } from './PowerConfigurationController';

function fixture() {
  const state = {
    generation: 1,
    epoch: 1,
    token: 'tx',
    uid: 'board-A',
    minor: 47,
    version: '2025.12.2',
    rtc: undefined as number | undefined,
    armed: false,
    visible: true,
    target: 'SITL',
    flag: undefined as number | undefined,
    malformed: false,
    pending: true,
    cleared: false,
    storageHint: true,
  };
  const now = Date.UTC(2026, 10, 30, 12, 0, 0);
  const wire: number[] = [];
  const mkClient = () => ({
    getEpoch: () => state.epoch,
    async request(cmd: number, payload: Uint8Array, opts: MspRequestOptions) {
      opts.beforeFirstDispatch?.();
      wire.push(cmd);
      let output = new Uint8Array(0);
      if (cmd === 3)
        output =
          state.minor === 46
            ? Uint8Array.of(4, 5, 2)
            : Uint8Array.of(
                state.minor === 48 ? 26 : 25,
                state.minor === 48 ? 6 : 12,
                2,
                state.version.length,
                ...Buffer.from(state.version),
              );
      if (cmd === 187)
        output = Uint8Array.of(
          0,
          state.flag ?? (state.rtc === undefined ? 0 : 1),
        );
      if (cmd === 247 && state.rtc !== undefined) {
        const dt = new Date(state.rtc);
        const y = dt.getUTCFullYear();
        output = Uint8Array.of(
          y % 256,
          Math.floor(y / 256),
          dt.getUTCMonth() + 1,
          dt.getUTCDate(),
          dt.getUTCHours(),
          dt.getUTCMinutes(),
          dt.getUTCSeconds(),
          0,
          0,
        );
      }
      if (cmd === 247 && state.malformed) output = Uint8Array.of(77);
      if (cmd === 119) output = Uint8Array.of(0, 1, 2);
      if (cmd === 150) {
        output = new Uint8Array(24);
        if (state.armed) output[6] = 1;
      }
      if (cmd === 246) {
        const v = new DataView(
          payload.buffer,
          payload.byteOffset,
          payload.byteLength,
        );
        state.rtc = v.getUint32(0, true) * 1000 + v.getUint16(4, true);
      }
      return {
        command: cmd,
        protocolVersion: 'v1',
        direction: 'response',
        wireFormat: 'v1',
        payload: output,
        flags: 0,
      } as const;
    },
  });
  let client = mkClient();
  const key = () => ({ sessionId: 'port', generation: state.generation });
  const coordinator = {
    getIdentificationState: () => ({
      status: 'SUCCEEDED',
      identity: {
        firmware: { identifier: 'BTFL' },
        apiVersion: { apiVersionMajor: 1, apiVersionMinor: state.minor },
        board: {
          boardIdentifier: 'SITL',
          targetName: state.target,
          hardwareRevision: 1,
          manufacturerId: 'SIM',
        },
      },
    }),
    getSessionKey: key,
    getActiveMspClient: () => client,
    getOwnershipState: () => 'ACTIVE',
    getMspRecoveryState: () => 'READY',
    getTelemetryScheduler: () => ({
      acquirePauseLease: () => ({ release() {} }),
      waitUntilIdle: async () => {},
      discardPendingDemands() {},
    }),
  } as unknown as PowerSessionCoordinator;
  const reads = jest.fn(async () =>
    state.pending ? { section: 'adoption', token: state.token } : undefined,
  );
  const service = new BetaflightClockRecovery({
    coordinator,
    ready: () => true,
    motorsActive: () => false,
    now: () => now,
    hasRecord: () => state.storageHint,
    owner: () => (state.cleared && !state.pending ? state.uid : undefined),
    read: reads,
    locked: async <T>(
      c: MspRequester,
      section: string,
      token: string,
      op: (ctx: {
        uid: string;
        requester: MspRequester;
        clearAfterVerifiedRestart: () => void;
      }) => Promise<T>,
      check?: () => void,
    ) => {
      check?.();
      if (c !== client || section !== 'adoption' || token !== state.token)
        throw new Error('stale');
      return op({
        uid: state.uid,
        requester: c,
        clearAfterVerifiedRestart: () => {
          state.cleared = true;
          state.pending = false;
        },
      });
    },
  });
  const visible = () => state.visible;
  const inspect = async () => {
    const t = await service.inspect(key(), 'SETUP', visible);
    if (!t) throw Error('no ticket');
    return t;
  };
  return {
    state,
    client: () => client,
    service,
    key,
    wire,
    now,
    visible,
    inspect,
    reads,
    reconnect() {
      state.generation++;
      client = mkClient();
    },
  };
}

it('no probe on a clean ordinary tab, no mutation due to Setup, RTC setup and a genuinely restarted board clear only the original local debt', async () => {
  const h = fixture();
  h.state.storageHint = false;
  await h.service.inspect(h.key(), 'GPS', h.visible);
  expect(h.reads).not.toHaveBeenCalled();
  expect(h.wire).toEqual([]);
  const first = await h.inspect();
  expect(first.stage).toBe('PREPARE');
  expect(h.wire).toEqual([3, 187, 247]);
  await h.service.prepare(h.key(), first, h.visible);
  expect(h.state.rtc).toBe(h.now);
  expect(h.wire.filter(c => [246, 250, 68].includes(c))).toEqual([246]);
  const same = await h.inspect();
  await expect(h.service.verify(h.key(), same, h.visible)).rejects.toThrow();
  h.reconnect();
  const warm = await h.inspect();
  expect(warm.stage).toBe('VERIFY');
  await expect(h.service.verify(h.key(), warm, h.visible)).rejects.toThrow();
  expect(h.state.cleared).toBe(false);
  h.reconnect();
  h.state.rtc = undefined;
  await h.service.verify(h.key(), await h.inspect(), h.visible);
  expect(h.state.cleared).toBe(true);
  expect(h.wire.filter(c => [246, 250, 68].includes(c))).toEqual([246]);
});

it('uses an already set clock without setting it, and rejects a forged or outdated ticket', async () => {
  const h = fixture();
  h.state.rtc = h.now;
  const first = await h.inspect();
  await expect(
    h.service.prepare(h.key(), { ...first }, h.visible),
  ).rejects.toThrow();
  await h.service.prepare(h.key(), first, h.visible);
  expect(h.wire).not.toContain(246);
  h.reconnect();
  await expect(h.service.prepare(h.key(), first, h.visible)).rejects.toThrow();
  h.state.uid = 'board-B';
  h.state.rtc = undefined;
  expect((await h.inspect()).stage).toBe('PREPARE');
  expect(h.state.cleared).toBe(false);
});

it.each([
  'unsupported firmware',
  'unknown target',
  'unknown RTC flag',
  'unsupported RTC flag',
  'empty inconsistent with flag',
  'malformed clock',
] as const)('refuses unsupported clock evidence: %s', async scenario => {
  const h = fixture();
  if (scenario === 'unsupported firmware') h.state.version = '2025.12.3';
  if (scenario === 'unknown target') h.state.target = '';
  if (scenario === 'unknown RTC flag') h.state.flag = 2;
  if (scenario === 'unsupported RTC flag') h.state.flag = 255;
  if (scenario === 'empty inconsistent with flag') h.state.flag = 1;
  if (scenario === 'malformed clock') h.state.malformed = true;
  const t = await h.inspect();
  expect(t.stage).toBe('UNSUPPORTED');
  await expect(h.service.prepare(h.key(), t, h.visible)).rejects.toThrow();
  expect(h.wire).not.toContain(246);
  expect(h.state.cleared).toBe(false);
});

it('rechecks visible session, arming and transaction token on explicit action, preserving the original debt on failure', async () => {
  const h = fixture();
  const first = await h.inspect();
  h.state.armed = true;
  await expect(h.service.prepare(h.key(), first, h.visible)).rejects.toThrow();
  h.state.armed = false;
  h.state.visible = false;
  await expect(h.service.prepare(h.key(), first, h.visible)).rejects.toThrow();
  h.state.visible = true;
  h.state.token = 'next';
  await expect(h.service.prepare(h.key(), first, h.visible)).rejects.toThrow();
  expect(h.wire).not.toContain(246);
  expect(h.state.cleared).toBe(false);
});

it('accepts the exact 1.46 legacy firmware version payload', async () => {
  const h = fixture();
  h.state.minor = 46;
  expect((await h.inspect()).stage).toBe('PREPARE');
});

it('accepts only the tested final 1.48 clock contract', async () => {
  const h = fixture();
  h.state.minor = 48;
  h.state.version = '2026.6.2';
  expect((await h.inspect()).stage).toBe('PREPARE');
  h.state.version = '2026.6.2-RC1';
  expect((await h.inspect()).stage).toBe('UNSUPPORTED');
});

it('skips passive Setup reads only for the clean UID in the verified physical session and epoch', async () => {
  const h = fixture();
  await h.service.prepare(h.key(), await h.inspect(), h.visible);
  h.reconnect();
  h.state.rtc = undefined;
  await h.service.verify(h.key(), await h.inspect(), h.visible);
  h.reads.mockClear();
  const count = h.wire.length;
  await h.service.inspect(h.key(), 'SETUP', h.visible);
  expect(h.reads).not.toHaveBeenCalled();
  expect(h.wire).toHaveLength(count);
  h.state.uid = 'board-B';
  await h.service.inspect(h.key(), 'SETUP', h.visible);
  expect(h.reads).toHaveBeenCalledTimes(1);
  h.state.uid = 'board-A';
  h.state.pending = true;
  await h.service.inspect(h.key(), 'SETUP', h.visible);
  expect(h.reads).toHaveBeenCalledTimes(2);
  h.state.pending = false;
  h.state.generation++;
  await h.service.inspect(h.key(), 'SETUP', h.visible);
  expect(h.reads).toHaveBeenCalledTimes(3);
  h.state.generation--;
  h.state.epoch++;
  await h.service.inspect(h.key(), 'SETUP', h.visible);
  expect(h.reads).toHaveBeenCalledTimes(4);
  h.state.epoch--;
  h.reconnect();
  await h.service.inspect(h.key(), 'SETUP', h.visible);
  expect(h.reads).toHaveBeenCalledTimes(5);
});

it.each([99, 254])(
  'does not touch the link for an unsupported MSP 1.%i',
  async minor => {
    const h = fixture();
    h.state.minor = minor;
    await expect(
      h.service.inspect(h.key(), 'SETUP', h.visible),
    ).resolves.toBeUndefined();
    expect(h.reads).not.toHaveBeenCalled();
    expect(h.wire).toEqual([]);
  },
);

it('a delayed first-use banner read cannot block a new foreground editor or follow it with stale probes', async () => {
  const h = fixture();
  let started!: () => void, finish!: () => void;
  const reading = new Promise<void>(resolve => {
    started = resolve;
  });
  const delayed = new Promise<void>(resolve => {
    finish = resolve;
  });
  h.reads.mockImplementationOnce(async () => {
    started();
    await delayed;
    return { section: 'adoption', token: 'tx' };
  });
  const previous = h.service.inspect(h.key(), 'SETUP', h.visible);
  await reading;
  expect(isMotorConfigurationTransactionActive(h.client())).toBe(false);
  const foreground = acquireMotorConfigurationInterlock(h.client());
  try {
    h.state.visible = false;
    finish();
    await expect(previous).rejects.toThrow('تغيّرت الجلسة');
    expect(h.wire).toEqual([]);
  } finally {
    foreground.release();
  }
});

it('a still-visible passive read yields to the foreground and retries once it releases the client', async () => {
  const h = fixture();
  let started!: () => void, finish!: () => void;
  const reading = new Promise<void>(resolve => {
    started = resolve;
  });
  const delayed = new Promise<void>(resolve => {
    finish = resolve;
  });
  h.reads.mockImplementationOnce(async () => {
    started();
    await delayed;
    return { section: 'adoption', token: 'tx' };
  });
  const inspection = h.service.inspect(h.key(), 'SETUP', h.visible);
  await reading;
  const edit = acquireMotorConfigurationInterlock(h.client());
  finish();
  // Let the first read observe the foreground lease and unwind its board lock.
  await new Promise<void>(resolve => setTimeout(resolve, 0));
  expect(h.reads).toHaveBeenCalledTimes(1);
  expect(h.wire).toEqual([]);
  edit.release();
  expect((await inspection)?.stage).toBe('PREPARE');
  expect(h.reads).toHaveBeenCalledTimes(2);
  expect(h.wire).toEqual([3, 187, 247]);
});
