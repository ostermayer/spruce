/**
 * Which library feeds this device asks Podcast Index about, and what it keeps of the answers
 * (ADR-047). A feed that only a token-shaped path makes private is public where Podcast Index
 * lists it at that exact address; the server asks Podcast Index the same question before it
 * takes such a feed's episode under its feed key, so the two agree.
 *
 * Asking sends the feed's address, so only a show added from a directory row that listed this
 * exact address is asked about (its saved identity, `savedShowIdentities.ts`): its address is
 * already public. A show added by its address is never asked about, as its token may be a
 * subscriber's secret, and keeps the shape rule.
 *
 * Zero React Native / Expo imports so the rules stay unit-testable in Node.
 */

import { classifyFeedShape, FeedAuthSettings } from './feedPrivacy';
import { listedFeedAddress } from './listedFeeds';
import { itunesIdOf, podcastGuidOf } from './podcastIndexClient';
import { DirectoryShowIdentity } from './showIdentity';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** A listing is asked again after this long; the server keeps its own answer as long. */
export const LISTED_RECHECK_MS = 30 * DAY_MS;
/** A miss is asked again after a day, as the server's. */
export const UNLISTED_RECHECK_MS = DAY_MS;
/** One per show added from a directory, with room for shows since removed. */
export const MAX_FEED_LISTINGS = 500;

/** What Podcast Index answered for one address: no answer (`error`) changes nothing. */
export type FeedListingAnswer = 'listed' | 'unlisted' | 'error';

/** A definite answer, as this device keeps it. */
export interface FeedListingRecord {
  listed: boolean;
  checkedAt: number;
}

/** Definite answers by canonical address (`listedFeedAddress`). */
export type FeedListings = Readonly<Record<string, FeedListingRecord>>;

/** A library show as the candidates read it: its feed as subscribed, and its saved login. */
export interface ListingShow {
  id: string;
  feedUrl: string;
  settings?: FeedAuthSettings;
}

function hasDirectoryIds(identity: DirectoryShowIdentity): boolean {
  return Boolean(itunesIdOf(identity.itunesId) || podcastGuidOf(identity.podcastGuid));
}

/** The show's address, when a directory row that listed exactly it was saved for the show. */
function candidateAddress(show: ListingShow, identity: DirectoryShowIdentity | undefined): string {
  if (!identity || !hasDirectoryIds(identity)) return '';
  if (classifyFeedShape(show.feedUrl, show.settings) !== 'path-token') return '';
  const address = listedFeedAddress(show.feedUrl);
  const rowAddresses = (identity.alternateFeedUrls ?? []).map(listedFeedAddress);
  return address && rowAddresses.includes(address) ? address : '';
}

/**
 * The canonical addresses this device may ask about: library feeds that only a token-shaped
 * path makes private, with no saved login, whose saved directory identity (an Apple id or a
 * Podcasting 2.0 GUID) lists that exact address. Each once, in library order.
 */
export function listingCandidates(
  shows: readonly ListingShow[],
  identities: Readonly<Record<string, DirectoryShowIdentity>>
): string[] {
  const addresses = shows.map((show) => candidateAddress(show, identities[show.id])).filter(Boolean);
  return [...new Set(addresses)];
}

/** Whether an address is due to be asked: never asked, or its answer has aged out. */
export function isListingDue(record: FeedListingRecord | undefined, nowMs: number): boolean {
  if (!record) return true;
  const recheckMs = record.listed ? LISTED_RECHECK_MS : UNLISTED_RECHECK_MS;
  return nowMs - record.checkedAt >= recheckMs;
}

/** The listings with one answer applied. An error keeps the last definite answer, so no key flips on it. */
export function applyListingAnswer(
  listings: FeedListings,
  address: string,
  answer: FeedListingAnswer,
  nowMs: number
): FeedListings {
  if (answer === 'error') return listings;
  return boundedListings({ ...listings, [address]: { listed: answer === 'listed', checkedAt: nowMs } });
}

/** The addresses Podcast Index last said it lists. */
export function listedAddressesOf(listings: FeedListings): string[] {
  return Object.entries(listings)
    .filter(([, record]) => record.listed)
    .map(([address]) => address);
}

/** The newest MAX_FEED_LISTINGS answers. */
function boundedListings(listings: Record<string, FeedListingRecord>): FeedListings {
  const entries = Object.entries(listings);
  if (entries.length <= MAX_FEED_LISTINGS) return listings;
  const newest = entries.sort(([, a], [, b]) => b.checkedAt - a.checkedAt).slice(0, MAX_FEED_LISTINGS);
  return Object.fromEntries(newest);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function storedRecord(address: string, value: unknown): FeedListingRecord | undefined {
  if (listedFeedAddress(address) !== address || !isPlainObject(value)) return undefined;
  const { listed, checkedAt } = value;
  if (typeof listed !== 'boolean' || typeof checkedAt !== 'number' || !Number.isFinite(checkedAt)) return undefined;
  return { listed, checkedAt };
}

/** A saved map, read as untrusted: well-formed canonical entries only, at most MAX_FEED_LISTINGS. */
export function parseStoredFeedListings(raw: unknown): FeedListings {
  if (!isPlainObject(raw)) return {};
  const entries = Object.entries(raw).flatMap(([address, value]) => {
    const record = storedRecord(address, value);
    return record ? [[address, record] as const] : [];
  });
  // `fromEntries` defines each key as data, so no saved key can reach the object's prototype.
  return boundedListings(Object.fromEntries(entries));
}

/**
 * What the server's directory proxy (`/directory/byfeedurl`) answered: `listed` only when Podcast
 * Index lists the feed at exactly this address, `unlisted` when it lists none or another, and
 * `error` when the proxy could not ask (an older server answers a miss so too: asked again later).
 */
export function readListingAnswer(body: unknown, address: string): FeedListingAnswer {
  if (!isPlainObject(body) || body.available !== true) return 'error';
  const feed = Array.isArray(body.feed) ? body.feed[0] : body.feed;
  const listedAt = isPlainObject(feed) && typeof feed.url === 'string' ? feed.url : '';
  return listedAt && listedFeedAddress(listedAt) === address ? 'listed' : 'unlisted';
}
