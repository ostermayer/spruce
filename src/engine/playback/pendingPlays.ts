/**
 * The one play request still loading, until it settles however it ends. Completion yields to
 * it and retention keeps its episode. Only a request that claimed a request number takes the
 * slot, and it frees the slot only while the slot is still its own: a request that returned
 * early, or an older one settling late, never hides the load that owns the player. A listener
 * tap that claims its request only after a slow step (a Notes feed refresh) holds the slot
 * meanwhile, so a completion that starts before its request still yields to it.
 * Zero React Native / Expo imports so the rule stays unit-testable in Node.
 */
export class PendingPlaySlot {
  private slot: { reqId: number; episodeId: string } | null = null;
  private heldTaps = 0;

  /**
   * Called right after a request's synchronous start, with the request counter before and
   * after it. Returns the number the request owns, or null when it claimed none.
   */
  take(counterBefore: number, counterAfter: number, episodeId: string): number | null {
    if (counterAfter === counterBefore) return null;
    this.slot = { reqId: counterAfter, episodeId };
    return counterAfter;
  }

  release(reqId: number | null): void {
    if (reqId !== null && this.slot?.reqId === reqId) this.slot = null;
  }

  /**
   * Holds the slot for a tap whose request comes later. Returns its release, which counts
   * once: call it when the request has started, and again when the tap ends.
   */
  holdForTap(): () => void {
    this.heldTaps++;
    let held = true;
    return () => {
      if (held) this.heldTaps--;
      held = false;
    };
  }

  get episodeId(): string | null {
    return this.slot?.episodeId ?? null;
  }

  get isLoading(): boolean {
    return this.slot !== null || this.heldTaps > 0;
  }

  /** A play request is loading; a tap still waiting for its own request does not count. */
  get hasRequest(): boolean {
    return this.slot !== null;
  }
}

/**
 * A Notes tap seeks the current episode in place only while the native player holds it as the
 * store's live item and no play request is loading. An advance replacing the item already owns
 * the player under a newer generation, so a tap then reloads, and its newer request drops it.
 */
/** What a Notes or link tap does to the current episode. */
export type CurrentEpisodeTap = 'seek' | 'resume' | 'load';

/**
 * A tap's time on the episode the player holds (`inPlace`): a feed's duration only estimates
 * the stream (inserted ads change it), so only the player's measured length can show the time
 * fits. Past that end it plays on where it is, as a link past the end does. Not measured yet,
 * the tap loads the episode, whose start the player checks before its start seek.
 */
export function currentEpisodeTap(params: {
  inPlace: boolean;
  measuredDurationMs: number;
  startMs: number | undefined;
}): CurrentEpisodeTap {
  const { startMs, measuredDurationMs } = params;
  if (!params.inPlace) return 'load';
  if (startMs === undefined) return 'resume';
  if (measuredDurationMs <= 0) return 'load';
  return startMs < measuredDurationMs ? 'seek' : 'resume';
}

export function canSeekInPlace(params: {
  episodeId: string;
  storeGeneration: number;
  playerGeneration: number;
  playerEpisodeId: string | null;
  requestLoading: boolean;
}): boolean {
  const { storeGeneration } = params;
  if (params.requestLoading || storeGeneration <= 0) return false;
  return params.playerGeneration === storeGeneration && params.playerEpisodeId === params.episodeId;
}
