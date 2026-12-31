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
 * Refreshes Android audio-access status on foreground return and split-screen focus return,
 * even when the loaded player has both Smart Speed and Voice Boost overridden off.
 */
function useAndroidAudioAccessRefresh(): void {
  useEffect(() => {
    if (Platform.OS !== 'android') return;
    const onChange = AppState.addEventListener('change', (state) => {
      if (state === 'active') audioController.refreshAudioAccess();
    });
    const onFocus = AppState.addEventListener('focus', () => {
      audioController.refreshAudioAccess();
    });
    return () => {
      onChange.remove();
      onFocus.remove();
    };
  }, []);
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
  const podcastOverride = usePineStore((s) => {
    if (!podcastId) return null;
    const raw = s.podcasts.find((p) => p.id === podcastId)?.settings.smartSpeed;
    return typeof raw === 'boolean' ? raw : null;
  });
  const setting = podcastOverride ?? globalSetting;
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
  useAndroidAudioAccessRefresh();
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
          if (podcastId) {
            const livePod = usePineStore.getState().podcasts.find((p) => p.id === podcastId);
            if (typeof livePod?.settings.smartSpeed === 'boolean') {
              await updatePodcastSettings(podcastId, { smartSpeed: enabled });
              return;
            }
          }
          await setSmartSpeedEnabled(enabled);
        },
        settingIsOn: () => {
          const state = usePineStore.getState();
          if (podcastId) {
            const pod = state.podcasts.find((p) => p.id === podcastId);
            if (typeof pod?.settings.smartSpeed === 'boolean') {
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
    [podcastId, setSmartSpeedEnabled, updatePodcastSettings]
  );
  return { value: smartSpeedActive({ setting, platform: Platform.OS, audioAccess }), onChange };
}

export interface PodcastSmartSpeedOverrideHook {
  /** Live Android audio-access state (`null` unknown, `true` granted, `false` denied). */
  audioAccess: boolean | null;
  /** Whether the global Smart Speed setting is currently active on this platform. */
  globalActive: boolean;
  /** Sets `true` (override on, requesting Android access if needed), `false` (off), or `null` (use global). */
  setOverride: (next: boolean | null) => Promise<boolean | null>;
}

/**
 * Manages a per-podcast Smart Speed override (`true` / `false` / `null` for global) with
 * Android audio-access status subscription, mount refresh, and stranded-question cleanup.
 * Only prompts for Android audio access when explicitly choosing `On` (`true`).
 */
export function usePodcastSmartSpeedOverride(
  podcastId: string
): PodcastSmartSpeedOverrideHook {
  const globalSetting = usePineStore((s) => s.settings.smartSpeed);
  const podcastOverride = usePineStore((s) => {
    const raw = s.podcasts.find((p) => p.id === podcastId)?.settings.smartSpeed;
    return typeof raw === 'boolean' ? raw : null;
  });
  const effectiveSetting = podcastOverride ?? globalSetting;
  const updatePodcastSettings = usePineStore((s) => s.updatePodcastSettings);
  const audioAccess = useSyncExternalStore(
    subscribeSmartSpeedAudioAccess,
    getSmartSpeedAudioAccess,
    getSmartSpeedAudioAccess
  );

  useEffect(() => {
    audioController.refreshAudioAccess();
  }, []);
  useAndroidAudioAccessRefresh();

  useEffect(() => {
    if (!effectiveSetting || audioAccess === true) cancelStrandedQuestions();
  }, [effectiveSetting, audioAccess]);

  const setOverride = useCallback(
    async (next: boolean | null): Promise<boolean | null> => {
      // Route all choices through changeSmartSpeed so selecting Off or Use Global supersedes
      // any pending On permission prompt; passing `false` never shows Android's dialog.
      const res = await changeSmartSpeed(next === true, {
        platform: Platform.OS,
        save: async () => {
          await updatePodcastSettings(podcastId, { smartSpeed: next });
        },
        settingIsOn: () => {
          const state = usePineStore.getState();
          const pod = state.podcasts.find((p) => p.id === podcastId);
          return typeof pod?.settings.smartSpeed === 'boolean'
            ? pod.settings.smartSpeed
            : state.settings.smartSpeed;
        },
        checkAccess: () => audioController.checkSmartSpeedAccess(),
        explain: () => askWhileOnScreen(AUDIO_ACCESS_EXPLANATION, screenHost),
        request: () => audioController.requestSmartSpeedPermission(),
        offerSettings: offerAudioAccessSettings,
        cancelStranded,
      });
      if (res === null || next !== null) return res;
      return smartSpeedActive({
        setting: usePineStore.getState().settings.smartSpeed,
        platform: Platform.OS,
        audioAccess: getSmartSpeedAudioAccess(),
      });
    },
    [podcastId, updatePodcastSettings]
  );

  return {
    audioAccess,
    globalActive: smartSpeedActive({
      setting: globalSetting,
      platform: Platform.OS,
      audioAccess,
    }),
    setOverride,
  };
}
