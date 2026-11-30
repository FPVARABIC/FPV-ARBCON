/** @jest-environment jsdom */
import { createBoardSaveJournal } from './boardSaveJournal.web';

it('returns the same verified pending intent that survives a new browser journal instance', () => {
  localStorage.clear();
  Object.defineProperty(navigator, 'locks', { value: {}, configurable: true });
  Object.defineProperty(crypto, 'randomUUID', {
    value: () => '0c09b041-61e5-4ba2-9a64-46ca868ee353',
    configurable: true,
  });
  const journal = createBoardSaveJournal();
  const intent = {
    writes: [{ command: 205, payload: '' }],
    reads: [],
    completePreimage: false,
  };
  const record = journal.record('BTFL:example', 'sensors', intent);
  expect(record.betaflight).toEqual(intent);
  expect(createBoardSaveJournal().read('BTFL:example')).toEqual(record);
  journal.clear('BTFL:example', record.token);
  expect(createBoardSaveJournal().read('BTFL:example')).toBeUndefined();
});
