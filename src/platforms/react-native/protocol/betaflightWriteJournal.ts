import type { MspRequester } from '../../../core/protocol/msp/identification/MspIdentificationService';
import type { BoardSaveRecord } from './boardSaveJournalTypes';

export type BetaflightRawLease = ((result?: 'uncertain' | 'clean') => void) & {
  beforeMutation?(): void;
  pendingRaw?: boolean;
};
// The browser binds the durable, origin-wide fence to the physical board.
export function attachBetaflightWriteJournal(_client: MspRequester): void {}
export async function acquireBetaflightRawLease(
  _client: MspRequester,
  _section?: 'cli' | 'restore',
  _reviewInterruptedRaw?: boolean,
): Promise<BetaflightRawLease> {
  return () => {};
}
export function getBetaflightColdOwner(
  _client: MspRequester,
): string | undefined {
  return undefined;
}
export async function readBetaflightPending(
  _client: MspRequester,
  _check?: () => void,
  _ensureAdoption?: boolean,
): Promise<BoardSaveRecord | undefined> {
  return;
}
export async function withBetaflightClockRecovery<T>(
  _client: MspRequester,
  _section: string,
  _token: string,
  _operation: (context: {
    requester: MspRequester;
    uid: string;
    clearAfterVerifiedRestart: () => void;
  }) => Promise<T>,
  _check?: () => void,
): Promise<T> {
  throw new Error('المراجعة متاحة على الويب.');
}
