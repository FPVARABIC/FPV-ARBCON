/**
 * A REAL Alert.alert() FOR THE BROWSER.
 *
 * THE DEFECT THIS CLOSES. react-native-web ships `Alert.alert` as a
 * literal no-op - `alert() {}`, verified by reading the installed package,
 * not assumed. Every shared screen in this app uses Alert.alert for
 * decisions that are not cosmetic:
 *
 *   - MainTabsScreen: "you have unsaved changes" and, more importantly,
 *     "the motor-stop path did not complete" when a departure listener
 *     throws;
 *   - PortsScreen / ConfigurationsScreen / GpsScreen: the save
 *     confirmation that precedes an EEPROM write;
 *   - FirmwareFlasherScreen: the erase gate.
 *
 * Left alone, all of those would silently do nothing on Web. The
 * unsaved-changes prompt would never appear (the tab would just switch),
 * and - the one that matters - a failed motor-stop would show the operator
 * no warning at all while the screen stayed put, which reads as "nothing
 * happened" rather than "the motors may still be live". Substituting
 * window.confirm() is not an option either: it is blocking, it cannot
 * express three buttons, and it cannot be styled RTL.
 *
 * So the browser build installs this implementation over the no-op at
 * startup and renders <WebAlertHost/> once at the root. The shared screens
 * are not modified and do not know this exists - they keep calling
 * Alert.alert exactly as they do on Android.
 *
 * DISMISSAL SEMANTICS, chosen to match Android rather than the web's own
 * habits: React Native's Android dialog is cancelable by default and the
 * hardware Back button closes it WITHOUT invoking any button handler. The
 * Escape key here does exactly that - it never picks a button for the
 * operator. For "unsaved changes" that means staying put; for a save
 * confirmation it means not writing. Both are the conservative outcome,
 * which is the only acceptable default for a dialog that can precede an
 * EEPROM write.
 */

import React, {useCallback, useEffect, useLayoutEffect, useRef, useState} from 'react';
import {Alert, Pressable, StyleSheet, Text, View} from 'react-native';
import type {AlertButton} from 'react-native';

import {colors, radii, spacing, typography} from '../../ui/theme';

type AlertRequest = {
  readonly id: number;
  readonly title: string;
  readonly message?: string;
  readonly buttons: readonly AlertButton[];
};

/** The default button when a caller passes none - RN does the same. */
const DEFAULT_BUTTONS: readonly AlertButton[] = [{text: 'حسناً'}];

let nextRequestId = 1;
let queue: readonly AlertRequest[] = [];
const listeners = new Set<(current: AlertRequest | null) => void>();

function publish(): void {
  const current = queue[0] ?? null;
  for (const listener of [...listeners]) {
    listener(current);
  }
}

function enqueue(
  title: string,
  message?: string,
  buttons?: readonly AlertButton[],
): void {
  const request: AlertRequest = {
    id: nextRequestId,
    title,
    message,
    buttons: buttons && buttons.length > 0 ? buttons : DEFAULT_BUTTONS,
  };
  nextRequestId += 1;
  queue = [...queue, request];
  publish();
}

function dismiss(id: number): void {
  queue = queue.filter(request => request.id !== id);
  publish();
}

/** Browser Back dismisses the front confirmation without choosing an action. */
export function dismissWebAlertOnBack(): boolean {
  const current = queue[0];
  if (!current) return false;
  dismiss(current.id);
  return true;
}

/**
 * Replaces react-native-web's no-op Alert.alert with the queue above.
 * Idempotent: calling it twice does not stack two wrappers, because the
 * installed function is tagged and recognized on a second call.
 */
type TaggedAlert = typeof Alert.alert & {__fpvArbconWebAlert?: true};

export function installWebAlert(): void {
  const current = Alert.alert as TaggedAlert;
  if (current.__fpvArbconWebAlert === true) {
    return;
  }
  const replacement = ((
    title: string,
    message?: string,
    buttons?: readonly AlertButton[],
  ) => {
    enqueue(title, message, buttons);
  }) as TaggedAlert;
  replacement.__fpvArbconWebAlert = true;
  // The cast is confined to this one assignment: react-native-web types
  // Alert.alert as a plain method, and replacing it is precisely the
  // point of this module.
  (Alert as unknown as {alert: TaggedAlert}).alert = replacement;
}

/** Test seam only - drops any queued dialogs. Never called by the app. */
export function resetWebAlertQueueForTests(): void {
  queue = [];
  publish();
}

/**
 * Renders the front dialog of the queue, if any. Mounted exactly once, at
 * the application root, ABOVE the navigator so a dialog survives a
 * navigation state change that happens underneath it.
 */
export function WebAlertHost(): React.JSX.Element | null {
  const [current, setCurrent] = useState<AlertRequest | null>(queue[0] ?? null);

  useEffect(() => {
    listeners.add(setCurrent);
    // Re-read on mount: an alert raised between module load and this
    // effect (a screen that alerts during its first render) would
    // otherwise stay invisible until some later, unrelated publish().
    setCurrent(queue[0] ?? null);
    return () => {
      listeners.delete(setCurrent);
    };
  }, []);

  const dialogRef = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    if (!current) return;
    const dialog = dialogRef.current;
    const opener = document.activeElement;
    const openerId = opener?.id;
    const actions = dialog?.querySelectorAll<HTMLElement>(
      'button, [role="button"]',
    );
    const cancel = current.buttons.findIndex(button => button.style === 'cancel');
    const acknowledge = current.buttons.findIndex(button =>
      !button.onPress && button.style !== 'destructive',
    );
    const safe = cancel >= 0 ? cancel : acknowledge;

    // The browser's modal top layer makes the rest of the document inert,
    // including background form fields and assistive technology navigation.
    dialog?.showModal();
    // Without a known safe action, read the heading first. Enter must never
    // authorize a write just because a confirmation opened under that key.
    const heading = dialog?.querySelector<HTMLElement>('#web-alert-heading');
    const initial = actions?.[safe] ?? heading;
    initial?.focus({preventScroll: true});

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopImmediatePropagation();
        dismiss(current.id);
      } else if (event.key === 'Tab' && actions?.length) {
        const first = actions[0];
        const last = actions[actions.length - 1];
        const focused = document.activeElement;
        if (event.shiftKey && (focused === first || focused === heading)) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && focused === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      dialog?.close();
      if (opener instanceof HTMLElement && opener.isConnected && opener !== document.body) {
        opener.focus({preventScroll: true});
        if (document.activeElement === opener) return;
      }
      // Resizing replaces the rail with the strip, or vice versa. Focus the
      // same destination and let the browser reveal it in the new scroll area.
      const replacement = openerId ? document.getElementById(openerId) : null;
      if (replacement && replacement !== opener) {
        replacement.focus();
        if (document.activeElement === replacement) return;
      }
      for (const tab of document.querySelectorAll<HTMLElement>('[role="tab"][aria-selected="true"]')) {
        tab.focus();
        if (document.activeElement === tab) break;
      }
    };
  }, [current]);

  const handlePress = useCallback((request: AlertRequest, button: AlertButton) => {
    // Dismiss FIRST. A handler that itself raises the next alert (the
    // save-then-confirm chains in PortsScreen and ConfigurationsScreen do
    // exactly this) must not have its new dialog removed by this one's
    // own cleanup running afterwards.
    if (queue[0]?.id !== request.id) return;
    dismiss(request.id);
    button.onPress?.();
  }, []);

  if (!current) {
    return null;
  }

  return (
    <dialog
      ref={dialogRef}
      className="fpv-alert"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="web-alert-heading"
      aria-describedby={current.message ? 'web-alert-description' : undefined}
      onCancel={event => {
        event.preventDefault();
        dismiss(current.id);
      }}>
      <View style={styles.dialog} testID="web-alert-host">
        <div id="web-alert-heading" tabIndex={-1}>
          <Text style={styles.title} testID="web-alert-title">
            {current.title}
          </Text>
        </div>
        {current.message ? (
          <Text nativeID="web-alert-description" style={styles.message} testID="web-alert-message">
            {current.message}
          </Text>
        ) : null}
        <View style={styles.actions}>
          {current.buttons.map((button, index) => (
            <Pressable
              // The button list for one dialog is fixed for that dialog's
              // whole lifetime, so the index is a stable key here.
              key={index}
              accessibilityRole="button"
              accessibilityLabel={button.text ?? 'حسناً'}
              testID={`web-alert-button-${index}`}
              onPress={() => handlePress(current, button)}
              style={({pressed}) => [
                styles.button,
                button.style === 'destructive' && styles.buttonDestructive,
                button.style === 'cancel' && styles.buttonCancel,
                pressed && styles.buttonPressed,
              ]}>
              <Text
                style={[
                  styles.buttonLabel,
                  button.style === 'destructive' && styles.buttonLabelDestructive,
                  button.style === 'cancel' && styles.buttonLabelCancel,
                ]}>
                {button.text ?? 'حسناً'}
              </Text>
            </Pressable>
          ))}
        </View>
      </View>
    </dialog>
  );
}

const styles = StyleSheet.create({
  dialog: {
    width: '100%',
    maxWidth: 460,
    backgroundColor: colors.surface,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.border,
    padding: spacing.lg,
    gap: spacing.sm,
  },
  title: {
    ...typography.title,
    color: colors.textPrimary,
    textAlign: 'right',
    writingDirection: 'rtl',
  },
  message: {
    ...typography.body,
    color: colors.textSecondary,
    textAlign: 'right',
    writingDirection: 'rtl',
  },
  actions: {
    // RTL: index 0 is the RIGHTMOST action, matching the tab strip's own
    // convention in src/navigation/tabs.ts. Wraps rather than shrinking,
    // so a three-button dialog stays legible on a narrow viewport.
    //
    // PLAIN 'row' delivers that. This file only ever runs in the browser,
    // where the document carries dir="rtl", so a row already runs
    // right-to-left; 'row-reverse' inverted it and put the FIRST action
    // (by convention the safe/cancel one) on the far left. Measured on the
    // Start screen, which had the identical defect.
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
    marginTop: spacing.sm,
  },
  button: {
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.md,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.accent,
    backgroundColor: colors.accentSoft,
    minWidth: 96,
    alignItems: 'center',
  },
  buttonCancel: {
    borderColor: colors.border,
    backgroundColor: colors.surfaceAlt,
  },
  buttonDestructive: {
    borderColor: colors.error,
    backgroundColor: colors.surfaceAlt,
  },
  buttonPressed: {
    opacity: 0.75,
  },
  buttonLabel: {
    ...typography.sectionTitle,
    color: colors.accentStrong,
    textAlign: 'center',
    writingDirection: 'rtl',
  },
  buttonLabelCancel: {
    color: colors.textSecondary,
  },
  buttonLabelDestructive: {
    color: colors.error,
  },
});
