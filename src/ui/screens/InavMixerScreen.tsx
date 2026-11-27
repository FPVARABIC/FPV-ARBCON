import React from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import {
  loadInavMixer,
  type MixerProfile,
} from '../../core/firmware-adapters/inavMixer';
import type { SetupUiSessionKey } from '../../platforms/react-native/protocol';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { Button } from '../components/controls';
import { colors, typography } from '../theme';
import { useInavScreenRead } from './useInavScreenRead';

function sourceName(id: number, t: TFunction) {
  if (id >= 8 && id <= 11) return t('inavMixer.channel', { number: id - 3 });
  if (id >= 15 && id <= 22) return t('inavMixer.channel', { number: id - 6 });
  if (id >= 42 && id <= 59) return t('inavMixer.channel', { number: id - 25 });
  if (id >= 30 && id <= 37) return t('inavMixer.gvar', { number: id - 30 });
  return t('inavMixer.sources.' + id, {
    defaultValue: t('inavMixer.source', { id }),
  });
}

function booleanLabel(value: number, t: TFunction) {
  if (value === 1) return t('inavMixer.on');
  if (value === 0) return t('inavMixer.off');
  return t('inavMixer.unknown', { value });
}

function RulesTable({
  id,
  title,
  columns,
  rows,
  empty,
}: {
  id: string;
  title: string;
  columns: readonly string[];
  rows: readonly (readonly string[])[];
  empty: string;
}) {
  return (
    <View style={styles.card}>
      <Text accessibilityRole="header" style={styles.heading}>
        {title}
      </Text>
      {rows.length ? (
        <View>
          <View style={[styles.row, styles.tableHead]}>
            {columns.map(column => (
              <Text key={column} style={[styles.cell, styles.column]}>
                {column}
              </Text>
            ))}
          </View>
          {rows.map((cells, index) => (
            <View
              style={styles.row}
              key={index}
              testID={id + '-' + index}
              accessible
              accessibilityLabel={cells
                .map((cell, i) => columns[i] + ' ' + cell)
                .join('، ')}
            >
              {cells.map((cell, i) => (
                <Text
                  key={columns[i]}
                  style={[styles.cell, /^[MS\d-]/.test(cell) && styles.number]}
                >
                  {cell}
                </Text>
              ))}
            </View>
          ))}
        </View>
      ) : (
        <Text style={styles.note}>{empty}</Text>
      )}
    </View>
  );
}

function ProfileTables({
  profile,
  active,
}: {
  profile: MixerProfile;
  active: boolean;
}) {
  const { t } = useTranslation();
  return (
    <View style={styles.group}>
      <Text accessibilityRole="header" style={styles.profile}>
        {active
          ? t('inavMixer.activeProfile', { number: profile.index + 1 })
          : t('inavMixer.profile', { number: profile.index + 1 })}
      </Text>
      <View style={styles.grid}>
        <RulesTable
          id={'inav-mixer-' + profile.index + '-motor'}
          title={t('inavMixer.motors')}
          columns={['motor', 'throttle', 'roll', 'pitch', 'yaw'].map(key =>
            t('inavMixer.columns.' + key),
          )}
          empty={t('inavMixer.emptyMotors')}
          rows={profile.motors.map(m => [
            'M' + (m.motor + 1),
            m.throttle.toFixed(3),
            m.roll.toFixed(3),
            m.pitch.toFixed(3),
            m.yaw.toFixed(3),
          ])}
        />
        <RulesTable
          id={'inav-mixer-' + profile.index + '-servo'}
          title={t('inavMixer.servos')}
          columns={['servo', 'input', 'rate', 'speed', 'condition'].map(key =>
            t('inavMixer.columns.' + key),
          )}
          empty={t('inavMixer.emptyServos')}
          rows={profile.servos.map(s => [
            'S' + (s.target + 1),
            sourceName(s.source, t),
            String(s.rate),
            s.speed === 0 ? t('inavMixer.unlimited') : String(s.speed * 10),
            s.condition === -1 ? t('inavMixer.always') : String(s.condition),
          ])}
        />
      </View>
    </View>
  );
}

interface Props {
  readonly active: boolean;
  readonly sessionKey?: SetupUiSessionKey;
}

export function InavMixerScreen({ sessionKey, active }: Props) {
  const { t } = useTranslation();
  const { status, data, reload } = useInavScreenRead(
    sessionKey,
    active,
    loadInavMixer,
  );
  return (
    <ScrollView
      testID="inav-mixer-screen"
      style={styles.root}
      contentContainerStyle={styles.content}
    >
      <View style={styles.header}>
        <Text accessibilityRole="header" style={styles.title}>
          {t('inavMixer.title')}
        </Text>
        <Button
          label={t('inavMixer.reload')}
          variant="secondary"
          size="sm"
          disabled={status === 'loading'}
          testID="inav-mixer-reload"
          onPress={reload}
        />
      </View>
      {status === 'loading' && (
        <Text style={styles.note}>{t('inavMixer.loading')}</Text>
      )}
      {status === 'error' && (
        <Text
          testID="inav-mixer-error"
          style={styles.note}
          accessibilityLiveRegion="polite"
        >
          {t('inavMixer.error')}
        </Text>
      )}
      {status === 'ready' && data && (
        <View testID="inav-mixer-ready" style={styles.group}>
          <View style={styles.settings}>
            <Text style={styles.heading}>
              {t('inavMixer.settings', { number: data.activeProfile + 1 })}
            </Text>
            <View style={styles.header}>
              <Text style={styles.note}>
                {t('inavMixer.platform', {
                  value: t('inavMixer.platformNames.' + data.platform, {
                    defaultValue: t('inavMixer.unknownPlatform', {
                      id: data.platform,
                    }),
                  }),
                })}
              </Text>
              <Text style={styles.note}>
                {t('inavMixer.yaw', {
                  value: booleanLabel(data.invertedYaw, t),
                })}
              </Text>
              <Text style={styles.note}>
                {t('inavMixer.stop', {
                  value: booleanLabel(data.stopAtLowThrottle, t),
                })}
              </Text>
              <Text style={styles.note}>
                {t('inavMixer.flaps', {
                  value: booleanLabel(data.hasFlaps, t),
                })}
              </Text>
            </View>
          </View>
          {data.profiles.map(profile => (
            <ProfileTables
              key={profile.index}
              profile={profile}
              active={profile.index === data.activeProfile}
            />
          ))}
        </View>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  root: {
    direction: 'rtl',
    flex: 1,
    minWidth: 0,
    minHeight: 0,
    backgroundColor: colors.background,
  },
  content: { padding: 14, gap: 14 },
  header: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 12,
  },
  title: {
    ...typography.sectionTitle,
    textAlign: 'right',
    fontSize: 24,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  heading: {
    ...typography.heading,
    textAlign: 'right',
    fontSize: 17,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  profile: {
    ...typography.heading,
    textAlign: 'right',
    fontSize: 19,
    fontWeight: '700',
    color: colors.accentStrong,
  },
  note: {
    ...typography.body,
    textAlign: 'right',
    fontSize: 15,
    lineHeight: 26,
    color: colors.textSecondary,
  },
  settings: {
    gap: 12,
    padding: 14,
    borderRadius: 10,
    backgroundColor: colors.surfaceRaised,
  },
  group: { gap: 12 },
  grid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 12,
    alignItems: 'flex-start',
  },
  card: {
    flexBasis: 460,
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 0,
    maxWidth: '100%',
    gap: 12,
    padding: 12,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 10,
    backgroundColor: colors.surface,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'stretch',
    borderBottomWidth: 1,
    borderColor: colors.borderSoft,
  },
  tableHead: { backgroundColor: colors.backgroundRaised },
  cell: {
    ...typography.label,
    flex: 1,
    minWidth: 0,
    paddingHorizontal: 2,
    paddingVertical: 8,
    textAlign: 'center',
    color: colors.textPrimary,
    fontSize: 14,
    fontVariant: ['tabular-nums'],
  },
  column: { color: colors.textSecondary, fontWeight: '600' },
  number: { writingDirection: 'ltr' },
});
