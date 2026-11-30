import React, { useEffect, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import Svg, {
  Circle,
  Line,
  Path,
  Rect,
  Text as SvgText,
} from 'react-native-svg';

import type { MspDetailedGps } from '../../core';
import type { WorkspaceProfile } from '../../core/protocol/msp/identification/workspaceProfile';
import { openMapLocation } from '../../platforms/mapLink';
import {
  mspSessionCoordinator,
  type SetupUiSessionKey,
  useMspOwnershipState,
  useTelemetryValue,
} from '../../platforms/react-native/protocol';
import {
  acquireGpsPositionTelemetry,
  GPS_DETAIL_RAW_POLL_ID,
} from '../../platforms/react-native/protocol/gpsDetailTelemetry';
import { paths } from '../assets/naturalEarthLand110m.json';
import { Button } from '../components/controls';
import { colors, radii, spacing, typography } from '../theme';
import { isUsableGpsPosition } from './locationMapPosition';

const land = paths.join('');

type Props = {
  sessionKey?: SetupUiSessionKey;
  active: boolean;
  profile: WorkspaceProfile;
};

function CoastlineMap({ fix, title }: { fix?: MspDetailedGps; title: string }) {
  const [width, setWidth] = useState(0);
  const height = Math.max(156, width / 2);
  // Plate carrée matches the bundled shoreline geometry. North is up and
  // east is right regardless of the surrounding interface's writing direction.
  const x = fix ? fix.longitudeDegrees + 180 : 0;
  const y = fix ? 90 - fix.latitudeDegrees : 0;
  const span = fix ? 58 : 360;
  const top = Math.min(180 - span / 2, Math.max(0, y - span / 4));
  const left = Math.min(360 - span, Math.max(0, x - span / 2));
  const tick = fix ? 5 : 30;
  const meridians = [];
  const parallels = [];
  for (let i = Math.ceil(left / tick) * tick; i <= left + span; i += tick)
    meridians.push(i);
  for (let i = Math.ceil(top / tick) * tick; i <= top + span / 2; i += tick)
    parallels.push(i);
  // Keep coastal markers on the dateline and poles wholly visible.
  const unit = span / Math.max(180, (width || 360) - 16);
  const pad = unit * 8;
  const box = [left - pad, top - pad, span + 2 * pad, span / 2 + 2 * pad].join(
    ' ',
  );
  return (
    <View
      style={styles.chart}
      testID="location-map-chart"
      onLayout={e => setWidth(e.nativeEvent.layout.width)}
    >
      <Svg
        width="100%"
        height={height}
        viewBox={box}
        accessibilityRole="image"
        accessibilityLabel={title}
      >
        <Rect x={0} y={0} width={360} height={180} fill={colors.infoSoft} />
        <Path
          d={land}
          fill={colors.surfaceAlt}
          stroke={colors.textMuted}
          strokeWidth={unit}
          fillRule="evenodd"
        />
        {meridians.map(i => (
          <Line
            key={i}
            x1={i}
            x2={i}
            y1={top}
            y2={top + span / 2}
            stroke={colors.borderStrong}
            strokeWidth={unit * 0.6}
          />
        ))}
        {parallels.map(i => (
          <Line
            key={i}
            x1={left}
            x2={left + span}
            y1={i}
            y2={i}
            stroke={colors.borderStrong}
            strokeWidth={unit * 0.6}
          />
        ))}
        {meridians
          .filter(
            i =>
              i % (2 * tick) === 0 &&
              i > left + 30 * unit &&
              i < left + span - 20 * unit,
          )
          .map(i => (
            <SvgText
              key={i}
              x={i}
              y={top + 12 * unit}
              fontSize={unit * 11}
              textAnchor="middle"
              fill={colors.textSecondary}
            >
              {i - 180}°
            </SvgText>
          ))}
        {parallels
          .filter(
            i =>
              i % (2 * tick) === 0 &&
              i > top + 23 * unit &&
              i < top + span / 2 - 8 * unit,
          )
          .map(i => (
            <SvgText
              key={i}
              x={left + 2 * unit}
              y={i - 2 * unit}
              fontSize={unit * 11}
              fill={colors.textSecondary}
            >
              {90 - i}°
            </SvgText>
          ))}
        {fix && (
          <Circle
            testID="location-map-marker"
            cx={x}
            cy={y}
            r={unit * 5.5}
            fill={colors.accentStrong}
            stroke={colors.white}
            strokeWidth={unit * 1.8}
          />
        )}
      </Svg>
    </View>
  );
}

export function LocationMap({ sessionKey, active, profile }: Props) {
  const { t } = useTranslation();
  const sessionId = sessionKey?.sessionId ?? '';
  const ownership = useMspOwnershipState(sessionId);
  const enabled =
    active && ownership === 'ACTIVE' && !!sessionKey && profile !== 'identity';
  useEffect(() => {
    if (enabled && sessionKey) return acquireGpsPositionTelemetry(sessionKey);
  }, [enabled, sessionKey]);
  const sample = useTelemetryValue<MspDetailedGps>(
    sessionId,
    GPS_DETAIL_RAW_POLL_ID,
    enabled,
  );
  const fix =
    enabled &&
    sample.status === 'FRESH' &&
    isUsableGpsPosition(sample.value, profile)
      ? sample.value
      : undefined;
  const title = t(fix ? 'locationMap.region' : 'locationMap.world');
  function openExternal() {
    if (
      !fix ||
      !sessionKey ||
      mspSessionCoordinator.getSessionKey(sessionId)?.generation !==
        sessionKey.generation ||
      mspSessionCoordinator.getOwnershipState(sessionId) !== 'ACTIVE'
    )
      return;
    const current = mspSessionCoordinator
      .getTelemetryScheduler(sessionId)
      ?.getValue<MspDetailedGps>(GPS_DETAIL_RAW_POLL_ID);
    if (
      current?.status === 'FRESH' &&
      isUsableGpsPosition(current.value, profile)
    ) {
      openMapLocation(current.value);
    }
  }
  let status = 'locationMap.waiting';
  if (sample.status === 'STALE') status = 'locationMap.stale';
  if (sample.status === 'ERROR') status = 'locationMap.error';
  if (sample.status === 'FRESH') {
    const requiredFix =
      profile === 'inav-2.5'
        ? sample.value.fixFlagRaw === 2
        : sample.value.hasFix;
    status = requiredFix ? 'locationMap.invalid' : 'locationMap.noFix';
  }
  return (
    <ScrollView
      style={styles.root}
      contentContainerStyle={styles.content}
      testID="location-map"
    >
      <View style={styles.card}>
        <Text style={styles.heading}>{title}</Text>
        <CoastlineMap fix={fix} title={title} />
        <Text style={styles.credit}>{t('locationMap.credit')}</Text>
        {fix ? (
          <View style={styles.details}>
            <View style={styles.coordinate}>
              <Text style={styles.label}>{t('gpsSystem.latitude')}</Text>
              <Text
                selectable
                style={styles.number}
                testID="location-map-latitude"
              >
                {fix.latitudeDegrees.toFixed(7)}°
              </Text>
            </View>
            <View style={styles.coordinate}>
              <Text style={styles.label}>{t('gpsSystem.longitude')}</Text>
              <Text
                selectable
                style={styles.number}
                testID="location-map-longitude"
              >
                {fix.longitudeDegrees.toFixed(7)}°
              </Text>
            </View>
          </View>
        ) : (
          <Text style={styles.notice} testID="location-map-empty">
            {t(status)}
          </Text>
        )}
        <Button
          label={t('gpsSystem.openMap')}
          icon="map-pin"
          disabled={!fix}
          onPress={openExternal}
          testID="location-map-open-external"
        />
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.background },
  content: { width: '100%', padding: spacing.md },
  card: {
    gap: spacing.md,
    padding: spacing.lg,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.lg,
    backgroundColor: colors.surface,
  },
  heading: {
    ...typography.sectionTitle,
    color: colors.textPrimary,
    textAlign: 'right',
  },
  chart: {
    direction: 'ltr',
    overflow: 'hidden',
    backgroundColor: colors.infoSoft,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.border,
  },
  credit: {
    ...typography.caption,
    color: colors.textMuted,
    textAlign: 'right',
  },
  details: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xl },
  coordinate: { minWidth: 110 },
  label: {
    ...typography.label,
    color: colors.textSecondary,
    textAlign: 'right',
  },
  number: {
    ...typography.mono,
    color: colors.textPrimary,
    writingDirection: 'ltr',
    textAlign: 'left',
  },
  notice: {
    ...typography.body,
    color: colors.textSecondary,
    textAlign: 'right',
  },
});
