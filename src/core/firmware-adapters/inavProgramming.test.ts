import { readInavProgramming, isConfiguredPid } from './inavProgramming';
import type { InavRead } from './inavScreenRead';

const emptyMask = new Uint8Array(8);
const emptyPids = new Uint8Array(19 * 4);
const emptyVariables = new Uint8Array(4 * 8);

function fixture(
  mask: Uint8Array,
  detail = new Uint8Array(14),
  pids = emptyPids,
  variables = emptyVariables,
) {
  const impl: InavRead = async (command, payload) => {
    switch (command) {
      case 0x203c:
        return mask;
      case 0x203b:
        if (payload?.length !== 1) throw new Error('An index is required');
        return detail;
      case 0x2028:
        return pids;
      case 0x2027:
        return variables;
      default:
        throw new Error('Unexpected request ' + command);
    }
  };
  return jest.fn(impl);
}

it('reads exactly the configured slots, retaining signed and unknown values, even while disabled', async () => {
  const mask = Uint8Array.of(1, 0, 0, 128, 1, 0, 0, 128);
  const buffer = new Uint8Array(17);
  const detail = buffer.subarray(2, 16);
  detail.set([0, 255, 208, 0]);
  const view = new DataView(detail.buffer, detail.byteOffset);
  view.setInt32(4, -37, true);
  detail[8] = 202;
  view.setInt32(9, -2147483648, true);
  detail[13] = 129;
  const read = fixture(mask, detail);
  const { slots } = await readInavProgramming(read);
  expect(slots.map(s => s.index)).toEqual([0, 31, 32, 63]);
  expect(slots[3]).toEqual({
    index: 63,
    enabled: 0,
    activator: -1,
    operation: 208,
    a: { type: 0, value: -37 },
    b: { type: 202, value: -2147483648 },
    flags: 129,
  });
  expect(read.mock.calls.map(([cmd, payload]) => [cmd, payload?.[0]])).toEqual([
    [0x203c, undefined],
    [0x203b, 0],
    [0x203b, 31],
    [0x203b, 32],
    [0x203b, 63],
    [0x2028, undefined],
    [0x2027, undefined],
  ]);
});

it('skips all detail requests for an empty bitmap and reads signed variables and unsigned PID gains', async () => {
  const pids = new Uint8Array(76);
  const variables = new Uint8Array(32);
  const view = new DataView(pids.buffer);
  view.setInt32(2 * 19 + 2, -14000, true);
  view.setUint16(2 * 19 + 17, 65535, true);
  new DataView(variables.buffer).setInt32(28, -42, true);
  const read = fixture(emptyMask, undefined, pids, variables);
  const result = await readInavProgramming(read);
  expect(read.mock.calls.map(([cmd]) => cmd)).toEqual([0x203c, 0x2028, 0x2027]);
  expect(result.slots).toEqual([]);
  expect(result.variables?.[7]).toBe(-42);
  expect(result.pids?.filter(isConfiguredPid)).toEqual([
    {
      index: 2,
      enabled: 0,
      setpoint: { type: 0, value: -14000 },
      measurement: { type: 0, value: 0 },
      gains: [0, 0, 0, 65535],
    },
  ]);
});

it.each([0, 7, 9])('refuses a %i-byte bitmap', async length => {
  const read = fixture(new Uint8Array(length));
  await expect(readInavProgramming(read)).rejects.toThrow('bitmap');
  expect(read).toHaveBeenCalledTimes(1);
});

it.each([0, 13, 15])(
  'rejects a %i-byte record without reporting a successful empty snapshot',
  async length => {
    const read = fixture(
      Uint8Array.of(4, 0, 0, 0, 0, 0, 0, 0),
      new Uint8Array(length),
    );
    await expect(readInavProgramming(read)).rejects.toThrow('slot');
    expect(read).toHaveBeenCalledTimes(2);
  },
);

it('keeps malformed optional sections unavailable', async () => {
  const result = await readInavProgramming(
    fixture(emptyMask, undefined, new Uint8Array(19), new Uint8Array(0)),
  );
  expect(result).toEqual({ slots: [], pids: null, variables: null });
});

it('preserves independent sections on a remote rejection and stops the sequence on a lost session', async () => {
  const unsupported = Object.assign(new Error('unsupported'), {
    code: 'MSP_REMOTE_ERROR',
  });
  const optional = jest
    .fn()
    .mockResolvedValueOnce(emptyMask)
    .mockRejectedValueOnce(unsupported)
    .mockResolvedValueOnce(emptyVariables);
  expect((await readInavProgramming(optional)).variables).toHaveLength(8);
  const stale = jest
    .fn()
    .mockResolvedValueOnce(emptyMask)
    .mockRejectedValueOnce(new Error('stale'));
  await expect(readInavProgramming(stale)).rejects.toThrow('stale');
  expect(stale).toHaveBeenCalledTimes(2);
});
