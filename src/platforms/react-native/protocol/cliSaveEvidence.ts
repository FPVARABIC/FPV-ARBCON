// Only commands with known non-mutating forms can bypass the write-ahead record.
// Betaflight accepts spellings outside this set; treat those conservatively.
export function isReadOnlyCliCommand(command: string): boolean {
  const text = command.trim().toLowerCase().replace(/[ \t]+/g, ' ');
  return /^(?:version|status|tasks|resource show(?: all)?|(?:diff|dump)(?: all)?|(?:get|help)(?: [a-z0-9_]+)?|set|feature|serial|profile|rateprofile)$/.test(text);
}

// Both supported Betaflight releases print this complete line from cliSave()
// only AFTER writeEEPROM() returns. A prompt, serial write, save echo and
// announcement of an upcoming reboot have different meanings.
export class CliSaveEvidence {
  private column = 0;
  private validLine = true;
  private confirmed = false;

  push(bytes: Uint8Array): boolean {
    const marker = '# saving';
    for (const byte of bytes) {
      if (byte === 10) {
        if (this.validLine && (this.column === marker.length || this.column === marker.length + 1)) {
          this.confirmed = true;
        }
        this.column = 0;
        this.validLine = true;
      } else if (this.validLine) {
        const expected = this.column < marker.length ? marker.charCodeAt(this.column) : 13;
        this.validLine = this.column <= marker.length && byte === expected;
        this.column++;
      }
    }
    return this.confirmed;
  }

  get persisted(): boolean { return this.confirmed; }
}

export const CLI_SAVE_UNCONFIRMED =
  'لم يصل تأكيد المتحكم على تثبيت الإعدادات. بقيت المعاملة معلّقة للمراجعة.';
