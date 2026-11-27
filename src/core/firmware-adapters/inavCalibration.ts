import { MspPayloadReader } from '../protocol/msp/decoding/MspPayloadReader';
import {
  decodeInavSensorStatus,
  INAV_MSP_SENSOR_STATUS,
} from '../protocol/msp/decoding/decodeInavTelemetry';
import type { InavRead } from './inavScreenRead';

// INAV 9.1.0, fc/fc_msp.c (MSP_CALIBRATION_DATA): the 27-byte payload
// always includes compass and optical-flow slots, even on builds without them.
const INAV_MSP_CALIBRATION_DATA = 14;
export const calibrationSensors = [
  'accelerometer',
  'compass',
  'opticalFlow',
] as const;
export type AxisValues = readonly [number, number, number];

// sensors/acceleration.c: getPrimaryAxisIndex + accGetCalibrationAxisFlags.
// Labels refer to the dominant signed sensor reading after sensor alignment.
export const calibrationFaces = ['+Z', '−Z', '+Y', '+X', '−Y', '−X'] as const;

function readAxes(reader: MspPayloadReader): AxisValues {
  return [reader.readS16LE(), reader.readS16LE(), reader.readS16LE()];
}

export function decodeInavCalibration(payload: Uint8Array) {
  const reader = new MspPayloadReader(payload);
  const flags = reader.readU8();
  // eslint-disable-next-line no-bitwise -- six individual wire flags
  const faces = calibrationFaces.map((_, bit) => (flags & (1 << bit)) !== 0);
  const accelerometer = { offset: readAxes(reader), gain: readAxes(reader) };
  const compassOffset = readAxes(reader);
  // Firmware writes and reads the nonnegative factor as unsigned Q8.8.
  const opticalFlowScale = reader.readU16LE() / 256;
  const compass = { offset: compassOffset, gain: readAxes(reader) };
  return { faces, accelerometer, compass, opticalFlowScale };
}

export async function loadInavCalibration(read: InavRead) {
  const { sensors } = decodeInavSensorStatus(
    await read(INAV_MSP_SENSOR_STATUS),
  );
  const hasHealthySensor = calibrationSensors.some(
    sensor => sensors[sensor] === 1,
  );
  const calibration = hasHealthySensor
    ? decodeInavCalibration(await read(INAV_MSP_CALIBRATION_DATA))
    : undefined;
  return { sensors, calibration };
}
