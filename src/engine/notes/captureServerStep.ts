/**
 * The server step of a capture (`captureEpisodeNow`): `/lookup` under the note's keys, then
 * `/queue` on a miss. A stored note whose fresh audio link changes the key `/queue` sends
 * (`fallbackNoteMediaUrl`) switches to it only after a definite miss under its current key
 * (ADR-034). Requests and keys come in as dependencies, so the step runs in Node tests; the
 * caller keeps every state write, save and message.
 */

import { buildQueueNotePayload, QueuedNoteFields, QueueNoteKeys } from './captureKeys';
import { LookupNoteResponse, QueueNoteRequestPayload, QueueNoteResponse } from './notesModel';

export interface CaptureServerDeps<N extends QueuedNoteFields> {
  /** `POST /lookup`: a cached note (billed), a job in flight, or a definite `miss`. Throws otherwise. */
  lookup(episodeKey: string): Promise<LookupNoteResponse>;
  /** `POST /queue`: a paid job, or a note ready at once. */
  queue(payload: QueueNoteRequestPayload): Promise<QueueNoteResponse>;
  /** The keys `/lookup` and `/queue` use for this note (`queueNoteKeys` with the capture's login). */
  keys(note: N): QueueNoteKeys;
  /** An automatic capture was turned off or excluded meanwhile: nothing more may be charged. */
  isAborted(): boolean;
  /** Hears the note with its new audio link once it switches, before any request under it. */
  onSwitch(note: N): void;
  /**
   * The note under its other key when only a feed listing decides its key (`alternateKeyedNote`,
   * ADR-047); undefined otherwise. Tried after a definite miss under the current key.
   */
  alternate?(note: N): { note: N; episodeKey: string } | undefined;
}

export interface CaptureServerRequest<N> {
  note: N;
  /** A fresh link refused only for the key `/queue` sends (`fallbackNoteMediaUrl`); none when absent. */
  fallbackMediaUrl?: string;
}

/** `/lookup` found the note: cached (billed) or a job in flight, which the note adopts. */
export type LookupHit = Exclude<LookupNoteResponse, { status: 'miss' }>;

/**
 * What the step ended with, and the note as it was sent (switched or not). `via` tells which
 * request answered: the caller drops a `/lookup` answer when an automatic capture was turned
 * off meanwhile, but keeps a `/queue` answer, a job already paid for.
 */
export type CaptureServerResult<N> =
  | { via: 'lookup'; note: N; answer: LookupHit }
  | { via: 'queue'; note: N; answer: QueueNoteResponse }
  | { via: 'aborted' };

const ABORTED = { via: 'aborted' } as const;

async function lookupUnderKeys<N extends QueuedNoteFields>(
  note: N,
  deps: CaptureServerDeps<N>
): Promise<CaptureServerResult<N> | null> {
  const answer = await deps.lookup(deps.keys(note).serverEpisodeKey);
  return answer.status === 'miss' ? null : { via: 'lookup', note, answer };
}

/**
 * After a definite miss: the note's other key, when a listing decides it, may hold its paid job
 * (made before the feed was found listed, or while it was). A hit there is billed like any
 * `/lookup` hit, so it waits on the same check as `/queue`.
 */
async function lookupUnderAlternate<N extends QueuedNoteFields>(
  note: N,
  deps: CaptureServerDeps<N>
): Promise<CaptureServerResult<N> | null> {
  const other = deps.alternate?.(note);
  if (!other || other.episodeKey === deps.keys(note).serverEpisodeKey) return null;
  if (deps.isAborted()) return ABORTED;
  const answer = await deps.lookup(other.episodeKey);
  return answer.status === 'miss' ? null : { via: 'lookup', note: other.note, answer };
}

async function queueUnlessAborted<N extends QueuedNoteFields>(
  note: N,
  deps: CaptureServerDeps<N>
): Promise<CaptureServerResult<N>> {
  // Checked again right before the paid request: the lookup may have taken a while.
  if (deps.isAborted()) return ABORTED;
  const answer = await deps.queue(buildQueueNotePayload(note, deps.keys(note)));
  return { via: 'queue', note, answer };
}

/**
 * Looks the note up under its current keys. A hit (ready, `402`, a job in flight) or any
 * error ends there, as before: only a definite miss proves no job and no cached note under the
 * current key, so only then may the note switch to its fallback link. A switched note is looked
 * up under its new key (a hit there is billed and returned as usual), and queued under it on a
 * second miss. Without a fallback link a miss queues under the current key. Before any of that,
 * a note whose key hangs on a feed listing is looked up under its other key too (ADR-047).
 */
export async function runCaptureServerStep<N extends QueuedNoteFields>(
  request: CaptureServerRequest<N>,
  deps: CaptureServerDeps<N>
): Promise<CaptureServerResult<N>> {
  const current = await lookupUnderKeys(request.note, deps);
  if (current) return current;
  const alternate = await lookupUnderAlternate(request.note, deps);
  if (alternate) return alternate;
  if (!request.fallbackMediaUrl) return queueUnlessAborted(request.note, deps);
  // A `/lookup` hit under the new key is billed too, so it waits on the same check as `/queue`.
  if (deps.isAborted()) return ABORTED;
  const switched: N = { ...request.note, mediaUrl: request.fallbackMediaUrl };
  deps.onSwitch(switched);
  return (await lookupUnderKeys(switched, deps)) ?? queueUnlessAborted(switched, deps);
}
