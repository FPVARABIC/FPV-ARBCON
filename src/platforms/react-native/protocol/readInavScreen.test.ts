import { readInavScreen } from './readInavScreen';
import { mspSessionCoordinator as session } from './MspSessionCoordinator';
import {
  acquireMotorConfigurationInterlock,
  isMotorConfigurationTransactionActive,
} from './motorConfigurationInterlock';
import {
  createMspStreamParser,
  createMspTelemetryScheduler,
  FakeClock,
  MspClient,
  MSP_RAW_GPS,
  type MspRequester,
} from '../../../core';
import { WAIT_FOR_IDLE_TIMEOUT_MILLIS } from '../../../core/protocol/telemetry/MspOperationCoordinator';
import { decodeInavDetailedGps } from '../../../core/protocol/msp/decoding/decodeInavTelemetry';
import { readInavMission } from '../../../core/firmware-adapters/inavMission';
import { FakeMspTransport } from '../../../core/protocol/__testUtils__/mspFakeTransport';
import { buildMspFrameBytes } from '../../../core/protocol/__testUtils__/mspFixtures';

jest.mock('./MspSessionCoordinator', () => ({
  mspSessionCoordinator: Object.fromEntries(
    [
      'getActiveMspClient',
      'getTelemetryScheduler',
      'getSessionKey',
      'getMspRecoveryState',
      'getIdentificationState',
      'getOwnershipState',
    ].map(k => [k, jest.fn()]),
  ),
}));
jest.mock('./motorTestCapability', () => ({
  isMotorTestSessionActive: () => false,
}));
jest.mock('./setupAppStateTelemetryOwner', () => ({
  setupAppStateTelemetryOwner: { getPhase: () => 'ACTIVE' },
}));

const key = { sessionId: 'board', generation: 3 };
const empty = new Uint8Array(0);
const client = { getEpoch: () => 1, request: jest.fn() };
const board = client as unknown as MspRequester;
function identity(family: string) {
  return {
    status: 'SUCCEEDED',
    identity: {
      firmware: { knownFamily: family },
      apiVersion: { apiVersionMajor: 2, apiVersionMinor: 5 },
    },
  };
}

beforeEach(() => {
  jest.resetAllMocks();
  (session.getActiveMspClient as jest.Mock).mockReturnValue(client);
  (session.getTelemetryScheduler as jest.Mock).mockReturnValue({
    waitUntilIdle: async () => {},
  });
  (session.getSessionKey as jest.Mock).mockReturnValue(key);
  (session.getIdentificationState as jest.Mock).mockReturnValue(
    identity('INAV'),
  );
  (session.getMspRecoveryState as jest.Mock).mockReturnValue('READY');
  (session.getOwnershipState as jest.Mock).mockReturnValue('ACTIVE');
  client.request.mockResolvedValue({ payload: empty });
});

test('only a supported inspection request reaches the client in native v2', async () => {
  await expect(
    readInavScreen(
      key,
      () => true,
      read => read(20),
    ),
  ).resolves.toBe(empty);
  expect(client.request).toHaveBeenCalledWith(20, empty, {
    wireFormat: 'v2', beforeFirstDispatch: expect.any(Function),
  });
  for (const [cmd, data] of [
    [250, []],
    [118, [254]],
    [118, []],
    [0x203b, [64]],
    [20, [1]],
  ] as const) {
    await expect(
      readInavScreen(
        key,
        () => true,
        read => read(cmd, Uint8Array.from(data)),
      ),
    ).rejects.toThrow();
  }
  expect(client.request).toHaveBeenCalledTimes(1);
  expect(isMotorConfigurationTransactionActive(board)).toBe(false);
});

test('a change of tab while awaiting a reply discards it and never sends the second request', async () => {
  let visible = true;
  client.request.mockImplementationOnce(async () => {
    visible = false;
    return { payload: empty };
  });
  await expect(
    readInavScreen(
      key,
      () => visible,
      async read => {
        await read(20);
        await read(118, Uint8Array.of(1));
      },
    ),
  ).rejects.toThrow();
  expect(client.request).toHaveBeenCalledTimes(1);
  expect(isMotorConfigurationTransactionActive(board)).toBe(false);
});

test('a queued read never runs against the next device', async () => {
  const held = acquireMotorConfigurationInterlock(board);
  const work = readInavScreen(
    key,
    () => true,
    read => read(14),
  );
  (session.getSessionKey as jest.Mock).mockReturnValue({
    ...key,
    generation: 4,
  });
  held.release();
  await expect(work).rejects.toThrow();
  expect(client.request).not.toHaveBeenCalled();
});

test('rejects a different firmware family and a recovering connection before any traffic', async () => {
  (session.getIdentificationState as jest.Mock).mockReturnValue(
    identity('BETAFLIGHT'),
  );
  await expect(
    readInavScreen(
      key,
      () => true,
      read => read(151),
    ),
  ).rejects.toThrow();
  (session.getIdentificationState as jest.Mock).mockReturnValue(
    identity('INAV'),
  );
  (session.getMspRecoveryState as jest.Mock).mockReturnValue('PROBING');
  await expect(
    readInavScreen(
      key,
      () => true,
      read => read(151),
    ),
  ).rejects.toThrow();
  expect(client.request).not.toHaveBeenCalled();
});

test('yields to visible GPS telemetry throughout a 253-record mission on one real MSP FIFO', async () => {
  const wire = new FakeMspTransport();
  const fc = new MspClient(wire, key.sessionId);
  const clock = new FakeClock();
  const scheduler = createMspTelemetryScheduler(fc, {
    clock,
    singleFlight: true,
  });
  const parser = createMspStreamParser();
  const records: number[] = [];
  const samples: number[] = [];
  scheduler.registerPoll({
    id: 'visible-gps',
    command: MSP_RAW_GPS,
    intervalMs: 100,
    staleAfterMs: 500,
    priority: 0,
    decode: bytes => {
      const sample = decodeInavDetailedGps(bytes);
      samples.push(records.length);
      return sample;
    },
  });
  (session.getActiveMspClient as jest.Mock).mockReturnValue(fc);
  (session.getTelemetryScheduler as jest.Mock).mockReturnValue(scheduler);
  jest.spyOn(wire, 'writeBytes').mockImplementation(async bytes => {
    const event = parser.ingest(bytes).events[0];
    if (event?.type !== 'FRAME') throw new Error('Invalid outgoing MSP');
    const { command, wireFormat, payload } = event.frame;
    let response: Uint8Array;
    if (command === 20) {
      response = Uint8Array.of(0, 253, 1, 253);
    } else if (command === 118) {
      expect(isMotorConfigurationTransactionActive(fc)).toBe(true);
      records.push(payload[0]);
      response = new Uint8Array(21);
      response[0] = payload[0];
      response[1] = 1;
      if (payload[0] === 253) response[20] = 0xa5;
    } else if (command === MSP_RAW_GPS) {
      response = new Uint8Array(18);
      response[0] = 2;
      response[1] = 12;
    } else {
      throw new Error('Unexpected command');
    }
    // A due telemetry poll can enter the FIFO before the outstanding frame
    // is acknowledged. Advance simulated link time by one 10 ms round trip.
    await Promise.resolve();
    clock.advance(10);
    scheduler.tick();
    wire.emitData(
      buildMspFrameBytes(command, response, {
        wireFormat,
        direction: 'response',
      }),
    );
  });
  try {
    const mission = await readInavScreen(key, () => true, readInavMission);
    await scheduler.waitUntilIdle();
    expect(mission.steps).toHaveLength(253);
    expect(records).toEqual(Array.from({ length: 253 }, (_, i) => i + 1));
    expect(samples.length).toBeGreaterThan(20);
    const positions = [0, ...samples, 253];
    for (let i = 1; i < positions.length; i++) {
      expect(positions[i] - positions[i - 1]).toBeLessThanOrEqual(11);
    }
    expect(scheduler.getValue('visible-gps')).toMatchObject({
      status: 'FRESH',
      value: { hasFix: true, satelliteCount: 12 },
    });
    expect(isMotorConfigurationTransactionActive(fc)).toBe(false);
  } finally {
    fc.dispose();
  }
});

test('leaving while a telemetry poll is settling never queues the inspection request', async () => {
  let visible = true;
  (session.getTelemetryScheduler as jest.Mock).mockReturnValue({
    waitUntilIdle: async () => {
      visible = false;
    },
  });
  await expect(
    readInavScreen(
      key,
      () => visible,
      read => read(151),
    ),
  ).rejects.toThrow();
  expect(client.request).not.toHaveBeenCalled();
  expect(isMotorConfigurationTransactionActive(board)).toBe(false);
});

test('a telemetry read that never settles releases configuration ownership at the existing deadline', async () => {
  jest.useFakeTimers();
  try {
    (session.getTelemetryScheduler as jest.Mock).mockReturnValue({
      waitUntilIdle: () => new Promise<void>(() => {}),
    });
    await Promise.all([
      expect(
        readInavScreen(
          key,
          () => true,
          read => read(20),
        ),
      ).rejects.toThrow('Telemetry did not settle'),
      jest.advanceTimersByTimeAsync(WAIT_FOR_IDLE_TIMEOUT_MILLIS),
    ]);
    expect(client.request).not.toHaveBeenCalled();
    expect(isMotorConfigurationTransactionActive(board)).toBe(false);
  } finally {
    jest.useRealTimers();
  }
});

function acknowledge(wire: FakeMspTransport, command: number) {
  wire.resolveNextWrite();
  wire.emitData(buildMspFrameBytes(command, empty, {wireFormat: 'v1', direction: 'response'}));
}

test('reopening a section discards its previous queued poll before the wire', async () => {
  const wire = new FakeMspTransport();
  const fc = new MspClient(wire, key.sessionId);
  const scheduler = createMspTelemetryScheduler(fc, {singleFlight: true});
  const poll = {
    id: 'inav-navigation-status', command: 121, intervalMs: 750, staleAfterMs: 2500,
    priority: -1, decode: () => 'current',
  };

  try {
    const first = fc.request(MSP_RAW_GPS, empty, {wireFormat: 'v1'});
    const leave = scheduler.registerPoll(poll);
    scheduler.tick();
    expect(scheduler.describeDiagnostics().inFlightCount).toBe(1);
    leave();
    const release = scheduler.registerPoll(poll);
    acknowledge(wire, MSP_RAW_GPS);
    await first;
    expect(wire.writeLog).toHaveLength(1);
    await scheduler.waitUntilIdle();
    expect(scheduler.getValue(poll.id).status).toBe('WAITING');
    scheduler.tick();
    expect(wire.writeLog).toHaveLength(2);
    acknowledge(wire, poll.command);
    await scheduler.waitUntilIdle();
    expect(scheduler.getValue(poll.id)).toMatchObject({status: 'FRESH', value: 'current'});
    release();
  } finally {
    fc.dispose();
  }
});

test.each(['leave section', 'replace board'] as const)(
  'a mission read waiting in the MSP FIFO never reaches the wire after %s',
  async transition => {
    const wire = new FakeMspTransport();
    const fc = new MspClient(wire, key.sessionId);
    (session.getActiveMspClient as jest.Mock).mockReturnValue(fc);
    let visible = true;
    const first = fc.request(MSP_RAW_GPS, empty, {wireFormat: 'v1'});
    let submitted!: () => void;
    const queued = new Promise<void>(resolve => { submitted = resolve; });
    const request = fc.request.bind(fc);
    jest.spyOn(fc, 'request').mockImplementation((command, payload, options) => {
      const reply = request(command, payload, options);
      submitted();
      return reply;
    });

    try {
      const inspection = readInavScreen(key, () => visible, read => read(20)).then(
        () => 'accepted', () => 'discarded',
      );
      await queued;
      if (transition === 'leave section') visible = false;
      else (session.getSessionKey as jest.Mock).mockReturnValue({...key, generation: key.generation + 1});
      acknowledge(wire, MSP_RAW_GPS);
      await first;
      expect(wire.writeLog).toHaveLength(1);
      expect(await inspection).toBe('discarded');
      expect(isMotorConfigurationTransactionActive(fc)).toBe(false);
      expect(fc.getState()).toBe('READY');
    } finally {
      fc.dispose();
    }
  },
);
