import { useCallback, useMemo, useState } from 'react';
import { Episode, Podcast } from '../../models/types';
import { ArchivedEpisodeItem } from '../../engine/notes/notesService';
import { ArchiveShow, groupArchiveShows, recentlyArchived, searchArchive, searchTerms } from '../../engine/notes/archiveShows';
import { canSuperSearchAddMatches } from '../../engine/search/superSearch';
import { searchArchiveWithSuperSearch } from '../../engine/search/superSearchArchive';
import {
  allShows,
  anyShowExpanded,
  expandShow,
  initialShowExpansion,
  isShowExpanded,
  ShowExpansion,
  toggleShow,
} from '../../engine/notes/archiveBrowseState';
import { indexLibraryEpisodesByArchiveKey } from '../../engine/notes/archiveRestore';
import { libraryShowsForCopies } from '../../engine/notes/archiveLibrary';
import { useSuperSearchTerms } from '../useSuperSearch';

const RECENTLY_ARCHIVED_COUNT = 5;

export interface ArchiveSection {
  key: string;
  show: ArchiveShow;
  matchCount: number;
  expanded: boolean;
  /** The show's matching episodes while it is open; empty while it is closed. */
  data: readonly ArchivedEpisodeItem[];
  /** The first episode found only through Super Search; a marker goes above it. */
  firstRelatedKey?: string;
}

/** Open and closed shows outlive the screen for the rest of the session. */
let sessionExpansion: ShowExpansion | null = null;

function useShowExpansion(totalEpisodes: number, query: string) {
  const [browse, setBrowse] = useState<ShowExpansion | null>(sessionExpansion);
  // A search opens every result; closing one lasts until the query changes.
  const [search, setSearch] = useState({ query: '', state: allShows(true) });
  const isSearching = searchTerms(query).length > 0;
  const current = isSearching
    ? search.query === query
      ? search.state
      : allShows(true)
    : (browse ?? initialShowExpansion(totalEpisodes));
  const update = useCallback(
    (change: (state: ShowExpansion) => ShowExpansion) => {
      const next = change(current);
      if (isSearching) {
        setSearch({ query, state: next });
      } else {
        sessionExpansion = next;
        setBrowse(next);
      }
    },
    [current, isSearching, query]
  );
  return { current, update, isSearching };
}

export function useArchiveBrowser(
  items: readonly ArchivedEpisodeItem[],
  podcasts: readonly Podcast[],
  episodes: readonly Episode[]
) {
  const [query, setQuery] = useState('');
  const shows = useMemo(() => groupArchiveShows(items, podcasts), [items, podcasts]);
  const directArchiveMatches = useMemo(() => searchArchive(shows, query), [shows, query]);
  const directArchiveCount = useMemo(
    () => directArchiveMatches.reduce((sum, m) => sum + m.episodes.length, 0),
    [directArchiveMatches]
  );
  // Offline, with Super Search off, or when the list is empty / already fully matched, skip expansion.
  const superSearchTerms = useSuperSearchTerms(
    query,
    canSuperSearchAddMatches(items.length, directArchiveCount)
  );
  const { matches, relatedEpisodeKeys } = useMemo(
    () =>
      superSearchTerms.length > 0
        ? searchArchiveWithSuperSearch(shows, query, superSearchTerms)
        : { matches: directArchiveMatches, relatedEpisodeKeys: new Set<string>() },
    [shows, query, superSearchTerms, directArchiveMatches]
  );
  const expansion = useShowExpansion(items.length, query);
  const { current, update } = expansion;

  const sections = useMemo<ArchiveSection[]>(
    () =>
      matches.map(({ show, episodes: matched }) => {
        const expanded = isShowExpanded(current, show.key);
        const firstRelatedKey = matched.find((it) => relatedEpisodeKeys.has(it.episodeKey))?.episodeKey;
        return {
          key: show.key,
          show,
          matchCount: matched.length,
          expanded,
          data: expanded ? matched : [],
          firstRelatedKey,
        };
      }),
    [matches, relatedEpisodeKeys, current]
  );

  const showByEpisodeKey = useMemo(() => {
    const map = new Map<string, ArchiveShow>();
    for (const show of shows) for (const it of show.episodes) map.set(it.episodeKey, show);
    return map;
  }, [shows]);

  const recent = useMemo(
    () => (items.length > RECENTLY_ARCHIVED_COUNT ? recentlyArchived(items, RECENTLY_ARCHIVED_COUNT) : []),
    [items]
  );

  // Keys are hashed in JS, so only library shows that may hold a row on screen (open, or in
  // Recently Archived) are indexed: the row's own show, or one its feed or title ties it to.
  // A copy archived before its show's feed moved still finds its library episode.
  const indexedShowIds = useMemo(() => {
    const onScreen = [...sections.flatMap((s) => (s.expanded ? s.show.episodes : [])), ...recent];
    const ids = onScreen.map((it) => showByEpisodeKey.get(it.episodeKey)?.podcastId);
    for (const podcast of libraryShowsForCopies(onScreen, podcasts)) ids.push(podcast.id);
    return [...new Set(ids.filter((id): id is string => Boolean(id)))].sort().join('\n');
  }, [sections, recent, showByEpisodeKey, podcasts]);
  const libraryIndex = useMemo(
    () => indexLibraryEpisodesByArchiveKey(podcasts, episodes, new Set(indexedShowIds.split('\n')), items),
    [podcasts, episodes, indexedShowIds, items]
  );

  const visibleKeys = useMemo(() => sections.map((s) => s.key), [sections]);
  return {
    query,
    setQuery,
    isSearching: expansion.isSearching,
    shows,
    sections,
    recent,
    showByEpisodeKey,
    libraryIndex,
    anyExpanded: anyShowExpanded(current, visibleKeys),
    toggleShow: useCallback((key: string) => update((s) => toggleShow(s, key)), [update]),
    setAllExpanded: useCallback((expanded: boolean) => update(() => allShows(expanded)), [update]),
    expandShow: useCallback((key: string) => update((s) => expandShow(s, key)), [update]),
  };
}
