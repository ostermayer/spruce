# My Notes: your own notes next to Spruce's

Date: 2026-12-10. Status: approved by the owner on 2026-12-10. Release: 1.0.1 (iOS, Android and Zapstore together, ADR-036).

## Intent

The owner said "people will mostly add their own notes". So the sparkle "Obsidian" button on the note screen becomes **My Notes**: a personal document for the episode, shown above Spruce's notes. Spruce's own text stays read-only.

## Decided

- **Toolbar:** the note screen's Obsidian button (sparkles icon) is replaced by **My Notes** (pencil icon). It opens an editor for this episode's personal notes. The Share and Copy buttons stay.
- **Placement:** personal notes show as the first section of the Notes tab on the note screen, titled **My Notes**, with an **Edit** button. With no text yet, the section is a one-line prompt: "Add your own notes".
- **Two editing modes, one storage:**
  - Rich text: bold, italic, headings, bullet and numbered lists, links.
  - Markdown: plain text.
  - Both read and write the same Markdown string, so switching never loses anything.
  - The default comes from Settings → Notes → **Editor** (Rich Text or Markdown).
  - The editor has a switch to change mode while editing.
- **Free, on any episode:** writing your own notes costs nothing and needs no credits. The episode screen and the player get **My Notes** too. An episode with only personal notes appears as a document in its show's folder in the Notes library.
- **Share and Copy:** the `.md` file and the copied Markdown start with `## My Notes` when there is personal text, followed by Spruce's sections as today.
- **Search:** personal notes are searched like the rest of the note.
- **Not in scope:**
  - Editing Spruce's generated text.
  - Syncing personal notes between devices with P2P sync. That is a later item; backups already include the notes database.

## Approaches

1. **Rich text in an Expo DOM component (chosen).** A web editor (TipTap, with its Markdown extension) runs inside a `'use dom'` component. It converts to and from Markdown and uses the system font stack (`-apple-system, system-ui`). It's the editor family most apps use, and Expo supports DOM components natively. It needs `react-native-webview`, which means a new native build; 1.0.1 has one anyway.
2. **A native rich-text library** (for example `react-native-pell-rich-editor`). It is HTML-first, and the Markdown round trip is fragile. Rejected.
3. **Markdown only, with a formatting toolbar.** Simple, but it's not the rich-text mode the owner asked for. Rejected.

## Data

- A new table, `personal_notes`, in `pine_notes.db`, added by migration step 6 (`NOTES_SCHEMA_VERSION` goes from 5 to 6).
- Columns:
  - `episode_key TEXT PRIMARY KEY`;
  - `markdown TEXT NOT NULL`;
  - `podcast_title`, `episode_title`, `feed_url`, `artwork_url`, `published_at`, `episode_id`, `podcast_id`;
  - `created_at`, `updated_at`.
- It's separate from `episode_notes`, so deleting Spruce's notes never deletes the user's own text, and a personal-only document needs no fake "ready" note.
- An empty Markdown string after trimming deletes the row.
- The Notes library (see `2026-12-09-notes-library-design.md`) merges both sources. A document exists when either a Spruce note or a personal note exists for the episode key.

## Left to the builder

- Toolbar layout inside the editor.
- Autosave timing. Text must never be lost on background or kill; save at least on every pause in typing and when the editor closes.
- How the note screen renders a personal-only document: My Notes, plus a "Get Spruce notes" capture button that uses the existing capture flow.
