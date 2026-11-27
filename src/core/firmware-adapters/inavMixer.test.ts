import { loadInavMixer } from './inavMixer';

function fixture(profileCount = 2, active = 0) {
  const status = new Uint8Array(22);
  status[21] = active;
  const settings = Uint8Array.of(0, 0, 1, 1, 1, 255, 255, 3, 2);
  const motors = new Uint8Array(profileCount * 3 * 8);
  const motor = new DataView(motors.buffer);
  for (let i = 0; i < motors.length; i += 2) motor.setUint16(i, 2000, true);
  const servos = new Uint8Array(profileCount * 4 * 6);
  const servo = new DataView(servos.buffer);
  const replies: Record<number, Uint8Array> = {
    0x2000: status,
    0x2010: settings,
    0x1005: motors,
    0x2020: servos,
  };
  const read = jest.fn(async (cmd: number) => {
    if (!replies[cmd]) throw new Error('Unexpected command');
    return replies[cmd];
  });
  return { replies, motor, servo, read };
}

describe('INAV 9.1 mixer reads', () => {
  it('decodes signed terms, matches profile identities, and preserves shared motor slots', async () => {
    const f = fixture(2, 1);
    // The active profile uses only motor 2. The other uses motor 1.
    f.motor.setUint16(2, 1750, true);
    f.motor.setUint16(8, 3000, true);
    f.motor.setUint16(24, 3000, true);
    f.servo.setUint8(0, 1);
    f.servo.setUint8(1, 26);
    f.servo.setInt16(2, -125, true);
    f.servo.setUint8(4, 17);
    f.servo.setInt8(5, -1);
    f.servo.setInt16(2 * 6 + 2, 100, true); // ignored after the first zero rate
    f.servo.setInt16(4 * 6 + 2, 100, true);
    f.servo.setInt8(4 * 6 + 5, 0); // zero is a real condition ID
    const data = await loadInavMixer(f.read);
    expect(f.read.mock.calls).toEqual([
      [0x2000],
      [0x2010],
      [0x1005],
      [0x2020],
      [0x2000],
    ]);
    expect(data.profiles.map(p => p.index)).toEqual([1, 0]);
    expect(data.profiles[0].motors).toEqual([
      { motor: 0, throttle: 0, roll: -0.25, pitch: 0, yaw: 0 },
      { motor: 1, throttle: 1, roll: 0, pitch: 0, yaw: 0 },
    ]);
    expect(data.profiles[0].servos).toEqual([
      { target: 1, source: 26, rate: -125, speed: 17, condition: -1 },
    ]);
    expect(data.profiles[1].servos[0].condition).toBe(0);
  });

  it('accepts a valid single-profile board with no configured outputs', async () => {
    const f = fixture(1);
    expect((await loadInavMixer(f.read)).profiles).toEqual([
      { index: 0, motors: [], servos: [] },
    ]);
  });

  it.each([0x2000, 0x2010, 0x1005, 0x2020])(
    'rejects truncated response %i',
    async cmd => {
      const f = fixture();
      f.replies[cmd] = f.replies[cmd].subarray(0, -1);
      await expect(loadInavMixer(f.read)).rejects.toThrow();
    },
  );

  it('does not combine data from a mid-read switch or a rejected request', async () => {
    const f = fixture();
    const changed = f.replies[0x2000].slice();
    changed[21] = 1;
    let statusReads = 0;
    await expect(
      loadInavMixer(async cmd => {
        if (cmd === 0x2000 && ++statusReads === 2) return changed;
        return f.read(cmd);
      }),
    ).rejects.toThrow('changed');
    delete f.replies[0x2020];
    await expect(loadInavMixer(f.read)).rejects.toThrow('Unexpected command');
  });

  it('rejects corrupt coefficient and target values', async () => {
    const f = fixture();
    f.motor.setUint16(0, 4001, true);
    await expect(loadInavMixer(f.read)).rejects.toThrow('coefficient');
    f.motor.setUint16(0, 3000, true);
    f.servo.setInt16(2, 100, true);
    f.servo.setUint8(0, 2);
    await expect(loadInavMixer(f.read)).rejects.toThrow('target');
  });
});
