import {MspPayloadReader} from './MspPayloadReader';

export interface MspBatteryConfiguration {
  readonly minCellCentivolts: number;
  readonly maxCellCentivolts: number;
  readonly warningCellCentivolts: number;
  readonly capacityMah: number;
  readonly voltageMeterSource: number;
  readonly currentMeterSource: number;
  /** Only present when one or more limits came from the rounded legacy fields. */
  readonly thresholdDecimals?: Readonly<Record<'min' | 'max' | 'warning', 1 | 2>>;
}
export interface MspVoltageMeterConfiguration {readonly id: number; readonly sensorType: number; readonly scale: number; readonly divider: number; readonly multiplier: number}
export interface MspCurrentMeterConfiguration {readonly id: number; readonly sensorType: number; readonly scale: number; readonly offset: number}
export interface MspPowerConfigurationSnapshot {readonly writeContractUnverified?: true; readonly batteryProfile?: {readonly count: number; readonly index: number}; readonly battery: MspBatteryConfiguration; readonly voltageMeters: readonly MspVoltageMeterConfiguration[]; readonly currentMeters: readonly MspCurrentMeterConfiguration[]}

export function decodeBatteryConfiguration(payload: Uint8Array): MspBatteryConfiguration {
  const reader = new MspPayloadReader(payload);
  const legacyMin = reader.readU8();
  const legacyMax = reader.readU8();
  const legacyWarning = reader.readU8();
  const capacityMah = reader.readU16LE();
  const voltageMeterSource = reader.readU8();
  const currentMeterSource = reader.readU8();

  // The fixed header uses tenths of a volt. Each complete extension field
  // supersedes its own legacy value, even when the precise value is zero.
  const min = reader.remaining() >= 2 ? 2 : 1;
  const minCellCentivolts = min === 2 ? reader.readU16LE() : legacyMin * 10;
  const max = reader.remaining() >= 2 ? 2 : 1;
  const maxCellCentivolts = max === 2 ? reader.readU16LE() : legacyMax * 10;
  const warning = reader.remaining() >= 2 ? 2 : 1;
  const warningCellCentivolts = warning === 2 ? reader.readU16LE() : legacyWarning * 10;
  return Object.freeze({
    minCellCentivolts, maxCellCentivolts, warningCellCentivolts, capacityMah,
    voltageMeterSource, currentMeterSource,
    ...(warning === 1 ? {thresholdDecimals: Object.freeze({min, max, warning} as const)} : {}),
  });
}

export function decodeVoltageMeterConfiguration(payload: Uint8Array): readonly MspVoltageMeterConfiguration[] {
  const reader = new MspPayloadReader(payload, {lenient: true}); const count = reader.readU8(); const meters: MspVoltageMeterConfiguration[] = [];
  for (let index = 0; index < count; index += 1) {
    const length = reader.readU8(); const bytes = reader.readBytes(length); if (length !== 5 || bytes.length !== length) continue;
    meters.push(Object.freeze({id: bytes[0], sensorType: bytes[1], scale: bytes[2], divider: bytes[3], multiplier: bytes[4]}));
  }
  // Trailing bytes beyond the declared subframes belong to a firmware
  // newer than this build; Betaflight ignores them, so do we.
  return Object.freeze(meters);
}

export function decodeCurrentMeterConfiguration(payload: Uint8Array): readonly MspCurrentMeterConfiguration[] {
  const reader = new MspPayloadReader(payload, {lenient: true}); const count = reader.readU8(); const meters: MspCurrentMeterConfiguration[] = [];
  for (let index = 0; index < count; index += 1) {
    const length = reader.readU8(); const bytes = reader.readBytes(length); if (length !== 6 || bytes.length !== length) continue;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    meters.push(Object.freeze({id: bytes[0], sensorType: bytes[1], scale: view.getInt16(2, true), offset: view.getInt16(4, true)}));
  }
  // As above: extra trailing bytes are ignored, never fatal.
  return Object.freeze(meters);
}


/** Each pinned Betaflight meter subframe carries a known type and a unique wire ID.
 * Display may skip unfamiliar layouts. Re-encoding them is not qualified. */
export function hasQualifiedMeterLayout(payload: Uint8Array, kind: 'VOLTAGE' | 'CURRENT'): boolean {
  const count = payload[0];
  const width = kind === 'VOLTAGE' ? 5 : 6;
  if (payload.length !== 1 + count * (width + 1)) return false;
  const ids = new Set<number>();
  for (let offset = 1; offset < payload.length; offset += width + 1) {
    const id = payload[offset + 1];
    const type = payload[offset + 2];
    if (payload[offset] !== width || ids.has(id) ||
        (type !== 0 && !(kind === 'CURRENT' && type === 1))) return false;
    ids.add(id);
  }
  return true;
}
