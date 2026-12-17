# Plan: Share Clip Page (Spruce 1.0.4)

## Goal

Let listeners share a free web link (`https://spruceapp.fm/clip#<data>`) for any clip from a public podcast. The static page plays only `start..end` directly from the publisher's HTTPS enclosure URL (zero server storage, zero server logging, zero hosted audio), displays show art and episode info, handles dynamic-ad duration drift quietly, and offers an **"Open in Spruce at m:ss"** deep link beside the store download buttons.

## Architecture & Data Format

### 1. URL Fragment Payload (`v: 1`)
- Format: `https://spruceapp.fm/clip#<base64url(utf8(json))>` (fragment never reaches the server).
- Compact versioned JSON keys:
  - `v`: `1`
  - `a`: public HTTPS audio enclosure URL (required, `<= 700` chars)
  - `s`: clip start in seconds (`>= 0`, finite)
  - `e`: clip end in seconds (`s < e`, `1 <= e - s <= 180`, `<= 86400`)
  - `t`: episode title (required, trimmed to `<= 160` chars on encode; max `240` on decode)
  - `p`: show title (required, trimmed to `<= 120` chars on encode; max `180` on decode)
  - `i`: show/episode HTTPS artwork URL (optional, `<= 500` chars; dropped first if over fragment cap)
  - `f`: public HTTPS RSS feed URL (required, `<= 500` chars)
  - `g`: episode GUID (required, `<= 256` chars)
  - `d`: sharer's episode duration in seconds (optional, `> 0 && <= 86400`)
- Fragment cap: `2048` base64url chars (`1536` decoded UTF-8 bytes).

### 2. Shared page behavior

The shared page checks public HTTPS addresses and clip boundaries. It plays the requested range from the publisher, supports pause and replay, and explains unavailable or expired audio. Use the system font and support both light and dark mode.

Test that the page handles duration drift, missing artwork and invalid links. “Open in Spruce” should pass the feed, GUID and start time through `spruce://open-episode`.

### 3. App Share UI & Deep Link (`spruce` worktree)
- `src/engine/notes/shareClipLink.ts`: Pure module (`canShareClipLink`, `buildShareClipUrl`, `buildShareClipMessage`). Enforces privacy & availability strictly: hides **Share Link** for private/authenticated feeds (`classifyFeedPrivacy`, `isPrivateNoteSource`, saved credentials), imported media, non-HTTPS enclosures/feeds, tokenized/signed media URLs, session-only Archive streams, and Archive copies whose feed no longer lists the episode (`archived-copy:` GUID or archived note with no matching library episode). Free, zero network.
- `src/engine/navigation/openEpisodeLink.ts`: Pure deep-link parser (`parseOpenEpisodeUrl`) and matchers (`findPodcastByFeedUrl`, `findEpisodeByGuid`) for `spruce://open-episode?feed=...&guid=...&t=...` (and legacy `pine://`).
- `src/components/notes/NotesSearchResults.tsx`, `src/components/notes/useNoteActions.ts`, `src/app/(tabs)/notes/index.tsx`: Adds **Share Link** right next to **Share Clip (.mp3)** whenever `canShareClipLink` returns true, opening the native system share sheet.
- `src/app/+native-intent.tsx` & `src/app/_layout.tsx`: Registers `open-episode` in `CUSTOM_ACTION_HOSTS` and handles opening/seeking an existing show's episode (refreshing once if missing) or prompting to subscribe-and-play when the show is not yet in the library.
- `src/engine/__tests__/shareClipLink.test.ts` (+ `tsconfig.test.json`, `package.json`): Full unit tests for privacy gating, encoding/decoding, size cap trimming, and deep-link parsing.

## Open Decisions & Chosen Defaults

1. Use a generic “Spruce — Shared Podcast Clip” preview. Keep clip details in the URL fragment.
2. **Universal Links (`apple-app-site-association` / `assetlinks.json`):** Defaulted to the custom `spruce://open-episode` scheme paired with the App Store link beside it, avoiding Associated Domains entitlement changes in this build.
3. **HTTP-only enclosures:** Defaulted to requiring `https://` for `a`, `f`, and optional `i` so shared links never fail mixed-content blocking on `https://spruceapp.fm` or widen CSP beyond `https:`. If artwork is non-HTTPS or private, only `i` is omitted while the clip link still shares.
4. **Unsubscribed show on `open-episode`:** Defaulted to a confirmation alert (`Subscribe & Play`) matching `spruce://subscribe`, rather than silently mutating a user's subscriptions from an external URL.
5. **End-time shift on dynamic-ad drift:** When `|streamDuration - sharerDuration| > 2s`, playback starts `3s` early and keeps the clip's end boundary (`endSec`) while showing the quiet drift note (users can also replay or continue in Spruce).

---

## Addendum: Build 1b — Zap on the Shared Clip Page (Spruce 1.0.4)

### Goal

When a shared clip comes from a podcast with a Podcasting 2.0 Lightning value block, let visitors zap the show directly from `https://spruceapp.fm/clip#<data>` without ever trusting recipients from the URL fragment.

### Security Invariant

- The `#fragment` carries only an optional boolean flag `z: 1` ("show the Zap button"). Recipients, addresses, and splits **never** come from the URL fragment.
- Only after the visitor taps **Zap**, use the public feed and episode GUID to look up the show’s current recipients.
- The zap sheet displays the feed's own `title` and `feedHost` domain from the server response, never from the link. If a crafted link sets `z: 1` on a show without a valid value block, the sheet shows `"This show doesn't take zaps."` and refuses payment.

### 1. Verify recipients

Use the publisher’s episode or show payment information. Accept only valid recipients and positive shares. Never take payment instructions from a shared link. A missing or unverifiable episode cannot receive a zap from the page.

### 2. Clip page Zap experience

Show the button only for `z: 1` and wait for a tap before looking up recipients. Display the verified feed title, domain, recipients and shares. Match the app’s split calculations. Let visitors choose an amount and optionally add a sender name and message.

Support browser wallets and individual Lightning invoices. Preserve each unsupported recipient’s share. Offer “Zap in Spruce” via `&zap=1` without initiating payment automatically.

### 3. App Changes (`spruce` worktree)
- `src/engine/notes/shareClipLink.ts`: Sets `z: 1` when `resolveEffectiveValueBlock(episode?.valueBlock, podcast?.valueBlock)` yields at least one valid recipient, preserving the 2048-char fragment cap.
- `src/engine/navigation/openEpisodeLink.ts`: Parses `zap=1` as `openZap: boolean`.
- `src/app/_layout.tsx` & `src/app/player.tsx`: Routes `spruce://open-episode?...&zap=1` to open the episode at `t` and automatically open `BoostZapModal` for that show/episode (when it has a valid value block). Keeps all app/App Store facing copy free of Lightning mentions.

### 4. Open Decisions & Chosen Defaults
1. For node recipients, use a valid 66-character hexadecimal public key.
2. If the episode has left the feed, show no recipients.
3. **WebLN provider without `keysend`:** If `window.webln` exists without a `keysend` method, LN-address recipients still pay via `sendPayment` while keysend recipients report as unsupported without reallocating their share.
4. Generate invoice QR codes locally so the page never sends them to an external image service.
