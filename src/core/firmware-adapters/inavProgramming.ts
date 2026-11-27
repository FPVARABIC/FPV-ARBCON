import type { InavRead } from './inavScreenRead';

// INAV fc_msp.c and programming/{logic_condition,pid,global_variables}.h,
// revision 153175031789d553256c78478c1f4dca4855cae7.
const CONFIGURED_SLOTS = 0x203c;
const LOGIC_SLOT = 0x203b;
const PROGRAMMING_PIDS = 0x2028;
const GLOBAL_VARIABLES = 0x2027;
export const LOGIC_CAPACITY = 64;
export const PID_CAPACITY = 4;
const GLOBAL_CAPACITY = 8;

export interface ProgrammingOperand {
  type: number;
  value: number;
}

export interface LogicSlot {
  index: number;
  enabled: number;
  activator: number;
  operation: number;
  a: ProgrammingOperand;
  b: ProgrammingOperand;
  flags: number;
}

export interface ProgrammingPid {
  index: number;
  enabled: number;
  setpoint: ProgrammingOperand;
  measurement: ProgrammingOperand;
  // The firmware stores unsigned 16-bit gains in thousandths.
  gains: readonly number[];
}

function viewOf(bytes: Uint8Array) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function operand(view: DataView, offset: number): ProgrammingOperand {
  return {
    type: view.getUint8(offset),
    value: view.getInt32(offset + 1, true),
  };
}

function decodeLogicSlot(index: number, bytes: Uint8Array): LogicSlot {
  if (bytes.length !== 14) throw new Error('Unexpected INAV logic slot length');
  const view = viewOf(bytes);
  return {
    index,
    enabled: bytes[0],
    activator: view.getInt8(1),
    operation: bytes[2],
    a: operand(view, 3),
    b: operand(view, 8),
    flags: bytes[13],
  };
}

function decodePids(bytes: Uint8Array): ProgrammingPid[] | null {
  const recordLength = 19;
  if (bytes.length !== PID_CAPACITY * recordLength) return null;
  const view = viewOf(bytes);
  return Array.from({ length: PID_CAPACITY }, (_, index) => {
    const start = index * recordLength;
    return {
      index,
      enabled: bytes[start],
      setpoint: operand(view, start + 1),
      measurement: operand(view, start + 6),
      gains: [11, 13, 15, 17].map(offset =>
        view.getUint16(start + offset, true),
      ),
    };
  });
}

export function isConfiguredPid(pid: ProgrammingPid) {
  return (
    pid.enabled !== 0 ||
    pid.setpoint.type !== 0 ||
    pid.setpoint.value !== 0 ||
    pid.measurement.type !== 0 ||
    pid.measurement.value !== 0 ||
    pid.gains.some(value => value !== 0)
  );
}

function decodeVariables(bytes: Uint8Array) {
  if (bytes.length !== GLOBAL_CAPACITY * 4) return null;
  const view = viewOf(bytes);
  return Array.from({ length: GLOBAL_CAPACITY }, (_, index) =>
    view.getInt32(index * 4, true),
  );
}

async function readSection<T>(
  read: InavRead,
  command: number,
  decode: (bytes: Uint8Array) => T,
) {
  try {
    return decode(await read(command));
  } catch (error) {
    if (
      typeof error === 'object' &&
      error &&
      'code' in error &&
      error.code === 'MSP_REMOTE_ERROR'
    )
      return null;
    throw error;
  }
}

export async function readInavProgramming(read: InavRead) {
  const mask = await read(CONFIGURED_SLOTS);
  if (mask.length !== LOGIC_CAPACITY / 8)
    throw new Error('Unexpected INAV logic bitmap length');
  const slots: LogicSlot[] = [];
  for (let index = 0; index < LOGIC_CAPACITY; index++) {
    // eslint-disable-next-line no-bitwise -- INAV assigns one bit per slot in little-endian byte order.
    if ((mask[index >>> 3] & (1 << index % 8)) !== 0) {
      const bytes = await read(LOGIC_SLOT, Uint8Array.of(index));
      slots.push(decodeLogicSlot(index, bytes));
    }
  }
  const pids = await readSection(read, PROGRAMMING_PIDS, decodePids);
  const variables = await readSection(read, GLOBAL_VARIABLES, decodeVariables);
  return { slots, pids, variables };
}
