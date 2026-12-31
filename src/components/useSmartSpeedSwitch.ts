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

/**
 * On a switch tap: cancels a question or a system request that Android dropped with its
 * activity. Both are tried; true when either was cancelled.
 */
function cancelStranded(): boolean {
  const question = cancelStrandedQuestions();
  const request = audioController.dropStrandedPermissionRequest();
  return question || request;
}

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
 *
 * When `podcastId` is passed and that show has an explicit per-podcast `smartSpeed` override,
 * reads and saves that override; otherwise reads and saves the global Smart Speed setting.
 */
export function useSmartSpeedSwitch(podcastId?: string): SmartSpeedSwitch {
  const globalSetting = usePineStore((s) => s.settings.smartSpeed);
  const podcastOverride = usePineStore((s) =>
    podcastId ? (s.podcasts.find((p) => p.id === podcastId)?.settings.smartSpeed ?? null) : null
  );
  const hasOverride = podcastOverride !== null && podcastOverride !== undefined;
  const setting = hasOverride ? podcastOverride : globalSetting;
  const setSmartSpeedEnabled = usePineStore((s) => s.setSmartSpeedEnabled);
  const updatePodcastSettings = usePineStore((s) => s.updatePodcastSettings);
  const audioAccess = useSyncExternalStore(
    subscribeSmartSpeedAudioAccess,
    getSmartSpeedAudioAccess,
    getSmartSpeedAudioAccess
  );
  useEffect(() => {
    audioController.refreshAudioAccess();
  }, []);
  useEffect(() => {
    // Nothing is left to ask: release a question left open across a background trip, whose
    // dialog Android may have dropped (and whose buttons would change nothing now).
    if (!setting || audioAccess === true) cancelStrandedQuestions();
  }, [setting, audioAccess]);
  const onChange = useCallback(
    (next: boolean) =>
      changeSmartSpeed(next, {
        platform: Platform.OS,
        save: async (enabled) => {
          if (podcastId && hasOverride) {
            await updatePodcastSettings(podcastId, { smartSpeed: enabled });
            return;
          }
          await setSmartSpeedEnabled(enabled);
        },
        settingIsOn: () => {
          const state = usePineStore.getState();
          if (podcastId) {
            const pod = state.podcasts.find((p) => p.id === podcastId);
            if (pod && pod.settings.smartSpeed !== null && pod.settings.smartSpeed !== undefined) {
              return pod.settings.smartSpeed;
            }
          }
          return state.settings.smartSpeed;
        },
        checkAccess: () => audioController.checkSmartSpeedAccess(),
        explain: () => askWhileOnScreen(AUDIO_ACCESS_EXPLANATION, screenHost),
        request: () => audioController.requestSmartSpeedPermission(),
        offerSettings: offerAudioAccessSettings,
        cancelStranded,
      }),
    [podcastId, hasOverride, setSmartSpeedEnabled, updatePodcastSettings]
  );
  return { value: smartSpeedActive({ setting, platform: Platform.OS, audioAccess }), onChange };
}

/**
 * Sets a per-podcast Smart Speed override (`true` / `false` / `null` for global) while running
 * the same Android audio-access prompt flow whenever the resulting effective setting is `true`.
 */
export function usePodcastSmartSpeedOverride(
  podcastId: string
): (next: boolean | null) => Promise<boolean | null> {
  const updatePodcastSettings = usePineStore((s) => s.updatePodcastSettings);
  return useCallback(
    (next: boolean | null) => {
      const effectiveNext =
        next === null ? usePineStore.getState().settings.smartSpeed : next;
      return changeSmartSpeed(effectiveNext, {
        platform: Platform.OS,
        save: async () => {
          await updatePodcastSettings(podcastId, { smartSpeed: next });
        },
        settingIsOn: () => {
          const state = usePineStore.getState();
          const pod = state.podcasts.find((p) => p.id === podcastId);
          return pod?.settings.smartSpeed ?? state.settings.smartSpeed;
        },
        checkAccess: () => audioController.checkSmartSpeedAccess(),
        explain: () => askWhileOnScreen(AUDIO_ACCESS_EXPLANATION, screenHost),
        request: () => audioController.requestSmartSpeedPermission(),
        offerSettings: offerAudioAccessSettings,
        cancelStranded,
      });
    },
    [podcastId, updatePodcastSettings]
  );
}
