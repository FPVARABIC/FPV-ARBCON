import type { MainTabKey } from '../../navigation/tabs';
import type { SetupUiSessionKey } from '../../platforms/react-native/protocol';

export type RecoveryBannerProps = {
  sessionKey: SetupUiSessionKey;
  tab: MainTabKey;
};

/** Only the browser stores cross-document write records. */
export default function BetaflightRecoveryBanner(
  _props: RecoveryBannerProps,
): null {
  return null;
}
