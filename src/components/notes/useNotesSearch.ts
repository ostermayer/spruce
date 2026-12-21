import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { usePineStore } from '../../store/usePineStore';
import {
  collectEpisodeBookmarksMap,
  EpisodeNote,
  hasUsableCredits,
  HybridSearchResult,
  NoteSearchHit,
  searchNotesLocally,
  usePineNotesStore,
} from '../../engine/notes/notesService';
import { HybridSearchScheduler } from '../../engine/notes/hybridSearchScheduler';
import {
  personalNoteAsSearchEpisodeNote,
  personalNoteMatchSnippet,
  searchPersonalNotes,
} from '../../engine/notes/personalNotes';
import { appendRelated } from '../../engine/search/localSearch';
import { canSuperSearchAddMatches } from '../../engine/search/superSearch';
import { superSearchNoteHits } from '../../engine/search/superSearchNotes';
import { useSuperSearchTerms } from '../useSuperSearch';

/** Merges local `My Notes` matches alongside Spruce/AI hits without duplicating episode keys. */
export function mergePersonalSearchHits(
  primaryHits: readonly NoteSearchHit[],
  personalHits: readonly NoteSearchHit[],
  limit = 30
): NoteSearchHit[] {
  if (personalHits.length === 0) return [...primaryHits];
  const seenKeys = new Set(primaryHits.map((h) => h.note.episodeKey));
  const out = [...primaryHits];
  const maxPersonalExtra = Math.max(10, limit - primaryHits.length);
  let added = 0;
  for (const hit of personalHits) {
    if (added >= maxPersonalExtra) break;
    if (seenKeys.has(hit.note.episodeKey)) continue;
    seenKeys.add(hit.note.episodeKey);
    out.push(hit);
    added += 1;
  }
  return out;
}

/** Encapsulates instant local search, Super Search, and paid AI hybrid search for Notes. */
export function useNotesSearch(notes: EpisodeNote[]) {
  const episodes = usePineStore((s) => s.episodes);
  const podcasts = usePineStore((s) => s.podcasts);
  const wallet = usePineNotesStore((s) => s.wallet);
  const preferences = usePineNotesStore((s) => s.preferences);
  const personalNotes = usePineNotesStore((s) => s.personalNotes);
  const notesByKey = usePineNotesStore((s) => s.notesByKey);
  const searchNotes = usePineNotesStore((s) => s.searchNotes);

  const [query, setQuery] = useState('');
  const [hybridResult, setHybridResult] = useState<HybridSearchResult | null>(null);
  const [isAiSearching, setIsAiSearching] = useState(false);

  const searchSeqRef = useRef(0);
  const abortControllerRef = useRef<AbortController | null>(null);
  const abortActiveSearch = useCallback(() => {
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
  }, []);
  const searchScheduler = useMemo(
    () =>
      new HybridSearchScheduler({
        canRunPaid: () => {
          const state = usePineNotesStore.getState();
          return state.preferences.aiSearchEnabled && hasUsableCredits(state.wallet);
        },
      }),
    []
  );

  useEffect(
    () => () => {
      abortActiveSearch();
      searchScheduler.dispose();
    },
    [abortActiveSearch, searchScheduler]
  );

  const hasCredits = hasUsableCredits(wallet);
  const readyNotes = useMemo(() => notes.filter((n) => n.status === 'ready'), [notes]);
  const bookmarksMap = useMemo(() => {
    void episodes;
    void podcasts;
    return collectEpisodeBookmarksMap();
  }, [episodes, podcasts]);

  const personalLocalHits = useMemo<NoteSearchHit[]>(() => {
    const trimmed = query.trim();
    if (!trimmed) return [];
    const matchedPersonal = searchPersonalNotes(Object.values(personalNotes), trimmed);
    return matchedPersonal.map((p) => {
      const existingNote = notesByKey[p.episodeKey];
      return {
        note: existingNote ?? personalNoteAsSearchEpisodeNote(p),
        score: 1,
        matchReason: 'Matched in My Notes',
        matchedQuote: personalNoteMatchSnippet(p, trimmed),
        source: 'local',
      };
    });
  }, [personalNotes, notesByKey, query]);

  const spruceLocalHits = useMemo<NoteSearchHit[]>(() => {
    const trimmed = query.trim();
    if (!trimmed) return [];
    return searchNotesLocally(readyNotes, trimmed, {
      limit: 30,
      bookmarksByEpisodeKey: bookmarksMap,
    });
  }, [readyNotes, query, bookmarksMap]);

  const instantLocalHits = useMemo<NoteSearchHit[]>(
    () => mergePersonalSearchHits(spruceLocalHits, personalLocalHits, 30),
    [spruceLocalHits, personalLocalHits]
  );

  const superSearchTerms = useSuperSearchTerms(
    query,
    !(preferences.aiSearchEnabled && hasCredits) &&
      canSuperSearchAddMatches(readyNotes.length, spruceLocalHits.length)
  );
  const superSearchHits = useMemo(
    () =>
      superSearchNoteHits(
        readyNotes,
        query.trim(),
        superSearchTerms,
        instantLocalHits,
        bookmarksMap
      ),
    [readyNotes, query, superSearchTerms, instantLocalHits, bookmarksMap]
  );

  const runHybridSearch = useCallback(
    async (trimmed: string, paid: boolean, requestId: number) => {
      abortActiveSearch();
      const controller = new AbortController();
      abortControllerRef.current = controller;
      const seq = ++searchSeqRef.current;
      if (paid) setIsAiSearching(true);
      try {
        const res = await searchNotes(trimmed, {
          forceLocalOnly: !paid,
          signal: controller.signal,
        });
        if (controller.signal.aborted) {
          searchScheduler.settled(requestId, false);
          return;
        }
        searchScheduler.settled(requestId, res.mode !== 'local');
        if (searchSeqRef.current === seq) setHybridResult(res);
      } catch {
        searchScheduler.settled(requestId, false);
      } finally {
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null;
        }
        if (searchSeqRef.current === seq) setIsAiSearching(false);
      }
    },
    [abortActiveSearch, searchNotes, searchScheduler]
  );

  const startHybridSearch = useCallback(
    (trimmed: string, paid: boolean, requestId: number) => {
      runHybridSearch(trimmed, paid, requestId).catch(() => {});
    },
    [runHybridSearch]
  );

  const handleVoiceTranscript = useCallback(
    (text: string, isFinal: boolean) => {
      if (isFinal) searchScheduler.voiceFinal(text, startHybridSearch);
      else searchScheduler.voicePartial(text);
      setQuery(text);
    },
    [searchScheduler, startHybridSearch]
  );

  const handleQueryEdit = useCallback(
    (text: string) => {
      searchScheduler.keyboardEdit(text);
      setQuery(text);
    },
    [searchScheduler]
  );

  useEffect(() => {
    const trimmed = query.trim();
    if (searchScheduler.queryChanged(trimmed, startHybridSearch) === 'keep') return;
    abortActiveSearch();
    searchSeqRef.current += 1;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- scheduler owns query timers
    setIsAiSearching(false);
    setHybridResult((prev) => (trimmed && prev?.query === trimmed ? prev : null));
  }, [query, preferences.aiSearchEnabled, hasCredits, searchScheduler, startHybridSearch, abortActiveSearch]);

  const isSearching = query.trim().length > 0;
  const activeHybridResult = useMemo<HybridSearchResult | null>(() => {
    const trimmed = query.trim();
    if (!trimmed) return null;
    return hybridResult && hybridResult.query === trimmed ? hybridResult : null;
  }, [query, hybridResult]);

  const activeSearchHits = useMemo<NoteSearchHit[]>(() => {
    if (!isSearching) return [];
    if (activeHybridResult && activeHybridResult.mode !== 'local') {
      return mergePersonalSearchHits(activeHybridResult.hits, personalLocalHits, 30);
    }
    const direct = activeHybridResult
      ? mergePersonalSearchHits(activeHybridResult.hits, personalLocalHits, 30)
      : instantLocalHits;
    return appendRelated(direct, superSearchHits, (hit) => hit.note.episodeKey).map((t) => t.item);
  }, [isSearching, activeHybridResult, instantLocalHits, personalLocalHits, superSearchHits]);

  const activeAllTopics = useMemo<string[]>(() => {
    if (!isSearching) return [];
    if (activeHybridResult?.allTopicsCovered && activeHybridResult.allTopicsCovered.length > 0) {
      return activeHybridResult.allTopicsCovered;
    }
    const seen = new Set<string>();
    const out: string[] = [];
    for (const hit of activeSearchHits) {
      for (const topic of hit.topicsCovered ?? []) {
        const key = topic.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          out.push(topic);
        }
      }
    }
    return out.slice(0, 12);
  }, [isSearching, activeHybridResult, activeSearchHits]);

  return {
    query,
    isSearching,
    isAiSearching,
    activeHybridResult,
    activeSearchHits,
    activeAllTopics,
    handleQueryEdit,
    handleVoiceTranscript,
  };
}
