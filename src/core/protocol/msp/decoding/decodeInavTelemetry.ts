import { MspPayloadReader } from './MspPayloadReader';
import type { MspDetailedGps } from './decodeDetailedGps';

// INAV Configurator js/msp/MSPHelper.js and js/msp/MSPCodes.js at 95504dce.
export const INAV_MSP_GPS_STATISTICS = 166;
export const INAV_MSP_SENSOR_STATUS = 151;

export function decodeInavDetailedGps(payload: Uint8Array): MspDetailedGps {
  const reader = new MspPayloadReader(payload);
  const fixFlagRaw = reader.readU8();
  const satelliteCount = reader.readU8();
  const latitudeDegrees = (reader.readU32LE() | 0) / 10_000_000;
  const longitudeDegrees = (reader.readU32LE() | 0) / 10_000_000;
  const altitudeMeters = reader.readS16LE();
  const groundSpeedCentimetersPerSecond = reader.readU16LE();
  const groundCourseDecidegrees = reader.readU16LE();
  const hdopHundredths = reader.readU16LE();
  return {
    hasFix:
      (fixFlagRaw === 1 || fixFlagRaw === 2) &&
      Math.abs(latitudeDegrees) <= 90 &&
      Math.abs(longitudeDegrees) <= 180,
    fixFlagRaw,
    satelliteCount,
    latitudeDegrees,
    longitudeDegrees,
    altitudeMeters,
    groundSpeedCentimetersPerSecond,
    groundCourseDecidegrees,
    hdopHundredths,
  };
}

export function decodeInavGpsStatistics(payload: Uint8Array) {
  const reader = new MspPayloadReader(payload);
  return {
    messageIntervalMs: reader.readU16LE(),
    errors: reader.readU32LE(),
    timeouts: reader.readU32LE(),
    packetCount: reader.readU32LE(),
    hdopHundredths: reader.readU16LE(),
    horizontalErrorCm: reader.readU16LE(),
    verticalErrorCm: reader.readU16LE(),
  };
}

export function decodeInavSensorStatus(payload: Uint8Array) {
  const reader = new MspPayloadReader(payload);
  return {
    hardwareHealth: reader.readU8(),
    sensors: {
      gyro: reader.readU8(),
      accelerometer: reader.readU8(),
      compass: reader.readU8(),
      barometer: reader.readU8(),
      gps: reader.readU8(),
      rangefinder: reader.readU8(),
      airspeed: reader.readU8(),
      opticalFlow: reader.readU8(),
    },
  };
}

// INAV 9.1.0 src/main/fc/fc_msp.c, MSP_NAV_STATUS.
export const INAV_MSP_NAV_STATUS = 121;

export function decodeInavNavStatus(payload: Uint8Array) {
  const reader = new MspPayloadReader(payload);
  return {
    mode: reader.readU8(),
    state: reader.readU8(),
    waypointAction: reader.readU8(),
    waypointNumber: reader.readU8(),
    statusCode: reader.readU8(),
    headingHoldDegrees: reader.readS16LE(),
  };
}
