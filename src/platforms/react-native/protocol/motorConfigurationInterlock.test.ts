import { FakeMspTransport } from '../../../core/protocol/__testUtils__/mspFakeTransport';
import { MspClient } from '../../../core/protocol/mspClient';
import {
  acquireMotorConfigurationInterlock,
  acquireConfigurationReadInterlock,
  isMotorConfigurationTransactionActive,
  MotorConfigurationTransactionInProgressError,
} from './motorConfigurationInterlock';

describe('motor configuration / motor test interlock', () => {
  it('queues only reads behind startup work and reevaluates queued session owners before granting the lock', async () => {
    const client = new MspClient(new FakeMspTransport(), 'readers');
    const startup = acquireMotorConfigurationInterlock(client);
    const firstGuard = jest.fn();
    const firstRead = acquireConfigurationReadInterlock(client, firstGuard);
    const endedRead = acquireConfigurationReadInterlock(client, () => { throw new Error('old session'); });
    const ended = expect(endedRead).rejects.toThrow('old session');
    expect(firstGuard).not.toHaveBeenCalled();
    expect(() => acquireMotorConfigurationInterlock(client)).toThrow(MotorConfigurationTransactionInProgressError);
    startup.release();
    const first = await firstRead;
    expect(firstGuard).toHaveBeenCalled();
    await ended;
    first.release();
    expect(isMotorConfigurationTransactionActive(client)).toBe(false);
  });

  it('is reference-scoped, rejects overlap, and releases idempotently', () => {
    const first = new MspClient(new FakeMspTransport(), 'interlock-a');
    const second = new MspClient(new FakeMspTransport(), 'interlock-b');
    const lease = acquireMotorConfigurationInterlock(first);

    expect(isMotorConfigurationTransactionActive(first)).toBe(true);
    expect(isMotorConfigurationTransactionActive(second)).toBe(false);
    expect(() => acquireMotorConfigurationInterlock(first)).toThrow(
      MotorConfigurationTransactionInProgressError,
    );
    expect(() => acquireMotorConfigurationInterlock(second)).not.toThrow();

    lease.release();
    lease.release();
    expect(isMotorConfigurationTransactionActive(first)).toBe(false);
    expect(() => acquireMotorConfigurationInterlock(first)).not.toThrow();
  });
});
