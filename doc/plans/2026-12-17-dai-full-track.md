# Plan: Smart Skip finds ads the server's copy never had (DAI full track), 1.0.6

Date: 2026-12-17. Decision: Dan approved "Yes, plan it for 1.0.6". To become ADR-051 here (ADR-050 is embedded chapters) and the next free number in the server repo. Builds on ADR-049 (anchors, `dai-fp-v1`, edge words, the skip rule).

## Revision 2 — Frozen Wire & Contract Specification (2026-12-18) — overrides earlier drafts where specific

Approved after agy's codebase audit (`/Volumes/WT/scratch/spruce/dai-full-track/plan-review-agy.md`) and Dan's 2026-12-18 decisions. Both halves (`spruce` app and `spruce podcast server`) implement this exact contract.

### 1. Binary track format: `dai-track-v1` (`application/octet-stream`)

All multi-byte integers are **little-endian**. Bitsets are **LSB-first** (`bit k` is `(bytes[k >> 3] >> (k & 7)) & 1`), and unused trailing padding bits in the final byte MUST be `0`.

- **Fixed 80-byte header:**
  - `[0..3]` (4 B): ASCII magic `"SPRT"` (`53 50 52 54`).
  - `[4]` (u8): format version `v = 1`.
  - `[5]` (u8): DSP version `dspVersion = 1` (`dai-fp-v1`).
  - `[6]` (u8): `phase = 0` (phase 0 only in v1).
  - `[7]` (u8): `stride = 1` (full resolution only in v1).
  - `[8..11]` (u32 LE): `sampleRate = 8000`.
  - `[12..13]` (u16 LE): `frameSize = 1024`.
  - `[14..15]` (u16 LE): `hopSize = 512`.
  - `[16..23]` (u64 LE): `sampleCount` (exact decoded 8 kHz mono PCM samples read by the accumulator; `trackDurationSec = sampleCount / 8000`). Must satisfy `sampleCount <= 5 * 3600 * 8000` (`144,000,000`), non-truncated, and `wordCount === Math.floor(sampleCount / 512) - 2`.
  - `[24..27]` (u32 LE): `measuredDurationMs` (`Math.round(measuredDurationSec * 1000)`). Must be `> 0` and within `1000 ms` (`DAI_MAX_CLOCK_GAP_SEC`) of `trackDurationSec * 1000`.
  - `[28..31]` (u32 LE): `wordCount` (`N`; `124 <= N <= 281,250`).
  - `[32..35]` (u32 LE): `flags` bitmask — bit 0 (`0x01`) = `HAS_QUIET_MASK` (required `1`), bit 1 (`0x02`) = `HAS_ACTIVE_MASK` (required `1`), bits 2..31 reserved (MUST be `0`).
  - `[36..47]` (12 B): reserved header padding (MUST be all `0x00`).
  - `[48..79]` (32 B): `timelineDigest` — raw SHA-256 bytes of UTF-8 `JSON.stringify({ v: 1, measuredDurationMs, ads, possibleAds })` where `ads` and `possibleAds` are `[startMs, endMs]` pairs (clamped to `[0, measuredDurationMs]`, rounded to ms, sorted ascending by `[startMs, endMs]`, dropping zero/negative spans).
- **Payload (byte 80 onward):**
  - `words`: `2 * N` bytes (LE `uint16` `dai-fp-v1` descriptors).
  - `quietMask`: `Math.ceil(N / 8)` bytes (-70 dBFS quiet bit per word, LSB-first).
  - `activeMask`: `Math.ceil(N / 8)` bytes (-45 dBFS active bit per word, LSB-first).
- **Exact byte length:** `80 + 2 * N + 2 * Math.ceil(N / 8)`. Hard wire/streaming cap: `DAI_TRACK_MAX_BYTES = 700_000` bytes (5 hours = `632,888` B).
- **Integrity:** `trackSha256` is the lowercase 64-hex SHA-256 of the entire serialized byte buffer. Clients verify exact length, header invariants, trailing mask zero-bits, `trackSha256`, and `timelineDigest` before accepting the track.

### 2. Binary confirmed-ad library format: `dai-ads-v1` (`application/octet-stream`, Tier B)

All multi-byte integers are **little-endian**; bitsets are **LSB-first** with zero trailing padding bits.

- **Fixed 48-byte header:**
  - `[0..3]` (4 B): ASCII magic `"SPRA"` (`53 50 52 41`).
  - `[4]` (u8): format version `v = 1`.
  - `[5]` (u8): DSP version `dspVersion = 1` (`dai-fp-v1`).
  - `[6..7]` (u16 LE): `spotCount` (`0 <= spotCount <= 64`).
  - `[8..11]` (u32 LE): `flags` (reserved; MUST be `0`).
  - `[12..15]` (4 B): reserved padding (MUST be all `0x00`).
  - `[16..47]` (32 B): `bucketId` raw bytes (matches the 64-hex URL `:bucketId`).
- **Per-spot record (repeated `spotCount` times, sorted ascending by `spotId`):**
  - `[0..15]` (16 B): `spotId` (first 16 bytes of SHA-256 of canonical spot `words || quietMask || activeMask`).
  - `[16..17]` (u16 LE): `wordCount` (`W`; `140 <= W <= 1875`, ~9.0 s to 120.0 s).
  - `[18]` (u8): `spotFlags` — bit 0 (`0x01`) = `CROSS_SHOW` (seen across ≥ 2 distinct shows); bits 1..7 reserved (MUST be `0`).
  - `[19]` (u8): `episodeSightings` (`>= 2`, capped at `255`).
  - `words`: `2 * W` bytes (LE `uint16`).
  - `quietMask`: `Math.ceil(W / 8)` bytes (-70 dBFS, LSB-first).
  - `activeMask`: `Math.ceil(W / 8)` bytes (-45 dBFS, LSB-first).
- **Caps & integrity:** `DAI_AD_LIBRARY_MAX_SPOTS = 64`, `DAI_AD_LIBRARY_MAX_BYTES = 131_072` (128 KiB). `librarySha256` is the lowercase 64-hex SHA-256 of the complete serialized bytes.
- **Tier B admission & matching rules (hardened):**
  - Server admits candidates ONLY from uncontested two-model consensus (`matchAds().confirmed`, NEVER settled disputes) with `Math.min(confA, confB) >= 0.9` on `mediaFeedVerified === true` public episodes with freshly transcoded audio.
  - Spots are extracted by cross-episode audio alignment across `>= 2` distinct `episodeKey`s (both phases), trimmed inward by `>= 0.5 s` on both ends, requiring `>= 60%` active words and `>= 32` distinct words, rejecting same-show-only furniture unless verified against show tracks of `>= 2` other episodes, and retroactively evicting + tombstoning any spot that ever matches non-ad show audio (`BER <= 0.30` over `>= 8 s`) in any episode copy.
  - Device matching never auto-skips unmatched leading/trailing audio outside `[firstMatchedAd.start + 0.5, lastMatchedAd.end - 0.5]`, requires `>= 90%` full-spot match (`BER <= 0.26`, both phases, zero reference-show match), and bridges interior gaps between consecutive matched ads ONLY when `<= 2.0 s` (or quiet `<= 3.0 s`, total bridged `<= 4.0 s`); otherwise each `>= 10 s` matched ad emits separately and unmatched interiors stay unskipped/manual.

### 3. Lookup & binary GET contract

- **`POST /api/notes/ad-timestamps/lookup` opt-in request fields** (default `false`; sent only for downloaded public files and free-job polls, never streams or private feeds):
  - `includeTrack?: boolean`
  - `includeAdLibrary?: boolean`
- **Lookup response additions** (episode-key final only: `hit: true`, `matchType: 'episodeKey'`, `partial !== true`; omitted when disabled or blob absent locally; `daiAnchors` continues to be served whenever `includeAnchors: true`):
  - `daiTrack?: { v: 1, sha256: string, words: number, bytes: number, timelineDigest: string }`
  - `adLibrary?: { v: 1, bucketId: string, sha256: string, spots: number, bytes: number }`
- **Binary endpoints** (free, unauthenticated, zero wallet headers, zero IP/path logging):
  - `GET /api/notes/dai-track/:episodeKey/:trackSha256`
  - `GET /api/notes/dai-ads/:bucketId/:librarySha256`
  - Validates canonical 64-hex params and binding to the current winning final / bucket before streaming.
  - `200`: `Content-Type: application/octet-stream`, exact `Content-Length`, `ETag: "<sha256>"`, `Cache-Control: private, max-age=86400`, `X-Content-Type-Options: nosniff`.
  - Dedicated rate, per-source byte/min, and total concurrency limits separate from `ad_lookup`. All `4xx`/`5xx` responses send `Cache-Control: no-store`. Caddy preserves upstream `Cache-Control` on `/api/notes/dai-track/*` and `/api/notes/dai-ads/*` while keeping `no-store` on all other `/api/notes/*` routes.

### 4. Retention, storage & off switches

- **Server retention:** disposable byte-capped local stores under `StateDirectory` (`/var/lib/pine-notes/dai-tracks/` and `/var/lib/pine-notes/dai-ads/`): 90 days after creation or last successful origin fetch (whichever is later, touches coalesced `<= 1/hour`), with hard byte caps (defaults: `2 GiB` tracks, `256 MiB` ad library) evicting oldest-first under pressure and protecting active readers. Track publication runs atomically inside `adTimestampLocks` for the winning writer only.
- **App compatibility & privacy:** SQLite schema 12 keeps ADR-049 v1 rows intact and supersedes them only with complete, validated v2 verdicts; proven `divergent` files veto same-length episode fallback and sponsor-chapter auto-skips; temporary tracks and ad libraries live under Expo `Paths.cache` (excluded from backups); Smart Skip, private-feed, local-file, and Wi-Fi/offline checks run before every binary fetch/retry.
- **Off switches:**
  - Server: `NOTES_DAI_TRACK_ENABLED` (Tier A, default on), `NOTES_DAI_AD_LIBRARY_ENABLED` (Tier B, default **off** until real-cuts gate passes).
  - App: `DAI_TRACK_V2_ENABLED` (Tier A), `DAI_TIER_B_ENABLED` (Tier B, default **off** until real-cuts gate passes).

### 5. Tier A known-slot authorization owner rule (Round 2)

- **No 15 s outer tolerance in v2 Tier A.** `DAI_OUTER_SLOT_TOLERANCE_SEC` (15 s) applies only to ADR-049 v1 and is NOT used in v2 Tier A. Instead, Tier A uses one named constant `DAI_V2_SLOT_SLACK_SEC = 2.0` (`<= 2.0 s`), covering whole-second server cue rounding (±0.5 s × 2) and codec/splice framing jitter (~1 s).
- **Per-slot rule (identical for inner slots, pre-roll, and post-roll):**
  - Verbatim listener audio matching the server's own ad words inside the slot (`matchServerSlotAdWords`, trimmed inward across boundary mismatches and split across interior mismatches) auto-skips on its own matched span.
  - Unmatched listener audio inside the known slot (a swapped ad) may auto-skip ONLY when BOTH: (a) each unmatched piece has a server counterpart `uRefLen >= 10 s` and length `<= uRefLen + DAI_V2_SLOT_SLACK_SEC`, AND (b) total unmatched listener audio across the whole slot is `<= totalUnmatchedRef + DAI_V2_SLOT_SLACK_SEC` (the 2.0 s slack is applied **at most once per slot**, never multiplied per sub-gap). If the server had no ad at that slot (`slotLen === 0`), the listener audio gets only the Skip Ad button (never auto-skip).
  - Adjacent auto-skip pieces are merged only when their raw intervals touch (`<= 1 hop`, never across a genuine positive raw gap) and the merged duration stays `<= 360 s`; aligned segments pass `mergeGapSec: 0` into Smart Skip so player-side normalization never bridges across a short unverified gap.
- **Residual risk (plain words):** New show audio plus a shorter replacement ad that together fit within the server's ad length + 2.0 s is auto-skipped — the same exposure as ADR-049, minus its 15 s allowance.

## Revision 1 (after Codex's design review, 2026-12-17) — this section overrides the rest

Review: `/Volumes/WT/scratch/spruce/dai-full-track/plan-review-codex.md` (verdict: redesign the auto-skip decision). Adopted:

- **The original skip rule is unsafe.** A re-edit that adds 90 s of interview between unchanged audio passes it by construction, exactly like an inserted ad. Two fingerprints cannot tell an inserted ad from inserted show. Owner rule: never skip show content.
- **Correction:** the server's 22 s "show" island (578–600 s) is in the server-UA home copy, shifted +60.4 s (`jre2598-serverua-locate.txt`). It is shared audio, not proven to be an ad. The 60 s "server-missed ad" exception is removed. The data-center address as the cause of the server's empty slots is likely, not proven.
- **Two tiers replace the skip rule:**
  - **Tier A, timing (1.0.6):** full-track matching locates the listener's show and every splice. The server's own known ads, in slots both copies share (inner, pre-roll, and post-roll), auto-skip on the listener's clock only for verbatim ad matches or swapped ads within the server's unmatched slot length plus one per-slot `DAI_V2_SLOT_SLACK_SEC = 2.0 s` allowance (see Revision 2 §5; ADR-049's 15 s outer ceiling is NOT used in v2 Tier A). A listener-only insertion with reliable edges gets the **Skip Ad button** (exact edges, 900 s manual ceiling), never an auto-skip. No button across known show.
  - **Tier B, ad evidence (1.0.6 if the gate passes):** the server keeps fingerprints of ads it has confirmed in its own copies: model-found ad segments with confidence ≥ 0.9, seen in at least 2 different episodes, never matching show in any of its copies. For a show, the lookup offers the library of ads seen in that show's and its host network's recent episodes, about 1–2 KB per spot. A listener-only insertion auto-skips only when known-ad matches cover it end to end. Each ad must match with ADR-049's thresholds, leaving no unmatched stretch longer than a named few seconds (fades, stings). Anything else stays the button.
- **Engineering requirements adopted from the review, section by section:** §2's search contract (probes of at least 8.096 s; a narrow match is provisional; whole-domain rival checks for decision flanks; an ordered chain; coverage as a union of validated runs); §3's edge test at arbitrary splices (fresh tiles, intervals of uncertainty, the final player output checked); §4's server contract (both producers, atomic publication under the final's lock, a byte-capped disposable store, a binary GET with its own rate and byte budget, 90 days after creation or last origin fetch with a hard byte cap, full resolution first); §5's device budget (v1 budgets intact, a serial low-priority v2 worker, the limits to measure, AAC deferred to charging or left on v1); §6's compatibility (file identity, v1 rows kept until a complete v2 replaces them, lookup plumbing, fallback vetoes, privacy wording) and the gate changes (ground truth bound to the same bytes as each final, paired ad and editorial inserts, an off switch).
- **Order:** offline replay of known cuts first (the server's real tracks plus home copies; no public endpoint), then the server half, the app's Tier A, the ad library and Tier B, the device gate and the review.

The sections below are the first draft, kept for the record. Where they conflict with this revision, this revision wins.

## Problem (measured)

Dan, on iOS 1.0.4: "some of my joe rogan ads were not fully skipped". Joe Rogan #2598 (Megaphone):

| Copy | Length | Ad breaks with ads |
|---|---|---|
| Server's (data-center address) | 9,386.7 s | 3 of 7 |
| Home download, Spruce User-Agent | 10,030.7 s | 7 of 7 |
| Home download, server's User-Agent | 10,012.2 s | 7 of 7 |

- The listener's copy holds about 615 s of ads at 33–40, 76–78, 100, 129–131 minutes and the end, in slots that are empty in the server's copy. The server's ad finder cannot find them. The cause is the server's address, not its User-Agent.
- The first break: the server split it into two ads around a 22 s stretch it took for show (578–600 s). That stretch is not in either home copy, so it was an ad.
- 1.0.4: the file is another length, so no auto-skip; the Skip Ad button at the server's times, wrong after the first break.
- ADR-049 (main): the listener's extra breaks fall inside the server's blocks. The run fails on the 900 s decode budget (728 s decoded when it stopped); with no budget it is divergent (35% coverage). It assumes the server's cut has an ad wherever the listener's does.
- Tools and data: `/Volumes/WT/scratch/spruce/jre-ads/` (`tools/align.js`, `tools/locate.js`, `tools/diffcopies.js`, both home copies, the server's lookup with anchors).

## Idea

DAI only ever inserts ads. So audio in the listener's file that is not in the server's copy, at a place where the server's show runs on without a break, is an inserted ad. To see that, the phone needs the server's whole show, not 24 anchors. The server already fingerprints its whole copy during the transcode (`fingerprintTrack`, `providers.mjs:2526`) and keeps only the anchors; it keeps the track instead and serves it.

**The skip rule in one sentence:** skip every stretch of the listener's file that is not the server's show, where the server's show on both sides of it is continuous in the server's own show timeline (server ad segments removed).

## Server half (private repo)

1. **Keep the track** with each episode-key final: `dai-fp-v1` words, phase 0, one 16-bit word per 64 ms hop, plus the quiet mask (1 bit per word, the -70 dBFS rule), the measured length and the version. Binary: 15.6 words/s × 2 B = 31 B/s, about 113 KB per audio hour, plus 2 B/s for the mask. Store beside the final in the cache store, keyed by episode key and track SHA-256.
2. **Serve it:** `GET /api/notes/dai-track/<episodeKey>/<trackSha256>`: `application/octet-stream`, a fixed header (magic, version, sample rate, hop, word count, measured length, flags), the words, the mask. Immutable cache headers. Free, no account, the same rate limits as the lookup. The lookup's final gains `daiTrack: { v: 1, sha256, words, bytes }` when a track is kept (only with `includeAnchors`, as anchors are).
3. **Retention (Dan decides; recommended):** keep a track 90 days after its last fetch, then drop it (the final and its anchors stay; that episode falls back to ADR-049). At about 113 KB per audio hour this is bounded by recent use, not the catalog. Measure the disk use in the first week.
4. **Decimation (measured in phase 0, not assumed):** if every second word aligns as well, send every second word (57 KB per hour). Decided by the real-cuts gate below, not by default.
5. No model calls. Old finals have no track: unchanged.

## App half

1. **Fetch** the track once per downloaded episode whose final names one; keep it in the cache directory until that episode's alignment is stored (then delete it).
2. **Probe pass (where does the file follow the server?):** decode an 8 s probe every 60 s of the listener's file (both phases, through `fingerprintWindow`). Find each probe in the server's track: first at the previous probe's offset ± 2 s (almost every probe), and only on a miss in a wide window, from that offset less one server ad slot (360 s; the server had an ad the listener's copy lacks) to that offset plus one listener insertion (900 s, the longest break measured in the gate, to be set by the gate). A match is ADR-049's: bit error rate at most 0.32, every other place at least 0.06 worse. A probe inside an inserted ad matches nothing.
3. **Edges:** for each two consecutive matched probes whose offsets differ, or with misses between, decode that interval whole and find the splices with ADR-049's edge rule, against the server's words at each side's offset: where the file stops agreeing with the left offset, and where it starts agreeing with the right one (quiet words neutral where both are quiet; the 0.5 s margin; an edge in doubt is the button).
4. **Classify** every stretch of the file between splices:
   - **Show:** matched to server show. Never skipped.
   - **Auto-skip:** not server show, and the server show on both sides is continuous in the server's show timeline (the server time at the right splice minus the server time at the left splice, server ad segments removed, is within 1 s of 0). Covers the listener-only breaks, the server's own ads in slots the two copies share, a pre-roll before server time 0, and a post-roll after the server's last show.
   - **Server-missed ad:** the server show between the two sides is a stretch of 60 s or less that lies between two server ad segments (the 578–600 s case): auto-skip; it is not in the listener's copy, and it sat inside a break.
   - **Skip Ad button only:** an edge in doubt; a stretch longer than `MAX_INSERTION_AUTO_SEC` (360 s, the existing auto-skip limit; a longer stretch may be a re-edit's added show).
   - **Pre-roll and post-roll (superseded by Revision 2 §5):** pre-roll and post-roll follow the exact same Tier A known-slot rule as inner slots against the server's pre-roll/post-roll length plus one per-slot `DAI_V2_SLOT_SLACK_SEC = 2.0 s` allowance (if the server had no pre-roll or post-roll, or the listener's region exceeds the server's length + 2.0 s without verbatim ad match, it is the Skip Ad button only — never an auto-skip up to 360 s). If the file never meets the server's first or last show, that end is withheld or the button only.
   - **Nothing:** any other discontinuity (server show missing that is not between server ads, show out of order): a re-edit. The whole file then keeps the 1.0.3 rule if more than one such discontinuity exists.
5. **Evidence before anything is skipped:** at least 55% of the server's show matched (ADR-049's coverage) and at least two matched probes in more than one stretch of show; otherwise divergent, nothing changes.
6. **Budget and when:** runs at download end and resumes on the next foreground or playback of that episode, in slices (one probe batch or one edge interval per slice, yielding between), only while the app may run (ADR-049's rule). Totals are set by the device check: the estimate for a 3-hour file is 1,440 s decoded for probes plus about 180 s per break for edges (JRE: about 2,700 s); iOS decodes about 1 s of audio per ms (about 3 s), Android MP3 about a third of that (about 9 s), Android AAC much slower (27 ms per audio second on the emulator: measure on a phone before setting the budget).
7. **Results** go in `dai_alignments` with `DAI_ALIGN_VERSION` 2 (version 1 rows reload as before; a version 2 result wins for its file). The player's use of an aligned result is unchanged (ADR-049: only while the download with that content hash plays). Streams keep the 1.0.3 rule.
8. **Nothing leaves the phone** but the episode key and the track's hash (both public). No model calls.

## Gates

0. **Data:** the server's real copies. A one-off read-only script on the server (Dan's OK for SSH) fingerprints 3 Joe Rogan episodes and 5 other DAI shows as the job does and writes their tracks to a scratch folder; two home downloads of each. Ground truth by `diffcopies.js` plus a listen at every splice.
1. **Real cuts:** every listener-only break found; edges within 1 s inside the ad (median), never into show; the 8 shows of ADR-049's gate still pass (no regression); 32 of 32 same-show negative controls divergent; decimated track measured against the full one.
2. **Synthetic:** a re-edit that adds 90 s of show (button, never auto); show removed (nothing); a break of 10 minutes (button); a pre-roll and a post-roll only in the listener's copy; the server-missed-ad case.
3. **Device:** an iPhone and an Android phone, a 3-hour MP3 and a 1-hour AAC: wall time, memory, battery, slices.
4. **Review:** the five-model review of both halves; final check Neon and Carbon.

## Who

- Server half: Codex (after embedded chapters).
- App half: agy (after the chapter lines), or an Opus subagent.
- Gate data script on the server: me, with Dan's OK for SSH.
- Docs: ADR-051 here and the next free number in the server repo, `doc/modules/playback.md`, roadmap.

## Open decisions for Dan

1. Track retention: 90 days after last fetch (recommended).
2. SSH to the server for the gate data script (read-only; writes only to a scratch folder there).
