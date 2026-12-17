/**
 * Which library feeds this device asks about, and what it keeps of the answers (ADR-047). A
 * feed whose only private sign is a token-shaped path is public on this device only with two
 * answers that agree:
 *
 * - Directory evidence of its exact address (`listedFeedAddress`), found by the app itself: the
 *   show was added from a directory row listing that address (its saved identity), or a
 *   directory search by the show's title (through the server's search proxy; the title only)
 *   returns that address. The server's word alone never makes a feed public.
 * - The server's answer, from its own copy of Podcast Index's catalog, asked by hash: only
 *   sha256 of the address leaves the device. The server reads the same list before it takes
 *   such a feed's episode under its feed key, so the two agree.
 *
 * Zero React Native / Expo imports so the rules stay unit-testable in Node.
 */

import { sha256Hex } from '../notes/notesModel';
import { classifyFeedShape, FeedAuthSettings } from './feedPrivacy';
import { listedFeedAddress } from './listedFeeds';
import { itunesIdOf, podcastGuidOf } from './podcastIndexClient';
import type { DirectoryShowIdentity } from './showIdentity';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** A listing is asked again after a week: the server rebuilds its list weekly. */
export const LISTED_RECHECK_MS = 7 * DAY_MS;
/** A miss is asked again after a day. */
export const UNLISTED_RECHECK_MS = DAY_MS;
/** A title search that found nothing is tried again after a week. */
export const EVIDENCE_RECHECK_MS = 7 * DAY_MS;
/** Title searches one refresh may make; the rest wait for the next refresh. */
export const MAX_TITLE_SEARCHES_PER_REFRESH = 5;
/** A saved map past this many entries is damage, not a library: it is read only this far. */
export const MAX_STORED_LISTINGS = 50_000;

/** What the server answered for one address: no answer (`error`) changes nothing. */
export type FeedListingAnswer = 'listed' | 'unlisted' | 'error';

/** What this device knows of one listing address. */
export interface FeedListingRecord {
  /** The server's last definite answer, and when it came. */
  listed?: boolean;
  checkedAt?: number;
  /** Directory evidence of this exact address, found by the app (a directory row, or a title search). */
  evidence?: boolean;
  /** When a title search last looked for it. */
  searchedAt?: number;
}

/** What this device knows, by listing address (`listedFeedAddress`). */
export type FeedListings = Readonly<Record<string, FeedListingRecord>>;

/** A library show as the candidates read it: its id, title, feed as subscribed, and saved login. */
export interface ListingShow {
  id?: string;
  title?: string;
  feedUrl: string;
  settings?: FeedAuthSettings;
}

/** One address to look into, with what can find evidence for it. */
export interface ListingCandidate {
  address: string;
  title: string;
  podcastId?: string;
}

/** What the server is sent for an address: sha256 of it, hex. */
export function listingHash(address: string): string {
  return sha256Hex(address);
}

/**
 * The library feeds this device looks into: those whose only private sign is the token-shaped
 * path (`classifyFeedShape`, a saved login counted) and that have a listing address. Each
 * address once, in library order.
 */
export function listingCandidates(shows: readonly ListingShow[]): ListingCandidate[] {
  const byAddress = new Map<string, ListingCandidate>();
  for (const show of shows) {
    if (classifyFeedShape(show.feedUrl, show.settings) !== 'path-token') continue;
    const address = listedFeedAddress(show.feedUrl);
    if (address && !byAddress.has(address)) byAddress.set(address, { address, title: show.title?.trim() ?? '', podcastId: show.id });
  }
  return [...byAddress.values()];
}

/** Whether a show's saved directory identity (an Apple id or a Podcasting 2.0 GUID) lists this exact address. */
export function identityLists(identity: DirectoryShowIdentity | undefined, address: string): boolean {
  if (!identity || !(itunesIdOf(identity.itunesId) || podcastGuidOf(identity.podcastGuid))) return false;
  return (identity.alternateFeedUrls ?? []).some((url) => listedFeedAddress(url) === address);
}

/** Whether a directory search's feed addresses include this exact one. */
export function searchLists(feedUrls: readonly string[], address: string): boolean {
  return feedUrls.some((url) => listedFeedAddress(url) === address);
}

/** Whether to search for evidence now: none found yet, and never looked or a miss aged out. */
export function isSearchDue(record: FeedListingRecord | undefined, nowMs: number): boolean {
  if (record?.evidence) return false;
  return record?.searchedAt === undefined || nowMs - record.searchedAt >= EVIDENCE_RECHECK_MS;
}

/** Whether to ask the server now: evidence found, and never asked or its answer aged out. */
export function isListingDue(record: FeedListingRecord | undefined, nowMs: number): boolean {
  if (!record?.evidence) return false;
  if (record.listed === undefined || record.checkedAt === undefined) return true;
  const recheckMs = record.listed ? LISTED_RECHECK_MS : UNLISTED_RECHECK_MS;
  return nowMs - record.checkedAt >= recheckMs;
}

/** The listings with the server's answer applied. An error keeps the last definite answer, so no key flips on it. */
export function applyListingAnswer(
  listings: FeedListings,
  address: string,
  answer: FeedListingAnswer,
  nowMs: number
): FeedListings {
  if (answer === 'error') return listings;
  return { ...listings, [address]: { ...listings[address], listed: answer === 'listed', checkedAt: nowMs } };
}

/** The listings with directory evidence applied: found, or (a search) not found at `nowMs`. */
export function applyEvidence(listings: FeedListings, address: string, found: boolean, nowMs: number): FeedListings {
  const record = listings[address] ?? {};
  if (found) return { ...listings, [address]: { ...record, evidence: true } };
  return { ...listings, [address]: { ...record, evidence: false, searchedAt: nowMs } };
}

/** Only the addresses of current library candidates: an unsubscribed show's answers go (review: Astra F14). */
export function keepOnly(listings: FeedListings, addresses: ReadonlySet<string>): FeedListings {
  const kept = Object.entries(listings).filter(([address]) => addresses.has(address));
  return kept.length === Object.keys(listings).length ? listings : Object.fromEntries(kept);
}

/** The addresses this device calls listed: directory evidence and the server's word, both. */
export function listedAddressesOf(listings: FeedListings): string[] {
  return Object.entries(listings)
    .filter(([, record]) => record.evidence === true && record.listed === true)
    .map(([address]) => address);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const optionalBoolean = (value: unknown) => (typeof value === 'boolean' ? value : undefined);
const optionalTime = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);

function storedRecord(address: string, value: unknown): FeedListingRecord | undefined {
  if (listedFeedAddress(address) !== address || !isPlainObject(value)) return undefined;
  const record: FeedListingRecord = {};
  const listed = optionalBoolean(value.listed);
  const checkedAt = optionalTime(value.checkedAt);
  if (listed !== undefined && checkedAt !== undefined) Object.assign(record, { listed, checkedAt });
  const evidence = optionalBoolean(value.evidence);
  if (evidence === true) record.evidence = true;
  const searchedAt = optionalTime(value.searchedAt);
  if (evidence === false && searchedAt !== undefined) Object.assign(record, { evidence: false, searchedAt });
  return Object.keys(record).length > 0 ? record : undefined;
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
  return Object.fromEntries(entries);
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
