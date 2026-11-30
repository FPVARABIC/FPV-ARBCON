import { InavColdBaseline } from './inavColdBaselineGuard';

export function createInavColdBaseline(): InavColdBaseline {
  // Access the browser APIs lazily. Restricted storage must disable writes
  // without preventing the app from starting or the editor from reading.
  return new InavColdBaseline({
    get: key => window.localStorage.getItem(key),
    set: (key, value) => window.localStorage.setItem(key, value),
    remove: key => window.localStorage.removeItem(key),
    now: () => performance.now(),
    wallNow: () => Date.now(),
    hash: async bytes => {
      const digest = await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(bytes),
      );
      return Array.from(new Uint8Array(digest), byte =>
        byte.toString(16).padStart(2, '0'),
      ).join('');
    },
  });
}
