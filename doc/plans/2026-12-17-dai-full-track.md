# Plan: Smart Skip finds ads the server's copy never had (DAI full track), 1.0.6

Date: 2026-12-17. Decision: Dan approved "Yes, plan it for 1.0.6". To become ADR-050 here and in the server repo. Builds on ADR-049 (anchors, `dai-fp-v1`, edge words, the skip rule).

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
   - **Pre-roll and post-roll:** ADR-049's 15 s outer tolerance is replaced. The server's track proves where its show starts and ends: a pre-roll ends where the file meets server show at server time 0 (or at the end of the server's own pre-roll ad), and a post-roll starts where the server's last show ends. Both auto-skip under the same 360 s limit. If the file never meets the server's first or last show, that end is the button.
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
- Docs: ADR-050 in both repos, `doc/modules/playback.md`, roadmap.

## Open decisions for Dan

1. Track retention: 90 days after last fetch (recommended).
2. SSH to the server for the gate data script (read-only; writes only to a scratch folder there).
