/** The flight-controller inspection screens can issue only these reads. */
export type InavRead = (
  command: number,
  payload?: Uint8Array,
) => Promise<Uint8Array>;

const emptyReads = new Set([
  14,
  20,
  151, // calibration, mission summary, sensor status
  0x1005,
  0x2000,
  0x2010,
  0x2020, // mixer rules, active profile and geometry
  0x2027,
  0x2028,
  0x203c, // global variables, programming PIDs and occupied slots
]);

export function isInavScreenRead(
  command: number,
  payload: Uint8Array,
): boolean {
  if (command === 118)
    return payload.length === 1 && payload[0] > 0 && payload[0] < 254;
  if (command === 0x203b) return payload.length === 1 && payload[0] < 64;
  return emptyReads.has(command) && payload.length === 0;
}
