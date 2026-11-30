import {decodeBatteryConfiguration, decodeCurrentMeterConfiguration, decodeVoltageMeterConfiguration} from './decodePowerConfiguration';
describe('power configuration decoders', () => {it('uses API 1.47 centivolt fields instead of rounded legacy bytes', () => {expect(decodeBatteryConfiguration(Uint8Array.from([33, 43, 35, 220, 5, 1, 1, 64, 1, 44, 2, 104, 1]))).toEqual({minCellCentivolts: 320, maxCellCentivolts: 556, warningCellCentivolts: 360, capacityMah: 1500, voltageMeterSource: 1, currentMeterSource: 1});}); it('decodes framed voltage and signed current calibration records', () => {expect(decodeVoltageMeterConfiguration(Uint8Array.from([1, 5, 10, 0, 110, 10, 1]))).toEqual([{id: 10, sensorType: 0, scale: 110, divider: 10, multiplier: 1}]); expect(decodeCurrentMeterConfiguration(Uint8Array.from([1, 6, 10, 1, 24, 252, 16, 39]))).toEqual([{id: 10, sensorType: 1, scale: -1000, offset: 10000}]);});});

describe('short battery replies retain their reported resolution', () => {
  const wire = Uint8Array.from([33, 43, 35, 220, 5, 1, 1, 75, 1, 175, 1, 95, 1]);
  it.each([
    [7, 330, 430, 350, [1, 1, 1]],
    [8, 330, 430, 350, [1, 1, 1]],
    [9, 331, 430, 350, [2, 1, 1]],
    [11, 331, 431, 350, [2, 2, 1]],
    [12, 331, 431, 350, [2, 2, 1]],
  ] as const)('uses only complete precision fields in %i bytes', (length, min, max, warning, resolution) => {
    expect(decodeBatteryConfiguration(wire.slice(0, length))).toMatchObject({
      minCellCentivolts: min, maxCellCentivolts: max, warningCellCentivolts: warning,
      thresholdDecimals: {min: resolution[0], max: resolution[1], warning: resolution[2]},
    });
  });

  it('retains a genuine zero while rejecting an incomplete fixed header', () => {
    const zero = wire.slice();
    zero.fill(0, 11, 13);
    expect(decodeBatteryConfiguration(zero).warningCellCentivolts).toBe(0);
    expect(() => decodeBatteryConfiguration(wire.slice(0, 6))).toThrow();
  });
});
