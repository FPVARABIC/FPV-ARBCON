import {
  BoardSaveJournalError,
  type BoardSaveJournal,
  type BoardSaveRecord,
} from './boardSaveJournalTypes';

const transactionToken =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const keyFor = (boardKey: string) => 'fpv-arabic:pending-save:v1:' + boardKey;

/** Storage events with a null key represent clearing the whole origin. */
export function isBetaflightSaveJournalChange(key: string | null): boolean {
  return key === null || key.startsWith(keyFor('BTFL:'));
}

function read(boardKey: string): BoardSaveRecord | undefined {
  try {
    if (!navigator.locks || !globalThis.crypto?.randomUUID)
      throw new BoardSaveJournalError();
    const text = localStorage.getItem(keyFor(boardKey));
    if (text === null) return;
    const record = JSON.parse(text);
    if (
      record?.version !== 1 ||
      typeof record.section !== 'string' ||
      !record.section ||
      typeof record.token !== 'string' ||
      !transactionToken.test(record.token)
    )
      throw new BoardSaveJournalError();
    return { section: record.section, token: record.token, ...(record.betaflight && {betaflight: record.betaflight}) };
  } catch {
    throw new BoardSaveJournalError();
  }
}

export function createBoardSaveJournal(): BoardSaveJournal {
  return {
    read,
    record(boardKey, section, betaflight) {
      try {
        const token = crypto.randomUUID();
        localStorage.setItem(
          keyFor(boardKey),
          JSON.stringify({ version: 1, section, token, betaflight }),
        );
        const stored = read(boardKey);
        if (stored?.token !== token) throw new BoardSaveJournalError();
        return stored;
      } catch {
        throw new BoardSaveJournalError();
      }
    },
    clear(boardKey, token) {
      if (read(boardKey)?.token !== token) throw new BoardSaveJournalError();
      try {
        localStorage.removeItem(keyFor(boardKey));
        if (read(boardKey)) throw new BoardSaveJournalError();
      } catch {
        throw new BoardSaveJournalError();
      }
    },
    async withLock(boardKey, operation) {
      // A synchronous storage read followed by a write is not an atomic lock
      // across tabs. A Web Lock spans baseline, mutations, readback and clear.
      if (!navigator.locks) throw new BoardSaveJournalError();
      let entered = false;
      try {
        return await navigator.locks.request(
          keyFor(boardKey),
          { ifAvailable: true },
          async lock => {
            if (!lock) throw new BoardSaveJournalError('BUSY');
            entered = true;
            return operation();
          },
        );
      } catch (error) {
        if (entered || error instanceof BoardSaveJournalError) throw error;
        throw new BoardSaveJournalError();
      }
    },
  };
}
