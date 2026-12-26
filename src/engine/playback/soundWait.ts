/**
 * Whether the listener waits for the sound of an audio item they asked for: it opens, seeks to its
 * start or rebuffers. For display only (the loading sign); it must never steer playback, taps,
 * listening time, Notes or sync, which read the native `isBuffering`.
 * Zero React Native / Expo imports so every rule stays unit-testable in Node.
 */

export interface SoundStatus {
  playing: boolean;
  isBuffering: boolean;
  isLoaded: boolean;
  didJustFinish?: boolean;
  timeControlStatus?: string;
  error?: string | null;
}

/** One playing status can still be queued when the app pauses; two mean an outside resume. */
const RESUME_STATUSES = 2;

/**
 * A silent loaded item is paused if it waits for no data, or if the player says so: with an empty
 * buffer iOS still reports buffering, but `timeControlStatus` tells "paused" from "waiting".
 * Android reports a pause during a rebuffer as `playing`, so it shows only once data arrives.
 */
function isPausedPlayer(status: SoundStatus): boolean {
  return status.isLoaded && (!status.isBuffering || status.timeControlStatus === 'paused');
}

export class SoundWait {
  private episodeId: string | null = null;
  private wanted = false;
  /** The item failed; playing it again stays silent until a new load or real sound. */
  private failed = false;
  /** The item has had no sound since its load, or no data when last seen: Play waits. */
  private needsData = true;
  /** The native player got this Play. A start seek delays that, and its statuses say paused. */
  private playSent = false;
  /** A status showed the native player acting on Play (waiting or sounding), so "paused" is news. */
  private playTaken = false;
  private soundsWhilePaused = 0;
  private published: string | null = null;

  /**
   * `publish` gets the waiting episode's id, or null, on each change. `isSounding` reads the player
   * now: statuses still queued when the app pauses are no outside resume.
   */
  constructor(
    private readonly publish: (episodeId: string | null) => void,
    private readonly isSounding: () => boolean
  ) {}

  load(episodeId: string, wanted: boolean): void {
    this.episodeId = episodeId;
    this.failed = this.playSent = this.playTaken = false;
    this.needsData = true;
    this.setWanted(wanted);
  }

  play(): void {
    // A second Play in one wait changes nothing: the player already acted on the first.
    if (!this.wanted) this.playTaken = false;
    this.setWanted(true);
  }

  playStarted(): void {
    this.playSent = true;
  }

  pause(): void {
    this.playSent = false;
    this.setWanted(false);
  }

  clear(): void {
    this.episodeId = null;
    this.pause();
  }

  /** `isLive`: read from the player now, not queued, so "paused" cannot predate our Play. */
  onStatus(status: SoundStatus, isLive = false): void {
    if (status.error || status.didJustFinish) {
      if (status.error) this.failed = true;
      this.setWanted(false);
    } else if (status.playing && !status.isBuffering) {
      this.onSound();
    } else {
      this.soundsWhilePaused = 0;
      if (status.isBuffering || !status.isLoaded) this.needsData = true;
      const isPaused = isPausedPlayer(status);
      const followsPlay = this.playTaken || (isLive && this.playSent);
      if (!isPaused && this.playSent) this.playTaken = true;
      this.setWanted(this.wanted && !(isPaused && followsPlay));
    }
  }

  private onSound(): void {
    this.soundsWhilePaused = this.wanted ? 0 : this.soundsWhilePaused + 1;
    this.playTaken = true;
    this.failed = this.needsData = false;
    const isResumed = this.soundsWhilePaused >= RESUME_STATUSES && this.isSounding();
    this.setWanted(this.wanted || isResumed);
  }

  private setWanted(wanted: boolean): void {
    if (wanted !== this.wanted) this.soundsWhilePaused = 0;
    this.wanted = wanted;
    const waiting = wanted && this.needsData && !this.failed ? this.episodeId : null;
    if (waiting === this.published) return;
    this.published = waiting;
    this.publish(waiting);
  }
}
