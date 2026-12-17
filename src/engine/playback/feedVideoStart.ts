/** Startup safeguards for streamed feed video. No native dependencies. */
import { classifyFeedPrivacy } from '../discovery/feedPrivacy';
import type { Podcast } from '../../models/types';
import { acceptVideoEvent } from './playbackGuards';

const REDIRECT_TIMEOUT_MS = 2_500;
const REDIRECT_TTL_MS = 30_000;
const OPEN_TIMEOUT_MS = 10_000;
const PROGRESS_TIMEOUT_MS = 8_000;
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

/** All asynchronous work for a single video load belongs to this generation. */
export class FeedVideoStart {
  private readonly lifetime = new AbortController();
  readonly signal = this.lifetime.signal;
  sourceGeneration = 0;
  swapGeneration = 0;
  uri: string | null = null;
  expiresAt = Infinity;
  metadataMs = 0;
  streaming = false;
  failed = false;
  playSent = false;
  canResume = false;
  seekPending: boolean;
  seekIssued = false;
  started = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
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

  async replace(work: Promise<void>): Promise<void> {
    await untilCancelled(work, this.signal, this.streaming ? OPEN_TIMEOUT_MS : undefined);
  }

  seek(positionMs: number): void {
    this.positionMs = positionMs;
    this.seekPending = true;
    this.seekIssued = false;
    this.resetSamples();
  }

  private resetSamples(): void {
    this.previous = undefined;
    this.advancingMs = this.advances = 0;
  }

  /** After replacement, bound the swap itself. A confirmed swap gets its own full window. */
  watch(onTimeout: () => void): void {
    if (!this.streaming || this.started || !this.wantsPlay || this.timer !== undefined) return;
    this.timer = setTimeout(onTimeout, PROGRESS_TIMEOUT_MS);
  }

  /** Measure advancing playback time, excluding discontinuities and isolated seek jumps. */
  sample(seconds: number, rate: number): void {
    if (this.started || this.seekPending || !Number.isFinite(seconds)) return;
    const at = performance.now();
    const previous = this.previous;
    if (previous) {
      const delta = seconds - previous.seconds;
      const elapsed = at - previous.at;
      if (delta <= 0 || elapsed <= 0 || delta > (elapsed / 1000) * Math.max(1, rate) + 0.5) {
        this.resetSamples();
      } else {
        this.advances++;
        this.advancingMs += Math.min(elapsed, delta * 1000 / Math.min(1, rate || 1));
        if (this.advances >= 2 && this.advancingMs >= MIN_PLAYBACK_SPAN_MS) {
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
