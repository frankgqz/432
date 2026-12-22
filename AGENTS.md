# 432 — the driver's music player (Frank's music/uber/432 app)

 The workspace (Frank's folder convention, 2026-11-18): `432/repo/` = the
 git home = THIS folder (the code + this file travel together); `432/music/`
 = the master shelf, outside git by construction. The vocabulary: `repo` =
 the pure git home one folder down · `source` = the code folder when git
 sits at the project root (origin rejected — git's own remote word).

 A PWA that plays music at A=432 in the car. Roadmap = Frank's own
 `⌁ docs/projects/Ϟ music.md` (9 lines: playable while driving · installable ·
 ±key/±bpm/432 toggle · YouTube playlists · 440→432 conversion · detect ·
 auto-adjust · car buttons · fades).

## The clarifying round (2026-11-18, Frank's answers)
- Conversion = FULL time-stretch engine from day one (no Audacity baking):
 `@soundtouchjs/audio-worklet` — pitch and tempo travel INDEPENDENTLY.
- Sources = local files + a YouTube playlist tab (both).
- v0 extras = crossfade between songs + ±key/±bpm fine-tune (independent).
 No shuffle, no sleep timer.
- Library = a handful of favourites (under ~30).

## Stack & layout
- Vite + TypeScript, vanilla (no framework). Build = `tsc --noEmit && vite build`.
- `src/audio.ts` — the Engine: AudioContext + SoundTouchNode (worklet) graph
 buffer source → lane gain (crossfade) → trackGain (loudnorm) → node →
 master → out.
- `src/library.ts` — IndexedDB blob store (survives reloads = the installed app).
- `src/main.ts` — driver UI + MediaSession (car wheel buttons) + progress.
- `public/manifest.webmanifest` — PWA (portrait standalone). Icons = TODO.

## Engine notes (the load-bearing facts)
- `SoundTouchNode.register(ctx, processorUrl)` BEFORE `new SoundTouchNode({context})`.
- `node.pitch` = multiplier; the 432 toggle = 2^(-31.766/1200) = 432/440.
 ±key = semitones on top (total cents = keySemis*100 + (is432 ? -31.766 : 0)).
- TEMPO without pitch: set BOTH `src.playbackRate` and `node.playbackRate`
 to the same value (the processor compensates). v0 tempo = 0.75..1.5.
- Fade-between = the lane gain ramp (0.5s out / 0.5s in) — the roadmap's
 "fade in out" reads as dip, not overlap; overlap = later if wanted.
- The AudioContext is created on first gesture (mobile autoplay rules).

## Where the music lives (the storage truth)
- Imported tracks = browser **IndexedDB** (db "432", store "tracks") = a COPY
 per browser, per device. Importing on the PC does NOT reach the phone —
 each device imports its own library (music/ = the master shelf on disk).
- Remove = LONG-PRESS a row (550ms) -> confirm -> gone from that device's
 library. music/ on disk is never touched by the app.

## Loudnorm (static gain, 2026-11-24)
- ONE gain number per track (LUFS measured at import + play-heal), applied
 in the engine — no dynamic processing, so dynamics inside the track survive
 (Frank's pick: "static okay"; radio/ffmpeg-single-pass = the dynamic kind).
- Target = -20 LUFS (Frank's pick 2026-11-24: quiet runs = more volume-knob
 leeway; the knob is the real fader in a car. Was -14 for a day. ffmpeg
 loudnorm's default = -24; EBU R128 broadcast = -23.)
- Attenuation free, boost capped +6dB (raising a quiet master raises its
 noise floor). Gain rides its own node (trackGain), never the fade lane.
- Measurement = ITU-R BS.1770 (K-weighting pair + 400ms blocks, 75% overlap,
 two-stage gating). Bench `_scratch/lufs-test.ts` 6/6, reads within 0.02 LU
 of ffmpeg loudnorm's input_i on the same samples.

## Known limits (honest, by design)
- YouTube tab: a PWA cannot pipe YT audio through the engine (cross-origin) —
 the YT player can only get the RATE trick (coupled tempo). Local files get
 the real treatment. (The tab is not built yet.)
- The worklet asset = `soundtouch-processor-*.js` emitted by Vite (73 kB).
- No service worker yet = the PWA installs but needs the network for the
 shell; audio is all local. SW caching = next polish.

## Hosting (Frank's call, 2026-11-18)
- Cloudflare (Workers-static), NOT Vercel: the infra line he already pays,
 the DNS is Cloudflare-native, and `npx wrangler deploy` never lags behind a
 webhook. Deploy = Frank's shell: `cd C:\Code\craft\432\repo && npm run deploy`.
 Domain = Custom Domains tab -> 432.gqz.app (writes the record + cert).
 Verify the DEPLOYED artifact after (the deployed-state law).

## The library surface (Frank's call, 2026-12-12)
- Two pages, never merged: `/` = the driver (PWA, big targets,
 offline-tolerant), `/library` = the workbench (the D1-backed
 manager: rows, tags, urls, ordering, the download queue).
- The checkbox "load into player" IS the bridge (declarative): the
 player's list = rows with `wanted=1` AND `status=shipped`. There is
 no send button by design - ticking is sending.
- The download queue is opt-in per row: the download button sets
 `requested=1` (the lane's only door); the checkbox never queues.
- Tag filter lives in both: the full machinery in /library, a small
 strip in the player ("just this tag") = later.
- Links store the canonical `https://www.youtube.com/watch?v=<id>`
 form; names = the official youtube titles; durations measured at
 import (the lane) and healed when a link swaps.

## The import pipeline (server-side — Frank's call 2026-12-22)
- "B": the download runs on `main`, never on Frank's PC ("the songs
  downloaded shouldn't be related to my computer"). Click download →
  the worker sees `requested=1` + empty progress → POSTs the row to the
  shelf's `/fetch` (bearer = SHELF_TOKEN, youtube links only) → the
  container's `/app/job.py` does yt-dlp → loudnorm(-20) → `/shelf/<safe
  name>.mp3` → stamps the row shipped (library token rides the trigger
  body). No ticks, no queues waiting: click = start (measured ~20s).
- The container (`432` on `main`) = `server/` image: ffmpeg + yt-dlp +
  deno (the youtube challenge solver) baked in; shelf mount is
  read-write; youtube cookies at `/home/ubuntu/432-secrets/cookies.txt`
  (mounted read-only at `/app/secrets/` — yt-dlp gets a writable COPY).
- The PC lane (`atelier/_loops/library/lane.py`) = the 3h fallback now:
  it retries rows the server left `requested` (retry-after.json = the 1h
  failure backoff). Same chain, same file naming (`safe()`), so the two
  never disagree.
- Scars: python-urllib needs a browser User-Agent (CF bot rule 1010) on
  BOTH the api and the report-back; piece-assembled auth must be
  checked for length ("Be"+"earer " = 56 ≠ 55 = the silent 401).

## The cookie door (the incognito freeze — 2026-12-24)

downloads need signed-in youtube cookies; the door is a FROZEN session:
incognito window -> log into youtube -> same tab to `www.youtube.com/robots.txt`
-> "Get cookies.txt LOCALLY" export -> CLOSE the incognito window forever.
that session never reopens, so youtube never rotates it (the yt-dlp wiki's
own recipe) — the export's expiry showed 2028-01-26. the file ships to
`main:/home/ubuntu/432-secrets/cookies.txt` (ssh stdin) + the PC lane's
`C:\Code\craft\432\cookies.txt`.

walls that make the freeze necessary (probed 2026-12-24):
- chrome locks its cookie db from every outside reader while it runs
  (yt-dlp#7271 in the flesh — all five read variants denied)
- chromium cookie values are `v20` app-bound encrypted (2024+) — dpapi +
  aes-gcm handle v10/v11 only; v20 needs the browser's own elevation service
- oauth is dead (yt-dlp changelog 2024.11.18: "use cookies instead"),
  `--cookies-from-browser` is dead

the trigger to re-do the freeze: a job fails with "cookies are no longer
valid" (the badge stamps grey `failed`). re-kick rules: a BROWSER user-agent
is mandatory (cf bot rule 1010 -> 403), and the kick only fires on
`requested=1 && progress empty` (a `failed` row must be posted with
progress cleared first). no daily schedule is needed — the freeze is the
whole maintenance.

## Open threads
→ The remote loader is LIVE: worker `/audio/<file>` → `audio.gqz.app`
(tunnel `33e0ac16`) → the shelf. Remaining: PWA icons.
→ PWA icons (the manifest's icons array is empty = install prompt is weak).
→ The YouTube playlist tab (rate-trick only).
→ Service worker (offline shell).
→ Long-press on ± for fast steps; now-playing screen polish.