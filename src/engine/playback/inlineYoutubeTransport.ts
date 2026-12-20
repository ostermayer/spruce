/**
 * The one transport while a YouTube video plays inline (`inlineYoutube.ts`): play, pause and
 * seek go to the video; other podcast actions hand back or stop it first. The store, CarPlay and
 * Siri reach it here without the player screen.
 * Zero React Native / Expo imports so the rule stays unit-testable in Node.
 */

/** The transport the store hands play, pause and seek to while a video plays inline. */
export interface InlineTransport {
  isPlaying(): boolean;
  /** True only while the target main video itself is visibly playing (not ads, covered, or synthetic seeks). */
  isMainPlaying(): boolean;
  togglePlay(): void;
  pause(): void;
  seekToAudioMs(positionMs: number): void;
  /** Back to the podcast at the video's time: playing (`audio_resumed`), or as the video was (`leave`). */
  handBack(reason: 'audio_resumed' | 'leave'): Promise<void>;
  /** The video stops; the podcast keeps the video's place (the live marker) and is left alone. */
  stop(): void;
  /** When this video started (the session's clock): a podcast status from before its pause is stale. */
  startedAt(): number;
}

let activeTransport: InlineTransport | null = null;

/** The session that plays a video inline now takes the controls. */
export function takeInlineTransport(transport: InlineTransport): void {
  activeTransport = transport;
}

/** The session ended: the podcast takes its controls back (only from the session that held them). */
export function releaseInlineTransport(transport: InlineTransport): void {
  if (activeTransport === transport) activeTransport = null;
}

/** The inline video's transport while one plays in Spruce's player, else null. */
export function currentInlineTransport(): InlineTransport | null {
  return activeTransport;
}

/**
 * CarPlay's and Siri's Play mean the podcast: a video playing inline hands back to it, playing,
 * at the video's time. False when no video plays inline.
 */
export function handBackInlineVideo(): boolean {
  if (!activeTransport) return false;
  activeTransport.handBack('audio_resumed').catch(() => {});
  return true;
}

/**
 * Before any other action on the podcast (its speed, a sleep timer, a clip, a link's time, Mark
 * as Unplayed, a playlist): a video playing inline hands back first, at the video's time, so the
 * action acts on the podcast where the listener is. Resolves once the podcast is back.
 */
export async function leaveInlineVideo(): Promise<void> {
  if (activeTransport) await activeTransport.handBack('leave');
}

/**
 * Before an action that sets the podcast's place itself (a play, a clip, a played mark): the
 * video stops at once, with no handback seek to race the action's own.
 */
export function stopInlineVideo(): void {
  activeTransport?.stop();
}
