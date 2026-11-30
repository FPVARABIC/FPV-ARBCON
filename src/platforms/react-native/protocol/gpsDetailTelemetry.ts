import {
  MSP_COMP_GPS,
  MSP_GPS_SV_INFO,
  MSP_RAW_GPS,
  decodeCompGps,
  decodeDetailedGps,
  decodeGpsSatelliteInfo,
  type MspTelemetryScheduler,
} from '../../../core';
import {
  mspSessionCoordinator,
  type SetupUiSessionKey,
} from './MspSessionCoordinator';

import {
  workspaceProfile,
  type WorkspaceProfile,
} from '../../../core/protocol/msp/identification/workspaceProfile';
import {
  decodeInavDetailedGps,
  decodeInavGpsStatistics,
  decodeInavSensorStatus,
  decodeInavNavStatus,
  INAV_MSP_GPS_STATISTICS,
  INAV_MSP_SENSOR_STATUS,
  INAV_MSP_NAV_STATUS,
} from '../../../core/protocol/msp/decoding/decodeInavTelemetry';

export const GPS_DETAIL_STATISTICS_POLL_ID = 'gps-detail-statistics';
export const INAV_NAV_STATUS_POLL_ID = 'inav-navigation-status';
export const INAV_SENSOR_HEALTH_POLL_ID = 'inav-sensor-health';
export const GPS_DETAIL_RAW_POLL_ID = 'gps-detail-raw';
export const GPS_DETAIL_HOME_POLL_ID = 'gps-detail-home';
export const GPS_DETAIL_SATELLITES_POLL_ID = 'gps-detail-satellites';

interface ActiveRegistration {
  readonly generation: number;
  readonly scheduler: MspTelemetryScheduler;
  references: number;
  readonly unregister: readonly (() => void)[];
}

const positionRegistrations = new Map<string, ActiveRegistration>();
const gpsRegistrations = new Map<string, ActiveRegistration>();
const navigationRegistrations = new Map<string, ActiveRegistration>();
const modeRegistrations = new Map<string, ActiveRegistration>();
const sensorRegistrations = new Map<string, ActiveRegistration>();

/** The location map and GPS dashboard use the same raw-position poll. */
export function acquireGpsPositionTelemetry(key: SetupUiSessionKey): () => void {
  return acquireScreenPolls(key, positionRegistrations, (scheduler, profile) => [
    scheduler.registerPoll({
      id: GPS_DETAIL_RAW_POLL_ID,
      command: MSP_RAW_GPS,
      intervalMs: 750,
      staleAfterMs: 2500,
      priority: -1,
      decode: profile === 'inav-2.5' ? decodeInavDetailedGps : decodeDetailedGps,
    }),
  ]);
}

export function acquireGpsDetailTelemetry(
  sessionKey: SetupUiSessionKey,
): () => void {
  const releasePosition = acquireGpsPositionTelemetry(sessionKey);
  const releaseDetails = acquireScreenPolls(
    sessionKey,
    gpsRegistrations,
    (scheduler, profile) => [
      ...(profile === 'betaflight'
        ? [
            scheduler.registerPoll({
              id: GPS_DETAIL_HOME_POLL_ID,
              command: MSP_COMP_GPS,
              intervalMs: 1000,
              staleAfterMs: 3500,
              priority: -2,
              initialDelayMs: 200,
              decode: decodeCompGps,
            }),
          ]
        : []),
      profile === 'inav-2.5'
        ? scheduler.registerPoll({
            id: GPS_DETAIL_STATISTICS_POLL_ID,
            command: INAV_MSP_GPS_STATISTICS,
            intervalMs: 2500,
            staleAfterMs: 7500,
            priority: -3,
            initialDelayMs: 450,
            decode: decodeInavGpsStatistics,
          })
        : scheduler.registerPoll({
            id: GPS_DETAIL_SATELLITES_POLL_ID,
            command: MSP_GPS_SV_INFO,
            intervalMs: 2500,
            staleAfterMs: 7500,
            priority: -3,
            initialDelayMs: 450,
            decode: decodeGpsSatelliteInfo,
          }),
    ],
  );
  return () => {
    releaseDetails();
    releasePosition();
  };
}

export const INAV_ACTIVE_MODES_POLL_ID = 'inav-active-modes';
export function acquireInavActiveModes(key: SetupUiSessionKey): () => void {
  return acquireScreenPolls(key, modeRegistrations, (scheduler, profile) => profile === 'inav-2.5'
    ? [scheduler.registerPoll({
        id: INAV_ACTIVE_MODES_POLL_ID, command: 113, intervalMs: 700, staleAfterMs: 2200, priority: -1,
        decode: bytes => {
          if (!bytes.length || bytes.length % 4 !== 0) throw new Error('Invalid INAV active mode mask');
          return Array.from(bytes);
        },
      })] : []);
}

export function acquireInavSensorHealth(
  sessionKey: SetupUiSessionKey,
): () => void {
  return acquireScreenPolls(
    sessionKey,
    sensorRegistrations,
    (scheduler, profile) =>
      profile === 'inav-2.5'
        ? [
            scheduler.registerPoll({
              id: INAV_SENSOR_HEALTH_POLL_ID,
              command: INAV_MSP_SENSOR_STATUS,
              intervalMs: 1000,
              staleAfterMs: 3500,
              priority: -1,
              decode: decodeInavSensorStatus,
            }),
          ]
        : [],
  );
}

export function acquireInavNavStatus(
  sessionKey: SetupUiSessionKey,
): () => void {
  return acquireScreenPolls(
    sessionKey,
    navigationRegistrations,
    (scheduler, profile) =>
      profile === 'inav-2.5'
        ? [
            scheduler.registerPoll({
              id: INAV_NAV_STATUS_POLL_ID,
              command: INAV_MSP_NAV_STATUS,
              intervalMs: 750,
              staleAfterMs: 2500,
              priority: -1,
              decode: decodeInavNavStatus,
            }),
          ]
        : [],
  );
}

function acquireScreenPolls(
  sessionKey: SetupUiSessionKey,
  active: Map<string, ActiveRegistration>,
  register: (
    scheduler: MspTelemetryScheduler,
    profile: WorkspaceProfile,
  ) => readonly (() => void)[],
): () => void {
  const scheduler = mspSessionCoordinator.getTelemetryScheduler(
    sessionKey.sessionId,
  );
  const currentKey = mspSessionCoordinator.getSessionKey(sessionKey.sessionId);
  if (
    scheduler === undefined ||
    currentKey?.generation !== sessionKey.generation
  )
    return () => {};

  const identification = mspSessionCoordinator.getIdentificationState(
    sessionKey.sessionId,
  );
  const profile = workspaceProfile(
    identification.status === 'SUCCEEDED' ? identification.identity : undefined,
  );
  if (profile === 'identity') return () => {};

  const existing = active.get(sessionKey.sessionId);
  if (
    existing?.generation === sessionKey.generation &&
    existing.scheduler === scheduler
  ) {
    existing.references += 1;
    return releaseFor(active, sessionKey, existing);
  }
  if (existing !== undefined) {
    for (const unregister of existing.unregister) unregister();
    active.delete(sessionKey.sessionId);
  }

  const registration: ActiveRegistration = {
    generation: sessionKey.generation,
    scheduler,
    references: 1,
    unregister: register(scheduler, profile),
  };
  active.set(sessionKey.sessionId, registration);
  return releaseFor(active, sessionKey, registration);
}

function releaseFor(
  active: Map<string, ActiveRegistration>,
  sessionKey: SetupUiSessionKey,
  registration: ActiveRegistration,
): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const current = active.get(sessionKey.sessionId);
    if (current !== registration) return;
    current.references -= 1;
    if (current.references > 0) return;
    for (const unregister of current.unregister) unregister();
    active.delete(sessionKey.sessionId);
  };
}
