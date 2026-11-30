/** @jest-environment jsdom */
import React from 'react';
import {Alert} from 'react-native';
import Renderer, {act} from 'react-test-renderer';
import type {NavigationContainerRef} from '@react-navigation/native';
import type {RootStackParamList} from './types';
import {installWebAlert, resetWebAlertQueueForTests} from '../platforms/web/webAlert';
import {useBrowserBackIntegration} from './useBrowserBackIntegration.web';
import {useLocationSectionBack} from './useLocationSectionBack.web';

it('returns through the visible confirmation, the active location section, then the workspace', () => {
  const popRoute = jest.fn();
  const popSection = jest.fn();
  const confirm = jest.fn();
  let routeName = 'Setup';
  const nav = {
    current: {
      canGoBack: () => true,
      goBack: popRoute,
      getCurrentRoute: () => ({name: routeName}),
      getRootState: () => ({index: 1}),
      addListener: () => () => {},
    } as unknown as NavigationContainerRef<RootStackParamList>,
  };
  function Page({active}: {active: boolean}) {
    useBrowserBackIntegration(nav);
    useLocationSectionBack(active, popSection);
    return null;
  }
  const back = () => { act(() => { window.dispatchEvent(new PopStateEvent('popstate')); }); };
  const priorAlert = Alert.alert;
  let tree: Renderer.ReactTestRenderer | undefined;
  try {
    installWebAlert();
    act(() => { tree = Renderer.create(<Page active />); });
    Alert.alert('تأكيد', '', [{text: 'حفظ', onPress: confirm}]);
    back();
    expect(confirm).not.toHaveBeenCalled();
    expect(popSection).not.toHaveBeenCalled();
    expect(popRoute).not.toHaveBeenCalled();
    back();
    expect(popSection).toHaveBeenCalledTimes(1);
    expect(popRoute).not.toHaveBeenCalled();
    // A different stack route may cover the mounted workspace.
    routeName = 'Start';
    back();
    expect(popRoute).toHaveBeenCalledTimes(1);
    routeName = 'Setup';
    act(() => { tree?.update(<Page active={false} />); });
    back();
    expect(popRoute).toHaveBeenCalledTimes(2);
    expect(popSection).toHaveBeenCalledTimes(1);
    act(() => { tree?.unmount(); });
    tree = undefined;
    back();
    expect(popRoute).toHaveBeenCalledTimes(2);
  } finally {
    act(() => { tree?.unmount(); });
    resetWebAlertQueueForTests();
    Alert.alert = priorAlert;
  }
});
