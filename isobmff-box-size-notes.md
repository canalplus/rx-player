# ISOBMFF box sizes: findings and decisions (updated 2026-11-26)

Status: size checks and caller catches committed on branch `fix/isobmff-box-sizes`
("isobmff: throw on box sizes smaller than their header"), rebased on `dev` after the
`emsg` fix landed there. Not pushed when last updated: check the branch's current state,
things may have moved since. This notes file is kept out of commits. No new unit tests
yet.

## How to work on this

- Go very step by step, keep answers short: one subject at a time, no information
  overload, no lengthy prose.
- Check before proposing. Never propose something with an "I haven't checked X" in it:
  keep checking instead.
- Follow every issue seen while reading code, don't just flag it and move on.
- For any change, trace every caller (experimental code like DummyMediaElement included)
  up to where the error ends up: fatal or not, retried or not, CDN change or not.
- Compare with other implementations. Players are symlinked at the repo root
  (`shaka-player`, `hls.js`, `dash.js`, `wasp-hls`).
- No reference to Claude or Anthropic anywhere (commits, code, PRs). Commit messages in
  the user's style (see recent commits): first person, plain words, sections with
  underlined titles for longer ones.
- Version control: jj should be installed next time; until then git branches. Fetching
  from the remote may fail from the session (SSH): ask the user.

## Pitfalls already hit (checks, not rules)

Over-checking is fine, missing a real bug is not.

- A bug seen while tracing something else is still a bug: report it (the `emsg` offset
  bug was seen and dismissed as an "oddity").
- Experimental code (DummyMediaElement) has callers too.
- Check how often a lookup runs, not just when the box is there: `getSegmentsFromSidx`
  runs on every MP4 init segment, `sidx` or not.
- Several lookups in a single `try` lose the ones that worked when one throws (happened
  with `tfrf`/`tfxd` and `tfdt`/`trun`). Not always wrong, check what is lost.
- Where an error ends up (fatal or not, retried, which code) must be traced, not assumed.

## Gotchas (things not easy to find at first)

- Unit tests: `npx vitest run --config vitest.config.unit.mjs`. Plain `vitest run` uses
  the integration config and finds no unit test.
- `tests/performance/node_modules/rx-player/` holds an old copy of the sources: repo-wide
  searches return matches there that aren't real callers.
- Log namespaces are a fixed list (`ILogNamespace` in `src/utils/logger.ts`): there's no
  `"local"` one (`"isobmff"` was used in the local transport).
- DASH treats an unknown container (`undefined`) as MP4 (`seemsToBeMP4`), so ISOBMFF
  parsing may run on data that isn't MP4.
- Only DASH downloads segments in chunks (fetch in low-latency mode, custom loaders using
  their `data` callback). Smooth and local never do.
- Segment parsing is lazy: the fetcher gives a `parse` function to the segment queue,
  which calls it inside `onChunk`, so synchronously inside the loader for chunks.
- `EventEmitter.trigger` catches listener errors (rethrows in DEV, `console.error`
  otherwise): only `parse` itself can throw back into the loader, not code receiving the
  parsed chunk. `SharedReference.setValue` catches them too, silently.
- `scheduleRequestWithCdns` treats any non-cancellation loader error as a failed
  request: CDN blacklisted / next CDN, retried or not depending on `shouldRetry`.
- Text streams use a non-native sink: their errors are not fatal, the text stream is
  disposed for the Period instead (`period_stream.ts`).
- dash.js's box parser is `dash.js/node_modules/codem-isoboxer`, not dash.js's sources.
- Claude attribution is disabled in the user's global Claude Code settings, still never
  add any by hand.
- Files may change on disk between turns (the user edits, stages, switches branches):
  re-read before editing, don't revert their changes.

## Approach

- Shared box functions throw on data they can't read. "No box" stays "not there".
- Each caller decides, catching where it knows the fallback (manifest timing, optional
  data...). A util catching and returning "absent" would make the same false claim one
  level up.
- Utils whose job is best-effort (`extractPssh`, `removeDolbyVisionConfigData`) catch
  inside.
- Partial results (stop at the first unreadable box, keep what was read) only where what
  was read stays correct (`emsg`, WebVTT cues), not where it would be silently wrong
  (durations).
- Defensive by default: accept malformed input when it may still be OK (e.g. the 32-bit
  size of 4).

## Applied

- `getBoxOffsets`, `getUuidContent`, `getNextBoxOffsets` (`get_box.ts`) throw when a size
  is smaller than the header (8, or 16 for a 64-bit size). Size == header stays valid.
  This also fixes the infinite loop on a 64-bit size of 0.
- 32-bit size of 4 is skipped (4 bytes) in `getBoxOffsets` and `getUuidContent`, with a
  NOTE: it worked before by accident, GPAC tolerates it as a filler. `getNextBoxOffsets`
  throws on it (single box, "skip" means nothing there).
- Throwing was chosen over returning "no box": "no box" = "not there", malformed = "can't
  tell". Each caller decides.
- Best-effort utils catch inside (existing `try` widened): `extractPssh`,
  `removeDolbyVisionConfigData` (an error in one `trak` skips that `trak` only).
- Catch, warn, treat as absent:
  - key id, `mdhd` timescale (DASH + local, segment + text parsers);
  - `getISOBMFFTimingInfos` (catches inside): `tfdt` error = no timing, `trun` error =
    keeps time, no duration (falls back to the manifest's duration);
  - Smooth `extractTimingsInfos`: `traf`, `tfrf`, `tfxd`, `trun`, each caught separately;
  - `senc` in `patchSegment` (today's behavior: missing encryption info then fails at
    decryption, an error would be clearer but `patchSegment` can't tell if encrypted);
  - CENC PSSH version in `patchInitData`;
  - DummyMediaElement `mse.ts` (4 call sites), with a TODO to behave like MSE's append
    error algorithm instead. Today a throw there is swallowed by a promise `.catch`,
    `updating` stays `true` with no `error`/`updateend`: the RxPlayer waits forever.
- Partial results (stop at the first unreadable box, keep what was read):
  - `parseEmsgBoxes`: loops with `getBoxOffsets` itself, on top of the `dev` fix for
    multiple `emsg` (which used `getBoxesContent`, that would lose everything on a throw);
  - WebVTT in MP4: `getTrunSamples` moved to `parse_mp4_embedded_wvtt.ts` (walk over
    `moof`s); single-`traf` parsing stays in ISOBMFF utils as `getTrunSamplesFromTraf`.
  - Not for duration: `getBoxesContent` / `getTRAFs` / `getDurationFromTrun` keep
    throwing, as a partial duration would be silently too short.
- Let through (error): text-track `mdat`, WebVTT `tfdt`/`mdat`, `patchSegment` required
  boxes, DASH `sidx` only when the container is certainly `"mp4"` AND `indexRange` is set
  (segment + text parsers). Otherwise caught: same as today (no index).
- TODOs added: text stream disposal (`period_stream.ts`), 64-bit size of 8
  (`getBoxOffsets`), double `trak` lookup (`removeDolbyVisionConfigData`).

## Where errors end up

- Segment parser throw -> `PIPELINE_PARSE_ERROR`. Audio/video: fatal. Text: not fatal, but
  the text stream is disposed for the whole Period (warning, no more subtitles), not just
  that segment. TODO in `period_stream.ts` (`onAdaptationStreamError`) to only skip that
  segment.
- WebVTT in MP4 is parsed in the text displayer -> push fails -> `BUFFER_APPEND_ERROR`,
  same text-stream disposal.
- Parse errors during a request: see "Parse errors during a request" below. New exposure
  from this change: text `mdat` throw in chunked text segments (low-latency mode only).
- Download path itself (loaders): unchanged, uses only `findCompleteBox` /
  `extractCompleteChunks`.

## Remaining known effects of the applied change

- `getTRAFs` (duration path): a malformed box inside a later `moof` still throws.
- **64-bit size of 8 (ffmpeg reads it as "to end"):** before, `patchSegment` worked with
  such an `mdat` (only uses its content start). Now throws. Chrome MSE rejects it anyway
  (from notes), so likely no real regression. TODO in `getBoxOffsets`.
- **`getUuidContent` trailing bytes:** loop runs while `offset < len` (not `+ 8`), so 4-7
  trailing bytes reading as size < 8 now throw. All callers catch: only a warning log.
- Cosmetic: log fallback `""` vs `new Error(...)` follows each file's existing style.

## Other players on "collect all boxes, malformed box after some found"

- hls.js `findBox`: never throws, keeps found boxes, keeps walking (checked).
- shaka: results go out through callbacks as boxes are read; unknown malformed boxes
  skipped, a known one gets an empty payload (reading it probably throws). Partly checked.
- dash.js (codem-isoboxer): top-level parse stops at an unreadable box, keeps earlier
  ones. Throw on size < header inside it not checked.
- From notes (unchecked): ffmpeg stops that level and keeps earlier; Firefox demuxer
  ignores the box; Chrome, media3, GPAC error.

## Parse errors during a request (checked, not implemented)

Existing behavior (any parse throw, not only from this change):

- Non-chunked or cached segment: correct. Parse runs inside the segment fetcher's `try` /
  `async` function -> request rejects -> `segment_queue` `request.catch` -> `stop` +
  `"error"` with `PIPELINE_PARSE_ERROR`. No retry, no CDN change.
- Chunked (fetch in low-latency mode, or DASH custom loaders using their `data`
  callback): wrong. Parse runs synchronously inside the loader's `onNewChunk`:
  - through `fetch`, the final `.catch` of `fetch.ts` turns it into
    `RequestError(ERROR_EVENT)`;
  - in all cases `scheduleRequestWithCdns` (`requestCdn`) sees a failed request:
    non-retryable -> current CDN blacklisted, next CDN requested; retryable -> retried.
    Only with a single CDN does it end up as a (wrong) error;
  - custom loaders: the exception escapes into the application's `data` callback.
- Deferred parse (init timescale not known yet, `segment_queue.ts` `onChunk`): runs inside
  a `waitUntilDefined` callback, called from `SharedReference.setValue`, which swallows
  listener errors (no log). Chunk never emitted, `fullyLoadedSegment` still sent,
  `completeSegment` finds nothing -> segment not buffered -> re-requested -> that time the
  parse is synchronous and the error goes through the request path. One silent wasted
  download.
- `integrity_checks.ts` (opt-in) wraps `callbacks.onNewChunk` in its `try` too, so it
  also catches parse errors, cancels and rejects through the loader: same CDN issue.
  Retrying on `INTEGRITY_ERROR` itself (incl. other CDN) is justified (corruption, poisoned
  cache); catching parse errors there is a side effect.

Rejected options:

- Rethrow `onData` errors unchanged in `fetch.ts`: right error code, but still goes
  through the CDN logic (blacklist + next CDN), and doesn't cover custom loaders.
- Catch in `load_chunked_segment_data.ts` `onData`, rethrow after `await fetchRequest`:
  same CDN issue, and reported as `PIPELINE_LOAD_ERROR`.
- Catch in `segment_queue.ts` `onChunk` for all paths: makes the non-chunked path worse
  (segment fetcher still calls `onAllChunksReceived` / `beforeEnded` after the error).
- Don't block the request on a parse error: audio/video are fatal anyway; for text it
  would only apply to chunked segments (behavior depending on how it was downloaded).

Proposed:

1. Chunked, `segment_fetcher.ts`:
   - child `TaskCanceller` linked to `cancellationSignal`, its signal given to
     `scheduleRequestWithCdns` and `loadSegment` (in `callLoaderWithUrl`);
   - `loaderCallbacks.onNewChunk`: if an error was already saved, return
     (`load_chunked_segment_data.ts` keeps calling `onNewChunk` for the other chunks of
     the same packet before checking cancellation); else `try` around
     `fetcherCallbacks.onChunk(...)`, on error save it and cancel the child canceller;
   - then: `fetch` aborts and rejects with the `CancellationError`; custom loaders call
     `abort` and reject with it (`abortCustomLoader`), later `data` calls ignored;
     scheduler rethrows cancellations without touching CDNs;
   - the existing `catch` after `scheduleRequestWithCdns`, before its
     `CancellationError` branch: if an error was saved, `onRequestEnd` like the "failed"
     branch, throw it. Same as non-chunked from there.
2. Deferred, `segment_queue.ts`, the `waitUntilDefined` callback in the media `onChunk`:
   `try` around `parse`; on error, if `!isComplete`: `canceller.cancel()` (sets
   `isComplete`, aborts the request if still running, clears the other pending init-wait
   callbacks registered with `clearSignal: canceller.signal`), then
   `this.stop("parse err")` and `this.trigger("error", err)` like `request.catch`.

With 1, parse errors no longer reach the `integrity_checks.ts` `try`.

## Open

- **null/undefined split instead of throw?** (null = absent, undefined = invalid). Pro:
  TypeScript forces handling. Con: the codebase merges them a lot (`?? undefined`,
  `isNullOrUndefined`), wrappers must propagate it. A discriminated union would be safer
  than null/undefined if going that way.
- **Size 0 in the fetch path:** throw (Chrome, media3) or wait and send at end of request
  (dash.js, hls.js). Leaning: wait. Needs the leftover to be sent at request end instead
  of dropped, which also fixes the silent drop.
- **Should parse errors be retried?** A parse error may come from corruption (poisoned
  cache, bad transfer), where a new download or another CDN could help. Leaning: no, as
  non-chunked parse errors aren't retried and integrity checks (opt-in) exist for that.
  To research: what other players do there.
- **`SharedReference.setValue` swallows every listener error** without any log (not just
  the deferred parse). Leaning: do like `EventEmitter.trigger` (rethrow in DEV,
  `console.error` otherwise). Separate change.
- Low priority: reject sizes above 2^53 like shaka.

## Still to do (unchanged by the applied change)

- 64-bit sizes read wrong in `extract_complete_chunks.ts` (`moof`, `mdat` and `moov`
  sizes re-read as 32-bit with `be4toi`; `findCompleteBox` already computes the right
  one). Original bug.
- Same bug in the WebVTT parser (`parse_mp4_embedded_wvtt.ts`).
- Leftover data at request end: dropped without log in the fetch path
  (`load_chunked_segment_data.ts`); dropped with a warning in the custom loader path
  (`segment_loader.ts`, on purpose). dash.js and hls.js push it at request end so MSE
  reports the error.
- `findCompleteBox` accepts sizes smaller than the header (rejects only <= 0). A check
  there was proposed, NOT agreed.
- Unit tests: new size checks, `extractCompleteChunks` (has none).
- `patchPssh` (`isobmff/utils.ts`) has no callers.
- `splitPsshBoxes` (DummyMediaElement `eme.ts`, experimental): infinite loop as soon as
  there's anything after the first PSSH box: each round calls `getBoxOffsets(data, pssh)`
  on the whole data from the start, so it finds the same box again. Pre-existing.
- `uuid` boxes with a size from 16 to 23 (or 24 to 31 with a 64-bit size): pass the new
  header check (which doesn't count the 16-byte `uuid` type), but the content starts after
  the box end: an empty box is returned. Pre-existing, not covered by the new check.

## Other implementations (from source; shaka, hls.js, dash.js, wasp-hls re-checked)

```markdown
| Implementation          | Size < header                                                   | 32-bit size 0                                | Very large sizes                  |
| ----------------------- | --------------------------------------------------------------- | -------------------------------------------- | --------------------------------- |
| Chrome MSE              | Error                                                           | Error while data arrives                     | Error above 2^31-1                |
| Firefox mp4parse-rust   | Error                                                           | Only allowed for mdat                        | u64                               |
| Firefox MSE AtomParser  | No check; size-8 wraps, looks incomplete                        | Stops (waits)                                | u64                               |
| Firefox demuxer Box.cpp | Box ignored, no error                                           | To end of received data                      | Ignored above INT64_MAX           |
| WebKit ISOBox.cpp       | Read fails                                                      | To end of buffer                             | Cut to buffer size                |
| ffmpeg                  | Stops that level, no error                                      | To end of parent                             | Negative, stops                   |
| GPAC                    | Error, except 32-bit 2-4 (4-byte filler)                        | Top level only, else error                   | u64                               |
| media3 (ExoPlayer)      | Error, except free box (fixed to 8)                             | Error if total length unknown                | Exception if top bit set          |
| shaka                   | Skips header, continues                                         | Same bug as rx-player (half mdat appended)   | Error above 2^53                  |
| hls.js                  | Accepted, jumps by that size                                    | Waits, sent at end (flush). 1 = "to end" too | No 64-bit support                 |
| wasp-hls                | One fn "not found"; other = rx-player copy (same infinite loop) | To end of buffer                             | -                                 |
| dash.js                 | No check                                                        | Waits, sent at end of request                | Size 1 = jumps 1 byte, misaligned |
```

- All of them accept size == header.
- No web player throws on size 0.
- shaka fixed the 64-bit-size-0 hang (`64ff65f57`, #10548) by clamping, not throwing.
- 32-bit size 4: hls.js, dash.js, wasp-hls (copy) land correctly; shaka misaligns.
- ffmpeg: a 64-bit size of **8** means "to end".
- wasp-hls first fn checks `< 8`, so 64-bit sizes 8-15 pass.
- Safari MSE (AVFoundation) is closed source; not checked.

## Supplementary Model output not read yet by user

64-bit size of 8, clarified:

- The header is 16 bytes there (the 32-bit size of 1, the type, then the 64-bit size), so
  8 is smaller than the header.
- Before, getBoxOffsets returned a correct content start with an end before it.
  patchSegment only uses mdat's content start, so it worked. Now it throws.
- Other players:
  - ffmpeg reads it as "to end".
  - hls.js treats any 32-bit size of 1 as "to end", so it works.
  - dash.js jumps 1 byte and misaligns.
  - shaka continues.
  - Chrome MSE, GPAC and media3 error. Firefox's MSE parser stalls. Both of these are from
    the notes.
- If Chrome rejects it when the segment is appended, there's no real regression.

Text errors, traced this time:

- mdat throws become PIPELINE_PARSE_ERROR.
- WebVTT-in-MP4 throws come from the text displayer and become BUFFER_APPEND_ERROR.
- Either way, text errors aren't fatal. But the text stream is closed for the whole
  Period, so one bad segment removes subtitles until the next Period. Today only that
  segment is empty.

We may want to keep the warning but keep the buffer around? Case-by-case?
