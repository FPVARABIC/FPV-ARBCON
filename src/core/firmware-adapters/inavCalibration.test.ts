import { MspPayloadReadError } from '../protocol/msp/decoding/MspPayloadReader';
import {
  calibrationFaces,
  decodeInavCalibration,
  loadInavCalibration,
} from './inavCalibration';

// Byte positions are from fc_msp.c in INAV 9.1.0, independent of the decoder.
const payload = Uint8Array.of(
  0b11010101,
  0xfc,
  0xff,
  0x00,
  0x80,
  0xff,
  0x7f, // acc zero –4, –32768, 32767
  0,
  16,
  0,
  17,
  0,
  15, // acc gain
  0xfe,
  0xff,
  1,
  0,
  2,
  0, // mag zero
  0x80,
  0xc8, // unsigned 200.5 in Q8.8
  0,
  4,
  0,
  5,
  0,
  3, // mag gain
);

it('decodes the signed offsets, X/Y/Z gain slots and nonnegative optical-flow factor', () => {
  expect(decodeInavCalibration(payload)).toEqual({
    faces: [true, false, true, false, true, false],
    accelerometer: { offset: [-4, -32768, 32767], gain: [4096, 4352, 3840] },
    compass: { offset: [-2, 1, 2], gain: [1024, 1280, 768] },
    opticalFlowScale: 200.5,
  });
});

it.each(['+Z', '−Z', '+Y', '+X', '−Y', '−X'])(
  'maps a single firmware orientation bit to %s',
  face => {
    const bit = ['+Z', '−Z', '+Y', '+X', '−Y', '−X'].indexOf(face);
    const data = new Uint8Array(27);
    data[0] = 2 ** bit;
    const { faces } = decodeInavCalibration(data);
    expect(calibrationFaces.filter((_, i) => faces[i])).toEqual([face]);
  },
);

it('rejects every truncated packet instead of supplying zeroes for missing coefficients', () => {
  for (let n = 0; n < payload.length; n++) {
    expect(() => decodeInavCalibration(payload.subarray(0, n))).toThrow(
      MspPayloadReadError,
    );
  }
});

it('skips calibration reads when no measured sensor is healthy, including unknown health codes', async () => {
  const read = jest
    .fn()
    .mockResolvedValue(Uint8Array.of(1, 1, 2, 3, 1, 1, 1, 1, 9));
  const result = await loadInavCalibration(read);
  expect(result.calibration).toBeUndefined();
  expect(read.mock.calls).toEqual([[151]]);
});

it('reads health before coefficients, once each, without a write or request payload', async () => {
  const read = jest
    .fn()
    .mockResolvedValueOnce(Uint8Array.of(0, 1, 0, 2, 0, 0, 0, 0, 1))
    .mockResolvedValueOnce(payload);
  const result = await loadInavCalibration(read);
  expect(result.calibration?.opticalFlowScale).toBe(200.5);
  expect(read.mock.calls).toEqual([[151], [14]]);
});

it('stops after an incomplete health report', async () => {
  const read = jest.fn().mockResolvedValue(Uint8Array.of(0, 1, 1));
  await expect(loadInavCalibration(read)).rejects.toThrow(MspPayloadReadError);
  expect(read.mock.calls).toEqual([[151]]);
});
