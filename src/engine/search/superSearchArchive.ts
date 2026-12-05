/**
 * Super Search for the Archive: the Archive's own offline matches for the typed query,
 * plus episodes that match only a related term. Related episodes join their show (after
 * its direct matches) or add the show after every direct show, so each show still has
 * one section; `relatedEpisodeKeys` lets a row say "Super Search".
 *
 * Pure (no React Native or Expo imports).
 */

import { ArchivedEpisodeItem } from '../notes/notesModel';
import {
  ArchiveSearchMatch,
  ArchiveShow,
  searchArchive,
  searchTerms,
} from '../notes/archiveShows';

export interface ArchiveSuperSearchResult {
  matches: ArchiveSearchMatch[];
  /** Episodes listed only because of a Super Search term. */
  relatedEpisodeKeys: ReadonlySet<string>;
}

type RelatedByShow = Map<string, { show: ArchiveShow; episodes: ArchivedEpisodeItem[] }>;

function collectRelated(
  shows: readonly ArchiveShow[],
  terms: readonly string[],
  listed: Set<string>
): RelatedByShow {
  const byShow: RelatedByShow = new Map();
  for (const term of terms) {
    if (searchTerms(term).length === 0) continue;
    for (const match of searchArchive(shows, term)) {
      const fresh = match.episodes.filter((item) => !listed.has(item.episodeKey));
      if (fresh.length === 0) continue;
      for (const item of fresh) listed.add(item.episodeKey);
      const group = byShow.get(match.show.key) ?? { show: match.show, episodes: [] };
      group.episodes.push(...fresh);
      byShow.set(match.show.key, group);
    }
  }
  return byShow;
}

export function searchArchiveWithSuperSearch(
  shows: readonly ArchiveShow[],
  query: string,
  terms: readonly string[]
): ArchiveSuperSearchResult {
  const direct = searchArchive(shows, query);
  if (searchTerms(query).length === 0 || terms.length === 0) {
    return { matches: direct, relatedEpisodeKeys: new Set() };
  }
  const listed = new Set(direct.flatMap((match) => match.episodes.map((item) => item.episodeKey)));
  const related = collectRelated(shows, terms, listed);
  const matches: ArchiveSearchMatch[] = direct.map((match) => ({
    show: match.show,
    episodes: [...match.episodes, ...(related.get(match.show.key)?.episodes ?? [])],
  }));
  const directShows = new Set(direct.map((match) => match.show.key));
  for (const [key, group] of related) if (!directShows.has(key)) matches.push(group);
  const relatedEpisodeKeys = new Set(
    [...related.values()].flatMap((group) => group.episodes.map((item) => item.episodeKey))
  );
  return { matches, relatedEpisodeKeys };
}
