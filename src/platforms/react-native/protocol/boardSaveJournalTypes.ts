/** A SET may already have reached RAM before its acknowledgement is lost.
 * The token identifies the exact interrupted transaction a user reviewed. */
export interface BoardSaveRecord {
  readonly section: string;
  readonly token: string;
}

export interface BoardSaveJournal {
  /** Native only. A browser must have a stable UID across page lifetimes. */
  sessionKeyWithoutUid?(client: object, generation: number): string;
  read(boardKey: string): BoardSaveRecord | undefined;
  record(boardKey: string, section: string): BoardSaveRecord;
  clear(boardKey: string, token: string): void;
  withLock<T>(boardKey: string, operation: () => Promise<T>): Promise<T>;
}

export class BoardSaveJournalError extends Error {
  constructor(readonly reason: 'JOURNAL' | 'BUSY' = 'JOURNAL') {
    super(reason);
  }
}
