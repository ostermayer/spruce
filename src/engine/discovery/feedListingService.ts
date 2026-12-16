/**
 * Keeps the listed feed addresses (`listedFeeds.ts`) current (ADR-047): saved answers go into
 * the rule at launch, before any episode key is made, and the library's candidates
 * (`listingCandidates`) are asked about when due, one at a time. The storage, the question and
 * the clock are injected, so Node tests run it with fakes.
 */

import {
  applyListingAnswer,
  FeedListingAnswer,
  FeedListings,
  isListingDue,
  listedAddressesOf,
  listingCandidates,
  ListingShow,
  parseStoredFeedListings,
} from './feedListing';
import { setListedFeedAddresses } from './listedFeeds';
import { DirectoryShowIdentity } from './showIdentity';

/** After a failed question, the address is asked again no sooner than this. */
export const LISTING_RETRY_MS = 5 * 60_000;

export interface FeedListingServiceDeps {
  /** The saved answers, raw (`parseStoredFeedListings` reads them); rejects on a failed read. */
  load(): Promise<unknown>;
  save(listings: FeedListings): Promise<void>;
  /** Asks the server's directory proxy about one canonical address. */
  ask(address: string): Promise<FeedListingAnswer>;
  now(): number;
}

export interface FeedListingService {
  load(): Promise<void>;
  refresh(shows: readonly ListingShow[], identities: Readonly<Record<string, DirectoryShowIdentity>>): Promise<void>;
}

export function createFeedListingService(deps: FeedListingServiceDeps): FeedListingService {
  let listings: FeedListings = {};
  let loaded = false;
  let running: Promise<void> | null = null;
  const retryAt = new Map<string, number>();

  const install = () => setListedFeedAddresses(listedAddressesOf(listings));

  async function load(): Promise<void> {
    try {
      listings = parseStoredFeedListings(await deps.load());
      loaded = true;
    } catch {
      // Unread, the saved answers stay as they are: nothing is saved over them this session.
    }
    install();
  }

  function isDue(address: string, nowMs: number): boolean {
    return isListingDue(listings[address], nowMs) && nowMs >= (retryAt.get(address) ?? 0);
  }

  async function askAll(addresses: readonly string[]): Promise<void> {
    let changed = false;
    for (const address of addresses) {
      const answer = await deps.ask(address).catch((): FeedListingAnswer => 'error');
      const nowMs = deps.now();
      if (answer === 'error') retryAt.set(address, nowMs + LISTING_RETRY_MS);
      else retryAt.delete(address);
      const next = applyListingAnswer(listings, address, answer, nowMs);
      changed ||= next !== listings;
      listings = next;
      install();
    }
    if (changed && loaded) await deps.save(listings).catch(() => {});
  }

  /** Asks about every due candidate, one refresh at a time: a later one waits, then asks what is still due. */
  function refresh(
    shows: readonly ListingShow[],
    identities: Readonly<Record<string, DirectoryShowIdentity>>
  ): Promise<void> {
    if (running) return running.then(() => refresh(shows, identities));
    const due = listingCandidates(shows, identities).filter((address) => isDue(address, deps.now()));
    if (due.length === 0) return Promise.resolve();
    running = askAll(due).finally(() => {
      running = null;
    });
    return running;
  }

  return { load, refresh };
}
