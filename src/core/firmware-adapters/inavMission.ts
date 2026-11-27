import type { InavRead } from './inavScreenRead';

// INAV firmware 153175031789d553256c78478c1f4dca4855cae7, fc/fc_msp.c
// (MSP_WP_GETINFO, mspFcWaypointOutCommand) and navigation/navigation.h.
const WP_INFO = 20;
const WP = 118;
const LAST = 0xa5;

export interface MissionStep {
  index: number;
  mission: number;
  action: number;
  location?: { latitude: number; longitude: number };
  altitudeMetres: number;
  absoluteAltitude: boolean;
  parameters: readonly [number, number, number];
  last: boolean;
}

function missionInfo(bytes: Uint8Array) {
  const [, capacity, valid, count] = bytes;
  // 254 and 255 are special live positions, outside mission storage.
  if (
    bytes.length !== 4 ||
    !capacity ||
    valid > 1 ||
    count > capacity ||
    count > 253
  ) {
    throw new Error('Invalid INAV mission information');
  }
  return { capacity, valid: valid === 1, count };
}

function decodeStep(
  bytes: Uint8Array,
  index: number,
  mission: number,
): MissionStep {
  if (bytes.length !== 21 || bytes[0] !== index) {
    throw new Error('Incomplete or out-of-order INAV mission record');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const action = bytes[1];
  let location: MissionStep['location'];
  // Waypoint, timed hold, point of interest, and land have positions. RTH,
  // jump and set-heading can legitimately carry unused coordinate fields.
  if ([1, 3, 5, 8].includes(action)) {
    const latitude = view.getInt32(2, true) / 1e7;
    const longitude = view.getInt32(6, true) / 1e7;
    if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
      throw new Error('Invalid INAV mission coordinates');
    }
    location = { latitude, longitude };
  }
  return {
    index,
    mission,
    action,
    location,
    altitudeMetres: view.getInt32(10, true) / 100,
    // NAV_WP_ALTMODE is bit zero of P3.
    absoluteAltitude: view.getUint8(18) % 2 === 1,
    parameters: [
      view.getInt16(14, true),
      view.getInt16(16, true),
      view.getInt16(18, true),
    ],
    last: bytes[20] === LAST,
  };
}

export async function readInavMission(read: InavRead) {
  const info = missionInfo(await read(WP_INFO));
  const steps: MissionStep[] = [];
  let mission = 1;
  for (let index = 1; index <= info.count; index++) {
    const step = decodeStep(
      await read(WP, Uint8Array.of(index)),
      index,
      mission,
    );
    steps.push(step);
    if (step.last) mission++;
  }
  if (steps.length) {
    const after = missionInfo(await read(WP_INFO));
    if (
      info.count !== after.count ||
      info.valid !== after.valid ||
      info.capacity !== after.capacity
    ) {
      throw new Error('INAV mission changed during readback');
    }
  }
  return { ...info, steps };
}

export function projectMission(
  steps: MissionStep[],
  width: number,
  height: number,
) {
  const located = steps.flatMap(step =>
    step.location ? [{ step, ...step.location }] : [],
  );
  if (!located.length) return [];
  // Centre the longitude envelope outside the largest gap on the globe so
  // even routes crossing the date line retain their short east-west span.
  const lon = located.map(p => p.longitude).sort((a, b) => a - b);
  let start = lon[0];
  let largestGap = start + 360 - lon[lon.length - 1];
  for (let i = 1; i < lon.length; i++) {
    const gap = lon[i] - lon[i - 1];
    if (gap > largestGap) {
      largestGap = gap;
      start = lon[i];
    }
  }
  const lat = located.map(p => p.latitude);
  const midLat = (Math.max(...lat) + Math.min(...lat)) / 2;
  const longitudeScale = Math.cos((midLat * Math.PI) / 180);
  const points = located.map(({ step, latitude, longitude }) => ({
    step,
    x: ((longitude - start + 360) % 360) * longitudeScale,
    y: midLat - latitude,
  }));
  const xmax = Math.max(...points.map(p => p.x));
  const ymax = Math.max(...points.map(p => p.y));
  const scale = Math.min(
    xmax ? (width - 52) / xmax : Infinity,
    ymax ? (height - 52) / (2 * ymax) : Infinity,
  );
  const fit = Number.isFinite(scale) ? scale : 1;
  return points.map(p => ({
    ...p,
    x: width / 2 + (p.x - xmax / 2) * fit,
    y: height / 2 + p.y * fit,
  }));
}
