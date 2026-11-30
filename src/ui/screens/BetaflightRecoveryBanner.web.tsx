import React, { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { Alert, StyleSheet, Text, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { MAIN_TABS, type MainTabKey } from '../../navigation/tabs';
import type { SetupUiSessionKey } from '../../platforms/react-native/protocol';
import {
  betaflightClockRecovery,
  type BetaflightClockTicket,
} from '../../platforms/react-native/protocol/betaflightClockRecovery';
import { isBetaflightSaveJournalChange } from '../../platforms/react-native/protocol/boardSaveJournal.web';
import { Button } from '../components/controls';
import { colors, spacing, typography } from '../theme';

const unknownError = 'تعذّر التحقق من حالة المتحكم. أعد المحاولة.';

export default function BetaflightRecoveryBanner({
  sessionKey,
  tab,
}: {
  sessionKey: SetupUiSessionKey;
  tab: MainTabKey;
}): React.JSX.Element | null {
  const { t } = useTranslation();
  const [ticket, setTicket] = useState<BetaflightClockTicket>();
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const mounted = useRef(false);
  const running = useRef(false);
  const version = useRef(0);
  const current = useRef<BetaflightClockTicket | undefined>(undefined);

  const refresh = useCallback(async () => {
    const read = ++version.current;
    const visible = () => mounted.current && read === version.current;
    // An earlier confirmation is no longer sufficient while the record is rechecked.
    current.current = undefined;
    try {
      const next = await betaflightClockRecovery.inspect(
        sessionKey,
        tab,
        visible,
      );
      if (!visible()) return;
      current.current = next;
      setTicket(next);
    } catch {
      // No matching record has been verified for this board and destination.
      if (visible()) setTicket(undefined);
    }
  }, [sessionKey, tab]);

  useLayoutEffect(() => {
    mounted.current = true;
    const onChange = () => {
      if (!running.current) {
        setMessage('');
        refresh();
      }
    };
    const onStorage = (event: StorageEvent) => {
      if (isBetaflightSaveJournalChange(event.key)) onChange();
    };
    window.addEventListener('fpv-betaflight-save-journal', onChange);
    window.addEventListener('storage', onStorage);
    refresh();
    return () => {
      mounted.current = false;
      current.current = undefined;
      window.removeEventListener('fpv-betaflight-save-journal', onChange);
      window.removeEventListener('storage', onStorage);
    };
  }, [refresh]);

  const action = (seen: BetaflightClockTicket) => {
    const valid = () =>
      mounted.current &&
      current.current?.token === seen.token &&
      current.current?.stage === seen.stage &&
      current.current?.section === seen.section;
    const run = async () => {
      if (!valid() || running.current || seen.stage === 'UNSUPPORTED') return;
      running.current = true;
      let verified = false;
      setBusy(true);
      setMessage('');
      try {
        if (seen.stage === 'PREPARE') {
          await betaflightClockRecovery.prepare(sessionKey, seen, valid);
        } else {
          await betaflightClockRecovery.verify(sessionKey, seen, valid);
          verified = true;
          if (valid()) {
            // Verification has already cleared this exact record under its board lock.
            current.current = undefined;
            setTicket(undefined);
            setMessage(
              seen.section === 'adoption'
                ? 'أصبح الحفظ متاحًا بعد التحقق من إعادة تشغيل اللوحة.'
                : 'تأكّدت إعادة تشغيل المتحكم. راجع القيم الحالية قبل الحفظ.',
            );
          }
        }
      } catch (error) {
        if (valid())
          setMessage(error instanceof Error ? error.message : unknownError);
      } finally {
        running.current = false;
        if (mounted.current) {
          setBusy(false);
          if (!verified) await refresh();
        }
      }
    };
    if (!valid() || running.current) return;
    if (seen.stage === 'PREPARE') {
      Alert.alert(
        'تهيئة التحقق من إعادة التشغيل',
        'سيقرأ التطبيق ساعة المتحكم. إذا كانت غير مضبوطة، سيضبطها على التوقيت العالمي الحالي لتتبّع إعادة التشغيل. هل توافق؟',
        [
          { text: 'إلغاء', style: 'cancel' },
          {
            text: 'أوافق على التهيئة',
            onPress: () => {
              run();
            },
          },
        ],
      );
    } else if (seen.stage === 'VERIFY') {
      run();
    }
  };

  if (!ticket && !message) return null;
  const adoption = ticket?.section === 'adoption';
  const tabName = MAIN_TABS.find(item => item.key === tab)?.labelKey;
  return (
    <View style={styles.banner} testID="bf-recovery-panel">
      {ticket && (
        <>
          <Text style={styles.heading} testID="bf-recovery-title">
            {adoption ? 'التحقق قبل الحفظ في هذا الاتصال' : 'مراجعة تعديل سابق'}
            {tabName && ` · ${t(tabName)}`}
          </Text>
          <Text style={styles.text}>
            {ticket.stage === 'PREPARE'
              ? adoption
                ? 'يتطلب الحفظ في هذا الاتصال التحقق من إعادة تشغيل اللوحة. القراءات متاحة. ابدأ التحقق وأبقِ صفحة التطبيق مفتوحة.'
                : 'قد يكون التعديل السابق وصل إلى ذاكرة المتحكم. للتخلّي عنه، ابدأ التحقق هنا قبل فصل التغذية.'
              : ticket.stage === 'VERIFY'
              ? 'أبقِ صفحة التطبيق مفتوحة، وافصل جميع مصادر تغذية المتحكم ثم أعد توصيله. افتح هذا القسم على اللوحة نفسها وتحقّق من إعادة التشغيل.'
              : 'تعذّر تأهيل ساعة هذه اللوحة للتحقق من إعادة التشغيل. تبقى الكتابة معلّقة وتظل القراءات متاحة.'}
          </Text>
          {ticket.stage !== 'UNSUPPORTED' && (
            <Button
              label={
                ticket.stage === 'PREPARE'
                  ? 'تهيئة التحقق من إعادة التشغيل'
                  : 'التحقق من إعادة التشغيل'
              }
              testID={
                ticket.stage === 'PREPARE'
                  ? 'bf-recovery-prepare'
                  : 'bf-recovery-verify'
              }
              disabled={busy}
              onPress={() => action(ticket)}
            />
          )}
        </>
      )}
      {!!message && (
        <Text
          style={styles.text}
          accessibilityLiveRegion="polite"
          testID="bf-recovery-result"
        >
          {message}
        </Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  banner: {
    padding: spacing.sm,
    gap: spacing.xs,
    backgroundColor: colors.warningSoft,
  },
  heading: { ...typography.label, color: colors.textPrimary },
  text: { ...typography.body, color: colors.textPrimary },
});
