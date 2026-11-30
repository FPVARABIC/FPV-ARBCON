import React from 'react';
import renderer, {act} from 'react-test-renderer';

import '../../i18n';
import {useLocationSectionBack} from '../../navigation/useLocationSectionBack';
import GpsScreen, {type GpsScreenProps} from './GpsScreen';
import {InavNavigation} from './InavWorkspace';
import {LocationMap} from './LocationMap';
import LocationScreen from './LocationScreen';

jest.mock('./GpsScreen', () => ({__esModule: true, default: () => null}));
jest.mock('./InavWorkspace', () => ({InavNavigation: () => null}));
jest.mock('./LocationMap', () => ({LocationMap: () => null}));
jest.mock('../../navigation/useLocationSectionBack', () => ({useLocationSectionBack: jest.fn()}));

const base: GpsScreenProps = {
  sessionKey: {sessionId: 'test', generation: 2},
  onOpenPorts: jest.fn(), active: true, profile: 'inav-2.5',
};
let tree: renderer.ReactTestRenderer;
const render = (overrides: Partial<GpsScreenProps> = {}) => (
  <LocationScreen {...base} {...overrides} />
);
function press(control: string) {
  const button = tree.root.findAll(node =>
    node.props.testID === 'location-section-' + control && typeof node.props.onPress === 'function',
  )[0];
  act(() => button.props.onPress());
}
const backEnabled = () => jest.mocked(useLocationSectionBack).mock.lastCall?.[0];
beforeEach(() => jest.clearAllMocks());
afterEach(() => act(() => tree.unmount()));

it('mounts one INAV reader at a time and restores each visited section in chronological order', () => {
  act(() => { tree = renderer.create(render()); });
  expect(tree.root.findByType(GpsScreen).props.active).toBe(true);
  expect(backEnabled()).toBe(false);
  act(() => tree.root.findByType(GpsScreen).props.onViewMap());
  expect(tree.root.findAllByType(GpsScreen)).toHaveLength(0);
  expect(tree.root.findByType(LocationMap).props.sessionKey).toEqual(base.sessionKey);
  expect(backEnabled()).toBe(true);
  press('mission');
  expect(tree.root.findAllByType(LocationMap)).toHaveLength(0);
  expect(tree.root.findByType(InavNavigation).props.sessionKey).toEqual(base.sessionKey);
  press('map');
  press('map');
  press('back');
  expect(tree.root.findByType(InavNavigation).props.active).toBe(true);
  press('back');
  expect(tree.root.findAllByType(InavNavigation)).toHaveLength(0);
  expect(tree.root.findByType(LocationMap).props.active).toBe(true);
  press('back');
  expect(tree.root.findByType(GpsScreen).props.active).toBe(true);
  expect(backEnabled()).toBe(false);
});

it('reopens at GPS status after leaving the destination or changing session generation', () => {
  act(() => { tree = renderer.create(render()); });
  press('mission');
  act(() => tree.update(render({active: false})));
  expect(tree.root.findAllByType(InavNavigation)).toHaveLength(0);
  expect(tree.root.findAllByType(GpsScreen)).toHaveLength(0);
  expect(backEnabled()).toBe(false);
  act(() => tree.update(render()));
  expect(tree.root.findByType(GpsScreen).props.active).toBe(true);
  press('map');
  const newKey = {sessionId: 'test', generation: 3};
  act(() => tree.update(render({sessionKey: newKey})));
  expect(tree.root.findByType(GpsScreen).props.sessionKey).toEqual(newKey);
  expect(tree.root.findAllByType(LocationMap)).toHaveLength(0);
  expect(backEnabled()).toBe(false);
});

it('preserves the Betaflight editor instance across map visits but suspends its polling', () => {
  act(() => { tree = renderer.create(render({profile: 'betaflight'})); });
  const editor = tree.root.findByType(GpsScreen);
  expect(tree.root.findAllByProps({testID: 'location-section-mission'})).toHaveLength(0);
  press('map');
  expect(tree.root.findByType(GpsScreen)).toBe(editor);
  expect(editor.props.active).toBe(false);
  expect(tree.root.findByType(LocationMap).props.profile).toBe('betaflight');
  press('back');
  expect(tree.root.findAllByType(LocationMap)).toHaveLength(0);
  expect(tree.root.findByType(GpsScreen)).toBe(editor);
  expect(editor.props.active).toBe(true);
});
