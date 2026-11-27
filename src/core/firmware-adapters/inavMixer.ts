import { INAV_CONFIG } from './inavConfiguration';
import type { InavRead } from './inavScreenRead';

// inav 9.1.0, fc/fc_msp.c, flight/mixer.c and flight/servos.c.
export const INAV_MIXER_READ = {
  settings: 0x2010,
  motors: 0x1005,
  servos: 0x2020,
} as const;

export interface MotorMix {
  readonly motor: number;
  readonly throttle: number;
  readonly roll: number;
  readonly pitch: number;
  readonly yaw: number;
}

export interface ServoMix {
  readonly target: number;
  readonly source: number;
  readonly rate: number;
  readonly speed: number;
  readonly condition: number;
}

export interface MixerProfile {
  readonly index: number;
  readonly motors: readonly MotorMix[];
  readonly servos: readonly ServoMix[];
}

function activeProfile(status: Uint8Array) {
  // Eight mode-mask bytes follow the 13-byte status prefix in API 2.5.
  if (status.length !== 22 || status[21] > 1) {
    throw new Error('Invalid INAV mixer profile status');
  }
  return status[21];
}

function view(bytes: Uint8Array) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function coefficient(data: DataView, offset: number) {
  const raw = data.getUint16(offset, true);
  if (raw > 4000) throw new Error('Invalid INAV motor coefficient');
  return (raw - 2000) / 1000;
}

export async function loadInavMixer(read: InavRead) {
  const current = activeProfile(await read(INAV_CONFIG.status));
  const settings = await read(INAV_MIXER_READ.settings);
  if (settings.length !== 9 || !settings[7] || !settings[8]) {
    throw new Error('Invalid INAV mixer capacities');
  }
  const motorSlots = settings[7];
  const servoSlots = settings[8];
  const rulesPerProfile = 2 * servoSlots;
  const motorData = view(await read(INAV_MIXER_READ.motors));
  const profileCount = motorData.byteLength / (motorSlots * 8);
  if ((profileCount !== 1 && profileCount !== 2) || current >= profileCount) {
    throw new Error('Invalid INAV motor table size');
  }
  const servoData = view(await read(INAV_MIXER_READ.servos));
  if (servoData.byteLength !== profileCount * rulesPerProfile * 6) {
    throw new Error('Invalid INAV servo table size');
  }
  if (activeProfile(await read(INAV_CONFIG.status)) !== current) {
    throw new Error('INAV mixer profile changed during read');
  }

  const profiles = Array.from({ length: profileCount }, (_, p) => {
    const motors: MotorMix[] = [];
    for (let motor = 0; motor < motorSlots; motor++) {
      const offset = (p * motorSlots + motor) * 8;
      motors.push({
        motor,
        throttle: coefficient(motorData, offset),
        roll: coefficient(motorData, offset + 2),
        pitch: coefficient(motorData, offset + 4),
        yaw: coefficient(motorData, offset + 6),
      });
    }
    const servos: ServoMix[] = [];
    for (let i = 0; i < rulesPerProfile; i++) {
      const offset = (p * rulesPerProfile + i) * 6;
      const rate = servoData.getInt16(offset + 2, true);
      if (rate === 0) break; // End of this profile's rules in loadCustomServoMixer.
      const target = servoData.getUint8(offset);
      if (target >= servoSlots) throw new Error('Invalid INAV servo target');
      servos.push({
        target,
        source: servoData.getUint8(offset + 1),
        rate,
        speed: servoData.getUint8(offset + 4),
        condition: servoData.getInt8(offset + 5),
      });
    }
    return { index: (current + p) % profileCount, motors, servos };
  });
  // computeMotorCount stops at the first slot unused in *all* profiles.
  // A zero-throttle row in just one profile can still belong to a real motor.
  const firstUnused = profiles[0].motors.findIndex((_, slot) =>
    profiles.every(profile => profile.motors[slot].throttle === 0),
  );
  const motorCount = firstUnused === -1 ? motorSlots : firstUnused;
  return {
    activeProfile: current,
    platform: settings[3],
    invertedYaw: settings[0],
    stopAtLowThrottle: settings[2],
    hasFlaps: settings[4],
    profiles: profiles.map(profile => ({
      ...profile,
      motors: profile.motors.slice(0, motorCount),
    })),
  };
}
