import React from 'react';
import { StyleSheet } from 'react-native';
import Renderer, { act } from 'react-test-renderer';
import '../../i18n';
import {
  UNKNOWN_BOARD,
  type FlightControllerIdentity,
} from '../../core/protocol/msp/identification/mspIdentificationTypes';
import * as sessionState from '../../platforms/react-native/protocol/useMspSessionState';
import { presentConnectedBoard } from '../session/__testUtils__/connectedBoard';
import MainTabsScreen from './MainTabsScreen';

jest.mock(
  '../../platforms/react-native/transport/native/NativeUsbSerialTransport',
);

const inav: FlightControllerIdentity = {
  firmware: { identifier: 'INAV', knownFamily: 'INAV' },
  apiVersion: { mspProtocolVersion: 0, apiVersionMajor: 2, apiVersionMinor: 5 },
  board: UNKNOWN_BOARD,
};
const betaflight: FlightControllerIdentity = {
  ...inav,
  firmware: { identifier: 'BTFL', knownFamily: 'BETAFLIGHT' },
  apiVersion: {
    mspProtocolVersion: 0,
    apiVersionMajor: 1,
    apiVersionMinor: 47,
  },
};
const unknownApi = {
  ...inav,
  apiVersion: { ...inav.apiVersion, apiVersionMinor: 6 },
};
const sessionId = 'family-tools';
const navigation = { addListener: () => () => {}, goBack: jest.fn() } as never;

let renderer: Renderer.ReactTestRenderer | undefined;
afterEach(() => {
  if (renderer) act(() => renderer!.unmount());
  renderer = undefined;
  jest.restoreAllMocks();
});

it.each([
  [768, 'tab'],
  [1920, 'rail'],
] as const)(
  'opens family tools in a single workspace and drops them after reconnect at %ipx',
  async (width, surface) => {
    jest.spyOn(require('react-native'), 'useWindowDimensions').mockReturnValue({
      width,
      height: 900,
      scale: 1,
      fontScale: 1,
    });
    async function connect(
      identity: FlightControllerIdentity,
      generation: number,
    ) {
      presentConnectedBoard(sessionId, generation);
      jest
        .spyOn(sessionState, 'useMspIdentificationState')
        .mockReturnValue({ status: 'SUCCEEDED', identity });
      const route = {
        key: 'Setup',
        name: 'Setup',
        params: { sessionKey: { sessionId, generation } },
      } as const;
      const shell = <MainTabsScreen navigation={navigation} route={route} />;
      await act(async () => {
        if (renderer) renderer.update(shell);
        else renderer = Renderer.create(shell);
      });
    }
    const controls = () =>
      renderer!.root.findAll(
        node => /^main-(tab|rail)-[A-Z_]+$/.test(node.props.testID ?? ''),
        { deep: false },
      );
    const controlIds = () => controls().map(tab => tab.props.testID);
    const visiblePanels = () =>
      renderer!.root
        .findAll(
          node => /^main-tab-panel-[A-Z_]+$/.test(node.props.testID ?? ''),
          { deep: false },
        )
        .filter(
          node => StyleSheet.flatten(node.props.style)?.display !== 'none',
        )
        .map(node => node.props.testID);
    const tabId = (name: string) => `main-${surface}-${name}`;
    await connect(inav, 1);
    const inavTabs = [
      'SETUP',
      'PORTS',
      'GPS',
      'CONFIGURATIONS',
      'MODES',
      'MIXER',
      'SENSORS',
      'PROGRAMMING',
    ];
    expect(controlIds()).toEqual(inavTabs.map(tabId));
    const openTab = async (name: string) => {
      const control = controls().find(tab => tab.props.testID === tabId(name))!;
      await act(async () => { control.props.onPress(); });
      expect(visiblePanels()).toEqual([`main-tab-panel-${name}`]);
      expect(
        controls()
          .filter(tab => tab.props.accessibilityState.selected)
          .map(tab => tab.props.testID),
      ).toEqual([tabId(name)]);
    };
    const section = (name: string) =>
      renderer!.root.findAll(
        node => node.props.testID === `location-section-${name}`,
        {deep: false},
      );
    await openTab('GPS');
    expect(section('status')[0].props.accessibilityState.selected).toBe(true);
    for (const name of ['map', 'mission']) {
      const [control] = section(name);
      await act(async () => { control.props.onPress(); });
      expect(section(name)[0].props.accessibilityState.selected).toBe(true);
      expect(visiblePanels()).toEqual(['main-tab-panel-GPS']);
    }
    await act(async () => { section('back')[0].props.onPress(); });
    expect(section('map')[0].props.accessibilityState.selected).toBe(true);
    await act(async () => { section('back')[0].props.onPress(); });
    expect(section('status')[0].props.accessibilityState.selected).toBe(true);
    expect(section('back')).toHaveLength(0);
    await act(async () => { section('mission')[0].props.onPress(); });
    for (const name of ['MIXER', 'SENSORS', 'PROGRAMMING', 'SETUP', 'GPS']) {
      await openTab(name);
    }
    expect(section('status')[0].props.accessibilityState.selected).toBe(true);
    // Reconnect while an INAV-only section is open. The next board must
    // neither inherit that view nor offer it under the shared GPS tab.
    await act(async () => { section('mission')[0].props.onPress(); });
    for (const [identity, generation, count] of [
      [betaflight, 2, 17],
      [unknownApi, 3, 1],
    ] as const) {
      await connect(identity, generation);
      expect(controlIds()).toHaveLength(count);
      expect(visiblePanels()).toEqual(['main-tab-panel-SETUP']);
      expect(section('mission')).toHaveLength(0);
      if (identity === betaflight) {
        await openTab('GPS');
        expect(section('status')[0].props.accessibilityState.selected).toBe(true);
        expect(section('map')).toHaveLength(1);
        expect(section('mission')).toHaveLength(0);
      } else {
        expect(controlIds()).not.toContain(tabId('GPS'));
      }
      for (const name of ['MIXER', 'PROGRAMMING', 'NAVIGATION']) {
        expect(controlIds()).not.toContain(tabId(name));
        expect(
          renderer!.root.findAllByProps({ testID: `main-tab-panel-${name}` }),
        ).toHaveLength(0);
      }
    }
    await connect(inav, 4);
    expect(visiblePanels()).toEqual(['main-tab-panel-SETUP']);
    expect(controlIds()).toEqual(inavTabs.map(tabId));
  },
);
