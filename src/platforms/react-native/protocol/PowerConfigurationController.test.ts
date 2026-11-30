import {acquireMotorConfigurationInterlock} from './motorConfigurationInterlock';
import type {MspRequestOptions} from '../../../core/protocol/mspClient'; import type {MspFrame} from '../../../core/protocol/mspTypes'; import type {MspTelemetryScheduler} from '../../../core/protocol/telemetry'; import {MSP_BATTERY_CONFIG, MSP_BOXIDS, MSP_CURRENT_METER_CONFIG, MSP_EEPROM_WRITE, MSP_SET_BATTERY_CONFIG, MSP_STATUS_EX, MSP_VOLTAGE_METER_CONFIG} from '../../../core/protocol/msp/commands/mspCommands'; import {createPowerConfigurationDraft} from '../../../core/state/powerConfigurationModel'; import type {MspPowerConfigurationSnapshot} from '../../../core/protocol/msp/decoding/decodePowerConfiguration'; import type {MspIdentificationState} from './MspSessionCoordinator'; import {PowerConfigurationController, type PowerSessionCoordinator} from './PowerConfigurationController';
type Script = {payload: Uint8Array} | {reject: unknown}; const EMPTY = new Uint8Array(0); const key = {sessionId: 'power-fc', generation: 2} as const;
class FakeClient {readonly calls: Array<{command: number; payload: Uint8Array; options: MspRequestOptions}> = []; private readonly scripts = new Map<number, Script[]>(); getEpoch() {return 1;} enqueue(command: number, ...scripts: Script[]) {this.scripts.set(command, [...(this.scripts.get(command) ?? []), ...scripts]);} async request(command: number, payload: Uint8Array, options: MspRequestOptions): Promise<MspFrame> {this.calls.push({command, payload, options}); const script = this.scripts.get(command)?.shift(); if (script !== undefined && 'reject' in script) throw script.reject; return {protocolVersion: 'v1', wireFormat: options.wireFormat, direction: 'response', command, flags: 0, payload: script?.payload ?? EMPTY};}}
function battery(capacity = 1500): Uint8Array {const bytes = new Uint8Array(13); const view = new DataView(bytes.buffer); bytes.set([33, 43, 35], 0); view.setUint16(3, capacity, true); bytes[5] = 1; bytes[6] = 1; view.setUint16(7, 330, true); view.setUint16(9, 430, true); view.setUint16(11, 350, true); return bytes;} const voltage = Uint8Array.from([1, 5, 10, 0, 110, 10, 1]); const current = Uint8Array.from([1, 6, 10, 1, 144, 1, 0, 0]); function status(armed: boolean) {return Uint8Array.from([0, 0, 0, 0, 0, 0, armed ? 1 : 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 29, 0, 0, 0, 0, 0]);}
function identification(): MspIdentificationState {return {status: 'SUCCEEDED', identity: {firmware: {identifier: 'BTFL', knownFamily: 'BETAFLIGHT'}, apiVersion: {mspProtocolVersion: 0, apiVersionMajor: 1, apiVersionMinor: 47}, board: {}}} as MspIdentificationState;} function scheduler(): MspTelemetryScheduler {return {acquirePauseLease: jest.fn(() => ({release: jest.fn()})), discardPendingDemands: jest.fn(), waitUntilIdle: jest.fn(() => Promise.resolve()), requestRefresh: jest.fn()} as unknown as MspTelemetryScheduler;} function harness() {const client = new FakeClient(); const telemetry = scheduler(); const coordinator: PowerSessionCoordinator = {getOwnershipState: () => 'ACTIVE', getIdentificationState: () => identification(), getSessionKey: sessionId => ({sessionId, generation: 2}), getActiveMspClient: () => client, getTelemetryScheduler: () => telemetry, getMspRecoveryState: () => 'READY'}; return {client, telemetry, controller: new PowerConfigurationController({coordinator, appStateOwner: {getPhase: () => 'ACTIVE'}, isMotorTestActive: () => false})};} function enqueueSnapshot(client: FakeClient, capacity = 1500) {client.enqueue(MSP_BATTERY_CONFIG, {payload: battery(capacity)}); client.enqueue(MSP_VOLTAGE_METER_CONFIG, {payload: voltage}); client.enqueue(MSP_CURRENT_METER_CONFIG, {payload: current});} async function original(h: ReturnType<typeof harness>): Promise<MspPowerConfigurationSnapshot> {enqueueSnapshot(h.client); const result = await h.controller.load(key); if (result.kind !== 'LOADED') throw new Error(result.kind); return result.snapshot;}
describe('PowerConfigurationController', () => {it('loads all power groups under one pause', async () => {const h = harness(); const value = await original(h); expect(value.battery.capacityMah).toBe(1500); expect(value.voltageMeters).toHaveLength(1); expect(h.telemetry.acquirePauseLease).toHaveBeenCalledTimes(1);}); it('blocks ARMED before writing', async () => {const h = harness(); const before = await original(h); enqueueSnapshot(h.client); h.client.enqueue(MSP_BOXIDS, {payload: Uint8Array.from([0])}); h.client.enqueue(MSP_STATUS_EX, {payload: status(true)}); await expect(h.controller.save(key, before, {...createPowerConfigurationDraft(before), capacityMah: 1800})).resolves.toEqual({kind: 'REJECTED', reason: 'FC_ARMED'}); expect(h.client.calls.map(call => call.command)).not.toContain(MSP_SET_BATTERY_CONFIG);}); it('persists once and verifies the exact readback', async () => {const h = harness(); const before = await original(h); enqueueSnapshot(h.client); h.client.enqueue(MSP_BOXIDS, {payload: Uint8Array.from([0])}); h.client.enqueue(MSP_STATUS_EX, {payload: status(false)}, {payload: status(false)}); h.client.enqueue(MSP_SET_BATTERY_CONFIG, {payload: EMPTY}); h.client.enqueue(MSP_EEPROM_WRITE, {payload: EMPTY}); enqueueSnapshot(h.client, 1800); await expect(h.controller.save(key, before, {...createPowerConfigurationDraft(before), capacityMah: 1800})).resolves.toEqual(expect.objectContaining({kind: 'SAVED_VERIFIED'})); expect(h.client.calls.filter(call => call.command === MSP_EEPROM_WRITE)).toHaveLength(1);});});

it('stops at EEPROM if the board arms after the acknowledged battery change', async () => {
  const h = harness();
  const before = await original(h);
  enqueueSnapshot(h.client);
  h.client.enqueue(MSP_BOXIDS, {payload: Uint8Array.of(0)});
  h.client.enqueue(MSP_STATUS_EX, {payload: status(false)}, {payload: status(true)});
  const result = await h.controller.save(key, before, {...createPowerConfigurationDraft(before), capacityMah: 1800});
  expect(result).toMatchObject({kind: 'PARTIAL_UNPERSISTED', confirmedStages: [{group: 'BATTERY_CONFIG'}], failedStage: {group: 'EEPROM'}, definitelyNotSent: true});
  expect(h.client.calls.map(call => call.command)).not.toContain(MSP_EEPROM_WRITE);
});

describe('foreground Power reads while Setup still owns the read interlock', () => {
  it('finishes the first Power read once Setup releases its lease, without manual retry', async () => {
    const h = harness();
    const setup = acquireMotorConfigurationInterlock(h.client);
    enqueueSnapshot(h.client);
    const power = h.controller.load(key);
    expect(h.client.calls).toHaveLength(0);
    setup.release();
    await expect(power).resolves.toMatchObject({kind: 'LOADED', snapshot: {battery: {capacityMah: 1500}}});
    expect(h.client.calls.map(c => c.command)).toEqual([
      MSP_BATTERY_CONFIG, MSP_VOLTAGE_METER_CONFIG, MSP_CURRENT_METER_CONFIG,
    ]);
  });

  it('withdraws the waiting Power read when its screen closes', async () => {
    const h = harness();
    const setup = acquireMotorConfigurationInterlock(h.client);
    const visible = new AbortController();
    const power = h.controller.load(key, visible.signal);
    visible.abort();
    setup.release();
    await expect(power).resolves.toEqual({kind: 'CANCELLED'});
    expect(h.client.calls).toHaveLength(0);
  });

  it('stops the remaining Power reads if the first response arrives after blur', async () => {
    const h = harness();
    enqueueSnapshot(h.client);
    const visible = new AbortController();
    const request = h.client.request.bind(h.client);
    jest.spyOn(h.client, 'request').mockImplementationOnce(async (...input) => {
      const frame = await request(...input);
      visible.abort();
      return frame;
    });
    await expect(h.controller.load(key, visible.signal)).resolves.toEqual({kind: 'CANCELLED'});
    expect(h.client.calls.map(c => c.command)).toEqual([MSP_BATTERY_CONFIG]);
  });

  it('still rejects a competing write immediately and sends no commands', async () => {
    const h = harness();
    const snapshot = await original(h);
    const setup = acquireMotorConfigurationInterlock(h.client);
    const before = h.client.calls.length;
    try {
      await expect(h.controller.save(key, snapshot, {...createPowerConfigurationDraft(snapshot), capacityMah: 1800}))
        .resolves.toEqual({kind: 'REJECTED', reason: 'CONFIGURATION_BUSY'});
      expect(h.client.calls).toHaveLength(before);
    } finally {
      setup.release();
    }
  });
});
