/**
 * Keeps the listed feed addresses (`listedFeeds.ts`) current (ADR-047). Saved answers go into
 * the rule at launch, before any episode key is made. A refresh looks into the library's
 * candidates (`listingCandidates`): first directory evidence (a saved directory row, else a
 * title search, at most MAX_TITLE_SEARCHES_PER_REFRESH a refresh), then, for those with
 * evidence, the server's answer by hash, in batches. One refresh at a time; a refresh with
 * nothing to do never waits for another.
 *
 * A saved map that cannot be read is read again before the next question and never saved over;
 * an answer whose save failed is saved again with the next refresh. The storage, the requests
 * and the clock are injected, so Node tests run it with fakes.
 */

import {
  applyEvidence,
  applyListingAnswer,
  FeedListingAnswer,
  FeedListings,
  identityLists,
  isListingDue,
  isSearchDue,
  keepOnly,
  listedAddressesOf,
  listingCandidates,
  ListingCandidate,
  listingHash,
  ListingShow,
  MAX_TITLE_SEARCHES_PER_REFRESH,
  parseStoredFeedListings,
  searchLists,
} from './feedListing';
import { setListedFeedAddresses } from './listedFeeds';
import type { DirectoryShowIdentity } from './showIdentity';

/** After a failed question, it is asked again no sooner than this (on a foreground or refresh). */
export const LISTING_RETRY_MS = 5 * 60_000;
/** Hashes sent in one request; the server takes at most 100. */
export const LISTING_BATCH_SIZE = 100;

export interface FeedListingServiceDeps {
  /** The saved answers, raw (`parseStoredFeedListings` reads them); rejects on a failed read. */
  load(): Promise<unknown>;
  save(listings: FeedListings): Promise<void>;
  /** Asks the server about up to LISTING_BATCH_SIZE hashes: one answer per hash, in order. */
  ask(hashes: readonly string[]): Promise<FeedListingAnswer[]>;
  /** A directory search by a show's title: the feed addresses it returned, or null when it failed. */
  search(title: string): Promise<string[] | null>;
  now(): number;
}

type Identities = Readonly<Record<string, DirectoryShowIdentity>>;

export interface FeedListingService {
  load(): Promise<void>;
  /**
   * Looks into the due candidates among `shows`. `wholeLibrary`: `shows` is the whole library,
   * so the answers of shows no longer in it are forgotten.
   */
  refresh(shows: readonly ListingShow[], identities?: Identities, options?: { wholeLibrary?: boolean }): Promise<void>;
}

export function createFeedListingService(deps: FeedListingServiceDeps): FeedListingService {
  let listings: FeedListings = {};
  let loaded = false;
  let dirty = false;
  let running: Promise<void> | null = null;
  const retryAt = new Map<string, number>();

  const install = () => setListedFeedAddresses(listedAddressesOf(listings));
  const hasRowEvidence = (identities: Identities, podcastId: string | undefined, address: string) =>
    Boolean(podcastId) && identityLists(identities[podcastId as string], address);
  const canTry = (key: string, nowMs: number) => nowMs >= (retryAt.get(key) ?? 0);

  function update(next: FeedListings): void {
    if (next === listings) return;
    listings = next;
    dirty = true;
  }

  async function load(): Promise<void> {
    try {
      // Answers heard while the read failed stay over the saved ones.
      listings = { ...parseStoredFeedListings(await deps.load()), ...listings };
      loaded = true;
    } catch {
      // Unread, the saved answers stay as they are: nothing is saved over them until a read works.
    }
    install();
  }

  async function saveIfDirty(): Promise<void> {
    if (!dirty || !loaded) return;
    try {
      await deps.save(listings);
      dirty = false;
    } catch {
      // Kept dirty: the next refresh saves again (review: Astra F15).
    }
  }

  /** Directory evidence first: a saved directory row costs nothing, a title search goes to the proxy. */
  async function findEvidence(candidates: readonly ListingCandidate[], identities: Identities): Promise<void> {
    let searches = 0;
    for (const { address, title, podcastId } of candidates) {
      const nowMs = deps.now();
      if (listings[address]?.evidence) continue;
      if (hasRowEvidence(identities, podcastId, address)) {
        update(applyEvidence(listings, address, true, nowMs));
        continue;
      }
      if (!isSearchDue(listings[address], nowMs)) continue;
      if (!title || searches >= MAX_TITLE_SEARCHES_PER_REFRESH || !canTry(`search:${address}`, nowMs)) continue;
      searches += 1;
      const found = await deps.search(title).catch(() => null);
      if (found === null) retryAt.set(`search:${address}`, deps.now() + LISTING_RETRY_MS);
      else update(applyEvidence(listings, address, searchLists(found, address), deps.now()));
    }
  }

  async function askBatch(addresses: readonly string[]): Promise<void> {
    const answers = await deps.ask(addresses.map(listingHash)).catch(() => addresses.map((): FeedListingAnswer => 'error'));
    const nowMs = deps.now();
    addresses.forEach((address, i) => {
      const answer = answers[i] ?? 'error';
      if (answer === 'error') retryAt.set(`ask:${address}`, nowMs + LISTING_RETRY_MS);
      else retryAt.delete(`ask:${address}`);
      update(applyListingAnswer(listings, address, answer, nowMs));
    });
  }

  /** The candidates with work due now: evidence to note or look for, or an answer to ask for. */
  function dueWork(candidates: readonly ListingCandidate[], identities: Identities): ListingCandidate[] {
    const nowMs = deps.now();
    return candidates.filter(({ address, podcastId, title }) => {
      const record = listings[address];
      if (!record?.evidence && hasRowEvidence(identities, podcastId, address)) return true;
      if (title && isSearchDue(record, nowMs) && canTry(`search:${address}`, nowMs)) return true;
      return isListingDue(record, nowMs) && canTry(`ask:${address}`, nowMs);
    });
  }

  async function run(shows: readonly ListingShow[], identities: Identities, wholeLibrary: boolean): Promise<void> {
    if (!loaded) await load();
    const candidates = listingCandidates(shows);
    if (wholeLibrary) update(keepOnly(listings, new Set(candidates.map((c) => c.address))));
    await findEvidence(candidates, identities);
    const due = candidates.filter(({ address }) => isListingDue(listings[address], deps.now()) && canTry(`ask:${address}`, deps.now()));
    for (let start = 0; start < due.length; start += LISTING_BATCH_SIZE) {
      await askBatch(due.slice(start, start + LISTING_BATCH_SIZE).map((c) => c.address));
    }
    install();
    await saveIfDirty();
  }

  function refresh(shows: readonly ListingShow[], identities: Identities = {}, options: { wholeLibrary?: boolean } = {}): Promise<void> {
    const wholeLibrary = Boolean(options.wholeLibrary);
    const candidates = listingCandidates(shows);
    // A show with nothing to look into never waits for another refresh (review: Astra F19); a
    // save that failed is tried again unless a refresh running now will.
    if (!wholeLibrary && dueWork(candidates, identities).length === 0) return running ? Promise.resolve() : saveIfDirty();
    if (running) return running.then(() => refresh(shows, identities, options));
    running = run(shows, identities, wholeLibrary).finally(() => {
      running = null;
    });
    return running;
  }

  return { load, refresh };
}
