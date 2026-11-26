import {
  mspSessionCoordinator,
  type SetupUiSessionKey,
} from '../../platforms/react-native/protocol';
import { useMspIdentificationState } from '../../platforms/react-native/protocol/useMspSessionState';

export function useVerifiedWorkspaceIdentity(key?: SetupUiSessionKey) {
  const id = key?.sessionId ?? '';
  const result = useMspIdentificationState(id);
  if (
    !key ||
    mspSessionCoordinator.getSessionKey(id)?.generation !== key.generation
  )
    return undefined;
  return result.status === 'SUCCEEDED' ? result.identity : undefined;
}
