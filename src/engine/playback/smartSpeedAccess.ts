/**
 * Android Smart Speed reads the playing audio through the Visualizer, which needs the
 * RECORD_AUDIO permission ("record audio" in Android's own dialog). This module holds what
 * Android allows now and the rules of the Smart Speed switch: the switch shows on only when the
 * listener wants Smart Speed and Android lets it listen, and only the switch ever asks.
 * Zero React Native / Expo imports so the rules stay unit-testable in Node.
 */
import type { QuestionCopy } from '../utils/screenAlert';

/** How a request for audio access ended; `blocked`: Android will not ask again. */
export type AudioAccessResult = 'granted' | 'denied' | 'blocked';

export const AUDIO_ACCESS_EXPLANATION: QuestionCopy = {
  title: 'Smart Speed Needs Audio Access',
  message:
    'To find silences, Smart Speed listens to the episode as it plays. Android calls this permission "record audio". Spruce does not record, keep, or send any sound.',
  cancelLabel: 'Not Now',
  confirmLabel: 'Continue',
};

export const AUDIO_ACCESS_SETTINGS: QuestionCopy = {
  title: 'Allow Audio Access in Settings',
  message:
    'Android has turned off audio access for Spruce. To use Smart Speed, open Settings, then Permissions, then Microphone, and choose Allow.',
  cancelLabel: 'Cancel',
  confirmLabel: 'Open Settings',
};

type Listener = () => void;

/** `null` until a check answers: unknown, and never taken as allowed. */
let audioAccess: boolean | null = null;
const listeners = new Set<Listener>();

export function getSmartSpeedAudioAccess(): boolean | null {
  return audioAccess;
}

/** Records the answer of a check or a request; subscribers hear only a change. */
export function noteSmartSpeedAudioAccess(granted: boolean): void {
  if (audioAccess === granted) return;
  audioAccess = granted;
  for (const listener of listeners) listener();
}

export function subscribeSmartSpeedAudioAccess(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Smart Speed counts as on only when the listener wants it and the platform lets it listen. */
export function smartSpeedActive(input: {
  setting: boolean;
  platform: string;
  audioAccess: boolean | null;
}): boolean {
  if (input.platform !== 'android') return input.setting;
  return input.setting && input.audioAccess === true;
}

/** What the Smart Speed switch does, injected so the flow runs in Node tests. */
export interface SmartSpeedSwitchSteps {
  platform: string;
  save: (enabled: boolean) => Promise<void>;
  /** The saved setting now: a restore or another write may have changed it meanwhile. */
  settingIsOn: () => boolean;
  /** Checks only; never shows Android's dialog. */
  checkAccess: () => Promise<boolean>;
  /** Shows the explanation; resolves true on Continue. */
  explain: () => Promise<boolean>;
  request: () => Promise<AudioAccessResult>;
  offerSettings: () => Promise<void>;
  /**
   * Cancels a question or a system request open across a trip to the background (Android
   * dropped its dialog with the activity); true when one was cancelled.
   */
  cancelStranded: () => boolean;
}

/** The newest switch change. An older one still saving or checking stops without a word. */
let latestChange = 0;
/** The change whose questions are up (explanation, Android's dialog, Settings offer), if any. */
let askingChange: number | null = null;

/**
 * Saves the listener's choice. Turning Smart Speed on in Android without access explains why
 * first, then asks; a blocked request offers Settings. Resolves to whether Smart Speed now
 * works, or `null` when a newer change took over or a question is already up (show nothing).
 * One flow asks at a time; a stranded question or request (dropped by Android) gives way.
 */
export async function changeSmartSpeed(
  next: boolean,
  steps: SmartSpeedSwitchSteps
): Promise<boolean | null> {
  const change = ++latestChange;
  // A tap means no dialog is up (they are modal): what is still open across a trip to the
  // background was dropped by Android. Release it, and the asking it held.
  if (steps.cancelStranded()) askingChange = null;
  const superseded = () => change !== latestChange;
  try {
    await steps.save(next);
  } catch (error) {
    if (superseded()) return null;
    throw error;
  }
  if (superseded()) return null;
  if (!next || steps.platform !== 'android') return next;
  const allowed = await steps.checkAccess();
  if (superseded()) return null;
  if (allowed) return steps.settingIsOn();
  if (askingChange !== null) return null;
  askingChange = change;
  try {
    return await askForAccess(steps);
  } finally {
    if (askingChange === change) askingChange = null;
  }
}

/** Explains, asks Android, offers Settings when blocked. Stops once the setting is off. */
async function askForAccess(steps: SmartSpeedSwitchSteps): Promise<boolean> {
  if (!steps.settingIsOn() || !(await steps.explain())) return false;
  if (!steps.settingIsOn()) return false;
  const result = await steps.request();
  if (!steps.settingIsOn()) return false;
  if (result === 'blocked') await steps.offerSettings();
  return result === 'granted';
}
