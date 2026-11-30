import * as protocol from './mspCommands';
import * as lights from './ledStripCommands';
import * as profiles from './pidProfileCommands';

const effect = protocol.betaflightPersistenceEffect;
it('classifies every declared settings setter and settings changes with non-SET names', () => {
  for (const [name, command] of Object.entries({
    ...protocol,
    ...lights,
    ...profiles,
  })) {
    if (typeof command === 'number' && /^MSP2?_(COMMON_)?SET_/.test(name)) {
      expect({ name, protected: effect(command) !== 'none' }).toEqual({
        name,
        protected: true,
      });
    }
  }
  expect(effect(profiles.MSP_COPY_PROFILE)).toBe('setting');
  expect(effect(protocol.MSP_SELECT_SETTING)).toBe('setting');
  expect(effect(protocol.MSP_ACC_CALIBRATION)).toBe('calibration');
  expect(effect(protocol.MSP_MAG_CALIBRATION)).toBe('calibration');
});
it('distinguishes whole-board commit, settings with qualified preimages, and read-only probes', () => {
  expect(effect(protocol.MSP_EEPROM_WRITE)).toBe('globalCommit');
  expect(effect(protocol.MSP2_COMMON_SET_SERIAL_CONFIG)).toBe('ports');
  expect(effect(protocol.MSP_SET_FEATURE_CONFIG)).toBe('features');
  expect(effect(protocol.MSP_SET_BATTERY_CONFIG)).toBe('battery');
  expect(effect(protocol.MSP2_SET_TEXT)).toBe('text');
  for (const read of [
    protocol.MSP2_COMMON_SERIAL_CONFIG,
    protocol.MSP_FEATURE_CONFIG,
    protocol.MSP_BATTERY_CONFIG,
    protocol.MSP2_GET_TEXT,
    protocol.MSP_STATUS_EX,
  ]) {
    expect(effect(read)).toBe('none');
  }
});
