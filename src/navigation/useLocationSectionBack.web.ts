import {useLayoutEffect} from 'react';

let activeBackAction: (() => void) | undefined;

/** The existing browser history bridge is the only owner of popstate. */
export function useLocationSectionBack(enabled: boolean, goBack: () => void): void {
  useLayoutEffect(() => {
    if (!enabled) return;
    activeBackAction = goBack;
    return () => {
      if (activeBackAction === goBack) activeBackAction = undefined;
    };
  }, [enabled, goBack]);
}

export function goBackWithinLocation(): boolean {
  if (!activeBackAction) return false;
  activeBackAction();
  return true;
}
