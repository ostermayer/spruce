/** Startup safeguards for streamed feed video. No native dependencies. */
import { classifyFeedPrivacy } from '../discovery/feedPrivacy';
import type { Podcast } from '../../models/types';
import { acceptVideoEvent } from './playbackGuards';

const REDIRECT_TIMEOUT_MS = 2_500;
const REDIRECT_TTL_MS = 30_000;
const OPEN_TIMEOUT_MS = 10_000;
const MIN_PLAYBACK_SPAN_MS = 2_000;
export const VIDEO_START_ERROR = 'Video is unavailable for streaming right now. Please try again.';

/** Both fetch and native replacement can outlive their caller, even after abort(). */
async function untilCancelled<T>(work: Promise<T>, signal: AbortSignal, timeoutMs?: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancel!: () => void;
  const deadline = new Promise<undefined>((resolve, reject) => {
    cancel = () => resolve(undefined);
    if (signal.aborted) return cancel();
    signal.addEventListener('abort', cancel, { once: true });
    if (timeoutMs !== undefined) timer = setTimeout(() => reject(new Error(VIDEO_START_ERROR)), timeoutMs);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    signal.removeEventListener('abort', cancel);
    clearTimeout(timer);
  }
}

interface Destination {
  original: string;
  uri: string;
  expiresAt: number;
}

/** One public URL, in memory only. Always recheck privacy before a cache hit. */
export class FeedVideoRedirects {
  private cached?: Destination;

  clear(): void {
    this.cached = undefined;
  }

  async resolve(uri: string, podcast: Podcast | undefined, signal: AbortSignal): Promise<Destination | undefined> {
    if (
      !podcast || classifyFeedPrivacy(podcast.feedUrl, podcast.settings) ||
      !/^https:\/\/[a-z0-9.-]+\/[^?#]*\/traffic\.libsyn\.com\/[^?#]+\.(?:mp4|m4v)(?:[?#]|$)/i.test(uri)
    ) return;
    if (this.cached?.original === uri && performance.now() < this.cached.expiresAt) return this.cached;

    const request = new AbortController();
    const abort = () => request.abort();
    signal.addEventListener('abort', abort, { once: true });
    try {
      const head = fetch(uri, { method: 'HEAD', credentials: 'omit', signal: request.signal });
      const res = await untilCancelled(head, signal, REDIRECT_TIMEOUT_MS);
      if (!res?.ok || signal.aborted || !/^https:\/\/content\.libsyn\.com\//i.test(res.url)) return;
      if (!/^video\/(?:mp4|x-m4v|m4v)(?:;|$)/i.test(res.headers.get('content-type') ?? '')) return;
      this.cached = { original: uri, uri: res.url, expiresAt: performance.now() + REDIRECT_TTL_MS };
      return this.cached;
    } catch {
      // HEAD is optional. On a timeout, also stop the underlying request.
      abort();
      return;
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }
}

/** One opening budget covers policy, redirect resolution, native replacement and progress. */
export class FeedVideoStart {
  private readonly lifetime = new AbortController();
  readonly signal = this.lifetime.signal;
  sourceGeneration = 0;
  swapGeneration = 0;
  uri: string | null = null;
  metadataMs = 0;
  streaming = false;
  failed = false;
  loadError?: string;
  playSent = false;
  canResume = false;
  seekPending: boolean;
  seekPhase: 'waiting' | 'metadata' | 'ready' | 'refused' = 'waiting';
  seekAt = 0;
  seekFromSeconds = 0;
  started = false;
  measured = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private deadline = performance.now() + OPEN_TIMEOUT_MS;
  private previous?: { seconds: number; at: number };
  private advancingMs = 0;
  private advances = 0;

  constructor(
    readonly generation: number,
    readonly waitsForItemSwap: boolean,
    public positionMs: number,
    public wantsPlay: boolean
  ) {
    this.seekPending = positionMs > 0;
  }

  get ready(): boolean {
    return !this.signal.aborted && !this.failed && acceptVideoEvent(this);
  }

  private get remaining(): number {
    return Math.max(0, this.deadline - performance.now());
  }

  async open<T>(work: Promise<T>): Promise<T | undefined> {
    return untilCancelled(work, this.signal, this.remaining);
  }

  setSeekTarget(positionMs: number): void {
    this.positionMs = positionMs;
    this.seekPending = true;
    this.measured = false;
    this.seekPhase = 'waiting';
  }

  restart(): void {
    this.stopWatch();
    this.deadline = performance.now() + OPEN_TIMEOUT_MS;
  }

  private resetSamples(): void {
    this.previous = undefined;
    this.advancingMs = this.advances = 0;
  }

  watch(onTimeout: () => void): void {
    if (this.started || !this.wantsPlay || !this.sourceGeneration || this.timer !== undefined) return;
    this.timer = setTimeout(onTimeout, this.remaining);
  }

  /** A measured position can drive a clip end long before startup is proven. */
  sample(seconds: number, rate: number): void {
    if (!Number.isFinite(seconds)) return;
    // A wide keyframe snap or a native scrub can skip the requested time entirely.
    // Measure progress independently, keeping the saved target until playback is proven.
    if (this.seekPending && (this.seekPhase === 'waiting' || this.seekPhase === 'refused')) return;
    if (!this.seekPending) this.measured = true;
    if (this.started) return;
    const at = performance.now();
    // Allow one second of jitter between the native clock and JS delivery.
    const possibleAdvance = (elapsedMs: number) => (elapsedMs / 1000) * Math.max(1, rate) + 1;
    const previous = this.previous;
    if (previous) {
      const delta = seconds - previous.seconds;
      const elapsed = at - previous.at;
      if (delta < -0.5 || delta > possibleAdvance(elapsed)) {
        // A native scrub moves the baseline just like a seek from Spruce.
        this.restart();
      } else if (delta <= 0 || elapsed <= 0) {
        this.resetSamples();
      } else {
        this.advances++;
        this.advancingMs += Math.min(elapsed, delta * 1000 / Math.min(1, rate || 1));
        if (this.advances >= 2 && this.advancingMs >= MIN_PLAYBACK_SPAN_MS) {
          // An ignored pre-ready seek can still be playing from zero. Preserve its
          // one retry only while the clock could plausibly have started there.
          if (this.seekPhase === 'ready' || seconds > possibleAdvance(at - this.seekAt)) {
            this.seekPending = false;
          }
          this.measured = !this.seekPending;
          this.started = true;
          this.stopWatch();
          return;
        }
      }
    }
    this.previous = { seconds, at };
  }

  stopWatch(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.resetSamples();
  }

  cancel(): void {
    this.stopWatch();
    this.lifetime.abort();
  }
}
