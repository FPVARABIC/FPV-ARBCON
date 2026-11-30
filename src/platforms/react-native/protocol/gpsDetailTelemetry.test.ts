import type { MspTelemetryScheduler } from '../../../core';
import {UNKNOWN_BOARD, type MspFcFamily} from '../../../core/protocol/msp/identification/mspIdentificationTypes';
import { mspSessionCoordinator } from './MspSessionCoordinator';
import {
  GPS_DETAIL_HOME_POLL_ID,
  GPS_DETAIL_RAW_POLL_ID,
  GPS_DETAIL_SATELLITES_POLL_ID,
  acquireGpsDetailTelemetry,
  acquireGpsPositionTelemetry,
  acquireInavSensorHealth, acquireInavNavStatus,
} from './gpsDetailTelemetry';

function schedulerHarness() {
  const definitions: Array<{
    id: string;
    intervalMs: number;
    staleAfterMs: number;
    priority: number;
    initialDelayMs?: number;
  }> = [];
  const unregisters: jest.Mock[] = [];
  const scheduler = {
    registerPoll: jest.fn(definition => {
      definitions.push(definition);
      const unregister = jest.fn();
      unregisters.push(unregister);
      return unregister;
    }),
  } as unknown as MspTelemetryScheduler;
  return { scheduler, definitions, unregisters };
}

function identify(family: MspFcFamily, major: number, minor: number) {
  return jest.spyOn(mspSessionCoordinator, 'getIdentificationState').mockReturnValue({
    status: 'SUCCEEDED', identity: {firmware: {knownFamily: family, identifier: family === 'BETAFLIGHT' ? 'BTFL' : family},
      apiVersion: {mspProtocolVersion: 0, apiVersionMajor: major, apiVersionMinor: minor}, board: UNKNOWN_BOARD},
  });
}
afterEach(() => jest.restoreAllMocks());

describe('acquireGpsDetailTelemetry', () => {
  it('registers the three detailed channels once and removes them on final release', () => {
    identify('BETAFLIGHT', 1, 47);
    const h = schedulerHarness();
    jest
      .spyOn(mspSessionCoordinator, 'getTelemetryScheduler')
      .mockReturnValue(h.scheduler);
    jest
      .spyOn(mspSessionCoordinator, 'getSessionKey')
      .mockReturnValue({ sessionId: 'gps-1', generation: 7 });
    const key = { sessionId: 'gps-1', generation: 7 };
    const releaseFirst = acquireGpsDetailTelemetry(key);
    const releaseSecond = acquireGpsDetailTelemetry(key);

    expect(h.definitions.map(item => item.id)).toEqual([
      GPS_DETAIL_RAW_POLL_ID,
      GPS_DETAIL_HOME_POLL_ID,
      GPS_DETAIL_SATELLITES_POLL_ID,
    ]);
    expect(h.definitions).toMatchObject([
      {
        intervalMs: 750,
        staleAfterMs: 2500,
        priority: -1,
      },
      {
        intervalMs: 1000,
        staleAfterMs: 3500,
        priority: -2,
        initialDelayMs: 200,
      },
      {
        intervalMs: 2500,
        staleAfterMs: 7500,
        priority: -3,
        initialDelayMs: 450,
      },
    ]);
    releaseFirst();
    expect(
      h.unregisters.every(unregister => unregister.mock.calls.length === 0),
    ).toBe(true);
    releaseSecond();
    expect(
      h.unregisters.every(unregister => unregister.mock.calls.length === 1),
    ).toBe(true);
  });

  it('does not register against a stale physical-session generation', () => {
    const h = schedulerHarness();
    jest
      .spyOn(mspSessionCoordinator, 'getTelemetryScheduler')
      .mockReturnValue(h.scheduler);
    jest
      .spyOn(mspSessionCoordinator, 'getSessionKey')
      .mockReturnValue({ sessionId: 'gps-2', generation: 9 });
    acquireGpsDetailTelemetry({ sessionId: 'gps-2', generation: 8 });
    expect(h.definitions).toEqual([]);
  });
});

it('registers only INAV commands for each visible destination and drops the retired generation', () => {
  const key = {sessionId: 'inav', generation: 9};
  const h = schedulerHarness();
  identify('INAV', 2, 5);
  jest.spyOn(mspSessionCoordinator, 'getTelemetryScheduler').mockReturnValue(h.scheduler);
  const session = jest.spyOn(mspSessionCoordinator, 'getSessionKey').mockReturnValue(key);
  const leaveGps = acquireGpsDetailTelemetry(key);
  const leaveSensors = acquireInavSensorHealth(key);
  const leaveNavigation = acquireInavNavStatus(key);
  expect(h.definitions.map(d => (d as {command?: number}).command)).toEqual([106, 166, 151, 121]);
  session.mockReturnValue({...key, generation: 10});
  acquireGpsDetailTelemetry(key);
  const leaveNew = acquireGpsDetailTelemetry({...key, generation: 10});
  leaveGps(); leaveSensors(); leaveNavigation();
  expect(h.unregisters.map(f => f.mock.calls.length)).toEqual([1,1,1,1,0,0]);
  leaveNew();
  expect(h.unregisters.every(f => f.mock.calls.length === 1)).toBe(true);
});

it('shares the GNSS poll between overlapping map and dashboard leases and rejects stale map ownership', () => {
  const key = {sessionId: 'map', generation: 15};
  const h = schedulerHarness();
  identify('INAV', 2, 5);
  jest.spyOn(mspSessionCoordinator, 'getTelemetryScheduler').mockReturnValue(h.scheduler);
  jest.spyOn(mspSessionCoordinator, 'getSessionKey').mockReturnValue(key);
  const releaseOld = acquireGpsPositionTelemetry({...key, generation: 14});
  expect(h.definitions).toHaveLength(0);
  const releaseMap = acquireGpsPositionTelemetry(key);
  expect(h.definitions.map(d => d.id)).toEqual([GPS_DETAIL_RAW_POLL_ID]);
  const releaseDashboard = acquireGpsDetailTelemetry(key);
  expect(h.definitions.map(d => (d as {command?: number}).command)).toEqual([106, 166]);
  releaseDashboard();
  releaseOld();
  expect(h.unregisters.map(fn => fn.mock.calls.length)).toEqual([0, 1]);
  releaseMap();
  expect(h.unregisters.map(fn => fn.mock.calls.length)).toEqual([1, 1]);
});

it.each([['INAV',2,6],['EMUFLIGHT',1,47],['UNKNOWN',2,5]] as const)('issues no panel requests for %s %i.%i', (family,major,minor) => {
  const h = schedulerHarness();
  const key = {sessionId:'unknown', generation:1};
  identify(family,major,minor);
  jest.spyOn(mspSessionCoordinator, 'getTelemetryScheduler').mockReturnValue(h.scheduler);
  jest.spyOn(mspSessionCoordinator, 'getSessionKey').mockReturnValue(key);
  acquireGpsDetailTelemetry(key)(); acquireInavSensorHealth(key)(); acquireInavNavStatus(key)();
  expect(h.definitions).toHaveLength(0);
});
