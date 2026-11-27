import React from 'react';
import ReactTestRenderer, { act } from 'react-test-renderer';
import '../../i18n';
import i18n from '../../i18n';
import { readInavProgramming } from '../../core/firmware-adapters/inavProgramming';
import {
  describeOperand,
  describeOperation,
  describeActivator,
  describeEnabled,
} from './inavProgrammingLabels';
import { useInavScreenRead } from './useInavScreenRead';
import { InavProgrammingScreen } from './InavProgrammingScreen';

jest.mock('./useInavScreenRead', () => ({ useInavScreenRead: jest.fn() }));

type Data = Awaited<ReturnType<typeof readInavProgramming>>;
const key = { sessionId: 'logic-read', generation: 1 };

async function mount(status: 'ready' | 'error', data?: Data) {
  const reload = jest.fn();
  jest.mocked(useInavScreenRead).mockReturnValue({ status, data, reload });
  let tree!: ReactTestRenderer.ReactTestRenderer;
  await act(async () => {
    tree = ReactTestRenderer.create(
      <InavProgrammingScreen active sessionKey={key} />,
    );
  });
  expect(useInavScreenRead).toHaveBeenCalledWith(
    key,
    true,
    readInavProgramming,
  );
  return { tree, reload };
}

it('retains a disabled custom rule and PID, identifies operands, and displays each returned variable', async () => {
  const { tree } = await mount('ready', {
    slots: [
      {
        index: 33,
        enabled: 0,
        activator: -1,
        operation: 2,
        a: { type: 0, value: -37 },
        b: { type: 2, value: 8 },
        flags: 129,
      },
    ],
    pids: [
      {
        index: 2,
        enabled: 0,
        setpoint: { type: 0, value: -24 },
        measurement: { type: 5, value: 2 },
        gains: [1500, 0, 0, 0],
      },
    ],
    variables: [0, 0, 0, 0, 0, 0, 0, -42],
  });
  const snapshot = JSON.stringify(tree.toJSON());
  for (const label of [
    'inav-programming-slot-33',
    'أكبر من',
    'معطّل',
    '-37',
    'عدد أقمار GPS',
    '0x80',
    'inav-programming-pid-2',
    'P = 1.5',
    'inav-programming-var-7',
    '-42',
  ])
    expect(snapshot).toContain(label);
  expect(snapshot).not.toContain('inav-programming-empty');
  await act(async () => tree.unmount());
});

it('distinguishes an empty bitmap and unavailable auxiliary data from a read error', async () => {
  const ready = await mount('ready', {
    slots: [],
    pids: null,
    variables: null,
  });
  const snapshot = JSON.stringify(ready.tree.toJSON());
  expect(snapshot).toContain('inav-programming-empty');
  expect(snapshot).toContain('غير متاحة');
  expect(snapshot).not.toContain('inav-programming-var-0');
  await act(async () => ready.tree.unmount());
  const failed = await mount('error');
  expect(JSON.stringify(failed.tree.toJSON())).toContain(
    'inav-programming-error',
  );
  expect(JSON.stringify(failed.tree.toJSON())).not.toContain(
    'inav-programming-empty',
  );
  await act(async () => failed.tree.unmount());
});

it('covers all known operation and operand dictionaries and preserves unsupported values', () => {
  const t = i18n.t.bind(i18n);
  for (let operation = 0; operation < 57; operation++)
    expect(describeOperation(t, operation)[0]).not.toMatch(
      /inavProgramming|معروف/,
    );
  for (const [type, max] of [
    [2, 49],
    [3, 16],
    [7, 13],
  ]) {
    for (let value = 0; value <= max; value++)
      expect(describeOperand(t, { type, value })).not.toMatch(
        /inavProgramming|معروف/,
      );
  }
  expect(describeOperation(t, 240)[0]).toContain('(240)');
  expect(describeOperand(t, { type: 200, value: -16 })).toContain('-16');
  expect(describeOperand(t, { type: 4, value: 64 })).toContain('خارج النطاق');
  expect(describeOperand(t, { type: 2, value: -1 })).toContain('غير معروف');
  expect(describeActivator(t, -2)).toContain('خارج النطاق');
  expect(describeEnabled(t, 9)).toContain('(9)');
});
