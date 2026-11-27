import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { InavRead } from '../../core/firmware-adapters/inavScreenRead';
import type { SetupUiSessionKey } from '../../platforms/react-native/protocol/MspSessionCoordinator';
import { readInavScreen } from '../../platforms/react-native/protocol/readInavScreen';
import { useMspRecoveryState } from '../../platforms/react-native/protocol/useMspSessionState';
import { useSetupAppStatePhase } from '../../platforms/react-native/protocol/useSetupAppState';

export function useInavScreenRead<T>(
  sessionKey: SetupUiSessionKey | undefined,
  active: boolean,
  load: (read: InavRead) => Promise<T>,
) {
  const id = sessionKey?.sessionId;
  const generation = sessionKey?.generation;
  const state = useMspRecoveryState(id ?? '');
  const phase = useSetupAppStatePhase();
  const [revision, setRevision] = useState(0);
  const reload = useCallback(() => setRevision(previous => previous + 1), []);
  const visit = useMemo(
    () => ({ id, generation, active, phase, revision, load }),
    [id, generation, active, phase, revision, load],
  );
  const scope = useMemo(() => ({ visit, state }), [visit, state]);
  const attempts = useRef<
    { visit: typeof visit; lastScope: typeof scope; count: number } | undefined
  >(undefined);
  const [snapshot, setSnapshot] = useState<{
    scope: typeof scope;
    status: 'ready' | 'error';
    data?: T;
  }>();

  useLayoutEffect(() => {
    if (
      !visit.active ||
      visit.id === undefined ||
      visit.generation === undefined ||
      visit.phase !== 'ACTIVE' ||
      state !== 'READY'
    )
      return;

    // A missing reply can itself trigger recovery. Retry once when the link
    // recovers, then let the user retry instead of repeatedly losing the link.
    if (attempts.current?.visit !== visit) {
      attempts.current = { visit, lastScope: scope, count: 1 };
    } else if (attempts.current.lastScope !== scope) {
      if (attempts.current.count >= 2) {
        setSnapshot({ scope, status: 'error' });
        return;
      }
      attempts.current.count++;
      attempts.current.lastScope = scope;
    }
    const budget = attempts.current;
    let current = true;
    const key = { sessionId: visit.id, generation: visit.generation };
    readInavScreen(key, () => current, visit.load).then(
      data => {
        if (!current) return;
        budget.count = 0;
        setSnapshot({ scope, status: 'ready', data });
      },
      () => {
        if (current) setSnapshot({ scope, status: 'error' });
      },
    );
    return () => {
      current = false;
    };
  }, [scope, state, visit]);

  const terminal =
    state === 'RECOVERY_FAILED' ||
    state === 'CLOSING' ||
    state === 'DISCONNECTED';
  const value = snapshot?.scope === scope ? snapshot : undefined;
  return {
    status: terminal
      ? ('error' as const)
      : value?.status ?? ('loading' as const),
    data: value?.data,
    reload,
  };
}
