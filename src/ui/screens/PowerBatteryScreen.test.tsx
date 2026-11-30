import React from 'react'; import ReactTestRenderer from 'react-test-renderer'; import '../../i18n'; import type {MspPowerConfigurationSnapshot} from '../../core'; import PowerBatteryScreen, {type PowerControllerPort} from './PowerBatteryScreen';
const snapshot: MspPowerConfigurationSnapshot = {battery: {minCellCentivolts: 330, maxCellCentivolts: 430, warningCellCentivolts: 350, capacityMah: 1500, voltageMeterSource: 1, currentMeterSource: 1}, voltageMeters: [{id: 10, sensorType: 0, scale: 110, divider: 10, multiplier: 1}], currentMeters: [{id: 10, sensorType: 1, scale: 400, offset: 0}]};
describe('PowerBatteryScreen', () => {it('renders live power surface and real calibration records', async () => {const controller: PowerControllerPort = {load: jest.fn(async () => ({kind: 'LOADED' as const, snapshot})), save: jest.fn()}; let renderer!: ReactTestRenderer.ReactTestRenderer; await ReactTestRenderer.act(async () => {renderer = ReactTestRenderer.create(<PowerBatteryScreen sessionKey={{sessionId: 'fc', generation: 1}} active onOpenMotors={() => {}} controller={controller} />); await Promise.resolve();}); expect(renderer.root.findAllByProps({testID: 'power-live'})[0]).toBeDefined(); expect(renderer.root.findAllByProps({testID: 'power-voltage-meter-10'})[0]).toBeDefined(); expect(renderer.root.findAllByProps({testID: 'power-current-meter-10'})[0]).toBeDefined(); ReactTestRenderer.act(() => renderer.unmount());});});

it('withdraws the first read on blur and starts a fresh foreground read on re-entry', async () => {
  const key = {sessionId: 'fc', generation: 1};
  const signals: AbortSignal[] = [];
  const controller: PowerControllerPort = {
    load: jest.fn(async (_key, signal) => {
      signals.push(signal!);
      return {kind: 'LOADED' as const, snapshot};
    }),
    save: jest.fn(),
  };
  const screen = (active: boolean) => (
    <PowerBatteryScreen sessionKey={key} active={active} onOpenMotors={() => {}} controller={controller} />
  );
  let renderer!: ReactTestRenderer.ReactTestRenderer;
  await ReactTestRenderer.act(async () => { renderer = ReactTestRenderer.create(screen(true)); });
  expect(signals.map(signal => signal.aborted)).toEqual([false]);
  await ReactTestRenderer.act(async () => { renderer.update(screen(false)); });
  expect(signals.map(signal => signal.aborted)).toEqual([true]);
  await ReactTestRenderer.act(async () => { renderer.update(screen(true)); });
  expect(signals.map(signal => signal.aborted)).toEqual([true, false]);
  await ReactTestRenderer.act(async () => { renderer.unmount(); });
  expect(signals.map(signal => signal.aborted)).toEqual([true, true]);
});
