import React from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import {
  isConfiguredPid,
  LOGIC_CAPACITY,
  PID_CAPACITY,
  readInavProgramming,
  type LogicSlot,
  type ProgrammingPid,
} from '../../core/firmware-adapters/inavProgramming';
import type { SetupUiSessionKey } from '../../platforms/react-native/protocol';
import { Button } from '../components/controls';
import { colors, typography } from '../theme';
import {
  describeActivator,
  describeEnabled,
  describeOperand,
  describeOperation,
} from './inavProgrammingLabels';
import { useInavScreenRead } from './useInavScreenRead';

function LogicCard({ slot }: { slot: LogicSlot }) {
  const { t } = useTranslation();
  const [name, arity] = describeOperation(t, slot.operation);
  // eslint-disable-next-line no-bitwise -- The first settings bit enables latching.
  const latch = (slot.flags & 1) !== 0;
  // eslint-disable-next-line no-bitwise -- Keep the remaining wire flags visible.
  const otherFlags = slot.flags & 0xfe;
  return (
    <View style={styles.card} testID={'inav-programming-slot-' + slot.index}>
      <View style={styles.row}>
        <Text style={styles.cardTitle}>
          {t('inavProgramming.rule', { id: slot.index, name })}
        </Text>
        <Text style={styles.note}>{describeEnabled(t, slot.enabled)}</Text>
      </View>
      <Text style={styles.note}>{describeActivator(t, slot.activator)}</Text>
      {[slot.a, slot.b].map((operand, index) => {
        const used = index < arity;
        if (!used && operand.type === 0 && operand.value === 0) return null;
        const label =
          index === 0
            ? t('inavProgramming.inputA')
            : t('inavProgramming.inputB');
        return (
          <Text key={index} style={styles.value}>
            {t(used ? 'inavProgramming.input' : 'inavProgramming.unusedInput', {
              label,
              source: describeOperand(t, operand),
            })}
          </Text>
        );
      })}
      {latch && <Text style={styles.note}>{t('inavProgramming.latch')}</Text>}
      {otherFlags !== 0 && (
        <Text style={styles.note}>
          {t('inavProgramming.unknownFlags', {
            mask: '0x' + otherFlags.toString(16).toUpperCase(),
          })}
        </Text>
      )}
    </View>
  );
}

function PidCard({ pid }: { pid: ProgrammingPid }) {
  const { t } = useTranslation();
  return (
    <View style={styles.card} testID={'inav-programming-pid-' + pid.index}>
      <View style={styles.row}>
        <Text style={styles.cardTitle}>
          {t('inavProgramming.pid', { id: pid.index })}
        </Text>
        <Text style={styles.note}>{describeEnabled(t, pid.enabled)}</Text>
      </View>
      <Text style={styles.value}>
        {t('inavProgramming.setpoint', {
          source: describeOperand(t, pid.setpoint),
        })}
      </Text>
      <Text style={styles.value}>
        {t('inavProgramming.measurement', {
          source: describeOperand(t, pid.measurement),
        })}
      </Text>
      <View style={styles.grid}>
        {['P', 'I', 'D', 'FF'].map((label, i) => (
          <Text key={label} style={styles.technical}>
            {label + ' = ' + pid.gains[i] / 1000}
          </Text>
        ))}
      </View>
    </View>
  );
}

export function InavProgrammingScreen({
  active,
  sessionKey,
}: {
  active: boolean;
  sessionKey?: SetupUiSessionKey;
}) {
  const { t } = useTranslation();
  const { status, data, reload } = useInavScreenRead(
    sessionKey,
    active,
    readInavProgramming,
  );
  const pids = data?.pids?.filter(isConfiguredPid);
  return (
    <ScrollView
      style={styles.root}
      contentContainerStyle={styles.content}
      testID="inav-programming"
    >
      <View style={styles.row}>
        <Text accessibilityRole="header" style={styles.title}>
          {t('inavProgramming.title')}
        </Text>
        <Button
          label={t('inavProgramming.refresh')}
          size="sm"
          onPress={reload}
          disabled={status === 'loading'}
          testID="inav-programming-reload"
        />
      </View>
      {status === 'loading' && (
        <Text style={styles.note}>{t('inavProgramming.loading')}</Text>
      )}
      {status === 'error' && (
        <Text
          accessibilityLiveRegion="polite"
          testID="inav-programming-error"
          style={styles.note}
        >
          {t('inavProgramming.error')}
        </Text>
      )}
      {status === 'ready' && data && (
        <View style={styles.sections} testID="inav-programming-ready">
          <View style={styles.section}>
            <Text accessibilityRole="header" style={styles.heading}>
              {t('inavProgramming.rulesTitle')}
            </Text>
            {data.slots.length ? (
              <>
                <Text style={styles.note}>
                  {t('inavProgramming.slotsUsed', {
                    used: data.slots.length,
                    capacity: LOGIC_CAPACITY,
                  })}
                </Text>
                <View style={styles.grid}>
                  {data.slots.map(slot => (
                    <LogicCard key={slot.index} slot={slot} />
                  ))}
                </View>
              </>
            ) : (
              <Text style={styles.note} testID="inav-programming-empty">
                {t('inavProgramming.noRules')}
              </Text>
            )}
          </View>
          <View style={styles.section}>
            <Text accessibilityRole="header" style={styles.heading}>
              {t('inavProgramming.pidTitle')}
            </Text>
            {pids ? (
              pids.length ? (
                <>
                  <Text style={styles.note}>
                    {t('inavProgramming.slotsUsed', {
                      used: pids.length,
                      capacity: PID_CAPACITY,
                    })}
                  </Text>
                  <View style={styles.grid}>
                    {pids.map(pid => (
                      <PidCard key={pid.index} pid={pid} />
                    ))}
                  </View>
                </>
              ) : (
                <Text style={styles.note}>{t('inavProgramming.noPids')}</Text>
              )
            ) : (
              <Text style={styles.note}>
                {t('inavProgramming.unavailablePids')}
              </Text>
            )}
          </View>
          <View style={styles.section}>
            <Text accessibilityRole="header" style={styles.heading}>
              {t('inavProgramming.variablesTitle')}
            </Text>
            {data.variables ? (
              <View style={styles.grid}>
                {data.variables.map((value, index) => (
                  <View
                    key={index}
                    style={styles.variable}
                    testID={'inav-programming-var-' + index}
                  >
                    <Text style={styles.note}>
                      {t('inavProgramming.variable', { id: index })}
                    </Text>
                    <Text style={styles.number}>{String(value)}</Text>
                  </View>
                ))}
              </View>
            ) : (
              <Text style={styles.note}>
                {t('inavProgramming.unavailableVariables')}
              </Text>
            )}
          </View>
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
  content: { padding: 12, gap: 12 },
  sections: { gap: 12 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: 8,
  },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  section: {
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 12,
    padding: 16,
    gap: 10,
  },
  card: {
    flexBasis: 290,
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 0,
    maxWidth: '100%',
    padding: 12,
    gap: 5,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 8,
  },
  variable: {
    flexBasis: 108,
    flexGrow: 1,
    flexShrink: 1,
    backgroundColor: colors.surfaceAlt,
    padding: 10,
    borderRadius: 6,
    gap: 4,
  },
  title: {
    ...typography.sectionTitle,
    textAlign: 'right',
    color: colors.textPrimary,
    fontWeight: '700',
    fontSize: 24,
  },
  heading: {
    ...typography.heading,
    textAlign: 'right',
    color: colors.textPrimary,
    fontWeight: '700',
    fontSize: 18,
  },
  cardTitle: {
    ...typography.heading,
    textAlign: 'right',
    color: colors.textPrimary,
    fontWeight: '600',
    fontSize: 16,
    flexShrink: 1,
  },
  note: {
    ...typography.body,
    textAlign: 'right',
    color: colors.textSecondary,
    fontSize: 15,
    lineHeight: 26,
  },
  value: {
    ...typography.value,
    textAlign: 'right',
    color: colors.textPrimary,
    fontSize: 15,
    lineHeight: 26,
  },
  technical: {
    ...typography.label,
    color: colors.textSecondary,
    writingDirection: 'ltr',
    fontSize: 15,
  },
  number: {
    ...typography.value,
    textAlign: 'right',
    writingDirection: 'ltr',
    color: colors.accentStrong,
    fontWeight: '700',
    fontSize: 19,
  },
});
