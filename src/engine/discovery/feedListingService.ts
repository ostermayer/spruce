/**
 * Keeps the listed feed addresses (`listedFeeds.ts`) current (ADR-047): saved answers go into
 * the rule at launch, before any episode key is made, and the library's candidates
 * (`listingCandidates`) are asked about when due, by hash, in batches, one refresh at a time. A
 * failed read of the saved answers is tried again on the next refresh, and nothing is saved over
 * them until it succeeds. The storage, the question and the clock are injected, so Node tests
 * run it with fakes.
 */

import {
  applyListingAnswer,
  FeedListingAnswer,
  FeedListings,
  isListingDue,
  listedAddressesOf,
  listingCandidates,
  listingHash,
  ListingShow,
  parseStoredFeedListings,
} from './feedListing';
import { setListedFeedAddresses } from './listedFeeds';

/** After a failed question, the address is asked again no sooner than this (on a foreground or refresh). */
export const LISTING_RETRY_MS = 5 * 60_000;
/** Hashes sent in one request; the server takes at most 100. */
export const LISTING_BATCH_SIZE = 100;

export interface FeedListingServiceDeps {
  /** The saved answers, raw (`parseStoredFeedListings` reads them); rejects on a failed read. */
  load(): Promise<unknown>;
  save(listings: FeedListings): Promise<void>;
  /** Asks the server about up to LISTING_BATCH_SIZE hashes: one answer per hash, in order. */
  ask(hashes: readonly string[]): Promise<FeedListingAnswer[]>;
  now(): number;
}

export interface FeedListingService {
  load(): Promise<void>;
  refresh(shows: readonly ListingShow[]): Promise<void>;
}

export function createFeedListingService(deps: FeedListingServiceDeps): FeedListingService {
  let listings: FeedListings = {};
  let loaded = false;
  let running: Promise<void> | null = null;
  const retryAt = new Map<string, number>();

  const install = () => setListedFeedAddresses(listedAddressesOf(listings));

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

  function isDue(address: string, nowMs: number): boolean {
    return isListingDue(listings[address], nowMs) && nowMs >= (retryAt.get(address) ?? 0);
  }

  async function askBatch(addresses: readonly string[]): Promise<boolean> {
    const answers = await deps.ask(addresses.map(listingHash)).catch(() => addresses.map((): FeedListingAnswer => 'error'));
    const nowMs = deps.now();
    let changed = false;
    addresses.forEach((address, i) => {
      const answer = answers[i] ?? 'error';
      if (answer === 'error') retryAt.set(address, nowMs + LISTING_RETRY_MS);
      else retryAt.delete(address);
      const next = applyListingAnswer(listings, address, answer, nowMs);
      changed ||= next !== listings;
      listings = next;
    });
    install();
    return changed;
  }

  async function askAll(addresses: readonly string[]): Promise<void> {
    if (!loaded) await load();
    let changed = false;
    for (let start = 0; start < addresses.length; start += LISTING_BATCH_SIZE) {
      changed = (await askBatch(addresses.slice(start, start + LISTING_BATCH_SIZE))) || changed;
    }
    if (changed && loaded) await deps.save(listings).catch(() => {});
  }

  /** Asks about every due candidate, one refresh at a time: a later one waits, then asks what is still due. */
  function refresh(shows: readonly ListingShow[]): Promise<void> {
    if (running) return running.then(() => refresh(shows));
    const due = listingCandidates(shows).filter((address) => isDue(address, deps.now()));
    if (due.length === 0) return Promise.resolve();
    running = askAll(due).finally(() => {
      running = null;
    });
    return running;
  }

  return { load, refresh };
}
