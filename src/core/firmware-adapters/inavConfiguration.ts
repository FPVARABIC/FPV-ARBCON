// INAV API 2.5. All editor requests use native MSPv2, including BOXNAMES,
// whose response can exceed the one-byte MSPv1 length.
import type { MspRequester } from '../protocol/msp/identification/MspIdentificationService';

export const INAV_CONFIG = {
  name: 10,
  setName: 11,
  ranges: 34,
  setRange: 35,
  alignment: 38,
  setAlignment: 39,
  boxNames: 116,
  boxIds: 119,
  uid: 160,
  eeprom: 250,
  timezone: 0x1001,
  setTimezone: 0x1002,
  ports: 0x1009,
  setPort: 0x100a,
  status: 0x2000,
  timers: 0x203a,
} as const;

export interface InavPort {
  readonly id: number;
  readonly mask: number;
  readonly baud: readonly number[];
}
export interface InavModeSlot {
  readonly mode: number;
  readonly aux: number;
  readonly start: number;
  readonly end: number;
}
export interface InavMode {
  readonly id: number;
  readonly name: string;
}
export type InavPorts = {
  readonly kind: 'PORTS';
  readonly ports: readonly InavPort[];
};
export type InavGeneral = {
  readonly kind: 'CONFIGURATIONS';
  readonly name: readonly number[];
  readonly alignment: readonly string[];
  readonly clock?: { readonly offset: string; readonly daylight?: number };
};
export type InavModes = {
  readonly kind: 'MODES';
  readonly modes: readonly InavMode[];
  readonly slots: readonly InavModeSlot[];
};
export type InavConfiguration = InavPorts | InavGeneral | InavModes;
export type InavSection = InavConfiguration['kind'];

export const BAUD_RATES = [
  0, 1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200, 230400, 250000,
  460800, 921600, 1000000, 1500000, 2000000, 2470000,
] as const;
export const BAUD_CHOICES = [
  [2, 3, 4, 5, 6, 7, 8, 9],
  [4, 5, 6, 7, 8, 9],
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 11],
  [5, 6, 7, 8, 9, 10],
] as const;
export const PORT_FUNCTION_BITS = [
  0, 1, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23,
  25, 26, 27,
] as const;
const editableMask = PORT_FUNCTION_BITS.reduce<number>(
  (mask, bit) => mask | (1 << bit),
  0,
);
const uniqueFunctions = [1, 6, 11, 12, 14, 16, 17, 18, 20, 21, 25];
const mspShareable = [3, 4, 5, 7, 8, 9, 15];
const empty = new Uint8Array(0);

export function portHas(mask: number, bit: number): boolean {
  return (mask & (1 << bit)) !== 0;
}
export function isEmptySlot(s: InavModeSlot): boolean {
  return s.mode === 0 && s.aux === 0 && s.start === 0 && s.end === 0;
}
export const EMPTY_SLOT: InavModeSlot = Object.freeze({
  mode: 0,
  aux: 0,
  start: 0,
  end: 0,
});
const listEqual = <T>(a: readonly T[], b: readonly T[]) =>
  a.length === b.length && a.every((value, i) => value === b[i]);
const slotEqual = (a: InavModeSlot, b: InavModeSlot) =>
  a.mode === b.mode &&
  a.aux === b.aux &&
  a.start === b.start &&
  a.end === b.end;
const modesEqual = (a: InavModes, b: InavModes) =>
  a.modes.length === b.modes.length &&
  a.modes.every((m, i) => m.id === b.modes[i].id && m.name === b.modes[i].name);
const inRange = (v: number, min: number, max: number) =>
  Number.isInteger(v) && v >= min && v <= max;

export type InavValidation =
  | 'INVALID'
  | 'PORT_COUNT'
  | 'PORT_SHARE'
  | 'PORT_UNIQUE'
  | 'PORT_UNKNOWN'
  | 'BAUD'
  | 'NAME'
  | 'ALIGNMENT'
  | 'CLOCK'
  | 'RANGE';
export class InavConfigurationError extends Error {
  constructor(readonly reason: InavValidation) {
    super(reason);
  }
}
function ensure(
  condition: boolean,
  reason: InavValidation = 'INVALID',
): asserts condition {
  if (!condition) throw new InavConfigurationError(reason);
}
function view(bytes: Uint8Array) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}
function unique(values: readonly number[]) {
  return new Set(values).size === values.length;
}

export function displayInavName(bytes: readonly number[]): string {
  try {
    return decodeURIComponent(
      bytes.map(b => '%' + b.toString(16).padStart(2, '0')).join(''),
    );
  } catch {
    return String.fromCharCode(...bytes);
  } // Preserve legacy bytes until the name is actually edited.
}
export function encodeInavName(text: string): number[] {
  const tokens =
    encodeURIComponent(text.replace(/[\uD800-\uDFFF]/gu, '\uFFFD')).match(
      /%[0-9A-F]{2}|./g,
    ) ?? [];
  return tokens.map(t =>
    t.length === 3 ? parseInt(t.slice(1), 16) : t.charCodeAt(0),
  );
}
function tenths(text: string): number {
  const normalized = text
    .trim()
    .replace(/[٠-٩]/g, c => String(c.charCodeAt(0) - 0x660))
    .replace(/[٫,]/g, '.');
  if (!/^[+-]?(?:\d+(?:\.\d?)?|\.\d)$/.test(normalized)) return NaN;
  return Math.round(Number(normalized) * 10);
}
function minutes(value: string) {
  const text = value
    .trim()
    .replace(/[٠-٩]/g, c => String(c.charCodeAt(0) - 0x660));
  return /^[+-]?\d+$/.test(text) ? Number(text) : NaN;
}
function clockEqual(a: InavGeneral['clock'], b: InavGeneral['clock']) {
  if (!a || !b) return a === b;
  return minutes(a.offset) === minutes(b.offset) && a.daylight === b.daylight;
}
export function inavConfigEqual(
  a: InavConfiguration,
  b: InavConfiguration,
): boolean {
  if (a.kind === 'PORTS' && b.kind === 'PORTS')
    return (
      a.ports.length === b.ports.length &&
      a.ports.every(
        (p, i) =>
          p.id === b.ports[i].id &&
          p.mask === b.ports[i].mask &&
          listEqual(p.baud, b.ports[i].baud),
      )
    );
  if (a.kind === 'MODES' && b.kind === 'MODES')
    return (
      modesEqual(a, b) &&
      a.slots.length === b.slots.length &&
      a.slots.every((s, i) => slotEqual(s, b.slots[i]))
    );
  return (
    a.kind === 'CONFIGURATIONS' &&
    b.kind === 'CONFIGURATIONS' &&
    listEqual(a.name, b.name) &&
    clockEqual(a.clock, b.clock) &&
    listEqual(a.alignment.map(tenths), b.alignment.map(tenths))
  );
}

// Freeze every baseline including its children. UI edits always replace the affected row.
export async function readInavConfiguration(
  kind: InavSection,
  requester: MspRequester,
  check: () => void,
): Promise<InavConfiguration> {
  const read = async (command: number) => {
    check();
    const result = await requester.request(command, empty, {
      wireFormat: 'v2', beforeFirstDispatch: check,
    });
    check();
    return result.payload;
  };
  if (kind === 'PORTS') {
    const bytes = await read(INAV_CONFIG.ports);
    ensure(bytes.length > 0 && bytes.length % 9 === 0);
    const ports: InavPort[] = [];
    for (let i = 0; i < bytes.length; i += 9) {
      ports.push(
        Object.freeze({
          id: bytes[i],
          mask: view(bytes).getUint32(i + 1, true),
          baud: Object.freeze(Array.from(bytes.slice(i + 5, i + 9))),
        }),
      );
    }
    ensure(unique(ports.map(p => p.id)));
    return Object.freeze({ kind, ports: Object.freeze(ports) });
  }
  if (kind === 'CONFIGURATIONS') {
    const name = await read(INAV_CONFIG.name);
    const alignment = await read(INAV_CONFIG.alignment);
    ensure(name.length <= 16 && alignment.length === 6);
    const angles = [0, 2, 4].map(i =>
      String(view(alignment).getInt16(i, true) / 10),
    );
    let clock: InavGeneral['clock'];
    try {
      const zone = await read(INAV_CONFIG.timezone);
      ensure(zone.length === 2 || zone.length === 3);
      clock = Object.freeze({
        offset: String(view(zone).getInt16(0, true)),
        daylight: zone.length === 3 ? zone[2] : undefined,
      });
    } catch (error) {
      if (
        !(
          typeof error === 'object' &&
          error &&
          'code' in error &&
          error.code === 'MSP_REMOTE_ERROR'
        )
      )
        throw error;
      check();
    }
    return Object.freeze({
      kind,
      name: Object.freeze(Array.from(name)),
      alignment: Object.freeze(angles),
      clock,
    });
  }
  const names = String.fromCharCode(
    ...(await read(INAV_CONFIG.boxNames)),
  ).split(';');
  if (names[names.length - 1] === '') names.pop();
  const ids = await read(INAV_CONFIG.boxIds);
  const bytes = await read(INAV_CONFIG.ranges);
  ensure(
    names.length > 0 &&
      names.every(n => n.trim().length > 0) &&
      ids.length === names.length &&
      unique(Array.from(ids)),
  );
  ensure(bytes.length > 0 && bytes.length % 4 === 0 && bytes.length / 4 <= 256);
  const modes = names.map((name, i) => Object.freeze({ id: ids[i], name }));
  const slots: InavModeSlot[] = [];
  for (let i = 0; i < bytes.length; i += 4)
    slots.push(
      Object.freeze({
        mode: bytes[i],
        aux: bytes[i + 1],
        start: bytes[i + 2],
        end: bytes[i + 3],
      }),
    );
  return Object.freeze({
    kind,
    modes: Object.freeze(modes),
    slots: Object.freeze(slots),
  });
}

export type InavWrite = {
  readonly command: number;
  readonly payload: Uint8Array;
  readonly stage: string;
};
function validateMask(original: InavPort, edited: InavPort) {
  ensure(
    inRange(edited.mask, 0, 0xffffffff) &&
      ((original.mask ^ edited.mask) & ~editableMask) === 0,
    'PORT_UNKNOWN',
  );
  const bits = Array.from({ length: 32 }, (_, i) => i).filter(bit =>
    portHas(edited.mask, bit),
  );
  if (bits.length <= 1) return;
  ensure(
    bits.length === 2 &&
      ((bits[0] === 0 && mspShareable.includes(bits[1])) ||
        (bits.includes(6) && (bits.includes(4) || bits.includes(9)))),
    'PORT_SHARE',
  );
}

export function planInavWrites(
  base: InavConfiguration,
  draft: InavConfiguration,
): InavWrite[] {
  const writes: InavWrite[] = [];
  if (base.kind === 'PORTS' && draft.kind === 'PORTS') {
    ensure(base.ports.length === draft.ports.length);
    let changedMask = false;
    draft.ports.forEach((port, i) => {
      const original = base.ports[i];
      ensure(port.id === original.id && port.baud.length === 4);
      if (original.mask === port.mask && listEqual(original.baud, port.baud))
        return;
      ensure(
        port.baud.every(
          (v, j) =>
            inRange(v, 0, BAUD_RATES.length - 1) &&
            (v === original.baud[j] ||
              (BAUD_CHOICES[j] as readonly number[]).includes(v)),
        ),
        'BAUD',
      );
      if (port.mask !== original.mask) {
        changedMask = true;
        validateMask(original, port);
        for (const bit of uniqueFunctions) {
          if (portHas(port.mask, bit) && !portHas(original.mask, bit))
            ensure(
              draft.ports.filter(p => portHas(p.mask, bit)).length === 1,
              'PORT_UNIQUE',
            );
        }
      }
      const payload = new Uint8Array(9);
      payload[0] = port.id;
      view(payload).setUint32(1, port.mask, true);
      payload.set(port.baud, 5);
      writes.push({
        command: INAV_CONFIG.setPort,
        payload,
        stage: 'port-' + port.id,
      });
    });
    if (changedMask)
      ensure(
        inRange(draft.ports.filter(p => portHas(p.mask, 0)).length, 1, 3),
        'PORT_COUNT',
      );
  } else if (
    base.kind === 'CONFIGURATIONS' &&
    draft.kind === 'CONFIGURATIONS'
  ) {
    if (!listEqual(base.name, draft.name)) {
      ensure(
        draft.name.length <= 16 &&
          draft.name.every(v => inRange(v, 32, 255) && v !== 127),
        'NAME',
      );
      writes.push({
        command: INAV_CONFIG.setName,
        payload: Uint8Array.from(draft.name),
        stage: 'name',
      });
    }
    const angles = draft.alignment.map(tenths);
    ensure(angles.length === 3, 'ALIGNMENT');
    if (!listEqual(base.alignment.map(tenths), angles)) {
      ensure(
        angles.every(v => inRange(v, -1800, 3600)),
        'ALIGNMENT',
      );
      const payload = new Uint8Array(6);
      angles.forEach((value, i) => view(payload).setInt16(i * 2, value, true));
      writes.push({
        command: INAV_CONFIG.setAlignment,
        payload,
        stage: 'alignment',
      });
    }
    if (!clockEqual(base.clock, draft.clock)) {
      ensure(!!base.clock && !!draft.clock, 'CLOCK');
      const { offset, daylight } = draft.clock;
      ensure(
        inRange(minutes(offset), -720, 840) &&
          (daylight === base.clock.daylight ||
            (base.clock.daylight !== undefined &&
              daylight !== undefined &&
              inRange(daylight, 0, 2))),
        'CLOCK',
      );
      const payload = new Uint8Array(daylight === undefined ? 2 : 3);
      view(payload).setInt16(0, minutes(offset), true);
      if (daylight !== undefined) payload[2] = daylight;
      writes.push({
        command: INAV_CONFIG.setTimezone,
        payload,
        stage: 'timezone',
      });
    }
  } else if (base.kind === 'MODES' && draft.kind === 'MODES') {
    ensure(modesEqual(base, draft) && base.slots.length === draft.slots.length);
    draft.slots.forEach((slot, i) => {
      if (slotEqual(base.slots[i], slot)) return;
      ensure(
        isEmptySlot(slot) ||
          (draft.modes.some(m => m.id === slot.mode) &&
            inRange(slot.aux, 0, 29) &&
            inRange(slot.start, 0, 47) &&
            inRange(slot.end, slot.start + 1, 48)),
        'RANGE',
      );
      writes.push({
        command: INAV_CONFIG.setRange,
        payload: Uint8Array.of(i, slot.mode, slot.aux, slot.start, slot.end),
        stage: 'slot-' + i,
      });
    });
  } else throw new InavConfigurationError('INVALID');
  return writes;
}

export function inavIsArmed(bytes: Uint8Array): boolean {
  // FC 9.1 writes 13 header bytes, the mode mask in uint32 words, then the mixer profile.
  ensure(bytes.length >= 18 && (bytes.length - 14) % 4 === 0);
  return (view(bytes).getUint32(9, true) & 4) !== 0;
}
