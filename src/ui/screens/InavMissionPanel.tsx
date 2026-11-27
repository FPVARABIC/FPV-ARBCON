import React, { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import Svg, { Circle, G, Line, Path, Text as SvgText } from 'react-native-svg';
import {
  projectMission,
  readInavMission,
  type MissionStep,
} from '../../core/firmware-adapters/inavMission';
import type { SetupUiSessionKey } from '../../platforms/react-native/protocol';
import { useInavScreenRead } from './useInavScreenRead';
import { Button } from '../components/controls';
import { colors } from '../theme';

function MissionMap({ steps }: { steps: MissionStep[] }) {
  const { t } = useTranslation();
  const [width, setWidth] = useState(0);
  const height = Math.max(180, Math.min(350, Math.round(width * 0.45)));
  const points = width > 52 ? projectMission(steps, width, height) : [];
  if (!steps.some(step => step.location))
    return <Text style={styles.note}>{t('inavMission.noPositions')}</Text>;
  return (
    <View style={styles.section}>
      <View
        testID="inav-mission-map"
        style={styles.map}
        onLayout={event => setWidth(event.nativeEvent.layout.width)}
      >
        <Svg
          width="100%"
          height={height}
          viewBox={`0 0 ${Math.max(width, 1)} ${height}`}
          accessibilityLabel={t('inavMission.map')}
        >
          {[0.25, 0.5, 0.75].map(r => (
            <G key={r}>
              <Line
                x1={r * width}
                x2={r * width}
                y1={0}
                y2={height}
                stroke={colors.borderSoft}
              />
              <Line
                x1={0}
                x2={width}
                y1={r * height}
                y2={r * height}
                stroke={colors.borderSoft}
              />
            </G>
          ))}
          {points.map(({ step, x, y }, i) => {
            const previous = points[i - 1];
            if (
              !previous ||
              previous.step.index + 1 !== step.index ||
              previous.step.action === 8 ||
              previous.step.action === 5 ||
              step.action === 5
            )
              return null;
            return (
              <Line
                key={step.index}
                x1={previous.x}
                y1={previous.y}
                x2={x}
                y2={y}
                stroke={colors.accentStrong}
                strokeWidth={2}
              />
            );
          })}
          {points.map(({ step, x, y }) => (
            <G key={step.index}>
              {step.action === 5 ? (
                <Path
                  d={`M ${x} ${y - 16} l 16 16 -16 16 -16 -16 Z`}
                  fill={colors.info}
                />
              ) : (
                <Circle cx={x} cy={y} r={14} fill={colors.accentStrong} />
              )}
              <SvgText
                x={x}
                y={y + 4}
                textAnchor="middle"
                fontWeight="bold"
                fontSize={11}
                fill={colors.white}
              >
                {String(step.index)}
              </SvgText>
            </G>
          ))}
        </Svg>
      </View>
      <Text style={styles.note}>{t('inavMission.legend')}</Text>
    </View>
  );
}

function StoredMission({ steps }: { steps: MissionStep[] }) {
  const { t } = useTranslation();
  const [width, setWidth] = useState(0);
  const compact = width < 800;
  const fields = [
    'step',
    'action',
    'coordinates',
    'altitude',
    'parameters',
  ] as const;
  return (
    <View
      style={styles.section}
      onLayout={e => setWidth(e.nativeEvent.layout.width)}
    >
      <Text style={styles.heading}>
        {t('inavMission.mission', { number: steps[0].mission })}
      </Text>
      <MissionMap steps={steps} />
      {!compact && (
        <View style={styles.row}>
          {fields.map((field, i) => (
            <Text
              key={field}
              style={[styles.header, i === 0 ? styles.index : styles.flex]}
            >
              {t(`inavMission.${field}`)}
            </Text>
          ))}
        </View>
      )}
      {steps.map(step => {
        const altitudeKey = step.absoluteAltitude
          ? 'inavMission.absolute'
          : 'inavMission.relative';
        const values = [
          String(step.index),
          t([`inavMission.actions.${step.action}`, 'inavMission.unknown'], {
            code: step.action,
          }),
          step.location !== undefined
            ? `${step.location.latitude.toFixed(
                7,
              )}, ${step.location.longitude.toFixed(7)}`
            : '—',
          step.location === undefined || step.action === 5
            ? '—'
            : t(altitudeKey, { value: step.altitudeMetres }),
          step.parameters.join(' / '),
        ];
        return (
          <View
            key={step.index}
            testID={`inav-mission-row-${step.index}`}
            style={[styles.record, !compact && styles.row]}
          >
            {fields.map((field, i) => (
              <View
                key={field}
                style={
                  compact ? styles.pair : i === 0 ? styles.index : styles.flex
                }
              >
                {compact && (
                  <Text style={styles.header}>{t(`inavMission.${field}`)}</Text>
                )}
                <Text
                  selectable
                  style={[
                    styles.value,
                    (field === 'coordinates' || field === 'parameters') &&
                      styles.coords,
                  ]}
                >
                  {values[i]}
                </Text>
              </View>
            ))}
          </View>
        );
      })}
    </View>
  );
}

// Live navigation status updates in the parent must not repaint a stored mission.
export const InavMissionPanel = React.memo(function InavMissionPanel({
  sessionKey,
  active,
}: {
  sessionKey?: SetupUiSessionKey;
  active: boolean;
}) {
  const { t } = useTranslation();
  const { status, data, reload } = useInavScreenRead(
    sessionKey,
    active,
    readInavMission,
  );
  const missions: MissionStep[][] = [];
  if (status === 'ready' && data) {
    for (const step of data.steps)
      (missions[step.mission - 1] ??= []).push(step);
  }
  return (
    <View style={styles.card} testID="inav-mission">
      <Text style={styles.title}>{t('inavMission.title')}</Text>
      {status === 'loading' && (
        <Text style={styles.note}>{t('inavMission.loading')}</Text>
      )}
      {status === 'error' && (
        <Text style={styles.note} testID="inav-mission-error">
          {t('inavMission.error')}
        </Text>
      )}
      {status === 'ready' &&
        data &&
        (data.count ? (
          <>
            <Text style={styles.note}>
              {t('inavMission.summary', {
                count: data.count,
                capacity: data.capacity,
              })}
            </Text>
            {!data.valid && (
              <Text style={styles.warning}>{t('inavMission.invalid')}</Text>
            )}
            {missions.map(steps => (
              <StoredMission key={steps[0].mission} steps={steps} />
            ))}
          </>
        ) : (
          <Text testID="inav-mission-empty" style={styles.note}>
            {t('inavMission.empty')}
          </Text>
        ))}
      <Button
        variant="secondary"
        size="sm"
        label={t('inavMission.reload')}
        disabled={status === 'loading' || !active}
        onPress={reload}
        testID="inav-mission-reload"
      />
    </View>
  );
});

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 12,
    padding: 16,
    gap: 12,
  },
  section: { gap: 8 },
  title: {
    fontFamily: 'Cairo',
    fontSize: 18,
    fontWeight: '700',
    color: colors.textPrimary,
    textAlign: 'right',
  },
  heading: {
    fontFamily: 'Cairo',
    fontSize: 16,
    fontWeight: '700',
    color: colors.accentStrong,
    textAlign: 'right',
  },
  note: {
    fontFamily: 'Cairo',
    fontSize: 14,
    color: colors.textSecondary,
    textAlign: 'right',
  },
  warning: {
    fontFamily: 'Cairo',
    fontSize: 14,
    color: colors.warning,
    textAlign: 'right',
  },
  map: {
    backgroundColor: colors.background,
    borderColor: colors.borderSoft,
    borderWidth: 1,
    borderRadius: 8,
    overflow: 'hidden',
    direction: 'ltr',
  },
  row: {
    flexDirection: 'row',
    direction: 'rtl',
    alignItems: 'center',
    gap: 12,
  },
  record: {
    paddingVertical: 8,
    borderTopWidth: 1,
    borderColor: colors.borderSoft,
    gap: 6,
  },
  pair: {
    flexDirection: 'row',
    direction: 'rtl',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    gap: 6,
  },
  index: { width: 48 },
  flex: { flex: 1 },
  header: {
    fontFamily: 'Cairo',
    fontSize: 13,
    fontWeight: '700',
    color: colors.textSecondary,
    textAlign: 'right',
  },
  value: {
    fontFamily: 'Cairo',
    fontSize: 14,
    color: colors.textPrimary,
    textAlign: 'right',
  },
  coords: { writingDirection: 'ltr', direction: 'ltr' },
});
