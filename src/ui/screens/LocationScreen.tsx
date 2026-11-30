import React, {useCallback, useEffect, useLayoutEffect, useRef, useState} from 'react';
import {Platform, Pressable, StyleSheet, Text, View} from 'react-native';
import {useTranslation} from 'react-i18next';

import {useLocationSectionBack} from '../../navigation/useLocationSectionBack';
import {Icon, type IconName} from '../icons';
import {isRtlLayout} from '../icons/layoutDirection';
import {IconButton, MIN_TOUCH_TARGET} from '../components/controls';
import {readInteraction} from '../components/controls/interaction';
import {colors, spacing, typography} from '../theme';
import GpsScreen, {type GpsScreenProps} from './GpsScreen';
import {InavNavigation} from './InavWorkspace';
import {LocationMap} from './LocationMap';

type Section = 'status' | 'map' | 'mission';
const FIRST_VISIT: Section[] = ['status'];
const GPS_SECTIONS: readonly Section[] = ['status', 'map'];
const INAV_SECTIONS: readonly Section[] = [...GPS_SECTIONS, 'mission'];
const ICONS: Record<Section, IconName> = {
  status: 'satellite',
  map: 'map-pin',
  mission: 'list',
};

export default function LocationScreen(props: GpsScreenProps): React.JSX.Element {
  const key = props.sessionKey;
  return (
    <LocationWorkspace
      key={JSON.stringify([props.profile, key?.sessionId, key?.generation])}
      {...props}
    />
  );
}

function LocationWorkspace(props: GpsScreenProps): React.JSX.Element {
  const {active, sessionKey, profile = 'betaflight'} = props;
  const inav = profile === 'inav-2.5';
  const {t} = useTranslation();
  const [trail, setTrail] = useState(FIRST_VISIT);
  const available = inav ? INAV_SECTIONS : GPS_SECTIONS;
  const selectedTab = useRef<View>(null);
  const moveFocus = useRef(false);
  const section = trail[trail.length - 1];
  useEffect(() => {
    if (!active) setTrail(FIRST_VISIT);
  }, [active]);

  const select = useCallback((next: Section) => {
    if (next === 'mission' && !inav) return;
    setTrail(history => {
      if (history[history.length - 1] === next) return history;
      return [...history, next];
    });
  }, [inav]);
  const goBack = useCallback(() => {
    moveFocus.current = true;
    setTrail(history => history.length > 1 ? history.slice(0, -1) : history);
  }, []);
  useLayoutEffect(() => {
    if (active && moveFocus.current) selectedTab.current?.focus();
    moveFocus.current = false;
  }, [active, section]);

  function handleKeyDown(event: {key: string; preventDefault(): void}) {
    const index = available.indexOf(section);
    let next: number;
    switch (event.key) {
      case 'Home': next = 0; break;
      case 'End': next = available.length - 1; break;
      case 'ArrowLeft': next = index + (isRtlLayout() ? 1 : -1); break;
      case 'ArrowRight': next = index + (isRtlLayout() ? -1 : 1); break;
      default: return;
    }
    event.preventDefault();
    moveFocus.current = true;
    select(available[(next + available.length) % available.length]);
  }

  const canGoBack = trail.length > 1;
  useLocationSectionBack(active && canGoBack, goBack);

  // The Betaflight status pane owns an editable draft. Keep that pane mounted
  // while browsing the map, but give its telemetry only to the visible section.
  const showStatus = active && section === 'status';
  const showMap = useCallback(() => {
    moveFocus.current = true;
    select('map');
  }, [select]);
  return (
    <View style={styles.root} testID="location-workspace">
      <View style={styles.bar}>
        <View
          style={styles.tabs}
          accessibilityRole="tablist"
          accessibilityLabel={t('locationWorkspace.sections')}
          {...(Platform.OS === 'web' ? {onKeyDown: handleKeyDown} : {})}>
          {available.map(item => {
            const selected = item === section;
            const label = t(`locationWorkspace.${item}`);
            return (
              <Pressable
                key={item}
                ref={selected ? selectedTab : undefined}
                nativeID={`location-tab-${item}`}
                aria-controls={`location-pane-${item}`}
                tabIndex={Platform.OS === 'web' ? (selected ? 0 : -1) : undefined}
                testID={`location-section-${item}`}
                accessibilityRole="tab"
                accessibilityLabel={label}
                accessibilityState={{selected}}
                aria-selected={selected}
                onPress={() => select(item)}
                style={state => [
                  styles.tab,
                  (state.pressed || readInteraction(state).hovered) && styles.highlight,
                  selected && styles.selected,
                ]}>
                <Icon name={ICONS[item]} size={18} color={selected ? colors.accentStrong : colors.textSecondary} />
                <Text style={[styles.label, selected && styles.activeLabel]}>{label}</Text>
              </Pressable>
            );
          })}
        </View>
        {canGoBack && (
          <IconButton icon="arrow-back" accessibilityLabel={t('locationWorkspace.back')}
            onPress={goBack} testID="location-section-back" />
        )}
      </View>
      {available.map(item => (
        <View
          key={item}
          nativeID={`location-pane-${item}`}
          role="tabpanel"
          aria-labelledby={`location-tab-${item}`}
          style={active && item === section ? styles.pane : styles.hidden}>
          {item === 'status' && (showStatus || profile === 'betaflight') && (
            <GpsScreen {...props} profile={profile} active={showStatus} onViewMap={showMap} />
          )}
          {item === 'map' && active && section === item && (
            <LocationMap sessionKey={sessionKey} active={active} profile={profile} />
          )}
          {item === 'mission' && active && section === item && (
            <InavNavigation sessionKey={sessionKey} active={active} />
          )}
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {flex: 1, minHeight: 0, minWidth: 0, backgroundColor: colors.backgroundRaised},
  bar: {
    flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center',
    justifyContent: 'space-between', backgroundColor: colors.surface,
    paddingHorizontal: spacing.sm, borderBottomWidth: 1, borderColor: colors.border,
  },
  tabs: {flexDirection: 'row', flexWrap: 'wrap', flexShrink: 1, alignItems: 'stretch'},
  tab: {
    flexDirection: 'row', alignItems: 'center', gap: spacing.xs,
    paddingVertical: spacing.xs, paddingHorizontal: spacing.md,
    minHeight: MIN_TOUCH_TARGET, borderBottomWidth: 3, borderBottomColor: 'transparent',
  },
  selected: {borderBottomColor: colors.accentStrong, backgroundColor: colors.accentSoft},
  highlight: {backgroundColor: colors.surfaceHover},
  label: {...typography.label, color: colors.textSecondary},
  activeLabel: {color: colors.accentStrong},
  pane: {flex: 1, minHeight: 0, minWidth: 0},
  hidden: {display: 'none'},
});
