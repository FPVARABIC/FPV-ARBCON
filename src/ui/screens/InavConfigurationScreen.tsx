import React, { useEffect, useRef, useState } from 'react';
import {
  Alert,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useTranslation } from 'react-i18next';
import {
  BAUD_CHOICES,
  BAUD_RATES,
  EMPTY_SLOT,
  PORT_FUNCTION_BITS,
  displayInavName,
  encodeInavName,
  inavConfigEqual,
  isEmptySlot,
  planInavWrites,
  portHas,
  InavConfigurationError,
  type InavConfiguration,
  type InavGeneral,
  type InavMode,
  type InavModes,
  type InavPort,
  type InavPorts,
  type InavSection,
} from '../../core/firmware-adapters/inavConfiguration';
import {
  inavConfigurationController,
  type InavEditorResult,
} from '../../platforms/react-native/protocol/InavConfigurationController';
import {
  useTelemetryValue,
  useMspRecoveryState,
  type SetupUiSessionKey,
} from '../../platforms/react-native/protocol';
import {
  acquireInavActiveModes,
  INAV_ACTIVE_MODES_POLL_ID,
} from '../../platforms/react-native/protocol/gpsDetailTelemetry';
import { Button, SelectField } from '../components/controls';
import StickyActionBar from '../components/editing/StickyActionBar';
import { colors } from '../theme';

interface Props {
  readonly active: boolean;
  readonly sessionKey?: SetupUiSessionKey;
  readonly onOpenGps?: () => void;
  readonly onDirtyChange?: (dirty: boolean) => void;
  readonly onSavingChange?: (saving: boolean) => void;
}
type Fields<T> = { value: T; change: (next: T) => void; disabled: boolean };
type Translate = (key: string, values?: Record<string, unknown>) => string;
const replaceAt = <T,>(rows: readonly T[], i: number, value: T) =>
  rows.map((row, index) => (index === i ? value : row));
const keyOf = (n: number) => String(n);
function portName(id: number, t: Translate) {
  if (id <= 7) return 'UART' + (id + 1);
  if (id === 20) return 'USB VCP';
  if (id === 30 || id === 31) return 'SoftSerial ' + (id - 29);
  return t('inavEditor.portUnknown', { id });
}
function modeName(mode: InavMode, t: Translate) {
  return t('inavEditor.modeNames.' + mode.name, { defaultValue: mode.name });
}
function stageName(stage: string, t: Translate) {
  if (stage.startsWith('port-')) return portName(Number(stage.slice(5)), t);
  if (stage.startsWith('slot-'))
    return t('inavEditor.slotStage', { value: Number(stage.slice(5)) + 1 });
  const names: Record<string, string> = {
    name: 'craft',
    alignment: 'alignment',
    timezone: 'clock',
    eeprom: 'storage',
    'ram-readback': 'ramRead',
    'flash-readback': 'flashRead',
  };
  return t('inavEditor.' + names[stage]);
}

function TextField({
  label,
  value,
  change,
  disabled,
  id,
  numeric,
}: {
  label: string;
  value: string;
  change: (text: string) => void;
  disabled: boolean;
  id: string;
  numeric?: boolean;
}) {
  return (
    <View style={styles.field}>
      <Text style={styles.label}>{label}</Text>
      <TextInput
        style={styles.input}
        value={value}
        onChangeText={change}
        editable={!disabled}
        accessibilityLabel={label}
        keyboardType={numeric ? 'numbers-and-punctuation' : 'default'}
        testID={id}
      />
    </View>
  );
}

function PortFields({ value, change, disabled }: Fields<InavPorts>) {
  const { t } = useTranslation();
  const [selected, select] = useState(value.ports[0].id);
  const index = Math.max(
    0,
    value.ports.findIndex(p => p.id === selected),
  );
  const port = value.ports[index];
  const edit = (p: InavPort) =>
    change({ ...value, ports: replaceAt(value.ports, index, p) });
  const bits = PORT_FUNCTION_BITS.filter(bit => portHas(port.mask, bit));
  const other =
    (port.mask &
      ~PORT_FUNCTION_BITS.reduce<number>(
        (mask, bit) => mask | (1 << bit),
        0,
      )) >>>
    0;
  const baudLabel = (v: number) =>
    v === 0
      ? t('inavEditor.auto')
      : BAUD_RATES[v]?.toString() ??
        t('inavEditor.unsupportedIndex', { value: v });
  return (
    <>
      <View style={styles.card}>
        <SelectField
          label={t('inavEditor.port')}
          testID="inav-port-select"
          disabled={disabled}
          selectedKey={keyOf(port.id)}
          options={value.ports.map(p => ({
            key: keyOf(p.id),
            label: portName(p.id, t),
            description:
              PORT_FUNCTION_BITS.filter(bit => portHas(p.mask, bit))
                .map(bit => t('inavEditor.fn.' + bit))
                .join('، ') ||
              (p.mask === 0
                ? t('inavEditor.emptyPort')
                : '0x' + p.mask.toString(16)),
          }))}
          onSelect={id => select(Number(id))}
        />
        <Text style={styles.heading}>{t('inavEditor.functions')}</Text>
        {port.mask === 0 && (
          <Text style={styles.note}>{t('inavEditor.emptyPort')}</Text>
        )}
        <View style={styles.options}>
          {bits.map(bit => (
            <Button
              key={bit}
              variant="secondary"
              size="sm"
              disabled={disabled}
              label={t('inavEditor.remove') + ' · ' + t('inavEditor.fn.' + bit)}
              onPress={() =>
                edit({ ...port, mask: (port.mask & ~(1 << bit)) >>> 0 })
              }
              testID={'inav-port-remove-' + bit}
            />
          ))}
        </View>
        {other !== 0 && (
          <Text style={styles.note}>
            {t('inavEditor.reserved', {
              mask: '0x' + other.toString(16).toUpperCase(),
            })}
          </Text>
        )}
        <SelectField
          label={t('inavEditor.addFn')}
          selectedKey={null}
          disabled={disabled}
          testID="inav-port-add"
          options={PORT_FUNCTION_BITS.filter(
            bit => !portHas(port.mask, bit),
          ).map(bit => ({ key: keyOf(bit), label: t('inavEditor.fn.' + bit) }))}
          onSelect={bit =>
            edit({ ...port, mask: (port.mask | (1 << Number(bit))) >>> 0 })
          }
        />
      </View>
      <View style={styles.card}>
        <Text style={styles.heading}>{t('inavEditor.rates')}</Text>
        <View style={styles.grid}>
          {port.baud.map((v, field) => {
            const choices = Array.from(
              new Set<number>([...BAUD_CHOICES[field], v]),
            );
            return (
              <View key={field} style={styles.field}>
                <SelectField
                  selectedKey={keyOf(v)}
                  label={t(`inavEditor.baud.${field}`)}
                  options={choices.map(b => ({
                    key: keyOf(b),
                    label: baudLabel(b),
                  }))}
                  disabled={disabled}
                  testID={'inav-port-baud-' + field}
                  onSelect={b =>
                    edit({
                      ...port,
                      baud: replaceAt(port.baud, field, Number(b)),
                    })
                  }
                />
              </View>
            );
          })}
        </View>
      </View>
    </>
  );
}

function GeneralFields({ value, change, disabled }: Fields<InavGeneral>) {
  const { t } = useTranslation();
  const clock = value.clock;
  return (
    <>
      <View style={styles.card}>
        <View style={styles.grid}>
          <TextField
            label={t('inavEditor.craft')}
            value={displayInavName(value.name)}
            disabled={disabled}
            id="inav-general-name"
            change={name => change({ ...value, name: encodeInavName(name) })}
          />
        </View>
        <Text style={styles.note}>
          {t('inavEditor.nameHint', { count: value.name.length })}
        </Text>
      </View>
      <View style={styles.card}>
        <Text style={styles.heading}>{t('inavEditor.alignment')}</Text>
        <Text style={styles.note}>{t('inavEditor.angleHint')}</Text>
        <View style={styles.grid}>
          {value.alignment.map((angle, index) => (
            <TextField
              key={index}
              numeric
              label={t(`inavEditor.axis.${index}`)}
              value={angle}
              disabled={disabled}
              id={'inav-general-angle-' + index}
              change={text =>
                change({
                  ...value,
                  alignment: replaceAt(value.alignment, index, text),
                })
              }
            />
          ))}
        </View>
      </View>
      {clock && (
        <View style={styles.card}>
          <Text style={styles.heading}>{t('inavEditor.clock')}</Text>
          <Text style={styles.note}>{t('inavEditor.clockHint')}</Text>
          <View style={styles.grid}>
            <TextField
              numeric
              label={t('inavEditor.offset')}
              value={clock.offset}
              disabled={disabled}
              id="inav-general-offset"
              change={offset =>
                change({ ...value, clock: { ...clock, offset } })
              }
            />
            {clock.daylight !== undefined && (
              <View style={styles.field}>
                <SelectField
                  label={t('inavEditor.daylight')}
                  selectedKey={keyOf(clock.daylight)}
                  disabled={disabled}
                  testID="inav-general-daylight"
                  options={Array.from(new Set([0, 1, 2, clock.daylight])).map(
                    n => ({
                      key: keyOf(n),
                      label: t(`inavEditor.dst.${n}`, {
                        defaultValue: String(n),
                      }),
                    }),
                  )}
                  onSelect={dst =>
                    change({
                      ...value,
                      clock: { ...clock, daylight: Number(dst) },
                    })
                  }
                />
              </View>
            )}
          </View>
        </View>
      )}
    </>
  );
}

function LiveModes({
  modes,
  active,
  sessionKey,
}: {
  modes: readonly InavMode[];
  active: boolean;
  sessionKey: SetupUiSessionKey;
}) {
  const { t } = useTranslation();
  useEffect(() => {
    if (active) return acquireInavActiveModes(sessionKey);
  }, [active, sessionKey]);
  const sample = useTelemetryValue<number[]>(
    sessionKey.sessionId,
    INAV_ACTIVE_MODES_POLL_ID,
    active,
  );
  let caption = t('inavEditor.waitingModes');
  if (sample.status === 'FRESH' && sample.value.length * 8 >= modes.length) {
    const enabled = modes.filter(
      (_, i) => (sample.value[i >> 3] & (1 << i % 8)) !== 0,
    );
    caption = enabled.length
      ? enabled.map(m => modeName(m, t)).join('، ')
      : t('inavEditor.noModes');
  }
  return (
    <View style={styles.card}>
      <Text style={styles.heading}>{t('inavEditor.activeModes')}</Text>
      <Text style={styles.note} testID="inav-modes-live">
        {caption}
      </Text>
    </View>
  );
}
const channels = Array.from({ length: 30 }, (_, i) => ({
  key: String(i),
  label: 'AUX ' + (i + 1),
}));
const bounds = Array.from({ length: 49 }, (_, i) => ({
  key: String(i),
  label: String(900 + 25 * i),
}));
function ModeFields({ value, change, disabled }: Fields<InavModes>) {
  const { t } = useTranslation();
  const modes = value.modes.map(m => ({
    key: keyOf(m.id),
    label: modeName(m, t),
    description: m.name,
  }));
  const free = value.slots.findIndex(isEmptySlot);
  const used = value.slots.filter(s => !isEmptySlot(s)).length;
  return (
    <>
      <View style={styles.card}>
        <Text style={styles.heading}>{t('inavEditor.ranges')}</Text>
        <Text style={styles.note}>
          {t('inavEditor.rangeCount', { used, total: value.slots.length })}
        </Text>
        <Text style={styles.note}>{t('inavEditor.rangeHint')}</Text>
        {used === 0 && (
          <Text style={styles.note}>{t('inavEditor.noRanges')}</Text>
        )}
        <SelectField
          label={t('inavEditor.addMode')}
          testID="inav-mode-add"
          selectedKey={null}
          options={modes}
          disabled={disabled || free < 0}
          helper={free < 0 ? t('inavEditor.full') : undefined}
          onSelect={id =>
            change({
              ...value,
              slots: replaceAt(value.slots, free, {
                mode: Number(id),
                aux: 0,
                start: 32,
                end: 48,
              }),
            })
          }
        />
      </View>
      {value.slots.map((slot, index) => {
        if (isEmptySlot(slot)) return null;
        const edit = (fields: Partial<typeof slot>) =>
          change({
            ...value,
            slots: replaceAt(value.slots, index, { ...slot, ...fields }),
          });
        const definitions = modes.some(m => m.key === keyOf(slot.mode))
          ? modes
          : [
              ...modes,
              {
                key: keyOf(slot.mode),
                label: t('inavEditor.unknownMode', { id: slot.mode }),
                description: '',
              },
            ];
        return (
          <View
            key={index}
            style={styles.card}
            testID={'inav-mode-slot-' + index}
          >
            <Text style={styles.heading}>
              {t('inavEditor.range', { index: index + 1 })}
            </Text>
            <View style={styles.grid}>
              <View style={styles.field}>
                <SelectField
                  label={t('inavEditor.mode')}
                  options={definitions}
                  selectedKey={keyOf(slot.mode)}
                  disabled={disabled}
                  testID={'inav-mode-id-' + index}
                  onSelect={m => edit({ mode: Number(m) })}
                />
              </View>
              <View style={styles.field}>
                <SelectField
                  label={t('inavEditor.aux')}
                  options={channels}
                  selectedKey={keyOf(slot.aux)}
                  disabled={disabled}
                  testID={'inav-mode-aux-' + index}
                  onSelect={v => edit({ aux: Number(v) })}
                />
              </View>
              {(['start', 'end'] as const).map(side => (
                <View key={side} style={styles.field}>
                  <SelectField
                    label={t('inavEditor.' + side)}
                    options={bounds}
                    selectedKey={keyOf(slot[side])}
                    disabled={disabled}
                    testID={'inav-mode-' + side + '-' + index}
                    onSelect={v => edit({ [side]: Number(v) })}
                  />
                </View>
              ))}
            </View>
            <View style={styles.options}>
              <Button
                variant="secondary"
                size="sm"
                disabled={disabled}
                label={t('inavEditor.removeRange')}
                testID={'inav-mode-remove-' + index}
                onPress={() =>
                  change({
                    ...value,
                    slots: replaceAt(value.slots, index, EMPTY_SLOT),
                  })
                }
              />
            </View>
          </View>
        );
      })}
    </>
  );
}

function Editor({
  section,
  active,
  sessionKey,
  onDirtyChange,
  onSavingChange,
  onOpenGps,
}: Props & { section: InavSection }) {
  const { t } = useTranslation();
  const [base, setBase] = useState<InavConfiguration>();
  const [draft, setDraft] = useState<InavConfiguration>();
  const [result, setResult] = useState<InavEditorResult>();
  const [note, setNote] = useState('');
  const recovery = useMspRecoveryState(sessionKey?.sessionId ?? '');
  const [pendingSection, setPendingSection] = useState<InavSection>();
  const [writeBlocked, setWriteBlocked] = useState<'BOARD_ID' | 'JOURNAL' | 'COLD_START'>();
  const [reload, setReload] = useState(0);
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const lifetime = useRef(0);
  const visible = useRef(active);
  visible.current = active;
  useEffect(() => {
    const token = ++lifetime.current;
    setBase(undefined);
    setDraft(undefined);
    setResult(undefined);
    setNote('');
    setPendingSection(
      active && sessionKey
        ? inavConfigurationController.pendingSection(sessionKey)
        : undefined,
    );
    setWriteBlocked(undefined);
    if (active && sessionKey) {
      void inavConfigurationController
        .load(sessionKey, section, () => token === lifetime.current)
        .then(outcome => {
          if (token !== lifetime.current) return;
          setResult(outcome);
          if ('snapshot' in outcome) {
            setBase(outcome.snapshot);
            setDraft(outcome.snapshot);
            setPendingSection(outcome.pendingSection);
            setWriteBlocked(outcome.writeBlocked);
          }
        });
    }
    return () => {
      lifetime.current = token + 1;
    };
  }, [active, section, sessionKey, reload]);

  useEffect(() => {
    // A tab opened during link recovery may repeat its read after the probe.
    // Save outcomes and writes never enter this path.
    if (
      active &&
      !draft &&
      result?.kind === 'REJECTED' &&
      result.reason === 'RECOVERING' &&
      recovery === 'READY'
    )
      setReload(n => n + 1);
  }, [active, draft, result, recovery]);

  const dirty = !!base && !!draft && !inavConfigEqual(base, draft);
  const blocked =
    !!writeBlocked ||
    (pendingSection !== undefined && pendingSection !== section) ||
    (!!result &&
      ('stages' in result ||
        (result.kind === 'REJECTED' &&
          [
            'STALE',
            'SESSION',
            'FIRMWARE',
            'INVALID',
            'REVIEW',
            'JOURNAL',
            'BOARD_ID',
            'COLD_START',
          ].includes(result.reason))));
  const reviewing = pendingSection === section && !blocked;
  useEffect(() => {
    onDirtyChange?.(dirty && !blocked);
    return () => onDirtyChange?.(false);
  }, [dirty, blocked, onDirtyChange]);
  const edit = (next: InavConfiguration) => {
    if (!saving.current && !blocked) {
      setDraft(next);
      setResult(undefined);
      setNote('');
    }
  };
  let invalid: string | undefined;
  let changes: string[] = [];
  if (base && draft && dirty) {
    try {
      changes = planInavWrites(base, draft).map(item => item.stage);
    } catch (e) {
      invalid = t(
        'inavEditor.reasons.' +
          (e instanceof InavConfigurationError ? e.reason : 'INVALID'),
      );
    }
  }
  const save = async (confirmCurrent = false) => {
    if (
      !visible.current ||
      !sessionKey ||
      !base ||
      !draft ||
      saving.current ||
      invalid ||
      blocked ||
      (!dirty && !confirmCurrent)
    )
      return;
    const token = lifetime.current;
    saving.current = true;
    onSavingChange?.(true);
    setBusy(true);
    setNote('');
    setResult(undefined);
    try {
      const outcome = await inavConfigurationController.save(
        sessionKey,
        base,
        draft,
        confirmCurrent,
      );
      if (token !== lifetime.current) return;
      setResult(outcome);
      if ('snapshot' in outcome) {
        setBase(outcome.snapshot);
        setDraft(outcome.snapshot);
        setPendingSection(undefined);
        if (outcome.kind === 'VERIFIED')
          setNote(
            t('inavEditor.verified') +
              (changes.some(s => s === 'alignment' || s.startsWith('port-'))
                ? ' ' + t('inavEditor.restart')
                : ''),
          );
      }
    } finally {
      saving.current = false;
      onSavingChange?.(false);
      if (token === lifetime.current) setBusy(false);
    }
  };
  const submit = () => {
    const connectionChanges =
      base?.kind === 'PORTS' &&
      draft?.kind === 'PORTS' &&
      base.ports.some((old, i) => {
        const p = draft.ports[i];
        return (
          (portHas(old.mask, 0) || portHas(p.mask, 0)) &&
          (old.mask !== p.mask || old.baud[0] !== p.baud[0])
        );
      });
    if (!connectionChanges) {
      void save(reviewing);
      return;
    }
    const token = lifetime.current;
    Alert.alert(t('inavEditor.portConfirm'), t('inavEditor.portConfirmBody'), [
      { text: t('inavEditor.back'), style: 'cancel' },
      {
        text: t('inavEditor.accept'),
        onPress: () => {
          if (token === lifetime.current) void save(reviewing);
        },
      },
    ]);
  };
  const discard = () => {
    setDraft(base);
    setResult(undefined);
    setNote(t('inavEditor.discarded'));
  };
  let message = writeBlocked ? t('inavEditor.reasons.' + writeBlocked) : note;
  if (result?.kind === 'REJECTED')
    message = t(
      'inavEditor.reasons.' +
        (result.reason === 'RECOVERING' && recovery === 'RECOVERY_FAILED'
          ? 'RECONNECT'
          : result.reason),
    );
  if (result && 'stages' in result)
    message = [
      t('inavEditor.' + result.kind),
      t('inavEditor.stages', { count: result.stages.length }),
      t('inavEditor.stageAt', { stage: stageName(result.stage, t) }),
    ].join(' ');
  const tabLabel = (s: InavSection) =>
    t(
      'tabs.' +
        { PORTS: 'ports', CONFIGURATIONS: 'configurations', MODES: 'modes' }[s],
    );
  const id = 'inav-editor-' + section.toLowerCase();
  return (
    <View style={styles.root} testID={id}>
      <ScrollView
        style={styles.root}
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
      >
        <View style={styles.header}>
          <Text style={styles.title}>{tabLabel(section)}</Text>
          <View style={styles.options}>
            {section === 'PORTS' && onOpenGps && (
              <Button
                variant="secondary"
                size="sm"
                icon="satellite"
                label={t('portsConfiguration.openGps')}
                onPress={onOpenGps}
                disabled={busy}
                testID="ports-open-gps"
              />
            )}
            <Button
              variant="secondary"
              size="sm"
              disabled={busy || (!blocked && dirty) || (!draft && !result)}
              label={t('inavEditor.load')}
              onPress={() => setReload(n => n + 1)}
              testID={id + '-reload'}
            />
          </View>
        </View>
        {message !== '' && (
          <Text
            accessibilityLiveRegion="polite"
            style={styles.message}
            testID={id + '-message'}
          >
            {message}
          </Text>
        )}
        {pendingSection && (
          <View style={styles.card} testID={id + '-review'}>
            <Text style={styles.note}>
              {t(
                reviewing ? 'inavEditor.reviewHere' : 'inavEditor.reviewOther',
                { section: tabLabel(pendingSection) },
              )}
            </Text>
            {reviewing && draft && !dirty && (
              <View style={styles.options}>
                <Button
                  variant="secondary"
                  disabled={busy}
                  label={t('inavEditor.confirmCurrent')}
                  testID={id + '-confirm-current'}
                  onPress={() => {
                    void save(true);
                  }}
                />
              </View>
            )}
          </View>
        )}
        {!draft && !result && (
          <Text style={styles.note}>{t('inavEditor.loading')}</Text>
        )}
        {draft?.kind === 'PORTS' && (
          <PortFields value={draft} change={edit} disabled={busy || blocked} />
        )}
        {draft?.kind === 'CONFIGURATIONS' && (
          <GeneralFields
            value={draft}
            change={edit}
            disabled={busy || blocked}
          />
        )}
        {draft?.kind === 'MODES' && sessionKey && (
          <>
            <LiveModes
              modes={draft.modes}
              active={active}
              sessionKey={sessionKey}
            />
            <ModeFields
              value={draft}
              change={edit}
              disabled={busy || blocked}
            />
          </>
        )}
      </ScrollView>
      <StickyActionBar
        visible={dirty && !blocked}
        summary={t('inavEditor.pending')}
        details={changes.map(s => stageName(s, t))}
        saveLabel={t(
          reviewing ? 'inavEditor.confirmEdited' : 'inavEditor.save',
        )}
        discardLabel={t('inavEditor.cancel')}
        onSave={submit}
        onDiscard={discard}
        disabledReason={invalid}
        busy={busy}
        busyLabel={t('inavEditor.saving')}
        statusMessage={message || undefined}
        testID={id + '-bar'}
      />
    </View>
  );
}
export const InavPortsEditor = (props: Props) => (
  <Editor {...props} section="PORTS" />
);
export const InavGeneralEditor = (props: Props) => (
  <Editor {...props} section="CONFIGURATIONS" />
);
export const InavModesEditor = (props: Props) => (
  <Editor {...props} section="MODES" />
);

const styles = StyleSheet.create({
  root: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
    backgroundColor: colors.background,
  },
  content: { padding: 12, gap: 12, alignItems: 'stretch' },
  header: {
    flexDirection: 'row-reverse',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  title: {
    color: colors.textPrimary,
    fontSize: 24,
    fontWeight: '700',
    textAlign: 'right',
  },
  card: {
    gap: 10,
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 12,
    padding: 16,
  },
  heading: {
    fontSize: 18,
    fontWeight: '700',
    color: colors.textPrimary,
    textAlign: 'right',
  },
  note: {
    fontSize: 15,
    lineHeight: 23,
    color: colors.textSecondary,
    textAlign: 'right',
  },
  grid: { flexDirection: 'row-reverse', flexWrap: 'wrap', gap: 12 },
  options: { flexDirection: 'row-reverse', flexWrap: 'wrap', gap: 8 },
  field: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 210,
    maxWidth: '100%',
    gap: 6,
  },
  label: {
    fontSize: 15,
    fontWeight: '600',
    color: colors.textPrimary,
    textAlign: 'right',
  },
  input: {
    minHeight: 46,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: 8,
    color: colors.textPrimary,
    backgroundColor: colors.surface,
    fontSize: 16,
    paddingHorizontal: 12,
    paddingVertical: 8,
    textAlign: 'right',
  },
  message: {
    fontSize: 16,
    lineHeight: 24,
    color: colors.textPrimary,
    backgroundColor: colors.surfaceRaised,
    borderRadius: 8,
    padding: 12,
    textAlign: 'right',
  },
});
