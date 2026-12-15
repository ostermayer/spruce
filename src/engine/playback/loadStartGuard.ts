/**
 * A load's checked start (`startCheckFor`: a shared link's or a note's time, or Skip Intro),
 * held by the native controller until the player has measured the stream. A feed's duration is
 * only an estimate, so a start past the real end would otherwise seek there, play the last
 * frame and finish the episode before anything could move it back.
 * Zero React Native / Expo imports so every rule stays unit-testable in Node.
 */

import { correctLoadedStart, StartCheck } from './startPosition';

/** A correction the player must make after its start seek: where to go, and whether to play. */
export interface LateStartCorrection {
  startMs: number;
  play: boolean;
}

export function createLoadStartGuard() {
  /** The check of the load whose start seek has not run yet. */
  let waiting: { gen: number; check: StartCheck } | null = null;
  /** A start seek ran before the length was known: the first measured length settles it. */
  let armed: { gen: number; check: StartCheck; play: boolean } | null = null;
  /** The corrected start, kept until the store takes it. */
  let report: { gen: number; startMs: number } | null = null;

  function corrected(gen: number, check: StartCheck, durationMs: number): number | null {
    const startMs = correctLoadedStart(check, durationMs);
    if (startMs !== null) report = { gen, startMs };
    return startMs;
  }

  return {
    /** A new load and its check (null: a start with nothing to check). */
    begin(gen: number, check: StartCheck | null): void {
      waiting = check ? { gen, check } : null;
      armed = null;
      report = null;
    },

    /** A newer seek, a clear or another load owns the position now: the check ends unused. */
    cancel(): void {
      waiting = null;
      armed = null;
    },

    /**
     * Where the load's start seek goes, now the player has loaded. A start past the measured end
     * goes to the check's fallback. With no length yet, it goes as asked and waits (`afterStatus`).
     */
    seekTarget(gen: number, startMs: number, durationMs: number, play: boolean): number {
      const check = waiting?.gen === gen ? waiting.check : null;
      waiting = null;
      if (!check) return startMs;
      if (durationMs <= 0) {
        armed = { gen, check, play };
        return startMs;
      }
      return corrected(gen, check, durationMs) ?? startMs;
    },

    /** A status after a start seek made with no length: the correction its first length asks for. */
    afterStatus(gen: number, durationMs: number): LateStartCorrection | null {
      if (armed?.gen !== gen || durationMs <= 0) return null;
      const { check, play } = armed;
      armed = null;
      const startMs = corrected(gen, check, durationMs);
      return startMs === null ? null : { startMs, play };
    },

    /** The corrected start of load `gen`, once; undefined when there is none to tell. */
    takeReport(gen: number): number | undefined {
      if (report?.gen !== gen) return undefined;
      const { startMs } = report;
      report = null;
      return startMs;
    },
  };
}

export type LoadStartGuard = ReturnType<typeof createLoadStartGuard>;
