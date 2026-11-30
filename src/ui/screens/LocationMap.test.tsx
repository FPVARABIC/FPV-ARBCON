import React from 'react';
import renderer, { act } from 'react-test-renderer';
import type { MspDetailedGps, TelemetryValue } from '../../core';
import { openMapLocation } from '../../platforms/mapLink';
import { LocationMap } from './LocationMap';
import '../../i18n';

const mockAcquire = jest.fn();
const mockRead = jest.fn();
const mockCurrentKey = jest.fn();
const mockGetValue = jest.fn();
jest.mock('../../platforms/mapLink', () => ({ openMapLocation: jest.fn() }));
jest.mock('../../platforms/react-native/protocol/gpsDetailTelemetry', () => ({
  GPS_DETAIL_RAW_POLL_ID: 'gps-detail-raw',
  acquireGpsPositionTelemetry: (...args: unknown[]) => mockAcquire(...args),
}));
jest.mock('../../platforms/react-native/protocol', () => ({
  useTelemetryValue: (...args: unknown[]) => mockRead(...args),
  useMspOwnershipState: () => 'ACTIVE',
  mspSessionCoordinator: {
    getSessionKey: () => mockCurrentKey(),
    getOwnershipState: () => 'ACTIVE',
    getTelemetryScheduler: () => ({ getValue: mockGetValue }),
  },
}));

const gps: MspDetailedGps = {
  latitudeDegrees: -32,
  longitudeDegrees: -77,
  altitudeMeters: 20,
  satelliteCount: 12,
  groundCourseDecidegrees: 0,
  groundSpeedCentimetersPerSecond: 0,
  hasFix: true,
  fixFlagRaw: 2,
};
const key = { sessionId: 'map', generation: 1 };
const fresh: TelemetryValue<MspDetailedGps> = {
  status: 'FRESH',
  value: gps,
  updatedAtMs: 20,
};
const release = jest.fn();
let view: renderer.ReactTestRenderer;
const element = (active = true) => (
  <LocationMap sessionKey={key} active={active} profile="inav-2.5" />
);
const rows = (id: string) => view.root.findAllByProps({ testID: id });
beforeEach(() => {
  mockAcquire.mockReturnValue(release);
  mockCurrentKey.mockReturnValue(key);
  mockRead.mockReturnValue(fresh);
  mockGetValue.mockReturnValue(fresh);
});
afterEach(() => {
  if (view) act(() => view.unmount());
  jest.clearAllMocks();
});

it('projects real southern and western coordinates consistently with the coastline geometry', () => {
  act(() => {
    view = renderer.create(element());
  });
  expect(mockAcquire).toHaveBeenCalledWith(key);
  const marker = rows('location-map-marker')[0];
  expect([marker.props.cx, marker.props.cy]).toEqual([180 - 77, 90 + 32]);
  expect(rows('location-map-empty')).toHaveLength(0);
  expect(openMapLocation).not.toHaveBeenCalled();
  const open = rows('location-map-open-external')[0].props.onPress;
  open();
  expect(openMapLocation).toHaveBeenCalledWith(gps);
  mockCurrentKey.mockReturnValue({ ...key, generation: 2 });
  open();
  expect(openMapLocation).toHaveBeenCalledTimes(1);
  act(() => view.update(element(false)));
  expect(rows('location-map-marker')).toHaveLength(0);
  expect(release).toHaveBeenCalledTimes(1);
});

it.each([
  { status: 'WAITING' },
  { status: 'UNAVAILABLE' },
  { status: 'ERROR', error: 'wire' },
  { status: 'STALE', value: gps, updatedAtMs: 1, ageMs: 3000 },
  { ...fresh, value: { ...gps, coordinatesIncomplete: true } },
  { ...fresh, value: { ...gps, fixFlagRaw: 1 } },
  { ...fresh, value: { ...gps, latitudeDegrees: 91 } },
  { ...fresh, value: { ...gps, longitudeDegrees: Number.NaN } },
])('keeps the atlas available without inventing a marker for %j', sample => {
  mockRead.mockReturnValue(sample);
  act(() => {
    view = renderer.create(element());
  });
  expect(rows('location-map-chart').length).toBeGreaterThan(0);
  expect(rows('location-map-marker')).toHaveLength(0);
  expect(rows('location-map-empty').length).toBeGreaterThan(0);
  expect(rows('location-map-open-external')[0].props.disabled).toBe(true);
  expect(openMapLocation).not.toHaveBeenCalled();
});

it('accepts the equator and prime meridian and rechecks sample freshness at external dispatch', () => {
  const zero = {
    ...fresh,
    value: { ...gps, latitudeDegrees: 0, longitudeDegrees: 0, fixFlagRaw: 1 },
  };
  mockRead.mockReturnValue(zero);
  act(() => {
    view = renderer.create(
      <LocationMap active sessionKey={key} profile="betaflight" />,
    );
  });
  const marker = rows('location-map-marker')[0];
  expect([marker.props.cx, marker.props.cy]).toEqual([180, 90]);
  mockGetValue.mockReturnValue({
    status: 'STALE',
    value: zero.value,
    ageMs: 4000,
    updatedAtMs: 0,
  });
  rows('location-map-open-external')[0].props.onPress();
  expect(openMapLocation).not.toHaveBeenCalled();
});
