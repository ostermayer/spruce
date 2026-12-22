# Module: search (offline matcher and Super Search)

Files:
- `src/engine/search/localSearch.ts`: the offline matcher every search box uses (pure).
- `src/engine/search/superSearch.ts`: Super Search client: request rules, cache, debounce (pure).
- `src/engine/search/superSearchNotes.ts`, `superSearchArchive.ts`, `directorySearch.ts`: per-screen helpers (pure).
- `src/components/useSuperSearch.ts`: React hooks (`useSuperSearchTerms`, `useSuperSearchAvailable`, `useDeviceOffline`, `loadSuperSearchTerms`).
- `src/components/SuperSearchDivider.tsx`: the "Super Search" header above related results.
- Server: route `POST /api/notes/search/expand` on the private notes server (see [backend.md](backend.md)).

Decision record: [ADR-024](../decisions.md).

## Purpose

All search works offline. When the device is online and Super Search is on, the server adds a few related words (synonyms, other spellings, related topics, the people or shows the words likely mean), and the app shows the extra matches below the direct ones. Only the words the user typed leave the phone.

## Offline matcher (`localSearch.ts`)

- **Normalization.** `foldCharacters` decomposes Unicode (NFKD, only on non-ASCII runs), drops accents, lower-cases, folds `ß æ œ ø ł đ ð þ ı`, turns curly quotes into `'` and every dash into `-`. `normalizeSearchText` also drops apostrophes ("don't" = "dont") and turns punctuation and emoji into spaces. Character ranges are explicit (no `\p{…}`), so Hermes parses them.
- **Matching.** Every query word must match somewhere: a whole word (1.0), a word start (0.75), or inside a word (0.4) for words of 3+ characters (`MIN_INFIX_TOKEN_CHARS`), so "ai" never matches "said".
- **Ranking.** Field weights title 3, author or show 2, description 1 (`FIELD_WEIGHTS`). Bonus when the title starts with the query and when the whole phrase appears. Ties keep the caller's order. `order: 'original'` keeps the caller's order (sorted lists, transcripts).
- **Related terms.** `extraTerms` (Super Search) add matches flagged `related: true`; they always come after every direct match. A term equal to the query is ignored.
- **Speed.** Descriptions are cut at 2,000 characters and markup is stripped. `createSearcher(fieldsOf)` caches normalized fields per item object in a `WeakMap`, and `createContextualSearcher(contextKeyOf, fieldsOf)` caches per item alongside a derived context string (such as a show title) so searchers stay at module scope even when fields depend on a lookup map. `searchPrepared` avoids per-miss array allocations when `related` is empty.

API: `createSearcher`, `createContextualSearcher`, `splitHits`, `appendRelated`, `normalizeSearchText`, `foldCharacters`, `tokenizeQuery`.

The Notes search keeps its own BM25 ranking (`searchNotesLocally` in `notesModel.ts`), with date phrases and guest filters; its tokenizer now runs `foldCharacters` first, so accents and curly apostrophes match there too. Each note's tokens are prepared once per note object (`WeakMap`), scoring walks distinct tokens, and snippet/transcript/topic extraction runs only on the top `limit` winners after slicing (default 30), so typing does not re-tokenize every matching transcript. The option `relatedOnly` returns only notes that match no typed word (the Super Search tier).

## Super Search client (`superSearch.ts`, `useSuperSearch.ts`)

| Rule | Value |
|---|---|
| Sent | `POST {EXPO_PUBLIC_NOTES_API_URL}/search/expand` with body `{"q": "<typed text>"}` and no other field or credential |
| Runs when | setting `superSearch` on, device not offline (`expo-network` `useNetworkState`, via `isNetworkDefinitelyOffline`), query has 3+ letters or digits and at most 100 characters, and (on local list screens) `canSuperSearchAddMatches(listLength, directMatchCount)` is true (list non-empty and not every item already matches directly; Notes search passes the uncapped direct-match count via `selectLocalNoteHits` while keeping the 30-item display cap; ADR-056) |
| Debounce | 350 ms (`SUPER_SEARCH_DEBOUNCE_MS`); a newer query aborts the older request |
| In-flight dedupe | `SuperSearchClient.load()` shares one in-flight request per query key across overlapping callers (joining an existing in-flight entry even while `pausedUntilMs` blocks new fetches); when the last waiter aborts, the entry is removed synchronously before aborting the upstream fetch so a replacement query never joins an aborted request, and aborted runs never write cache or pause state (ADR-056) |
| Timeout | 2.5 s (`SUPER_SEARCH_TIMEOUT_MS`); local results never wait for it |
| Cache | in memory, 50 queries (LRU), shared by every search box; keyed with case and accents folded but punctuation kept ("C++" and "C#" differ) |
| Answer check | at most 8 distinct terms of at most 40 characters, none equal to the query |
| 404, 405, 501, 503 | pause requests for 10 minutes while the service is unavailable |
| 429 | no more requests for `Retry-After` (default 60 s) |
| Anything else | no related terms this time; nothing shown to the user |

`useSuperSearchTerms(query, active)` returns the terms for the current query only (never a previous query's), or none. `loadSuperSearchTerms(query, signal)` is the undebounced form for a submitted search (Add tab).

## Search boxes

| Box | Offline | Online with Super Search |
|---|---|---|
| Podcasts tab (`(tabs)/podcasts.tsx`) | Matcher on title and author; Unplayed and Played/Empty keep the user's sort | Shows matched only by related terms in a "Super Search" section at the end. Off in Edit mode |
| Show episodes (`podcast/[id].tsx`) | Matcher on title and description inside the Unplayed / All / Downloaded tab, in the show's sort order | Related episodes listed below a "Super Search" header. Counts and the bulk actions (mark, delete, download visible) use direct matches only |
| Notes list (`(tabs)/notes.tsx`) | `searchNotesLocally` as before | Notes matched only through related terms come after the direct hits, with "Super Search • …" in their match reason. Off while the paid "Ask Your Notes" AI search can run (AI on and credits left); that path is unchanged |
| Notes capture picker (`CaptureEpisodePicker.tsx`, `capturePickerModel.ts`) | Module-scoped `createContextualSearcher` on episode and show title with `useDeferredValue` and an O(N) bounded top-60 scan (`selectTopCaptureEpisodes`) | None |
| Transcript find (`note/[id].tsx`) | Matcher on segment text and speaker, transcript order | None |
| Add tab search (`(tabs)/add.tsx`) | Matching library shows first, then matching directory rows seen this session (charts and searches, `recentDirectoryRows`, 300 rows), with the note "You're offline. Showing shows you already have and recent results." The media filter applies to both (a library show counts as video when it has a video episode). When every directory fails while online, the same results with "Can't reach the podcast directory. …" instead of an error alert. When the directories answer with nothing, the same local results without a note | Directory search as before, then one more directory search for the top related term (15 rows, same media filter), de-duplicated by show identity and listed below a "Super Search" header |
| Archive (`settings/archive.tsx`, `components/archive/useArchiveBrowser.ts`) | The Archive's own `searchArchive` | `searchArchiveWithSuperSearch(shows, query, terms)` adds related episodes to their show (after the direct ones) or adds the show after every direct show, gated by `canSuperSearchAddMatches`, and returns `relatedEpisodeKeys` for a row marker |

The "Super Search" header (`SuperSearchDivider`) is one accessibility header: "Super Search. Related to your search".

## Setting

Settings → Search → **Super Search** (`GlobalSettings.superSearch`, default on). Older saved settings and backups without the key load as on, because settings merge over `DEFAULT_GLOBAL_SETTINGS`. Footer: "Super Search finds related shows and episodes when you're online. Only the words you type are sent to spruceapp.fm. Your library never leaves your phone."

## Privacy and the App Store privacy label

- The app sends only the typed search text. Never library contents, notes, archive items, titles, device ids or the credit key.
- The service does not log search text or write it to disk. It discards raw text after responding and can reuse related terms from memory for up to 10 minutes.
- Searches carry no account or credential and are never used for tracking.
- Apple counts data as "collected" only when it is kept longer than needed to answer the request in real time. Super Search text is answered in real time and not stored, so it is not "collected" for the App Privacy label. The short answer cache holds terms related to the text, not the text; the owner should confirm this reading when filling in the label. The privacy policy should still say that search words go to spruceapp.fm when Super Search is on, and how to turn it off.
- The Add tab's second directory search sends the top related term to the same directories as the typed text (Apple, fyyd, the Spruce directory proxy). It is derived only from the typed words.

## Tests

`src/engine/__tests__/search.test.ts`: normalization, matching and ranking, related tiering, markup and length limits, per-item caching, `appendRelated`; Super Search request rules, answer validation, the request body (only `q`), 404/429/5xx/network/timeout outcomes, cache LRU and pauses, debounce and abort; Add tab offline results and merge; notes related hits and accent folding; Archive tiering.

## Limits

- Remembered directory rows last for the app session only.
- Show-episode and Podcasts-tab search keep the list's sort order; they do not rank by score.
- The Archive integration needs the three-line hook change described above.
