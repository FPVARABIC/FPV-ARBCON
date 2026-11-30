import {MSP_FC_VARIANT} from '../../../core';
import {encode} from '../../../core/protocol/mspEncoder';
import {acquireBetaflightRawLease} from './betaflightWriteJournal';
import {acquireStandaloneCliLease, acquireWorkspaceCliLease} from './cliWriteAdmission.web';
import {VirtualCliBoard} from './__testUtils__/virtualCliBoard';
import {CliBackupService} from './CliBackupService';
import {base64ToBytes, bytesToBase64} from './base64';
import type {UsbSerialDataEvent, UsbSerialTransportClient} from '../transport';

jest.mock('./betaflightWriteJournal', () => ({acquireBetaflightRawLease: jest.fn()}));

describe('web CLI board admission', () => {
  const grant = jest.mocked(acquireBetaflightRawLease);
  beforeEach(() => jest.clearAllMocks());

  it.each(['INAV', 'BTFLx', 'BTF'])('refuses the unqualified family reply %s', async name => {
    const bytes = Uint8Array.from(name, letter => letter.charCodeAt(0));
    const request = jest.fn().mockResolvedValue({payload: bytes});
    await expect(acquireWorkspaceCliLease({request})).rejects.toThrow('هوية');
    expect(grant).not.toHaveBeenCalled();
  });

  it.each([
    ['save\r\n# saving\r\nRebooting', 'clean'],
    ['save\r\nSaving\r\nRebooting', 'uncertain'],
  ])('keeps interrupted restore changes isolated without a post-persistence confirmation (%p)', async (reply, result) => {
    const board = new VirtualCliBoard({settings: new Map([['sample', '0']]), saveResponse: reply});
    const release = Object.assign(jest.fn(), {beforeMutation: jest.fn(() => {
      expect(board.settings.get('sample')).toBe('0');
      expect(board.commands).not.toContain('set sample = 1');
    })});
    const restore = new CliBackupService(board as unknown as UsbSerialTransportClient, async () => release);
    const saving = restore.restore(9, 0, '# backup\nset sample = 1');
    if (result === 'clean') await expect(saving).resolves.toMatchObject({errors: []});
    else await expect(saving).rejects.toThrow('معلّقة');
    expect(board.persisted.get('sample')).toBe('1');
    expect(release.beforeMutation).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith(result);
  });

  it('retains a partial restore if another line was refused, without sending save', async () => {
    const board = new VirtualCliBoard({settings: new Map([['sample', '0']]), unknownSettings: new Set(['missing'])});
    const release = Object.assign(jest.fn(), {beforeMutation: jest.fn()});
    const restore = new CliBackupService(board as unknown as UsbSerialTransportClient, async () => release);
    const result = await restore.restore(9, 0, '# backup\nset sample = 1\nset missing = 2');
    expect(result.errors).toHaveLength(1);
    expect(board.settings.get('sample')).toBe('1');
    expect(board.persisted.get('sample')).toBe('0');
    expect(board.sawSave).toBe(false);
    expect(release).toHaveBeenCalledWith('uncertain');
  });

  it('identifies the already-open restore port, refuses an outstanding save and sends no CLI bytes', async () => {
    const sessionId = 'standalone-restore';
    const listeners = new Set<(event: UsbSerialDataEvent) => void>();
    const getBoardFamily = encode(MSP_FC_VARIANT, new Uint8Array(0), {wireFormat: 'v1'});
    const familyReply = encode(MSP_FC_VARIANT, Uint8Array.of(66, 84, 70, 76), {wireFormat: 'v1'});
    familyReply[2] = 62;
    const client = {
      openDevice: jest.fn(async () => sessionId),
      startReading: jest.fn(async () => undefined),
      stopReading: jest.fn(async () => undefined),
      closeSession: jest.fn(async () => undefined),
      onSessionDetached: () => () => undefined,
      onDataReceived: (fn: (event: UsbSerialDataEvent) => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      writeBytes: jest.fn(async (id: string, encoded: string) => {
        expect(id).toBe(sessionId);
        expect(base64ToBytes(encoded)).toEqual(getBoardFamily);
        for (const listener of listeners) {
          listener({sessionId, dataBase64: bytesToBase64(familyReply)});
        }
      }),
    };
    grant.mockRejectedValueOnce(new Error('إعدادات معلقة'));
    const service = new CliBackupService(client as unknown as UsbSerialTransportClient, acquireStandaloneCliLease);
    await expect(service.restore(9, 0, '# backup\nset sample = 42')).rejects.toThrow('إعدادات معلقة');
    expect(client.openDevice).toHaveBeenCalledTimes(1);
    expect(client.writeBytes).toHaveBeenCalledTimes(1);
    expect(grant).toHaveBeenCalledTimes(1);
    expect(client.closeSession).toHaveBeenCalledWith(sessionId);
    expect(listeners.size).toBe(0);
  });
});
