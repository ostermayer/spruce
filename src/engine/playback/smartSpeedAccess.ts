/**
 * Android Smart Speed reads the playing audio through the Visualizer, which needs the
 * RECORD_AUDIO permission ("record audio" in Android's own dialog). This module holds what
 * Android allows now and the rules of the Smart Speed switch: the switch shows on only when the
 * listener wants Smart Speed and Android lets it listen, and only the switch ever asks.
 * Zero React Native / Expo imports so the rules stay unit-testable in Node.
 */
import type { ConfirmationCopy } from '../utils/confirmationCopy';

/** How a request for audio access ended; `blocked`: Android will not ask again. */
export type AudioAccessResult = 'granted' | 'denied' | 'blocked';

export const AUDIO_ACCESS_EXPLANATION = {
  title: 'Smart Speed Needs Audio Access',
  message:
    'To find silences, Smart Speed listens to the episode as it plays. Android calls this permission "record audio". Spruce does not record, keep, or send any sound.',
  cancelLabel: 'Not Now',
  confirmLabel: 'Continue',
} as const;

export const AUDIO_ACCESS_SETTINGS: ConfirmationCopy = {
  title: 'Allow Audio Access in Settings',
  message:
    'Android has turned off audio access for Spruce. To use Smart Speed, open Settings, then Permissions, then Microphone, and choose Allow.',
  confirmLabel: 'Open Settings',
  destructive: false,
};

type Listener = () => void;

/** `null` until the first check: unknown, and never taken as allowed. */
let audioAccess: boolean | null = null;
const listeners = new Set<Listener>();

export function getSmartSpeedAudioAccess(): boolean | null {
  return audioAccess;
}

/** Records the result of a check or a request; subscribers hear only a change. */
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
  /** Checks only; never shows Android's dialog. */
  checkAccess: () => Promise<boolean>;
  /** Shows the explanation; resolves true on Continue. */
  explain: () => Promise<boolean>;
  request: () => Promise<AudioAccessResult>;
  offerSettings: () => void;
}

/**
 * Saves the listener's choice. Turning Smart Speed on in Android without access explains why
 * first, then asks; a blocked request offers Settings. Resolves to whether Smart Speed now works.
 */
export async function changeSmartSpeed(
  next: boolean,
  steps: SmartSpeedSwitchSteps
): Promise<boolean> {
  await steps.save(next);
  if (!next || steps.platform !== 'android') return next;
  if (await steps.checkAccess()) return true;
  if (!(await steps.explain())) return false;
  const result = await steps.request();
  if (result === 'blocked') steps.offerSettings();
  return result === 'granted';
}
