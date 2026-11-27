import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import {
  calibrationFaces,
  calibrationSensors,
  loadInavCalibration,
  type AxisValues,
} from '../../core/firmware-adapters/inavCalibration';
import type { SetupUiSessionKey } from '../../platforms/react-native/protocol';
import { Button } from '../components/controls';
import { colors, typography } from '../theme';
import { useInavScreenRead } from './useInavScreenRead';

const healthKeys = [
  'inavWorkspace.absent',
  'inavWorkspace.available',
  'inavWorkspace.notDetected',
  'inavWorkspace.unhealthy',
];

function AxisValuesRow({
  label,
  values,
}: {
  label: string;
  values: AxisValues;
}) {
  return (
    <View style={styles.group}>
      <Text style={styles.body}>{label}</Text>
      <View style={styles.numbers}>
        {(['X', 'Y', 'Z'] as const).map((axis, index) => (
          <Text key={axis} style={styles.number}>
            {axis} {values[index]}
          </Text>
        ))}
      </View>
    </View>
  );
}

export function InavCalibrationScreen({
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
    loadInavCalibration,
  );
  if (!active) return null;
  const calibration = data?.calibration;
  return (
    <View style={styles.panel} testID="inav-calibration">
      <Text accessibilityRole="header" style={styles.heading}>
        {t('inavCalibration.title')}
      </Text>
      {status === 'ready' && data ? (
        <View style={styles.grid} testID="inav-calibration-values">
          {calibrationSensors.map(sensor => {
            const health = data.sensors[sensor];
            const values = health === 1 ? calibration : undefined;
            return (
              <View
                key={sensor}
                style={styles.card}
                testID={`inav-calibration-${sensor}`}
              >
                <Text style={styles.subheading}>
                  {t(`inavWorkspace.sensors.${sensor}`)}
                </Text>
                <Text style={styles.body}>
                  {t(healthKeys[health] ?? 'inavWorkspace.unknown')}
                </Text>
                {values && sensor === 'accelerometer' && (
                  <View style={styles.group} testID="inav-calibration-faces">
                    <Text style={styles.body}>
                      {t('inavCalibration.faces')} ·{' '}
                      {t('inavCalibration.faceCount', {
                        count: values.faces.filter(Boolean).length,
                      })}
                    </Text>
                    <View style={styles.faces}>
                      {calibrationFaces.map((face, bit) => (
                        <View
                          key={face}
                          style={[
                            styles.face,
                            values.faces[bit] && styles.recorded,
                          ]}
                        >
                          <Text style={styles.number}>{face}</Text>
                          <Text style={styles.body}>
                            {t(
                              values.faces[bit]
                                ? 'inavCalibration.recorded'
                                : 'inavCalibration.pending',
                            )}
                          </Text>
                        </View>
                      ))}
                    </View>
                  </View>
                )}
                {values && sensor !== 'opticalFlow' && (
                  <>
                    <AxisValuesRow
                      label={t('inavCalibration.offset')}
                      values={values[sensor].offset}
                    />
                    <AxisValuesRow
                      label={t(
                        sensor === 'accelerometer'
                          ? 'inavCalibration.accGain'
                          : 'inavCalibration.magGain',
                      )}
                      values={values[sensor].gain}
                    />
                  </>
                )}
                {values && sensor === 'opticalFlow' && (
                  <View style={styles.group}>
                    <Text style={styles.body}>
                      {t('inavCalibration.flowScale')}
                    </Text>
                    <Text style={styles.number}>{values.opticalFlowScale}</Text>
                  </View>
                )}
              </View>
            );
          })}
        </View>
      ) : (
        <Text style={styles.body} accessibilityLiveRegion="polite">
          {t(
            status === 'error'
              ? 'inavWorkspace.readError'
              : 'inavWorkspace.waiting',
          )}
        </Text>
      )}
      <Button
        label={t('inavEditor.load')}
        variant="secondary"
        size="sm"
        onPress={reload}
        disabled={!sessionKey || status === 'loading'}
        testID="inav-calibration-reload"
      />
    </View>
  );
}

const styles = StyleSheet.create({
  panel: { width: '100%', gap: 12 },
  heading: {
    ...typography.sectionTitle,
    textAlign: 'right',
    color: colors.textPrimary,
  },
  subheading: {
    ...typography.heading,
    textAlign: 'right',
    color: colors.textPrimary,
  },
  body: { ...typography.body, textAlign: 'right', color: colors.textSecondary },
  grid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 12,
    alignItems: 'flex-start',
  },
  card: {
    flexBasis: 275,
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 0,
    gap: 10,
    padding: 16,
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 12,
  },
  group: { gap: 4 },
  numbers: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 12,
    direction: 'ltr',
  },
  number: {
    ...typography.value,
    writingDirection: 'ltr',
    color: colors.textPrimary,
  },
  faces: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  face: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 8,
    borderRadius: 6,
    backgroundColor: colors.surfaceAlt,
  },
  recorded: { backgroundColor: colors.successSoft },
});
