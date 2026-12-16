/** Startup safeguards for streamed feed video. No native dependencies. */
import { classifyFeedPrivacy } from '../discovery/feedPrivacy';
import type { Podcast } from '../../models/types';

const REDIRECT_TIMEOUT_MS = 2_500;
const START_TIMEOUT_MS = 10_000;
const remainingMs = (startedAt: number) => Math.max(0, START_TIMEOUT_MS - (performance.now() - startedAt));
const PROGRESS_TIMEOUT_MS = 8_000;
export const VIDEO_START_ERROR = 'Video is unavailable for streaming right now. Please try again.';

/**
 * A Libsyn video behind tracking redirects can repeat the whole chain for each AVPlayer
 * range request. Resolve once per play. Never keep an expiring destination in the library
 * or send credentials on a preflight. HEAD cannot download a multi-GB file.
 */
export async function resolveFeedVideoUri(uri: string, podcast: Podcast | undefined): Promise<string> {
  if (
    !podcast || classifyFeedPrivacy(podcast.feedUrl, podcast.settings) ||
    !/^https:\/\/[a-z0-9.-]+\/[^?#]*\/traffic\.libsyn\.com\/[^?#]+\.mp4(?:[?#]|$)/i.test(uri)
  ) return uri;

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<string>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve(uri);
      }, REDIRECT_TIMEOUT_MS);
    });
    const head = fetch(uri, { method: 'HEAD', credentials: 'omit', signal: controller.signal }).then((res) => {
      if (!res.ok || !/^https:\/\/content\.libsyn\.com\//i.test(res.url)) return uri;
      return /^video\/mp4(?:;|$)/i.test(res.headers.get('content-type') ?? '') ? res.url : uri;
    });
    return await Promise.race([head, timeout]);
  } catch {
    return uri;
  } finally {
    clearTimeout(timer);
  }
}

/** Even the asynchronous replacement can hang before the controller has a source to watch. */
export async function withVideoLoadDeadline(replace: Promise<void>, startedAt: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(VIDEO_START_ERROR)), remainingMs(startedAt));
    });
    await Promise.race([replace, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** A play request, first frame or jump to a resume point alone does not prove playback. */
export class FeedVideoStart {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private previousTime: number | undefined;
  private waiting = false;

  reset(streaming: boolean): void {
    this.cancel();
    this.waiting = streaming;
  }

  get pending(): boolean {
    return this.waiting;
  }

  watch(onTimeout: () => void, startedAt = performance.now()): void {
    if (!this.waiting || this.timer !== undefined) return;
    this.timer = setTimeout(() => {
      this.cancel();
      onTimeout();
    }, Math.min(PROGRESS_TIMEOUT_MS, remainingMs(startedAt)));
  }

  sample(seconds: number): void {
    if (this.timer === undefined || !Number.isFinite(seconds)) return;
    const previous = this.previousTime;
    this.previousTime = seconds;
    // The slowest time updates are 1 s apart in the background. Exclude large seek jumps.
    if (previous !== undefined && seconds > previous && seconds - previous <= 5) this.reset(false);
  }

  cancel(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.previousTime = undefined;
  }
}
