# Notes library: folders and tree views

Date: 2026-12-09. Status: approved by the owner on 2026-12-10. Release: 1.0.1 (iOS, Android and Zapstore together, ADR-036).

## Intent

The Notes tab today is one long list of note cards, newest first. It looks like a podcast feed. The owner wants it to feel like a notes library: each podcast is a folder shown with its artwork, and each episode's notes are a document in that folder. You open a folder, then tap a document to read it.

People choose between two views of the same library:

- **Folders** (the default): a grid of artwork folders. Tapping one opens that show's list of notes.
- **Tree**: the same shows as rows with small artwork. Tapping a show opens or closes its notes in place, like a file explorer.

## Goals

- Find a note by show first, then by episode, in at most three taps from the Notes tab.
- Both views come from one shared, tested model, so they always agree on what is in each folder, the counts and the order.
- The `.md` files on the phone use the same structure as the app: `pine_notes/<Show>/<date> <episode>.md`.
- Works the same on iOS and Android (ADR-036).
- Fully accessible: VoiceOver and TalkBack, Dynamic Type, and large touch targets.

## Non-goals

- Editing notes. "My Notes", the user's own notes next to Spruce's, has its own design and comes after this one. The library must still be able to show a document that has only the user's own notes (see "Ready for My Notes").
- User-made folders, tags as folders, or moving notes between folders. A folder is always one show.
- Showing the files in the iOS Files app or on Android shared storage. That is a later option (see "Left for later").
- Changes to the note screen (`src/app/note/[id].tsx`), apart from removing the word "Obsidian" (a separate 1.0.1 item).
- New search features. Search keeps working as it does today.

## Anti-goals

These would make it a failure even if it technically works:

- The two views disagree: a note in one and not in the other, or different counts.
- A note gets lost or becomes unreachable in the file move, or a file is overwritten.
- `notes.tsx` grows past its current 2,395 lines. This work must shrink it.
- The word "Obsidian" appears anywhere in the new screens.
- Opening the Notes tab is slower than today with 1,000 notes.

## Constraints

- Expo SDK 58 and Expo Router. Read the versioned docs before touching any Expo API (project `AGENTS.md`).
- Native system fonts only (SF Pro on iOS), `PINE_TYPOGRAPHY`, and tabular numbers for counts and dates.
- Files are stored with `expo-file-system` (`File`, `Directory`, `Paths.document`), as in `src/engine/notes/notesStorage.ts`.
- Code standards: functions under 30 lines, files under 300 lines, tests for each module.
- Private notes (a show saved with a login) must keep their feed and audio URLs out of files and shares, as today (`withLibraryPrivacy`, `isPrivateNoteSource`).

## How it works today

- `src/app/(tabs)/notes.tsx` (2,395 lines) holds everything:
  - the header with "Capture episode notes" (+) and settings;
  - the search field, with search hits shown as their own list;
  - the status chips (All, Ready, Processing, Failed);
  - "Export all notes as Markdown";
  - the note cards;
  - the backfill modal and the capture episode picker.
- `src/engine/notes/notesListModel.ts` counts notes by status and filters them.
- The note record (`EpisodeNote` in `notesModel.ts`) carries `podcastId?`, `podcastTitle`, `feedUrl`, `artworkUrl?`, `episodeTitle`, `publishedAt`, `listenedAt`, `createdAt`, `updatedAt`, `status` and `localMdFilename?`.
- `.md` files sit flat in `Documents/pine_notes/`, named by `buildObsidianFilename` (`<date> <podcast> - <episode>.md`). `writeNoteMarkdownFile` resolves name collisions by checking the episode key inside an existing file.
- The Archive screen already groups episodes by show, in sections that open and close (`archiveShows.ts`, `src/components/archive/`). The tree view can reuse that pattern.

## Approaches considered

1. **A stack of screens inside the Notes tab (chosen).**
   - `notes/index` shows the folders or the tree.
   - `notes/show/[show]` shows one folder's list.
   - The note screen stays where it is.
   - Gains: the iOS back swipe and Android back, links straight into a folder, correct screen-reader focus on each screen, and small files.
2. **One screen that swaps its contents.** This loses the back swipe and links into a folder, and it makes `notes.tsx` bigger still. Rejected.
3. **One sectioned list for both views.** It can show the tree, but not the artwork grid, so the two views would not come from one model. Rejected.

The owner approved approach 1 on 2026-12-09.

## The design (as decided with the owner)

### Screens

```
Notes                    [▦ | ☰]  ⚙︎   ← view switch, settings
[ Search notes                    ]
⏳ 2 processing · 1 failed        ›     ← only when there are any
(credits bar, only when ≤ $1.00 left)

Folders view                 Tree view
[art]   [art]   [art]        ▸ [art] All-In          12
All-In  TBPN    Bitcoin      ▾ [art] TBPN             8
 12      8       5               📄 Dec 6 · US Sheds 6K Jobs…
                                 📄 Dec 5 · …
                             ▸ [art] Bitcoin Today    5
```

- **The view switch** (`▦ | ☰`) is in the Notes header. The phone remembers the choice. Folders is the default.
- **Folders view:** a grid of artwork, with the show title (up to two lines) and the number of notes under each.
  - Tapping a folder opens `notes/show/[show]`.
  - That screen has the show's artwork and title at the top, then its notes as document rows: date, episode title, duration, and a status for notes that are not ready.
  - Tapping a row opens the note screen.
- **Tree view:** each show is a row with small artwork, its title and its count. Tapping the row opens or closes its notes in place. Shows start closed. Document rows are the same as in the folder screen.
- **Shared by both views:**
  - the search field;
  - the processing row;
  - the credits bar (1.0.1 rule: it shows only when the balance is $1.00 or less);
  - swipe on a document row to share its `.md` or delete it;
  - the order of shows: the show with the newest note first.
- **The status chips go away.** The processing row replaces them. It appears only when there are notes that are queued, processing, waiting for credits, or failed. It opens a list of those notes, grouped by status, with Retry and the backfill action as today.
- **Search:** typing replaces the folders or the tree with results across all shows, as today. Clearing the search brings the view back, with the same tree folders open as before.
- **Capture (+) and Export all** stay in the Notes header and menu. The export label says ".md", never "Obsidian".

### One shared model

There is one new pure module, `src/engine/notes/notesLibrary.ts`, with no React and no storage. It takes the notes and the subscribed podcasts and returns:

- **the shows**, each with:
  - a key (below);
  - the title (the subscription's current title if subscribed, otherwise the newest note's `podcastTitle`);
  - the artwork (the subscription's artwork if subscribed, otherwise the newest note's `artworkUrl`);
  - the count;
  - the newest note's time;
  - the notes in the show's order;
- **the status summary** for the processing row, from `countNotesByStatus`;
- **the search results** in the shape the current search list uses.

The **show key** uses the Archive's rule (`showKeyFor` in `archiveShows.ts`), shared, not copied:
1. If the note's feed matches a subscribed show (by `feedIdentity`), the key is that show's id. Matching by feed, not by the note's stored `podcastId`, keeps old and new notes together after you resubscribe through another URL.
2. Otherwise the key is the feed identity.
3. Otherwise it is the folded title.

Notes of a show you have unsubscribed from keep their folder in the app.

**Order** (decided by the designer; the owner can change it on review):
- **Shows:** the show with the most recent note activity comes first. A note's activity time is `listenedAt`, or `createdAt` when it has no `listenedAt`. Listening to a show or capturing an episode moves it to the top, as with today's list.
- **Documents in a show:** newest episode first, by `publishedAt`. The folder then reads like the show's episode list, and it matches the dates in the file names.
- **Row date:** the episode's publish date. The sort and the date shown always agree.

Both views and the folder screen read only this model, through one hook such as `useNotesLibrary()`, so they cannot disagree.

### Files on the phone

- New `.md` files go to `pine_notes/<Show folder>/<date> <episode>.md`. The date is the publish date.
- **A show's folder keeps the name it got first.** Folders on disk do not follow title changes, because nobody sees them in 1.0.1 (see "Left for later"), and renaming would be an ongoing migration with its own crash risk.
  - A new note joins the folder of an existing note with the same feed identity. That folder is the first part of the stored `localMdFilename`, so no extra table or map is needed.
  - A show with no folder yet gets one named from the note's `podcastTitle`, made safe for a file name.
  - If a different feed already uses that folder name, the new show gets a suffix. The builder picks the suffix rule.
- **The move happens once.** At launch, each note whose `localMdFilename` has no folder is moved into its show's folder, and its file is renamed to the new style (`<date> <episode>.md`), so a folder never mixes two naming styles. Its stored `localMdFilename` becomes the relative path (`<Show folder>/<file>`).
  - The move is safe to run again: a second run changes nothing.
  - A crash halfway leaves every note readable. Each note's record is updated only after its file has moved. A file found in the new place with the right episode key counts as moved.
  - The existing collision check (the episode key inside the file) still guards every write.
- `deleteNoteMarkdownFile` and `ensureNoteMarkdownFile` accept the relative path. Delete removes a show folder once it is empty.

### Ready for My Notes

The library groups every note record, whatever its status and content. When "My Notes" arrives, a record with only the user's own text is one more document in its show's folder. No change to the library is needed for that.

### Code layout

- `src/app/(tabs)/notes/_layout.tsx`: the Stack.
- `src/app/(tabs)/notes/index.tsx`: header, search and the chosen view.
- `src/app/(tabs)/notes/show/[show].tsx`: one folder.
- `src/app/(tabs)/notes/processing.tsx`: the processing list. The builder may make it a sheet instead.
- Components in `src/components/notes/`:
  - `NotesFolderGrid`;
  - `NotesTree`;
  - `NoteDocumentRow`;
  - `NotesHeader` (search, processing row and credits bar);
  - `BackfillBanner`;
  - `CaptureEpisodePicker`, moved out of `notes.tsx` as it is.
- Pure modules in `src/engine/notes/`, each with tests:
  - `notesLibrary.ts`;
  - `noteFilePaths.ts` (folder names, relative paths, the move plan).
- The view choice is stored in the notes preferences (`NotesPreferences.libraryView: 'folders' | 'tree'`, default `'folders'`) with a schema step if needed.

### Accessibility

- **Folder cell:** one element, with a label like "All-In, 12 notes" and the button role.
- **Tree show row:** reports whether it is open (`accessibilityState.expanded`), and has the label "TBPN, 8 notes".
- **The view switch:** two buttons, with the chosen one marked as selected: "Folders view" and "Tree view".
- **Document row:** read as "Dec 6, US Sheds 6K Jobs…, 42 minutes", with the status after it when the note is not ready. Share and delete are offered as accessibility actions.
- **Text size:** the grid uses fewer columns as the text gets bigger, and a row never cuts off its title at the largest sizes.

## Left to the builder

- The number of grid columns for each width. iPhone, iPad and the iPhone Duo's open state each get sensible columns.
- The suffix rule for two shows whose folder names collide.
- Whether the processing list is a screen or a sheet.
- Row height, spacing and the artwork size in the tree, within the app's theme (`themeModel.ts`).
- How the open tree folders are kept while you search. They live in screen state; this need not survive a restart.

## Testing

- `notesLibrary.ts`:
  - grouping by each key type;
  - a show you have unsubscribed from;
  - titles and artwork from the subscription and from the note;
  - order and counts;
  - the status summary;
  - search results;
  - 1,000 notes in under 50 ms in Node.
- `noteFilePaths.ts`:
  - safe folder names (slashes, dots, emoji, very long titles);
  - two shows with the same title;
  - the move plan is the same on a second run;
  - the move resumes after a crash halfway.
- Both views on the iOS simulator and an Android device: open a folder, open and close a tree row, switch views, search, swipe to share and delete, back gestures, VoiceOver and TalkBack.
- Before release: a device that already has 1.0.0 notes. Its notes move into folders and every note still opens and shares.

## Left for later

- Showing `pine_notes/` in the iOS Files app (`UIFileSharingEnabled`) or on Android shared storage. This would let people open the folders in other Markdown apps.
- Export all as a folder (a `.zip` of the show folders).
