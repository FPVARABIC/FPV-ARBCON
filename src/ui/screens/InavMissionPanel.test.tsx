import React from 'react';
import renderer, { act } from 'react-test-renderer';
import { InavMissionPanel } from './InavMissionPanel';
import { useInavScreenRead } from './useInavScreenRead';
import '../../i18n';

jest.mock('./useInavScreenRead', () => ({ useInavScreenRead: jest.fn() }));
const hook = jest.mocked(useInavScreenRead);
const reload = jest.fn();
const step = {
  index: 1,
  mission: 1,
  action: 1,
  location: { latitude: 0, longitude: 0 },
  altitudeMetres: 1,
  absoluteAltitude: false,
  parameters: [0, 0, 0],
  last: true,
};
const data = { capacity: 60, count: 1, valid: true, steps: [step] };
let view: renderer.ReactTestRenderer;
afterEach(() => {
  if (view) act(() => view.unmount());
  jest.clearAllMocks();
});

test('distinguishes confirmed empty, ordered data, and unavailable snapshots', () => {
  hook.mockReturnValue({
    status: 'ready',
    data: { ...data, count: 0, steps: [] },
    reload,
  });
  act(() => {
    view = renderer.create(<InavMissionPanel active />);
  });
  const ids = () =>
    view.root.findAll(n => typeof n.type === 'string').map(n => n.props.testID);
  expect(ids()).toContain('inav-mission-empty');
  expect(ids()).not.toContain('inav-mission-map');
  const initialRenderCount = hook.mock.calls.length;
  act(() => view.update(<InavMissionPanel active />));
  expect(hook.mock.calls).toHaveLength(initialRenderCount);
  hook.mockReturnValue({ status: 'ready', data, reload });
  act(() =>
    view.update(
      <InavMissionPanel
        active
        sessionKey={{ sessionId: 'mission', generation: 1 }}
      />,
    ),
  );
  expect(ids()).toContain('inav-mission-row-1');
  expect(ids()).toContain('inav-mission-map');
  hook.mockReturnValue({ status: 'loading', data, reload });
  act(() => view.update(<InavMissionPanel active={false} />));
  expect(ids()).not.toContain('inav-mission-row-1');
  hook.mockReturnValue({ status: 'error', data, reload });
  act(() => view.update(<InavMissionPanel active />));
  expect(ids()).toContain('inav-mission-error');
  expect(ids()).not.toContain('inav-mission-row-1');
  expect(ids()).not.toContain('inav-mission-empty');
});
