import {useLayoutEffect} from 'react';
import {Platform} from 'react-native';

type WorkspaceExitGuard = (leave: () => void) => void;
let workspaceGuard: WorkspaceExitGuard | undefined;

/** Only the mounted board workspace can authorize leaving it with browser Back. */
export function useWorkspaceBrowserBack(guard: WorkspaceExitGuard): void {
  useLayoutEffect(() => {
    if (Platform.OS !== 'web') return;
    workspaceGuard = guard;
    return () => {
      if (workspaceGuard === guard) workspaceGuard = undefined;
    };
  }, [guard]);
}

export function requestWorkspaceExit(leave: () => void): void {
  const guard = workspaceGuard;
  if (!guard) {
    leave();
    return;
  }
  guard(() => {
    // A confirmation may still be visible after a disconnect or board handoff.
    if (workspaceGuard === guard) leave();
  });
}
