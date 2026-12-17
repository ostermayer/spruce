import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { Linking, Platform } from 'react-native';
import { usePineStore } from '../store/usePineStore';
import { audioController } from '../engine/playback/audioController';
import {
  AUDIO_ACCESS_EXPLANATION,
  AUDIO_ACCESS_SETTINGS,
  changeSmartSpeed,
  getSmartSpeedAudioAccess,
  smartSpeedActive,
  subscribeSmartSpeedAudioAccess,
} from '../engine/playback/smartSpeedAccess';
import { confirmAction } from './DowncastUI';
import { alertOverPlayer } from './useInlineCover';

export interface SmartSpeedSwitch {
  /** On only when the setting is on and Android lets Smart Speed listen. */
  value: boolean;
  /** Resolves to whether Smart Speed works after the change. */
  onChange: (next: boolean) => Promise<boolean>;
}

/** Android's own dialog says "record audio": say why first. Resolves true on Continue. */
function explainAudioAccess(): Promise<boolean> {
  const copy = AUDIO_ACCESS_EXPLANATION;
  return new Promise((resolve) => {
    alertOverPlayer(
      copy.title,
      copy.message,
      [
        { text: copy.cancelLabel, style: 'cancel', onPress: () => resolve(false) },
        { text: copy.confirmLabel, onPress: () => resolve(true) },
      ],
      { onDismiss: () => resolve(false) }
    );
  });
}

/** Android no longer asks once blocked; only system Settings can allow it then. */
function offerAudioAccessSettings(): void {
  confirmAction(AUDIO_ACCESS_SETTINGS, () => {
    Linking.openSettings().catch(() => {});
  });
}

/** The one Smart Speed switch behavior, shared by the player and Settings. */
export function useSmartSpeedSwitch(): SmartSpeedSwitch {
  const setting = usePineStore((s) => s.settings.smartSpeed);
  const setSmartSpeedEnabled = usePineStore((s) => s.setSmartSpeedEnabled);
  const audioAccess = useSyncExternalStore(
    subscribeSmartSpeedAudioAccess,
    getSmartSpeedAudioAccess,
    getSmartSpeedAudioAccess
  );
  const onChange = useCallback(
    (next: boolean) =>
      changeSmartSpeed(next, {
        platform: Platform.OS,
        save: setSmartSpeedEnabled,
        checkAccess: () => audioController.checkSmartSpeedAccess(),
        explain: explainAudioAccess,
        request: () => audioController.requestSmartSpeedPermission(),
        offerSettings: offerAudioAccessSettings,
      }),
    [setSmartSpeedEnabled]
  );
  const value = smartSpeedActive({ setting, platform: Platform.OS, audioAccess });
  // One object per change, so memoized sheets that take it stay put.
  return useMemo(() => ({ value, onChange }), [value, onChange]);
}
