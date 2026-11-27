import React, { useEffect, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import type { RootStackParamList } from '../../navigation/types';
import type { MspAttitude } from '../../core/protocol/msp/decoding/decodeAttitude';
import {
  workspaceProfile,
  type WorkspaceProfile,
} from '../../core/protocol/msp/identification/workspaceProfile';
import type {
  decodeInavSensorStatus,
  decodeInavNavStatus,
} from '../../core/protocol/msp/decoding/decodeInavTelemetry';
import {
  useMspIdentificationState,
  useTelemetryValue,
  acquireSetupHiddenAttitudeSuppression,
  ATTITUDE_TELEMETRY_POLL_ID,
  type SetupUiSessionKey,
} from '../../platforms/react-native/protocol';
import {
  acquireInavSensorHealth,
  INAV_SENSOR_HEALTH_POLL_ID,
  acquireInavNavStatus,
  INAV_NAV_STATUS_POLL_ID,
} from '../../platforms/react-native/protocol/gpsDetailTelemetry';
import { useSetupSessionDisconnect } from './setupSessionHost';
import { colors } from '../theme';
import { Button } from '../components/controls';
import { InavMissionPanel } from './InavMissionPanel';
import { InavCalibrationScreen } from './InavCalibrationScreen';
import FlightInstruments from '../components/setup/FlightInstruments';

type SensorReport = ReturnType<typeof decodeInavSensorStatus>;

export function FamilyOverview({
  route,
  profile,
  active,
  onOpenGps,
  onOpenSensors,
}: {
  route: { params?: RootStackParamList['Setup'] };
  profile: WorkspaceProfile;
  active: boolean;
  onOpenGps: () => void;
  onOpenSensors: () => void;
}) {
  const key = route.params?.sessionKey;
  const id = key?.sessionId ?? '';
  const { t } = useTranslation();
  const identified = useMspIdentificationState(id);
  const identity =
    identified.status === 'SUCCEEDED' ? identified.identity : undefined;
  const inav = profile === 'inav-2.5' && workspaceProfile(identity) === profile;
  const showAttitude = active && inav;
  useEffect(() => {
    if (key && !showAttitude) return acquireSetupHiddenAttitudeSuppression(key);
  }, [key, showAttitude]);
  const attitude = useTelemetryValue<MspAttitude>(
    id,
    ATTITUDE_TELEMETRY_POLL_ID,
    showAttitude,
  );
  const value =
    attitude.status === 'FRESH' || attitude.status === 'STALE'
      ? attitude.value
      : undefined;
  const disconnect = useSetupSessionDisconnect(id);
  const [stageWidth, setStageWidth] = useState(0);
  return (
    <ScrollView
      style={styles.root}
      contentContainerStyle={styles.content}
      testID="family-setup"
    >
      <Text style={styles.title}>{t('inavWorkspace.overview')}</Text>
      <View style={styles.card}>
        <Text style={styles.heading}>
          {identity?.board.targetName ||
            identity?.board.boardIdentifier ||
            t('inavWorkspace.unnamed')}
        </Text>
        <Text style={styles.value}>
          {identity
            ? `${identity.firmware.identifier} · MSP ${identity.apiVersion.apiVersionMajor}.${identity.apiVersion.apiVersionMinor}`
            : t('inavWorkspace.waiting')}
        </Text>
        <Text style={styles.description}>
          {t(inav ? 'inavWorkspace.supported' : 'inavWorkspace.identityOnly')}
        </Text>
        <View style={styles.actions}>
          {inav && (
            <Button
              variant="secondary"
              label={t('tabs.gps')}
              onPress={onOpenGps}
              testID="family-open-gps"
            />
          )}
          {inav && (
            <Button
              variant="secondary"
              label={t('tabs.sensors')}
              onPress={onOpenSensors}
              testID="family-open-sensors"
            />
          )}
          <Button
            variant="secondary"
            label={t('setupTopBar.disconnect')}
            onPress={disconnect}
            testID="family-disconnect"
          />
        </View>
      </View>
      {inav && (
        <View style={styles.card}>
          <Text style={styles.heading}>{t('inavWorkspace.attitude')}</Text>
          <View
            onLayout={event => setStageWidth(event.nativeEvent.layout.width)}
          >
            {stageWidth > 0 && (
              <FlightInstruments
                stageWidth={stageWidth}
                status={
                  attitude.status === 'FRESH'
                    ? 'LIVE'
                    : attitude.status === 'STALE'
                    ? 'STALE'
                    : attitude.status === 'ERROR'
                    ? 'ERROR'
                    : 'WAITING'
                }
                rollDeg={value && value.rollDecidegrees / 10}
                pitchDeg={value && value.pitchDecidegrees / 10}
                headingDeg={value?.yawDegrees}
              />
            )}
          </View>
        </View>
      )}
    </ScrollView>
  );
}

export function InavSensors({
  sessionKey,
  active,
}: {
  sessionKey?: SetupUiSessionKey;
  active: boolean;
}) {
  const { t } = useTranslation();
  const [section, setSection] = useState<'health' | 'calibration'>('health');
  const showHealth = active && section === 'health';
  useEffect(() => {
    if (showHealth && sessionKey) return acquireInavSensorHealth(sessionKey);
  }, [showHealth, sessionKey]);
  const state = useTelemetryValue<SensorReport>(
    sessionKey?.sessionId ?? '',
    INAV_SENSOR_HEALTH_POLL_ID,
    showHealth,
  );
  const report = state.status === 'FRESH' ? state.value : undefined;
  return (
    <ScrollView
      style={styles.root}
      contentContainerStyle={styles.content}
      testID={
        section === 'health' ? 'inav-sensor-health' : 'inav-sensor-calibration'
      }
    >
      <Text style={styles.title}>{t('tabs.sensors')}</Text>
      <View style={styles.actions}>
        <Button
          label={t('inavWorkspace.healthTab')}
          variant={section === 'health' ? 'primary' : 'secondary'}
          testID="inav-open-health"
          onPress={() => setSection('health')}
        />
        <Button
          label={t('inavCalibration.title')}
          variant={section === 'calibration' ? 'primary' : 'secondary'}
          testID="inav-open-calibration"
          onPress={() => setSection('calibration')}
        />
      </View>
      {section === 'calibration' ? (
        <InavCalibrationScreen sessionKey={sessionKey} active={active} />
      ) : (
        <View style={styles.card}>
          <Text style={styles.heading}>{t('inavWorkspace.hardware')}</Text>
          <Text style={styles.description}>
            {report
              ? t(
                  report.hardwareHealth === 1
                    ? 'inavWorkspace.healthy'
                    : report.hardwareHealth === 0
                    ? 'inavWorkspace.fault'
                    : 'inavWorkspace.unknown',
                )
              : t(
                  state.status === 'STALE'
                    ? 'gpsSystem.stale'
                    : state.status === 'ERROR'
                    ? 'inavWorkspace.readError'
                    : 'inavWorkspace.waiting',
                )}
          </Text>
          {report && (
            <View style={styles.grid}>
              {Object.entries(report.sensors).map(([name, code]) => (
                <View
                  key={name}
                  style={styles.sensor}
                  testID={`inav-sensor-${name}`}
                >
                  <Text style={styles.description}>
                    {t(`inavWorkspace.sensors.${name}`)}
                  </Text>
                  <Text style={styles.value}>
                    {t(
                      code === 0
                        ? 'inavWorkspace.absent'
                        : code === 1
                        ? 'inavWorkspace.available'
                        : code === 2
                        ? 'inavWorkspace.notDetected'
                        : code === 3
                        ? 'inavWorkspace.unhealthy'
                        : 'inavWorkspace.unknown',
                    )}{' '}
                    · {code}
                  </Text>
                </View>
              ))}
            </View>
          )}
        </View>
      )}
    </ScrollView>
  );
}

export function InavNavigation({
  sessionKey,
  active,
}: {
  sessionKey?: SetupUiSessionKey;
  active: boolean;
}) {
  const { t } = useTranslation();
  useEffect(() => {
    if (active && sessionKey) return acquireInavNavStatus(sessionKey);
  }, [active, sessionKey]);
  const state = useTelemetryValue<ReturnType<typeof decodeInavNavStatus>>(
    sessionKey?.sessionId ?? '',
    INAV_NAV_STATUS_POLL_ID,
    active,
  );
  const nav = state.status === 'FRESH' ? state.value : undefined;
  return (
    <ScrollView
      style={styles.root}
      contentContainerStyle={styles.content}
      testID="inav-navigation"
    >
      <Text style={styles.title}>{t('inavWorkspace.navigation')}</Text>
      <View style={styles.card}>
        <Text style={styles.heading}>{t('inavWorkspace.navReport')}</Text>
        {nav ? (
          <View style={styles.grid}>
            {(['mode', 'state', 'statusCode'] as const).map(field => (
              <View
                style={styles.sensor}
                key={field}
                testID={`inav-nav-${field}`}
              >
                <Text style={styles.description}>
                  {t(`inavWorkspace.navLabel.${field}`)}
                </Text>
                <Text style={styles.value}>
                  {t([
                    `inavWorkspace.navCodes.${field}.${nav[field]}`,
                    'inavWorkspace.unknown',
                  ])}{' '}
                  · {nav[field]}
                </Text>
              </View>
            ))}
            {nav.mode === 3 && (
              <View style={styles.sensor}>
                <Text style={styles.description}>
                  {t('inavWorkspace.waypoint')}
                </Text>
                <Text style={styles.value}>{nav.waypointNumber || '—'}</Text>
              </View>
            )}
          </View>
        ) : (
          <Text style={styles.description}>
            {t(
              state.status === 'STALE'
                ? 'gpsSystem.stale'
                : state.status === 'ERROR'
                ? 'inavWorkspace.readError'
                : 'inavWorkspace.waiting',
            )}
          </Text>
        )}
      </View>
      <InavMissionPanel sessionKey={sessionKey} active={active} />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.backgroundRaised },
  content: { width: '100%', flexGrow: 1, padding: 20, gap: 16 },
  title: {
    fontFamily: 'Cairo',
    fontSize: 24,
    fontWeight: '700',
    color: colors.textPrimary,
    textAlign: 'right',
  },
  heading: {
    fontFamily: 'Cairo',
    fontSize: 18,
    fontWeight: '700',
    color: colors.textPrimary,
    textAlign: 'right',
  },
  description: {
    fontFamily: 'Cairo',
    fontSize: 15,
    lineHeight: 26,
    color: colors.textSecondary,
    textAlign: 'right',
  },
  value: {
    fontFamily: 'Cairo',
    fontSize: 16,
    color: colors.textPrimary,
    textAlign: 'right',
  },
  card: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 12,
    padding: 16,
    gap: 10,
  },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: 12 },
  sensor: {
    flexGrow: 1,
    flexBasis: 200,
    backgroundColor: colors.backgroundRaised,
    borderRadius: 8,
    padding: 12,
  },
});
