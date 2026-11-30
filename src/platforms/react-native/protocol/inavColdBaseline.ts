import type { InavColdBaseline } from './inavColdBaselineGuard';

// Android qualification is independent. Only web builds have legacy pages
// which can be replaced while the controller remains powered.
export function createInavColdBaseline(): InavColdBaseline | undefined {
  return undefined;
}
