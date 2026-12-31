/** A closing word after the last ad is too short for probes of its own. It follows the run before it. */
import { DAI_ANCHOR_SPAN_SEC as SPAN } from './daiAnchors';
import { DAI_FP_HOP_SEC as H } from './daiFingerprint';
import { CUE_CONTEXT_WORDS, SHARED_MIN_DISTINCT, sharedSplice, ShowRun } from './daiTrackEdges';
import { Hit, overlaps, sameThroughout } from './daiTrackProbes';
import { DAI_EDGE_SNAP_SEC, Span, TrackReader } from './daiTrackReader';

/** A longer ending holds probes of its own; when those failed, their verdict stands. */
const MAX_TAIL_SEC = 2.5 * SPAN;
const CUE_EPSILON_SEC = 0.002;

/** The show after the server's last ad, when the shared audio runs into that ad and it is short. */
function shortTail(reader: TrackReader, run: ShowRun): { slot: Span; tail: Span } | undefined {
  const { ads, possibleAds, durationSec } = reader.ref;
  const slot = ads[ads.length - 1];
  if (!slot || !run.end.shared || !run.end.reliable) return undefined;
  if (Math.abs(run.end.referenceSec - slot.startSec) > CUE_EPSILON_SEC) return undefined;
  const tail = { startSec: slot.endSec, endSec: durationSec };
  const length = tail.endSec - tail.startSec;
  if (length <= CUE_EPSILON_SEC || length > MAX_TAIL_SEC) return undefined;
  return overlaps(possibleAds, slot.startSec, durationSec) ? undefined : { slot, tail };
}

/** Distinct speech-level words in `[from, to)`: a silent or droning ending has too few to prove anything. */
function spokenWords(reader: TrackReader, hit: Hit, from: number, to: number): number {
  const { ref, quiet } = reader;
  const words = new Set<number>();
  for (let r = from; r < to; r += 1) {
    if (ref.active[r] === 1 && !ref.quiet[r] && !quiet[hit.p][r + hit.k - hit.r]) words.add(ref.words[r]);
  }
  return words.size;
}

/**
 * The run for the show after the last ad, when the listener's audio is the server's from the ad's
 * start to the end of the file, and both files end together.
 */
export async function tailRun(reader: TrackReader, last: Hit, run: ShowRun): Promise<ShowRun | undefined> {
  const found = shortTail(reader, run);
  if (!found) return undefined;
  const { slot, tail } = found;
  const start = sharedSplice(reader, last, tail.startSec);
  // The ad times may name another length than the track has. The audio ends where the track ends.
  const listenerEnd = start.listenerSec + (reader.ref.trackDurationSec ?? tail.endSec) - tail.startSec;
  if (Math.abs(listenerEnd - reader.fileSec) > DAI_EDGE_SNAP_SEC) return undefined;

  const offset = last.k - last.r;
  const from = Math.floor(slot.startSec / H);
  const tailFrom = Math.ceil(tail.startSec / H);
  const to = Math.min(reader.ref.words.length, reader.ready.length - offset);
  if (from + offset < 0 || to <= tailFrom) return undefined;
  if (reader.ready.subarray(from + offset, to + offset).includes(0)) await reader.read(from + offset, to + offset);
  if (reader.ready.subarray(from + offset, to + offset).includes(0)) return undefined;
  // The same proof as any cue inside shared audio: speech around it, some of it past the cue.
  if (spokenWords(reader, last, tailFrom, to) < CUE_CONTEXT_WORDS) return undefined;
  if (spokenWords(reader, last, tailFrom - CUE_CONTEXT_WORDS, to) < SHARED_MIN_DISTINCT) return undefined;
  // Silence that closes both files proves nothing, so the audio must be the same up to it.
  let heardTo = to;
  while (heardTo > tailFrom && reader.ref.quiet[heardTo - 1] && reader.quiet[last.p][heardTo - 1 + offset]) heardTo -= 1;
  if (!sameThroughout(reader, last, from, heardTo)) return undefined;

  const { fileSec } = reader;
  const end = { listenerSec: fileSec, referenceSec: tail.endSec, earliestSec: fileSec, latestSec: fileSec, reliable: true };
  return { start, end, probes: 0 };
}
