/** @jest-environment jsdom */
import React from 'react';
import {Alert, Platform} from 'react-native';
import Renderer, {act} from 'react-test-renderer';
import type {NavigationContainerRef} from '@react-navigation/native';
import '../../i18n';
import type {RootStackParamList} from '../../navigation/types';
import {useBrowserBackIntegration} from '../../navigation/useBrowserBackIntegration.web';
import {presentConnectedBoard} from '../session/__testUtils__/connectedBoard';
import GpsScreen from './GpsScreen';
import MainTabsScreen from './MainTabsScreen';

jest.mock('../../platforms/react-native/transport/native/NativeUsbSerialTransport');
jest.mock('../../navigation/useLocationSectionBack', () => require('../../navigation/useLocationSectionBack.web'));
jest.mock('./GpsScreen', () => ({__esModule: true, default: () => null}));
jest.mock('./LocationMap', () => ({LocationMap: () => null}));
jest.mock('./SetupScreen', () => ({__esModule: true, default: () => null}));

it('guards browser Back from a dirty workspace after returning from the map, including cancellation, discard, and handoff', () => {
  const goBack = jest.fn();
  const navigation = {
    canGoBack: () => true, goBack, getCurrentRoute: () => ({name: 'Setup'}),
    getRootState: () => ({index: 1}), addListener: () => () => {},
  } as unknown as NavigationContainerRef<RootStackParamList>;
  const ref = {current: navigation};
  function Page({generation}: {generation: number}) {
    useBrowserBackIntegration(ref);
    const route = {name: 'Setup', key: 'Setup', params: {sessionKey: {sessionId: 'board', generation}}} as const;
    return <MainTabsScreen navigation={navigation as never} route={route} />;
  }
  const dialog = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  const back = () => act(() => { window.dispatchEvent(new PopStateEvent('popstate')); });
  let tree: Renderer.ReactTestRenderer | undefined;
  try {
    jest.replaceProperty(Platform, 'OS', 'web');
    presentConnectedBoard('board', 1);
    act(() => { tree = Renderer.create(<Page generation={1} />); });
    const control = (testID: string) => tree!.root.findAllByProps({testID}).find(node => typeof node.props.onPress === 'function')!;
    const gpsTab = () => tree!.root.findAll(node => /^main-(tab|rail)-GPS$/.test(node.props.testID) && typeof node.props.onPress === 'function')[0];
    act(() => gpsTab().props.onPress());
    act(() => tree!.root.findByType(GpsScreen).props.onDirtyChange(true));
    act(() => control('location-section-map').props.onPress());
    back();
    expect(control('location-section-status').props.accessibilityState.selected).toBe(true);
    expect(dialog).not.toHaveBeenCalled();
    back();
    expect(goBack).not.toHaveBeenCalled();
    expect(dialog.mock.lastCall?.[0]).toBe('تغييرات غير محفوظة');
    const cancel = dialog.mock.lastCall![2]![0];
    expect(cancel.style).toBe('cancel');
    act(() => cancel.onPress?.());
    expect(goBack).not.toHaveBeenCalled();
    back();
    const discard = dialog.mock.lastCall![2]![1];
    expect(discard.text).toBe('الانتقال دون حفظ');
    act(() => discard.onPress?.());
    expect(goBack).toHaveBeenCalledTimes(1);
    // A visible confirmation can outlive the board that opened it.
    back();
    const obsoleteDiscard = dialog.mock.lastCall![2]![1];
    presentConnectedBoard('board', 2);
    act(() => tree!.update(<Page generation={2} />));
    act(() => obsoleteDiscard.onPress?.());
    expect(goBack).toHaveBeenCalledTimes(1);
    back();
    expect(goBack).toHaveBeenCalledTimes(2);
  } finally {
    act(() => tree?.unmount());
    jest.restoreAllMocks();
  }
});
