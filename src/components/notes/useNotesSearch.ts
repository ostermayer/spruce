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
import { superSearchNoteHits } from '../../engine/search/superSearchNotes';
import { useSuperSearchTerms } from '../useSuperSearch';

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

  useEffect(() => () => searchScheduler.dispose(), [searchScheduler]);

  const hasCredits = hasUsableCredits(wallet);
  const readyNotes = useMemo(() => notes.filter((n) => n.status === 'ready'), [notes]);
  const bookmarksMap = useMemo(() => {
    void episodes;
    void podcasts;
    return collectEpisodeBookmarksMap();
  }, [episodes, podcasts]);

  const instantLocalHits = useMemo<NoteSearchHit[]>(() => {
    const trimmed = query.trim();
    if (!trimmed) return [];
    const spruceHits = searchNotesLocally(readyNotes, trimmed, {
      limit: 30,
      bookmarksByEpisodeKey: bookmarksMap,
    });
    const matchedPersonal = searchPersonalNotes(Object.values(personalNotes), trimmed);
    if (matchedPersonal.length === 0) return spruceHits;

    const seenKeys = new Set(spruceHits.map((h) => h.note.episodeKey));
    const remainingSlots = Math.max(0, 30 - spruceHits.length);
    const extra: NoteSearchHit[] = [];
    for (const p of matchedPersonal) {
      if (extra.length >= remainingSlots) break;
      if (seenKeys.has(p.episodeKey)) continue;
      seenKeys.add(p.episodeKey);
      const existingNote = notesByKey[p.episodeKey];
      extra.push({
        note: existingNote ?? personalNoteAsSearchEpisodeNote(p),
        score: 1,
        matchReason: 'Matched in My Notes',
        matchedQuote: personalNoteMatchSnippet(p, trimmed),
        source: 'local',
      });
    }
    return [...spruceHits, ...extra];
  }, [readyNotes, personalNotes, notesByKey, query, bookmarksMap]);

  const superSearchTerms = useSuperSearchTerms(
    query,
    !(preferences.aiSearchEnabled && hasCredits)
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
      const seq = ++searchSeqRef.current;
      if (paid) setIsAiSearching(true);
      try {
        const res = await searchNotes(trimmed, { forceLocalOnly: !paid });
        searchScheduler.settled(requestId, res.mode !== 'local');
        if (searchSeqRef.current === seq) setHybridResult(res);
      } catch {
        searchScheduler.settled(requestId, false);
      } finally {
        if (searchSeqRef.current === seq) setIsAiSearching(false);
      }
    },
    [searchNotes, searchScheduler]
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
    searchSeqRef.current += 1;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- scheduler owns query timers
    setIsAiSearching(false);
    setHybridResult((prev) => (trimmed && prev?.query === trimmed ? prev : null));
  }, [query, preferences.aiSearchEnabled, hasCredits, searchScheduler, startHybridSearch]);

  const isSearching = query.trim().length > 0;
  const activeHybridResult = useMemo<HybridSearchResult | null>(() => {
    const trimmed = query.trim();
    if (!trimmed) return null;
    return hybridResult && hybridResult.query === trimmed ? hybridResult : null;
  }, [query, hybridResult]);

  const activeSearchHits = useMemo<NoteSearchHit[]>(() => {
    if (!isSearching) return [];
    if (activeHybridResult && activeHybridResult.mode !== 'local') {
      return activeHybridResult.hits;
    }
    const direct = activeHybridResult?.hits ?? instantLocalHits;
    return appendRelated(direct, superSearchHits, (hit) => hit.note.id).map((t) => t.item);
  }, [isSearching, activeHybridResult, instantLocalHits, superSearchHits]);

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
