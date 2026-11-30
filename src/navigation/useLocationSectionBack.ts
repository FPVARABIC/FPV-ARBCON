import {useEffect} from 'react';
import {BackHandler} from 'react-native';

/** The workspace stays mounted when its rail selects a different destination. */
export function useLocationSectionBack(enabled: boolean, goBack: () => void): void {
  useEffect(() => {
    if (!enabled) return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      goBack();
      return true;
    });
    return () => subscription.remove();
  }, [enabled, goBack]);
}
