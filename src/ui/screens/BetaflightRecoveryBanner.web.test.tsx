/** @jest-environment jsdom */
import React from 'react';
import { Alert } from 'react-native';
import Renderer, { act } from 'react-test-renderer';
import '../../i18n';
import {
  betaflightClockRecovery,
  type BetaflightClockTicket,
} from '../../platforms/react-native/protocol/betaflightClockRecovery';
import BetaflightRecoveryBanner from './BetaflightRecoveryBanner.web';
import PowerBatteryScreen, {
  type PowerControllerPort,
} from './PowerBatteryScreen';
import {
  acquireMotorConfigurationInterlock,
  isMotorConfigurationTransactionActive,
} from '../../platforms/react-native/protocol/motorConfigurationInterlock';

jest.mock(
  '../../platforms/react-native/protocol/betaflightClockRecovery',
  () => ({
    betaflightClockRecovery: {
      inspect: jest.fn(),
      prepare: jest.fn(),
      verify: jest.fn(),
    },
  }),
);

const clock = jest.mocked(betaflightClockRecovery);
const connection = { sessionId: 'a', generation: 4 };
const prepare: BetaflightClockTicket = {
  section: 'ports',
  token: 'a',
  tab: 'PORTS',
  stage: 'PREPARE',
};
const verify: BetaflightClockTicket = { ...prepare, stage: 'VERIFY' };
let tree: Renderer.ReactTestRenderer;
const open = async (tab: BetaflightClockTicket['tab'] = 'PORTS') => {
  await act(async () => {
    tree = Renderer.create(
      <BetaflightRecoveryBanner sessionKey={connection} tab={tab} />,
    );
  });
};
const find = (testID: string) => tree.root.findAllByProps({ testID });
const press = async (testID: string) => {
  const control = find(testID).find(
    node => typeof node.props.onPress === 'function',
  )!;
  await act(async () => {
    control.props.onPress();
  });
};
beforeEach(() => {
  jest.resetAllMocks();
  jest.spyOn(Alert, 'alert').mockImplementation(() => {});
});
afterEach(() => {
  act(() => {
    tree?.unmount();
  });
  jest.restoreAllMocks();
});

it('does not offer a recovery action for a clean workspace or an unqualified clock', async () => {
  clock.inspect
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce({ ...prepare, stage: 'UNSUPPORTED' });
  await open();
  expect(find('bf-recovery-panel')).toHaveLength(0);
  await act(async () => {
    window.dispatchEvent(new Event('fpv-betaflight-save-journal'));
  });
  expect(find('bf-recovery-panel').length).toBeGreaterThan(0);
  expect(find('bf-recovery-prepare')).toHaveLength(0);
  expect(find('bf-recovery-verify')).toHaveLength(0);
  expect(clock.prepare).not.toHaveBeenCalled();
  expect(clock.verify).not.toHaveBeenCalled();
});

it('requires consent to prepare the clock and a separate explicit verification', async () => {
  clock.inspect.mockResolvedValue(prepare);
  await open();
  await press('bf-recovery-prepare');
  const cancel = jest.mocked(Alert.alert).mock.lastCall![2]![0];
  expect(cancel.style).toBe('cancel');
  await act(async () => {
    cancel.onPress?.();
  });
  expect(clock.prepare).not.toHaveBeenCalled();
  await press('bf-recovery-prepare');
  clock.inspect.mockResolvedValueOnce(verify);
  await act(async () => {
    jest.mocked(Alert.alert).mock.lastCall![2]![1].onPress?.();
  });
  expect(clock.prepare).toHaveBeenCalledWith(
    connection,
    prepare,
    expect.any(Function),
  );
  expect(clock.verify).not.toHaveBeenCalled();
  await press('bf-recovery-verify');
  expect(clock.verify).toHaveBeenCalledWith(
    connection,
    verify,
    expect.any(Function),
  );
  expect(find('bf-recovery-result').length).toBeGreaterThan(0);
  expect(find('bf-recovery-verify')).toHaveLength(0);
});

it('rejects consent captured for another transaction or a disconnected view', async () => {
  clock.inspect.mockResolvedValue(prepare);
  await open();
  await press('bf-recovery-prepare');
  const old = jest.mocked(Alert.alert).mock.lastCall![2]![1].onPress!;
  clock.inspect.mockResolvedValue({ ...prepare, token: 'b' });
  await act(async () => {
    window.dispatchEvent(new Event('fpv-betaflight-save-journal'));
  });
  await act(async () => {
    old();
  });
  expect(clock.prepare).not.toHaveBeenCalled();
  await press('bf-recovery-prepare');
  const beforeDisconnect = jest.mocked(Alert.alert).mock.lastCall![2]![1]
    .onPress!;
  act(() => tree.unmount());
  await act(async () => {
    beforeDisconnect();
  });
  expect(clock.prepare).not.toHaveBeenCalled();
});

it('shows connection qualification on Setup before any attempt to write', async () => {
  const adoption: BetaflightClockTicket = {
    ...prepare,
    section: 'adoption',
    tab: 'SETUP',
  };
  clock.inspect.mockResolvedValueOnce(adoption);
  await open('SETUP');
  expect(find('bf-recovery-title')[0].props.children).toContain(
    'التحقق قبل الحفظ في هذا الاتصال',
  );
  expect(clock.inspect).toHaveBeenCalledWith(
    connection,
    'SETUP',
    expect.any(Function),
  );
  expect(clock.prepare).not.toHaveBeenCalled();
  expect(clock.verify).not.toHaveBeenCalled();
  clock.inspect.mockResolvedValueOnce({ ...adoption, stage: 'VERIFY' });
  await press('bf-recovery-prepare');
  await act(async () => {
    jest.mocked(Alert.alert).mock.lastCall![2]![1].onPress?.();
  });
  await press('bf-recovery-verify');
  expect(find('bf-recovery-result')[0].props.children).toBe(
    'أصبح الحفظ متاحًا بعد التحقق من إعادة تشغيل اللوحة.',
  );
});

it('loads Power on the first click immediately after the verification success is visible', async () => {
  const client = { request: jest.fn() };
  let releaseInspection: (() => void) | undefined;
  clock.inspect
    .mockResolvedValueOnce({ ...verify, section: 'adoption', tab: 'SETUP' })
    .mockImplementation(async () => {
      // Keep an unsolicited follow-up board read outstanding during the navigation.
      const lock = acquireMotorConfigurationInterlock(client);
      await new Promise<void>(resolve => {
        releaseInspection = resolve;
      });
      lock.release();
      return undefined;
    });
  const power: PowerControllerPort = {
    load: jest.fn(async () =>
      isMotorConfigurationTransactionActive(client)
        ? { kind: 'REJECTED' as const, reason: 'CONFIGURATION_BUSY' as const }
        : {
            kind: 'LOADED' as const,
            snapshot: {
              battery: {
                minCellCentivolts: 330,
                maxCellCentivolts: 430,
                warningCellCentivolts: 350,
                capacityMah: 1500,
                voltageMeterSource: 1,
                currentMeterSource: 1,
              },
              voltageMeters: [],
              currentMeters: [],
            },
          },
    ),
    save: jest.fn(),
  };
  try {
    await open('SETUP');
    await press('bf-recovery-verify');
    expect(find('bf-recovery-result')[0].props.children).toContain(
      'أصبح الحفظ متاحًا',
    );
    await act(async () => {
      tree.update(
        <PowerBatteryScreen
          sessionKey={connection}
          active
          onOpenMotors={() => {}}
          controller={power}
        />,
      );
    });
    expect(power.load).toHaveBeenCalledTimes(1);
    expect(find('power-capacity').length).toBeGreaterThan(0);
    expect(power.save).not.toHaveBeenCalled();
    expect(clock.inspect).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => {
      releaseInspection?.();
    });
  }
});
