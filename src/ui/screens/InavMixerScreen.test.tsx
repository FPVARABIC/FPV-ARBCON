import React from 'react';
import Renderer, { act } from 'react-test-renderer';
import '../../i18n';
import type { loadInavMixer } from '../../core/firmware-adapters/inavMixer';
import { InavMixerScreen } from './InavMixerScreen';

type Mixer = Awaited<ReturnType<typeof loadInavMixer>>;
const mockReload = jest.fn();
let mockState: { status: 'ready' | 'error' | 'loading'; data?: Mixer };
jest.mock('./useInavScreenRead', () => ({
  useInavScreenRead: () => ({ ...mockState, reload: mockReload }),
}));

const profile = {
  index: 0,
  motors: [{ motor: 0, throttle: 1, roll: -0.25, pitch: 0.125, yaw: -1 }],
  servos: [{ target: 0, source: 15, rate: -150, speed: 12, condition: -1 }],
};
const data: Mixer = {
  activeProfile: 0,
  platform: 1,
  invertedYaw: 0,
  stopAtLowThrottle: 1,
  hasFlaps: 1,
  profiles: [profile],
};

describe('INAV mixer screen', () => {
  let screen: Renderer.ReactTestRenderer;
  const render = async () => {
    await act(async () => {
      screen = Renderer.create(<InavMixerScreen active />);
    });
  };
  afterEach(() => act(() => screen.unmount()));

  it('shows actual signed coefficients, decoded source channels and servo speed in µs/s', async () => {
    mockState = { status: 'ready', data };
    await render();
    const motor = screen.root.findAllByProps({
      testID: 'inav-mixer-0-motor-0',
    })[0];
    expect(motor.props.accessibilityLabel).toContain('-0.250');
    expect(motor.props.accessibilityLabel).toContain('0.125');
    const servo = screen.root.findAllByProps({
      testID: 'inav-mixer-0-servo-0',
    })[0];
    expect(servo.props.accessibilityLabel).toContain('قناة الاستقبال 9');
    expect(servo.props.accessibilityLabel).toContain('-150');
    expect(servo.props.accessibilityLabel).toContain('120');
    expect(servo.props.accessibilityLabel).toContain('دائمًا');
  });

  it('distinguishes a read error from valid empty tables and allows retry', async () => {
    mockState = { status: 'error', data };
    await render();
    expect(
      screen.root.findAllByProps({ testID: 'inav-mixer-error' }),
    ).not.toHaveLength(0);
    expect(
      screen.root.findAllByProps({ testID: 'inav-mixer-ready' }),
    ).toHaveLength(0);
    screen.root
      .findAllByProps({ testID: 'inav-mixer-reload' })[0]
      .props.onPress();
    expect(mockReload).toHaveBeenCalledTimes(1);
    mockState = {
      status: 'ready',
      data: { ...data, profiles: [{ index: 0, motors: [], servos: [] }] },
    };
    await act(async () => screen.update(<InavMixerScreen active />));
    expect(
      screen.root.findAllByProps({ testID: 'inav-mixer-ready' }),
    ).not.toHaveLength(0);
    expect(
      screen.root.findAllByProps({ testID: 'inav-mixer-0-motor-0' }),
    ).toHaveLength(0);
    expect(JSON.stringify(screen.toJSON())).toContain('لا توجد قواعد مؤازرات');
  });
});
