import {
  BoardSaveJournalError,
  type BoardSaveJournal,
  type BoardSaveRecord,
} from './boardSaveJournalTypes';

// The native app retains its existing process-lifetime protection. Vite
// resolves the durable, origin-wide .web implementation for browser sessions.
export function createBoardSaveJournal(): BoardSaveJournal {
  const records = new Map<string, BoardSaveRecord>();
  const active = new Set<string>();
  const clients = new WeakMap<object, { generation: number; key: string }>();
  let nextId = 0;
  return {
    sessionKeyWithoutUid(client, generation) {
      const previous = clients.get(client);
      if (previous?.generation === generation) return previous.key;
      if (previous) records.delete(previous.key);
      const key = 'native-session:' + ++nextId;
      clients.set(client, { generation, key });
      return key;
    },
    read: boardKey => records.get(boardKey),
    record(boardKey, section, betaflight) {
      const record = { section, token: String(++nextId), ...(betaflight && {betaflight}) };
      records.set(boardKey, record);
      return record;
    },
    clear(boardKey, token) {
      if (records.get(boardKey)?.token !== token)
        throw new BoardSaveJournalError();
      records.delete(boardKey);
    },
    async withLock(boardKey, operation) {
      if (active.has(boardKey)) throw new BoardSaveJournalError('BUSY');
      active.add(boardKey);
      try {
        return await operation();
      } finally {
        active.delete(boardKey);
      }
    },
  };
}
