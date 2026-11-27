import {
  projectMission,
  readInavMission,
  type MissionStep,
} from './inavMission';

function record(
  index: number,
  action: number,
  latitude = 0,
  longitude = 0,
  end = false,
) {
  // Use a view with a nonzero offset, as when decoding a serial frame.
  const bytes = new Uint8Array(25).subarray(2, 23);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  bytes[0] = index;
  bytes[1] = action;
  view.setInt32(2, Math.round(latitude * 1e7), true);
  view.setInt32(6, Math.round(longitude * 1e7), true);
  view.setInt32(10, -1350, true);
  view.setInt16(14, -1, true);
  view.setInt16(16, -2, true);
  view.setInt16(18, 1, true);
  bytes[20] = end ? 0xa5 : 0;
  return bytes;
}
const info = (count: number) => Uint8Array.of(0, 120, 1, count);
function fake(...replies: Uint8Array[]) {
  return jest.fn(async (_command: number, _payload?: Uint8Array) => {
    const next = replies.shift();
    if (!next) throw new Error('Unexpected extra read');
    return next;
  });
}

test('an empty table issues only the metadata read', async () => {
  const read = fake(info(0));
  expect(await readInavMission(read)).toEqual({
    capacity: 120,
    valid: true,
    count: 0,
    steps: [],
  });
  expect(read.mock.calls).toEqual([[20]]);
});

test('parses signed fields, geographically valid origin, control-only steps and multi-mission boundaries', async () => {
  const read = fake(
    info(4),
    record(1, 1, -33.42, -71.25),
    record(2, 6, 0, 0, true),
    record(3, 5),
    record(4, 8, 0, 0, true),
    info(4),
  );
  const { steps } = await readInavMission(read);
  expect(read.mock.calls).toEqual([
    [20],
    ...[1, 2, 3, 4].map(n => [118, Uint8Array.of(n)]),
    [20],
  ]);
  expect(steps[0]).toMatchObject({
    location: { latitude: -33.42, longitude: -71.25 },
    altitudeMetres: -13.5,
    absoluteAltitude: true,
    parameters: [-1, -2, 1],
  });
  expect(steps[1].location).toBeUndefined();
  expect(steps[2].location).toEqual({ latitude: 0, longitude: 0 });
  expect(steps.map(s => s.mission)).toEqual([1, 1, 2, 2]);
});

test('distinguishes unsupported metadata, incomplete reads, and a changed count from an empty mission', async () => {
  for (const bytes of [
    new Uint8Array(0),
    Uint8Array.of(0, 0, 0, 0),
    Uint8Array.of(0, 1, 1, 2),
    Uint8Array.of(0, 255, 1, 254),
    Uint8Array.of(0, 120, 2, 0),
  ]) {
    await expect(readInavMission(fake(bytes))).rejects.toThrow();
  }
  for (const step of [
    record(2, 1),
    record(1, 3, 91),
    record(1, 8, 0, 181),
    new Uint8Array(20),
  ]) {
    await expect(readInavMission(fake(info(1), step))).rejects.toThrow();
  }
  await expect(
    readInavMission(fake(info(1), record(1, 1), info(2))),
  ).rejects.toThrow('changed');
  const timeout = fake(info(3), record(1, 1));
  await expect(readInavMission(timeout)).rejects.toThrow();
  expect(timeout).toHaveBeenCalledTimes(3);
});

test('keeps unfamiliar actions as ordered steps without interpreting their coordinates', async () => {
  const read = fake(info(1), record(1, 255, 14, 37, true), info(1));
  const { steps } = await readInavMission(read);
  expect(steps[0]).toMatchObject({
    action: 255,
    location: undefined,
    last: true,
  });
});

test('keeps north up, east right across the date line and colocated points centred', async () => {
  const { steps } = await readInavMission(
    fake(info(2), record(1, 1, -1, 179.8), record(2, 1, 1, -179.8), info(2)),
  );
  const [southWest, northEast] = projectMission(steps, 400, 200);
  expect(northEast.x).toBeGreaterThan(southWest.x);
  expect(northEast.x - southWest.x).toBeCloseTo(29.6, 3);
  expect(northEast.y).toBeLessThan(southWest.y);
  const same: MissionStep[] = [steps[0], steps[0]];
  for (const p of projectMission(same, 400, 200))
    expect([p.x, p.y]).toEqual([200, 100]);
  expect(projectMission([], 400, 200)).toEqual([]);
});
