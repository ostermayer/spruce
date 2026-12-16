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

### 2. Static Website Page (`spruce-server` worktree)
- `website/clip/clip-codec.js`: Pure ES module shared by the browser page and Node tests (`decodeClipFragment`, `encodeClipFragment`, `computePlaybackPlan`, `buildOpenInSpruceUrl`, `formatClockTime`). Strictly validates HTTPS-only URLs without embedded credentials, numeric bounds, and text limits.
- `website/clip/clip.js`: Vanilla DOM player controller (zero `innerHTML`, zero external scripts/fonts). Seeks `<audio>` to `effectiveStartSec`, stops at `endSec`, offers Play/Pause + Replay, falls back to `/favicon.svg` if artwork fails, surfaces a clear error message if the publisher audio URL fails or expires, and applies the dynamic-ad drift rule (`|streamDuration - sharerDuration| > 2s` -> start `3s` early, clamped to `0`, plus one quiet drift note).
- `website/clip/clip.css` & `website/clip/index.html`: Matches `/styles.css` (Apple system font stack, light & dark modes), generic site OG tags, `"Open in Spruce at m:ss"` button (`spruce://open-episode?feed=...&guid=...&t=...`), and the site's existing store links (App Store, Android coming soon, Zapstore, GitHub).
- `website/Caddyfile`: Keeps the strict global CSP in `(spruce_headers)` untouched and adds a narrow `@clip` per-path override (`path /clip /clip/ /clip/*`) permitting only `script-src 'self'`, `img-src 'self' https: data:`, and `media-src https:`. Adds `/clip` HTML/JS paths to `@revalidate`.
- `website/__tests__/share-clip.test.mjs`: Tests codec validation, bounds, XSS/scheme rejection, drift math, deep-link formatting, Caddyfile CSP boundaries, and static HTML/JS hygiene (no `innerHTML`, no external resources).

### 3. App Share UI & Deep Link (`spruce` worktree)
- `src/engine/notes/shareClipLink.ts`: Pure module (`canShareClipLink`, `buildShareClipUrl`, `buildShareClipMessage`). Enforces privacy & availability strictly: hides **Share Link** for private/authenticated feeds (`classifyFeedPrivacy`, `isPrivateNoteSource`, saved credentials), imported media, non-HTTPS enclosures/feeds, tokenized/signed media URLs, session-only Archive streams, and Archive copies whose feed no longer lists the episode (`archived-copy:` GUID or archived note with no matching library episode). Free, zero network.
- `src/engine/navigation/openEpisodeLink.ts`: Pure deep-link parser (`parseOpenEpisodeUrl`) and matchers (`findPodcastByFeedUrl`, `findEpisodeByGuid`) for `spruce://open-episode?feed=...&guid=...&t=...` (and legacy `pine://`).
- `src/components/notes/NotesSearchResults.tsx`, `src/components/notes/useNoteActions.ts`, `src/app/(tabs)/notes/index.tsx`: Adds **Share Link** right next to **Share Clip (.mp3)** whenever `canShareClipLink` returns true, opening the native system share sheet.
- `src/app/+native-intent.tsx` & `src/app/_layout.tsx`: Registers `open-episode` in `CUSTOM_ACTION_HOSTS` and handles opening/seeking an existing show's episode (refreshing once if missing) or prompting to subscribe-and-play when the show is not yet in the library.
- `src/engine/__tests__/shareClipLink.test.ts` (+ `tsconfig.test.json`, `package.json`): Full unit tests for privacy gating, encoding/decoding, size cap trimming, and deep-link parsing.

## Open Decisions & Chosen Defaults

1. **Rich link previews (per-clip OG cards):** Defaulted to generic site OG tags (`Spruce — Shared Podcast Clip`) so the fragment never hits any server, keeping zero server code, zero database, and zero logs. Rich previews would require a server-rendered route with query/path metadata and can be revisited later.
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
- Tapping **Zap** posts `{ feed, guid }` to `POST /api/clip/value`, which fetches the publisher's public HTTPS RSS/Atom feed directly, extracts the item's (or channel's) `<podcast:value>`, and returns `{ title, feedHost, recipients }` (or `{ recipients: [] }`).
- The zap sheet displays the feed's own `title` and `feedHost` domain from the server response, never from the link. If a crafted link sets `z: 1` on a show without a valid value block, the sheet shows `"This show doesn't take zaps."` and refuses payment.

### 1. Server Endpoint: `POST /api/clip/value` (`spruce-server` worktree)
- `notes-server/clipValue.mjs`: Dedicated module implementing `createClipValueHandler` and pure `<podcast:value>` streaming feed extraction:
  - Route `POST /api/clip/value` (refuses GET/non-POST with `405 Allow: POST`), free (no credit key/wallet), rate-limited at 30 requests/min per IP / IPv6 `/64`, 4 KiB JSON body cap.
  - Strict public HTTPS feed validation: refuses non-`https:`, embedded credentials, private/authenticated URLs (`isPrivateFeedAddress`), and private/internal IPs/redirects via `safeFetchPublic` (also rejects any redirect downgrade to `http:`).
  - Streams via `feedEntryScan.mjs` (`scanFeedEntries`), stopping immediately at the matching `<item>`/`<entry>`. Checks item `<podcast:value>` first, then channel header `<podcast:value>`.
  - Parses `<podcast:value type="lightning">` (`method` empty/`keysend`/`lnaddress`), ignores nested `<podcast:valueTimeSplit>`, validates recipients with the app's exact rules (66-char hex `node` pubkey or safe public `lnaddress`, positive finite `split`, `fee` boolean, optional `customKey`/`customValue`), dropping invalid recipients.
  - Bounded in-memory LRU cache (`500` entries) keyed by per-process HMAC-SHA256 of canonical feed URL + guid (so raw feed/guid never sit as cache keys): `6 h` TTL for found value blocks, `1 h` TTL for negative hits (`{ recipients: [] }`), plus concurrent request coalescing and a server-wide in-flight cap (`8`).
  - Zero logging of `feed` or `guid` (errors log only `err.name`).
- `notes-server/server.mjs`: Registers `/api/clip/value` and exposes `createClipValueHandler` cleanly; zero model calls.
- `website/Caddyfile`: Adds `handle /api/clip/*` (`max_size 8KB`, `Cache-Control: no-store`, `reverse_proxy 127.0.0.1:3848`) and adds `connect-src 'self' https:` **only** to the `@clip` CSP (leaving global CSP untouched).
- `website/bootstrap-server.sh` & `notes-server/README.md`: Adds `clipValue.mjs` to `NOTES_MODULES` and documents `POST /api/clip/value`.

### 2. Clip Page Zap Experience (`spruce-server/website/clip/`)
- `website/clip/clip-codec.js`: Decodes `z === 1` as `hasZap: true` (discarding all unknown fragment keys) and adds optional `{ zap: true }` support to `buildOpenInSpruceUrl` (`&zap=1`).
- `website/clip/clip-zap-math.js`: Pure ES module porting `calculateValueSplits`, `buildBoostagramPayload`, `formatBoostagramComment`, `formatSats`, `resolveLnAddressToLnurlpUrl`, `requestLnurlPayInvoice`, `checkLnurlPaymentSettled`, and `partitionZapAllocations` with exact parity against the app's `value4value.ts` fixtures.
- `website/clip/vendor/toqr.js` + `website/clip/vendor/toqr-LICENSE.txt` + `website/clip/clip-qr.js`: Vendored MIT-licensed `toqr` encoder (`v0.1.1`, zero dependencies, no CDN) rendered locally onto a `<canvas>` with a 4-module quiet zone (zero inline styles, zero `innerHTML`).
- `website/clip/clip-zap-flow.js`: Testable workflow layer for `POST /api/clip/value`, WebLN split execution (`webln.keysend` with TLV `7629169` + recipient `customKey`/`customValue`, and LNURL-pay + `webln.sendPayment`), and the no-wallet step session (`1 of N` Lightning-address steps, LUD-21 verify polling, CORS/invoice address fallback, and keysend recipients preserved untouched with `"Needs the Spruce app or a browser wallet"` — never redistributing their sats).
- `website/clip/clip-zap-ui.js`, `website/clip/clip.js`, `website/clip/index.html`, `website/clip/clip.css`: Shows the **Zap** button under the player only when `clip.hasZap` is true (zero fetch before tap). Opens the Zap sheet with feed title & domain, recipients & shares, app presets (`100, 500, 1000, 2500, 5000, 10000` sats), optional message & sender name, WebLN or no-wallet flow, `"Zap in Spruce"` deep link (`&zap=1`), and store links. Zero `innerHTML`, zero inline styles.

### 3. App Changes (`spruce` worktree)
- `src/engine/notes/shareClipLink.ts`: Sets `z: 1` when `resolveEffectiveValueBlock(episode?.valueBlock, podcast?.valueBlock)` yields at least one valid recipient, preserving the 2048-char fragment cap.
- `src/engine/navigation/openEpisodeLink.ts`: Parses `zap=1` as `openZap: boolean`.
- `src/app/_layout.tsx` & `src/app/player.tsx`: Routes `spruce://open-episode?...&zap=1` to open the episode at `t` and automatically open `BoostZapModal` for that show/episode (when it has a valid value block). Keeps all app/App Store facing copy free of Lightning mentions.

### 4. Open Decisions & Chosen Defaults
1. **Node address format on `/api/clip/value`:** Enforces strict 66-char hex pubkeys for `type="node"` (matching `webln.keysend` and spec), dropping non-66-hex node addresses cleanly.
2. **Episode aged off RSS feed:** `scanFeedEntries` stops at the matching `guid`; if the `guid` is no longer present in the feed, `/api/clip/value` returns `{ recipients: [] }` rather than guessing an unverified item's value block.
3. **WebLN provider without `keysend`:** If `window.webln` exists without a `keysend` method, LN-address recipients still pay via `sendPayment` while keysend recipients report as unsupported without reallocating their share.
4. **QR rendering surface:** Uses `<canvas>` with `toqr` (MIT, vendored locally) rather than inline SVG styles or external image URLs so `style-src 'self'` and `img-src` stay strictly locked down.
