# Notes Library (Folders and Tree) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the Notes tab's flat card list with a notes library of show folders: a Folders grid (the default) and a Tree view, both drawn from one tested model. Move the `.md` files into one folder per show.

**Architecture:**
- Two pure, Node-tested modules:
  - `notesLibrary.ts`: grouping, order, counts and search.
  - `noteFilePaths.ts`: folder names, file names and the move plan.
- The Notes tab becomes an Expo Router Stack (`notes/index`, `notes/show/[show]`, `notes/processing`).
- The UI is built from small components in `src/components/notes/`, extracted from the 2,395-line `src/app/(tabs)/notes.tsx`.
- `notesStorage.ts` keeps the file I/O thin. A one-time move at launch puts existing files into show folders.

**Tech Stack:** Expo SDK 58, React Native 0.88, Expo Router, `expo-file-system` (`File`, `Directory`, `Paths`), zustand stores, `node --test` on `tsc`-compiled pure modules.

**Spec:** `doc/specs/2026-12-09-notes-library-design.md`. Approved by the owner on 2026-12-10. Read it first; this plan argues from it.

## Global Constraints

- **Expo APIs:** read the major version of `expo` in `package.json`. Fetch `https://docs.expo.dev/versions/v58.0.0/` and the Expo Router docs (`https://docs.expo.dev/router/introduction.md`) before writing any router or file-system code. Never trust remembered Expo APIs (`AGENTS.md`).
- **Platforms:** iOS and Android ship the same features (ADR-036). Check every screen on both.
- **Fonts:** native system fonts only. Leave `fontFamily` unset; use `PINE_TYPOGRAPHY` sizes and weights; use `fontVariant: ['tabular-nums']` for counts and dates; no manual negative `letterSpacing`.
- **Copy:** the word "Obsidian" must not appear in any new or moved UI text. Use ".md" or "Markdown".
- **Code size:** functions under 30 lines; new files under 300 lines; `src/app/(tabs)/notes.tsx` is deleted at the end (its parts move out).
- **Privacy:** a private note (a show saved with a login) keeps its feed and audio URLs out of files and shares, as today (`withLibraryPrivacy`, `isPrivateNoteSource`).
- **Native folders:** never create or edit `ios/` or `android/`.
- **Done means:**
  - `./node_modules/.bin/tsc --noEmit`, `npx expo lint` and `npm test` pass;
  - each new test file is added to `tsconfig.test.json` `include` **and** to the `test` script in `package.json`, which lists compiled files one by one.
- **Git:**
  - Work on the branch `release/1.0.1` in the worktree `/Volumes/WT/worktrees/spruce/release-1.0.1`. The My Notes plan and the 1.0.1 release plan continue on the same branch.
  - Commit as the repo's configured user.
  - Never add `Co-Authored-By`, `Claude-Session` or "Generated with" trailers.
  - Never push.

## Review Focus

1. **A note whose show has no feed URL and no title** (an old or imported note): it must land in one "Unknown show" folder in both views and on disk, never crash, and never vanish. → Task 1 and Task 2 tests.
2. **The move at launch interrupted halfway** (the app killed after some files moved): every note must still open and share on the next launch, and a second run must finish the rest without duplicating files. → Task 2 move-plan tests and the Task 3 manual check.
3. **Two notes that map to the same new file name** in one folder (same date and same episode title, different episode keys): neither may overwrite the other. → Task 2 test, plus the existing episode-key collision check in Task 3.
4. **A very long or hostile show title** (slashes, `..`, emoji, 300 characters, only punctuation): the folder name must be safe, non-empty and at most 80 characters, and must never escape `pine_notes/`. → Task 2 tests.
5. **Search typed while the tree has open folders**: results replace the view. Clearing the search restores the same open folders. → Task 5 manual check, with the open set kept in screen state.

---

### Task 0: Branch and worktree

- [ ] **Step 1:** In `/Users/Dan/spruce podcast player`, on `release/1.0.0-app-store`, run `git status`. Commit the pending changes as one local commit, "Move server docs to spruce-server; add 1.0.1 specs and plans". The pending changes are: the doc updates, `AGENTS.md`, `package.json`, the og-image and favicon fix, `workers/__tests__/pear-sync.test.mjs`, `doc/specs/` and `doc/plans/`. Do not push. If `git status` shows anything else, stop and ask the owner.
- [ ] **Step 1b:** Run `git worktree add /Volumes/WT/worktrees/spruce/release-1.0.1 -b release/1.0.1 HEAD`. Check that `doc/specs/2026-12-09-notes-library-design.md` is in the worktree.
- [ ] **Step 2:** In the worktree, run `npm ci`. Then run `npm test`. Expected: all pass (817 tests on 2026-12-10).

### Task 1: The library model (`notesLibrary.ts`)

**Files:**
- Create: `src/engine/notes/notesLibrary.ts`.
- Modify: `src/engine/notes/archiveShows.ts`. Export a shared show matcher (below), and make `groupArchiveShows` use it with no change in behavior.
- Test: `src/engine/__tests__/notesLibrary.test.ts`.
- Modify: `tsconfig.test.json` and `package.json`, to add the module and the test.

**Interfaces:**
- **Produces, in `archiveShows.ts`:**
  - `export interface ShowSource { feedUrl?: string; podcastTitle?: string }`
  - `export function indexLibraryShows(podcasts: readonly Podcast[]): LibraryShows`, the existing private function, now exported along with `LibraryShows`.
  - `export function libraryShowKey(source: ShowSource, library: LibraryShows): { key: string; podcast?: Podcast }`. This is today's `libraryShowFor` plus `showKeyFor`, generalized from `ArchivedEpisodeItem` to `ShowSource`. It keeps the same key strings (`show:<id>`, the feed prefix, the title prefix, `UNKNOWN_SHOW_KEY`).
- **Produces, in `notesLibrary.ts`:**
  - `export interface LibraryShow { key: string; title: string; artworkUrl?: string; podcastId?: string; noteCount: number; lastActivityAt: number; notes: EpisodeNote[] }`
  - `export function noteActivityAt(note: EpisodeNote): number`: `note.listenedAt || note.createdAt`.
  - `export function buildNotesLibrary(notes: readonly EpisodeNote[], podcasts: readonly Podcast[]): LibraryShow[]`
  - `export function searchNotesLibrary(shows: readonly LibraryShow[], query: string): EpisodeNote[]`. This is local text matching on episode title, show title, summary and tags, using `foldForSearch`. It does not replace the hybrid search; Task 5 uses it only for instant results while the hybrid search runs.
- **Rules, from the spec:**
  - A show's title and artwork come from the subscription when one matches, otherwise from the newest note's `podcastTitle` and `artworkUrl`. An empty title becomes `UNKNOWN_SHOW_TITLE`.
  - Shows are ordered by `lastActivityAt` (the highest `noteActivityAt`) newest first, ties broken by key.
  - Notes within a show are ordered by `publishedAt` newest first, ties broken by `episodeKey`.
  - All statuses are included.

- [ ] **Step 1: Write the failing tests** in `notesLibrary.test.ts`:
  - `groups two notes of one subscribed feed under show:<id>`: http and https feed URLs of the same show give one show with `noteCount` 2.
  - `keeps an unsubscribed show's notes together by feed`.
  - `falls back to the title, then to Unknown show`.
  - `uses the subscription's title and artwork over the note's`.
  - `orders shows by latest activity and notes by publish date`. Fixture: show A has a note listened yesterday; show B has a note created today and none listened. B comes first. Within A, the episode published in 2025 comes before the one published in 2024.
  - `includes failed and processing notes`.
  - `searchNotesLibrary matches folded text in titles, summary and tags`, for example the query `cafe` matching `Café`.
  - `builds 1,000 notes in under 50 ms`. Use a measured `performance.now()` budget.
  - `archive grouping is unchanged`: rerun an existing `groupArchiveShows` fixture through the refactor and get the same keys and order.
- [ ] **Step 2:** Run `npm test`. Expected: FAIL, the module is missing.
- [ ] **Step 3:** Implement the interfaces above.
- [ ] **Step 4:** Run `npm test`. Expected: PASS, with the existing archive tests unchanged.
- [ ] **Step 5:** Commit: "Add the notes library model shared by the folder and tree views".

### Task 2: File paths and the move plan (`noteFilePaths.ts`)

**Files:**
- Create: `src/engine/notes/noteFilePaths.ts`.
- Test: `src/engine/__tests__/noteFilePaths.test.ts`.
- Modify: `tsconfig.test.json` and `package.json`.

**Interfaces:**
- **Produces:**
  - `export const MAX_SHOW_FOLDER_CHARS = 80`
  - `export const UNKNOWN_SHOW_FOLDER = 'Unknown show'`
  - `export function showFolderName(title: string | undefined): string`. It removes `< > : " / \ | ? *`, control characters and leading or trailing dots and spaces, collapses whitespace, and cuts to 80 characters. An empty result becomes `UNKNOWN_SHOW_FOLDER`. `.` and `..` are never returned.
  - `export function noteFileName(note: Pick<EpisodeNote, 'publishedAt' | 'episodeTitle'>): string`: `<YYYY-MM-DD> <episode>.md`. It cleans the title as `buildObsidianFilename` does today, with the episode part capped at 100 characters.
  - `export function relativeNotePath(folder: string, file: string): string`: `${folder}/${file}`.
  - `export function splitNotePath(stored: string): { folder?: string; file: string }`. A stored name without `/` is a legacy flat file.
  - `export function folderForNewNote(note: EpisodeNote, others: readonly EpisodeNote[]): string`. It reuses the folder of another note with the same `feedIdentity(feedUrl)` that already has a foldered `localMdFilename`. Otherwise it uses `showFolderName(note.podcastTitle)`. If a note of a **different** feed identity already uses that folder name, it appends ` (2)`, ` (3)` and so on until free.
  - `export interface NoteFileMove { episodeKey: string; from: string; to: string }`
  - `export function planNoteFileMoves(notes: readonly EpisodeNote[]): NoteFileMove[]`. One move per note whose `localMdFilename` is a legacy flat name. The target is `folderForNewNote` plus `noteFileName`, computed against the notes as they will be after the earlier moves in the same plan. Two targets in one folder that collide get ` (2)` before `.md`. Notes already in folders get no move.

- [ ] **Step 1: Write the failing tests:**
  - `showFolderName strips path characters and never returns . or ..`: inputs `a/b`, `..`, `...`, `  .hidden.  `, `<>`, a 300-character title, and `🎙️ Show`. Expected: `a b`, `Unknown show`, `Unknown show`, `hidden`, `Unknown show`, length 80, and the emoji kept.
  - `noteFileName uses the publish date and the cleaned episode title`.
  - `splitNotePath reads legacy and foldered names`.
  - `folderForNewNote joins the folder of the same feed even after a title change`.
  - `folderForNewNote suffixes a different feed with the same title`: `Daily (2)`.
  - `planNoteFileMoves moves only legacy files and is empty on a second run`: apply the plan's `to` values to the fixture's `localMdFilename`, plan again, and expect `[]`.
  - `planNoteFileMoves gives distinct targets to two notes with the same date and title`.
  - `a half-applied plan resumes without duplicates`: apply the first half, plan again, and the remaining moves equal the second half.
- [ ] **Step 2:** Run `npm test`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm test`. Expected: PASS.
- [ ] **Step 5:** Commit: "Plan note files in one folder per show".

### Task 3: Storage on show folders, and the one-time move

**Files:**
- Modify: `src/engine/notes/notesStorage.ts`:
  - `writeNoteMarkdownFile`, `ensureNoteMarkdownFile`, `deleteNoteMarkdownFile`, `syncAllReadyNotesToMarkdownFiles`;
  - add `moveLegacyNoteFiles`.
- Modify: `src/engine/notes/notesService.ts`. In `initializeNotes`, after `set({ initialized: true, ... })`, run the move once in the background. Errors are logged and ignored; they never block the tab.

**Interfaces:**
- **Consumes:** Task 2's `splitNotePath`, `relativeNotePath`, `folderForNewNote`, `noteFileName` and `planNoteFileMoves`.
- **Produces:**
  - `writeNoteMarkdownFile(note, bookmarks?, others?: readonly EpisodeNote[])`. A note without `localMdFilename` gets `relativeNotePath(folderForNewNote(note, others ?? []), noteFileName(note))`. The returned `filename` is that relative path. The existing episode-key collision check (`resolveUniqueObsidianFilename`) still runs, inside the target folder.
  - `export async function moveLegacyNoteFiles(notes: EpisodeNote[], save: (note: EpisodeNote) => Promise<void>): Promise<number>`. For each planned move, it:
    1. creates the folder;
    2. skips the move when the target already exists **and** holds the same episode key; that counts as moved;
    3. moves the file;
    4. only then saves the note with the new `localMdFilename`.
    It returns the number of notes updated. A missing source file is skipped: `ensureNoteMarkdownFile` rewrites it on the next open.
  - `deleteNoteMarkdownFile(stored)` also deletes the show folder when it is empty afterwards.
- [ ] **Step 1:** Implement the functions above. They are thin `expo-file-system` code over the Task 2 planner; there is no Node test because Expo's file system does not load in Node.
- [ ] **Step 2:** Run `./node_modules/.bin/tsc --noEmit`, `npx expo lint` and `npm test`. Expected: all pass.
- [ ] **Step 3:** Manual check on the iOS simulator:
  1. Install the current release build's app data with 3 or more notes across 2 shows (use the existing 1.0.0 dev build, capture 3 notes, then install this branch's dev build).
  2. Launch. Notes open and share. In the app container, `Documents/pine_notes/` holds show folders and no flat `.md` files. Find the container with `xcrun simctl get_app_container booted com.spruceapp.player data`.
  3. Kill the app during launch once, relaunch, and confirm there are no duplicates.
  Put the simulator data under `/Volumes/WT/scratch/spruce/notes-library`.
- [ ] **Step 4:** Commit: "Store note files in show folders and move existing ones once".

### Task 4: The view preference

**Files:**
- Modify: `src/engine/notes/notesModel.ts`:
  - `NotesPreferences` gets `libraryView: NotesLibraryView`;
  - `DEFAULT_NOTES_PREFERENCES` gets `libraryView: 'folders'`;
  - `resolveStoredNotesPreferences` fills `'folders'` when the stored value is missing or not one of the two.
- Test: `src/engine/__tests__/notes.test.ts`.

**Interfaces:**
- **Produces:** `export type NotesLibraryView = 'folders' | 'tree'`. It is saved through the existing `updatePreferences`.
- [ ] **Step 1: Write the failing tests:**
  - `stored preferences without libraryView read as folders`;
  - `an unknown libraryView reads as folders`;
  - `tree survives a save and load round trip`.
- [ ] **Step 2:** Run `npm test`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm test`. Expected: PASS.
- [ ] **Step 5:** Commit: "Remember the notes library view".

### Task 5: Split `notes.tsx` and add the library screens

**Files:**
- Delete: `src/app/(tabs)/notes.tsx`.
- Create, routes:
  - `src/app/(tabs)/notes/_layout.tsx`: a Stack. The tab keeps the name `notes`; check the `<Tabs.Screen name="notes">` in `src/app/(tabs)/_layout.tsx` still resolves.
  - `src/app/(tabs)/notes/index.tsx`: header, search, and the chosen view.
  - `src/app/(tabs)/notes/show/[show].tsx`: one folder. The `show` param is the `LibraryShow.key`, URI-encoded.
  - `src/app/(tabs)/notes/processing.tsx`: notes that are queued, processing, waiting for credits or failed, grouped in that order, with Retry and the backfill action.
- Create, components in `src/components/notes/`, each under 300 lines:
  - **`NotesHeader.tsx`:** the view switch, the search field with voice search, the processing row, and the existing credits bar, unchanged in behavior. The ≤ $1.00 credits rule ships with the separate Credits & Spending item, not here.
  - **`NotesSearchResults.tsx`:** today's `renderSearchHitCard`, the AI answer card and clip playback, moved as they are.
  - **`NotesFolderGrid.tsx`.**
  - **`NotesTree.tsx`.**
  - **`NoteDocumentRow.tsx`.**
  - **`CaptureEpisodePicker.tsx`:** today's capture modal, moved as it is.
  - **`BackfillPrompt.tsx`:** today's queued-episodes modal, moved as it is.
  - **`useNotesLibrary.ts`:** a hook returning `{ shows: LibraryShow[], counts: NotesStatusCounts }` from the stores, memoized on `notes` and `podcasts`.
  - **`useNoteActions.ts`:** today's `retryFailedNote`, `exportNoteMarkdown` (renamed `shareNoteMarkdown`), play or redownload, and the delete flow, shared by every screen.

**Interfaces:**
- **Consumes:**
  - Task 1's `buildNotesLibrary`, `searchNotesLibrary` and `LibraryShow`;
  - Task 4's `libraryView`;
  - the store's `deleteNote(episodeKey)`, `retryNote` and `captureEpisodeNow`;
  - `SwipeToDeleteRow` (`enabled`, `actionLabel`, `actionIcon`, `onAction`, `children`);
  - `PodcastArtwork` (`uri`, `title`, `size`, `radius`, `theme`).
- **Produces:**
  - `NoteDocumentRow({ note, theme, onOpen, onShare, onDelete })`;
  - `NotesFolderGrid({ shows, theme, onOpenShow })`;
  - `NotesTree({ shows, theme, openKeys, onToggleShow, onOpenNote, ... })`. `openKeys` is held in `index.tsx` state.
- **Calls fixed here:**
  - A document row shows the publish date, the episode title, the duration, and a status pill when the note is not ready (reuse `StatusPill`).
  - Tapping a row pushes `/note/<id>`.
  - **Swipe** reveals **Delete**, which asks for confirmation first.
  - **Share** is a share icon button on the row, as the export button is on today's card. The existing swipe row has a single action, so share stays a button.
  - Both are also accessibility actions on the row.
  - **Grid columns:** `Math.max(2, Math.floor(width / 160))`. Use 2 when the font scale is above 1.35.
  - **Empty states:**
    - no notes: today's empty state and capture button, with the word "Obsidian" removed;
    - a show with no notes after a delete: it disappears from the views;
    - processing with nothing in it: the row is hidden.
- [ ] **Step 1:** Fetch the Expo Router v58 docs for a Stack nested in a Tabs layout. Note the exact layout pattern in the commit message body.
- [ ] **Step 2:** Move the existing pieces into their components with no behavior change. Run `tsc --noEmit` and `npx expo lint`. Expected: clean.
- [ ] **Step 3:** Build the routes and the new components.
- [ ] **Step 4:** Run `tsc --noEmit`, `npx expo lint` and `npm test`. Expected: clean, all pass.
- [ ] **Step 5:** Manual check on the iOS simulator and an Android emulator (`npx expo run:ios`, `npx expo run:android`). Put build output on `/Volumes/WT/scratch/spruce/notes-library`. Check:
  - **Navigation:** switch views and relaunch; the choice is kept. Open a folder and go back with the iOS back swipe and the Android back button.
  - **Tree:** open and close tree rows.
  - **Search:** type a search while two tree folders are open, then clear it; the same two are open.
  - **Row actions:** share and delete from a row.
  - **Processing:** Retry from the processing screen.
  - **Accessibility:** VoiceOver and TalkBack read a folder as "<title>, <n> notes", and a tree row as expanded or collapsed. The selected view button is announced as selected.
  - **Large text:** at the largest Dynamic Type size, no title is cut off and the grid uses 2 columns.
- [ ] **Step 6:** Commit: "Show notes as a library of show folders with a folder and tree view".

### Task 6: Docs

**Files:**
- Modify:
  - `doc/modules/notes.md`: the library model, the file layout, the move at launch;
  - `doc/architecture.md`: the Notes tab route and the components;
  - `doc/roadmap.md`: mark the Notes library done for 1.0.1.
- [ ] **Step 1:** Update the docs to match the code.
- [ ] **Step 2:** Run `npm test`, `tsc --noEmit` and `npx expo lint` one last time. Expected: all pass.
- [ ] **Step 3:** Commit: "Document the notes library".
