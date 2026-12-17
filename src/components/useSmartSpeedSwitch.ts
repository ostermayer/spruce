import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { AppState, Linking, Platform } from 'react-native';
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
import {
  askWhileOnScreen,
  cancelStrandedQuestions,
  QuestionHost,
} from '../engine/utils/screenAlert';
import { alertOverPlayer } from './useInlineCover';

export interface SmartSpeedSwitch {
  /** On only when the setting is on and Android lets Smart Speed listen. */
  value: boolean;
  /** Resolves to whether Smart Speed works after the change; `null`: a newer change took over. */
  onChange: (next: boolean) => Promise<boolean | null>;
}

/** Spruce's screen: Back or an outside tap cancels. A trip to the background marks a question. */
const screenHost: QuestionHost = {
  isOnScreen: () => AppState.currentState === 'active',
  onLeaveScreen: (leave) => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'background') leave();
    });
    return () => sub.remove();
  },
  show: (copy, answer) =>
    alertOverPlayer(
      copy.title,
      copy.message,
      [
        { text: copy.cancelLabel, style: 'cancel', onPress: () => answer(false) },
        { text: copy.confirmLabel, onPress: () => answer(true) },
      ],
      { cancelable: true, onDismiss: () => answer(false) }
    ),
};

/** Android no longer asks once blocked; only system Settings can allow it then. */
async function offerAudioAccessSettings(): Promise<void> {
  if (await askWhileOnScreen(AUDIO_ACCESS_SETTINGS, screenHost)) {
    Linking.openSettings().catch(() => {});
  }
}

/**
 * The one Smart Speed switch behavior, for the player, its speed sheet and Settings. Each use
 * checks access again (never asks) when it mounts: Android can allow it without Spruce leaving
 * the screen (split screen).
 */
export function useSmartSpeedSwitch(): SmartSpeedSwitch {
  const setting = usePineStore((s) => s.settings.smartSpeed);
  const setSmartSpeedEnabled = usePineStore((s) => s.setSmartSpeedEnabled);
  const audioAccess = useSyncExternalStore(
    subscribeSmartSpeedAudioAccess,
    getSmartSpeedAudioAccess,
    getSmartSpeedAudioAccess
  );
  useEffect(() => {
    audioController.refreshAudioAccess();
  }, []);
  const onChange = useCallback(
    (next: boolean) =>
      changeSmartSpeed(next, {
        platform: Platform.OS,
        save: setSmartSpeedEnabled,
        settingIsOn: () => usePineStore.getState().settings.smartSpeed,
        checkAccess: () => audioController.checkSmartSpeedAccess(),
        explain: () => askWhileOnScreen(AUDIO_ACCESS_EXPLANATION, screenHost),
        request: () => audioController.requestSmartSpeedPermission(),
        offerSettings: offerAudioAccessSettings,
        cancelStrandedQuestion: cancelStrandedQuestions,
      }),
    [setSmartSpeedEnabled]
  );
  return { value: smartSpeedActive({ setting, platform: Platform.OS, audioAccess }), onChange };
}
