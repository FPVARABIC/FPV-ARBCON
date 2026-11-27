import React from 'react';
import { Text } from 'react-native';
import Renderer, { act } from 'react-test-renderer';
import { readInavScreen } from '../../platforms/react-native/protocol/readInavScreen';
import { useMspRecoveryState } from '../../platforms/react-native/protocol/useMspSessionState';
import { useSetupAppStatePhase } from '../../platforms/react-native/protocol/useSetupAppState';
import { useInavScreenRead } from './useInavScreenRead';

jest.mock('../../platforms/react-native/protocol/readInavScreen', () => ({
  readInavScreen: jest.fn(),
}));
jest.mock('../../platforms/react-native/protocol/useMspSessionState', () => ({
  useMspRecoveryState: jest.fn(),
}));
jest.mock('../../platforms/react-native/protocol/useSetupAppState', () => ({
  useSetupAppStatePhase: jest.fn(),
}));

const transport = jest.mocked(readInavScreen);
let renderer: Renderer.ReactTestRenderer | undefined;

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(useMspRecoveryState).mockReturnValue('READY');
  jest.mocked(useSetupAppStatePhase).mockReturnValue('ACTIVE');
  transport.mockImplementation((_key, _visible, load) => load(jest.fn()));
});
afterEach(() => {
  if (renderer) act(() => renderer!.unmount());
  renderer = undefined;
});

function workspace() {
  const pending: Array<{
    resolve: (value: string) => void;
    reject: (error: Error) => void;
  }> = [];
  const load = () =>
    new Promise<string>((resolve, reject) => pending.push({ resolve, reject }));
  function Probe({
    active,
    generation,
  }: {
    active: boolean;
    generation: number;
  }) {
    const snapshot = useInavScreenRead(
      { sessionId: 'port-A', generation },
      active,
      load,
    );
    return (
      <Text testID="snapshot" onPress={snapshot.reload}>
        {snapshot.status + '/' + (snapshot.data ?? '')}
      </Text>
    );
  }
  function display(active: boolean, generation = 1) {
    act(() => {
      const screen = <Probe active={active} generation={generation} />;
      if (renderer) renderer.update(screen);
      else renderer = Renderer.create(screen);
    });
  }
  const output = () => renderer!.root.findByType(Text);
  function recover() {
    for (const state of ['DESYNCHRONIZED', 'PROBING', 'READY'] as const) {
      jest.mocked(useMspRecoveryState).mockReturnValue(state);
      display(true);
    }
  }
  return { display, output, pending, recover };
}

it('drops out-of-order replies on blur, refresh and replacement of a board on the same port', async () => {
  const { display, output, pending } = workspace();
  display(true);
  const original = transport.mock.calls[0][1];
  display(false);
  expect(original()).toBe(false);
  expect(transport).toHaveBeenCalledTimes(1);
  display(true);
  expect(transport).toHaveBeenCalledTimes(2);
  await act(async () => {
    pending[1].resolve('second visit');
  });
  await act(async () => {
    pending[0].resolve('old visit');
  });
  expect(output().props.children).toBe('ready/second visit');

  act(() => output().props.onPress());
  expect(output().props.children).toBe('loading/');
  const refreshed = transport.mock.calls[2][1];
  display(true, 2);
  expect(refreshed()).toBe(false);
  expect(transport.mock.calls[3][0]).toEqual({
    sessionId: 'port-A',
    generation: 2,
  });
  await act(async () => {
    pending[2].reject(new Error('old board'));
  });
  expect(output().props.children).toBe('loading/');
  await act(async () => {
    pending[3].resolve('new board');
  });
  expect(output().props.children).toBe('ready/new board');
});

it('starts a fresh read only after the app returns to the foreground and the connection recovers', async () => {
  const { display, output, pending } = workspace();
  display(true);
  jest.mocked(useSetupAppStatePhase).mockReturnValue('APP_BACKGROUND');
  display(true);
  expect(transport.mock.calls[0][1]()).toBe(false);
  await act(async () => {
    pending[0].resolve('background sample');
  });
  expect(output().props.children).toBe('loading/');
  jest.mocked(useMspRecoveryState).mockReturnValue('PROBING');
  jest.mocked(useSetupAppStatePhase).mockReturnValue('ACTIVE');
  display(true);
  expect(transport).toHaveBeenCalledTimes(1);
  jest.mocked(useMspRecoveryState).mockReturnValue('READY');
  display(true);
  expect(transport).toHaveBeenCalledTimes(2);
  await act(async () => {
    pending[1].reject(new Error('read failed'));
  });
  expect(output().props.children).toBe('error/');
});

it.each(['refresh', 'new visit', 'new generation'] as const)(
  'stops repeated recovery reads until %s starts a new attempt',
  async reset => {
    const { display, output, pending, recover } = workspace();
    display(true);
    recover();
    expect(transport).toHaveBeenCalledTimes(2);
    recover();
    recover();
    await act(async () => {
      pending[0].reject(new Error('first timeout'));
      pending[1].reject(new Error('second timeout'));
    });
    expect(transport).toHaveBeenCalledTimes(2);
    expect(output().props.children).toBe('error/');
    if (reset === 'refresh') {
      act(() => output().props.onPress());
    } else if (reset === 'new visit') {
      display(false);
      display(true);
    } else {
      display(true, 2);
    }
    expect(transport).toHaveBeenCalledTimes(3);
    await act(async () => {
      pending[2].resolve('fresh');
    });
    expect(output().props.children).toBe('ready/fresh');
  },
);

it('renews the recovery allowance after a successful retry', async () => {
  const { display, output, pending, recover } = workspace();
  display(true);
  recover();
  await act(async () => {
    pending[1].resolve('restored');
  });
  expect(output().props.children).toBe('ready/restored');
  recover();
  expect(transport).toHaveBeenCalledTimes(3);
  await act(async () => {
    pending[2].resolve('restored again');
  });
  expect(output().props.children).toBe('ready/restored again');
});

it('clears previous data and reports a terminal recovery failure without sending a read', async () => {
  const { display, output, pending } = workspace();
  display(true);
  await act(async () => {
    pending[0].resolve('previous board value');
  });
  jest.mocked(useMspRecoveryState).mockReturnValue('RECOVERY_FAILED');
  display(true);
  expect(output().props.children).toBe('error/');
  act(() => output().props.onPress());
  expect(transport).toHaveBeenCalledTimes(1);
  expect(output().props.children).toBe('error/');
});
