/**
 * Which library feeds this device asks about, and what it keeps of the answers (ADR-047). A
 * feed that only a token-shaped path makes private is public where Podcast Index lists it at
 * that exact address (`listedFeedAddress`). The server keeps its own copy of Podcast Index's
 * catalog and answers by hash: only sha256 of the address leaves the device, never the address,
 * so every library feed whose one private sign is its token path is asked about, however it was
 * added (search, address, backup, sync). The server reads the same list before it takes such a
 * feed's episode under its feed key, so the two agree.
 *
 * Zero React Native / Expo imports so the rules stay unit-testable in Node.
 */

import { sha256Hex } from '../notes/notesModel';
import { classifyFeedShape, FeedAuthSettings } from './feedPrivacy';
import { listedFeedAddress } from './listedFeeds';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** A listing is asked again after a week: the server rebuilds its list weekly. */
export const LISTED_RECHECK_MS = 7 * DAY_MS;
/** A miss is asked again after a day. */
export const UNLISTED_RECHECK_MS = DAY_MS;
/** Misses kept, the newest first. A listing is never dropped for room: that would re-key notes. */
export const MAX_UNLISTED_RECORDS = 2_000;
/** A saved map past this many entries is damage, not a library: it is read only this far. */
export const MAX_STORED_LISTINGS = 50_000;

/** What the server answered for one address: no answer (`error`) changes nothing. */
export type FeedListingAnswer = 'listed' | 'unlisted' | 'error';

/** A definite answer, as this device keeps it. */
export interface FeedListingRecord {
  listed: boolean;
  checkedAt: number;
}

/** Definite answers by listing address (`listedFeedAddress`). */
export type FeedListings = Readonly<Record<string, FeedListingRecord>>;

/** A library show as the candidates read it: its feed as subscribed, and its saved login. */
export interface ListingShow {
  feedUrl: string;
  settings?: FeedAuthSettings;
}

/** What the server is sent for an address: sha256 of it, hex. */
export function listingHash(address: string): string {
  return sha256Hex(address);
}

/**
 * The listing addresses this device asks about: library feeds whose only private sign is the
 * token-shaped path (`classifyFeedShape`, a saved login counted). Each once, in library order.
 */
export function listingCandidates(shows: readonly ListingShow[]): string[] {
  const addresses = shows
    .filter((show) => classifyFeedShape(show.feedUrl, show.settings) === 'path-token')
    .map((show) => listedFeedAddress(show.feedUrl))
    .filter(Boolean);
  return [...new Set(addresses)];
}

/** Whether an address is due to be asked: never asked, or its answer has aged out. */
export function isListingDue(record: FeedListingRecord | undefined, nowMs: number): boolean {
  if (!record) return true;
  const recheckMs = record.listed ? LISTED_RECHECK_MS : UNLISTED_RECHECK_MS;
  return nowMs - record.checkedAt >= recheckMs;
}

/** Every listing, and the newest MAX_UNLISTED_RECORDS misses. */
function boundedListings(listings: Record<string, FeedListingRecord>): FeedListings {
  const entries = Object.entries(listings);
  const misses = entries.filter(([, record]) => !record.listed);
  if (misses.length <= MAX_UNLISTED_RECORDS) return listings;
  const keptMisses = misses.sort(([, a], [, b]) => b.checkedAt - a.checkedAt).slice(0, MAX_UNLISTED_RECORDS);
  return Object.fromEntries([...entries.filter(([, record]) => record.listed), ...keptMisses]);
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

/** The addresses the server last said it lists. */
export function listedAddressesOf(listings: FeedListings): string[] {
  return Object.entries(listings)
    .filter(([, record]) => record.listed)
    .map(([address]) => address);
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

/** A saved map, read as untrusted: well-formed entries under their listing address only. */
export function parseStoredFeedListings(raw: unknown): FeedListings {
  if (!isPlainObject(raw)) return {};
  const entries = Object.entries(raw)
    .slice(0, MAX_STORED_LISTINGS)
    .flatMap(([address, value]) => {
      const record = storedRecord(address, value);
      return record ? [[address, record] as const] : [];
    });
  // `fromEntries` defines each key as data, so no saved key can reach the object's prototype.
  return boundedListings(Object.fromEntries(entries));
}

/**
 * The server's answer to one batch (`/directory/listed`): one answer per hash sent, in order,
 * or `error` for all when it could not answer (its list not built yet, a limit, a bad reply).
 */
export function readListingAnswers(body: unknown, count: number): FeedListingAnswer[] {
  const listed = isPlainObject(body) ? body.listed : undefined;
  if (!Array.isArray(listed) || listed.length !== count || !listed.every((flag) => typeof flag === 'boolean')) {
    return Array<FeedListingAnswer>(count).fill('error');
  }
  return listed.map((flag): FeedListingAnswer => (flag ? 'listed' : 'unlisted'));
}
