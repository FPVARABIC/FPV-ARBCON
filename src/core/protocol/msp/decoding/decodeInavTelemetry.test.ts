import {
  decodeInavDetailedGps,
  decodeInavGpsStatistics,
  decodeInavSensorStatus,
  decodeInavNavStatus,
} from './decodeInavTelemetry';
import { decodeDetailedGps } from './decodeDetailedGps';

const raw = Uint8Array.of(
  2,
  12,
  128,
  105,
  103,
  255,
  0,
  45,
  49,
  1,
  249,
  255,
  123,
  0,
  202,
  0,
  145,
  0,
);
it('distinguishes signed INAV altitude and HDOP from the Betaflight layout', () => {
  expect(decodeInavDetailedGps(raw)).toMatchObject({
    hasFix: true,
    latitudeDegrees: -1,
    longitudeDegrees: 2,
    altitudeMeters: -7,
    hdopHundredths: 145,
    groundSpeedCentimetersPerSecond: 123,
    groundCourseDecidegrees: 202,
  });
  expect(decodeInavDetailedGps(raw).pdopHundredths).toBeUndefined();
  expect(decodeDetailedGps(raw)).toMatchObject({
    altitudeMeters: 65529,
    pdopHundredths: 145,
  });
});
it.each([0, 1, 2, 7])(
  'preserves fix type %i and rejects unspecified types as a valid position',
  fix => {
    const bytes = raw.slice();
    bytes[0] = fix;
    expect(decodeInavDetailedGps(bytes)).toMatchObject({
      fixFlagRaw: fix,
      hasFix: fix === 1 || fix === 2,
    });
  },
);
it('keeps a truncated Betaflight fix flag without publishing a synthetic coordinate', () => {
  expect(decodeDetailedGps(raw.slice(0, 9))).toMatchObject({
    hasFix: true,
    coordinatesIncomplete: true,
  });
});
it('reads a full unsigned packet count and two error dimensions from statistics', () => {
  const bytes = Uint8Array.of(
    200,
    0,
    3,
    0,
    0,
    0,
    4,
    0,
    0,
    0,
    0,
    0,
    0,
    128,
    145,
    0,
    25,
    0,
    50,
    0,
  );
  expect(decodeInavGpsStatistics(bytes)).toEqual({
    messageIntervalMs: 200,
    errors: 3,
    timeouts: 4,
    packetCount: 2147483648,
    hdopHundredths: 145,
    horizontalErrorCm: 25,
    verticalErrorCm: 50,
  });
});
it('keeps all eight hardware statuses in wire order, including unrecognized values', () => {
  expect(
    decodeInavSensorStatus(Uint8Array.of(0, 1, 2, 3, 0, 1, 2, 3, 42)),
  ).toEqual({
    hardwareHealth: 0,
    sensors: {
      gyro: 1,
      accelerometer: 2,
      compass: 3,
      barometer: 0,
      gps: 1,
      rangefinder: 2,
      airspeed: 3,
      opticalFlow: 42,
    },
  });
});
it('reads the navigation report in firmware field order', () => {
  expect(decodeInavNavStatus(Uint8Array.of(3, 5, 1, 4, 9, 251, 255))).toEqual({
    mode: 3,
    state: 5,
    waypointAction: 1,
    waypointNumber: 4,
    statusCode: 9,
    headingHoldDegrees: -5,
  });
});
it('rejects every truncated prefix before publishing any INAV measurement', () => {
  for (const [decode, size] of [
    [decodeInavDetailedGps, 18],
    [decodeInavGpsStatistics, 20],
    [decodeInavSensorStatus, 9],
    [decodeInavNavStatus, 7],
  ] as const) {
    for (let i = 0; i < size; i++)
      expect(() => decode(new Uint8Array(i))).toThrow();
  }
});
