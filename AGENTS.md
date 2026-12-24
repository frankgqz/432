# 432 — the driver's music player (Frank's music/uber/432 app)

 The workspace (Frank's folder convention, 2026-11-18): `432/repo/` = the
 git home = THIS folder (the code + this file travel together); `432/music/`
 = the master shelf, outside git by construction. The vocabulary: `repo` =
 the pure git home one folder down · `source` = the code folder when git
 sits at the project root (origin rejected — git's own remote word).

 The one page at https://432.gqz.app: the player (top) + the library
 (below). Roadmap = Frank's own `⌁ docs/projects/Ϟ music.md` (9 lines:
 playable while driving · installable · ±key/±bpm/432 toggle · YouTube
 playlists · 440→432 conversion · detect · auto-adjust · car buttons ·
 fades).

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
- `src/player.ts` / `src/library-page.ts` — the two pages (below).
- `public/manifest.webmanifest` — PWA (portrait standalone). Icons = TODO.
- `worker.js` + D1 `432-library` — the API (rows, votes, playlists, the
 import door) behind both pages; `assets/main-<hash>.js` = the bundle.
- `server/` — the shelf container on `main` (`server.py` import door +
 `job.py` pipeline + `analyze.ts` under deno) and the home-exit pieces.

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
 webhook. Deploy = `npm run deploy` in this folder. Domain = Custom Domains
 tab -> 432.gqz.app (writes the record + cert). Verify the DEPLOYED
 artifact after (the deployed-state law) — probe with a cache-busting
 query (index.html is max-age=0 and a raced load renders a mixed state).
- Container on `main` (image `shelf-job`): code builds from
 /home/ubuntu/432-build (COPY server.py job.py analyze.ts tuning.ts
 loudness.ts). Recipe: `docker tag shelf-job shelf-job:rollback-<date>`
 -> copy the changed files -> `docker build -t shelf-job .` -> recreate the
 `432` container with the inspect-generated run script (env values never
 leave the VM: /tmp/run432.sh built from `docker inspect 432`). Binds:
 /srv/432:/shelf + /home/ubuntu/432-secrets:/app/secrets:rw; port 8080
 (behind the cloudflared tunnel to audio.gqz.app); unless-stopped.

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
- Frank's standing UI rules: no circled numbers; tags = pills (never
 CSV); deletes always confirm; the footer counts read ready/selected/
 total as bare numbers.

## The import pipeline (server-side — Frank's call 2026-12-22)
- "B": the download runs on `main`, never on Frank's PC ("the songs
 downloaded shouldn't be related to my computer"). Click download ->
 the worker sees `requested=1` + empty progress -> POSTs the row to the
 shelf's `/fetch` (bearer = SHELF_TOKEN, youtube links only, and the door
 REQUIRES a row id — headless kicks can never mint rows) -> the
 container's `/app/job.py` does yt-dlp -> loudnorm(-20) -> `/shelf/<safe
 name>.mp3` -> stamps the row shipped (library token rides the trigger
 body). Votes (tuningCents/key/bpm/lufs) are stamped at download via deno
 `analyze.ts`. Measured ~20s direct, ~1min through the straw.
- The 432 proxy loopback (Frank's name 2026-12-24; was "home-exit" / the
  straw — why: youtube's bot wall "Sign in to confirm you're not a bot"
  trusts home IPs; `main` is a datacenter IP). Three pieces:
  1. frank-pc `server/proxy-loopback.py` — loopback-only SOCKS
     127.0.0.1:1080 + supervised `ssh -N -R 1080:127.0.0.1:1080 main`
     (re-dials every 5s). Allowlist (2026-12-25): the door dials ONLY
     youtube/google/gqz.app hosts on 80/443, public IPs — so a
     compromised `main` borrows the home IP but never reaches frank-pc's
     :9222 CDP plane or the LAN. Refusals log `refused: host:port`.
     Auto-start: Startup folder
     `432 proxy loopback.vbs`. Log: %TEMP%/proxy-loopback.log.
 2. `main` `home-pipe.service` (/opt/home-pipe/pipe-relay.py) — relays
 172.17.0.1:1080 -> 127.0.0.1:1080 for the container; its ExecStartPre
 keeps an iptables ACCEPT scoped to 172.16.0.0/12 (OCI's input chain
 REJECTs everything new otherwise — bring-up bug 2026-12-24).
 3. `job.py` PROXY = `socks5h://172.17.0.1:1080` (PROXY_URL env
 overrides), graceful direct fallback ("straw down - retrying direct").
- Custom names are wiped by the official title at download request
 (Frank's rule — the shelf file follows the source).
- The PC lane (`atelier/_loops/library/lane.py`) = the 3h fallback: it
 retries rows the server left `requested` (retry-after.json = the 1h
 failure backoff). Same chain, same file naming (`safe()`), so the two
 never disagree.
- Job errors: `yerr()` keeps the ERROR lines — the old tail window cut
 the message heads and cost two diagnoses.

## The cookie door (the jar on main — current state 2026-12-24)
- /home/ubuntu/432-secrets/cookies.txt = the Netscape jar yt-dlp rides
 (mounted read-only at /app/secrets/ — yt-dlp gets a writable COPY). It
 is the BELT now: age-gated/members content; ordinary downloads ride the
 straw without it.
- History: the incognito freeze (frozen session export) -> the cookie
 relay extension in Frank's `AI` Chrome profile (30-min alarm -> Netscape
 export POST /cookies with COOKIE_TOKEN) -> the `AI` profile DELETED
 2026-12-24. Current source = the connect browser (automation Chrome,
 fgqzai logged into youtube.com, NO chrome sync — that keeps Frank's
 identity out). Maintenance = MANUAL: `Network.getAllCookies` via CDP ->
 youtube.com rows -> the relay's exact Netscape format -> POST
 https://audio.gqz.app/cookies (browser User-Agent mandatory — CF rule
 1010). Refresh trigger: a row badge says "failed: cookie expired"
 (job.py maps the bot wall to exactly that). Fix = one command: export
 the connect browser's jar (CDP `Network.getAllCookies` -> the
 youtube/google rows, Netscape) and run
 `python server/cookie-push.py jar.txt` from frank-pc — it pushes the
 jar AND re-kicks the rows the wall stopped. No loop, no extension
 (Frank 2026-12-25: "i would rather have no loops and extensions if not
 necessary").
- Auto-refresh (Frank 2026-12-25: "yes the listener pls"): the wall is
  the TRIGGER. `job.py`, on "Sign in to confirm", fetches a fresh jar
  from frank-pc's jar door (proxy-loopback.py piece 3, :18877 -> the
  tunnel -> 172.17.0.1:18877, cookie-token gated, CDP
  `Network.getAllCookies` -> youtube/google rows) and retries once,
  persisting the jar. No timer, no loop. If fresh cookies STILL wall,
  the debug browser's own fgqzai login is stale - sign in there.
- Walls that justify the whole door (probed 2026-12-24): chrome locks its
 cookie db from every outside reader while it runs (yt-dlp#7271 in the
 flesh); chromium cookie values are `v20` app-bound encrypted (2024+) —
 dpapi + aes-gcm handle v10/v11 only; oauth is dead (yt-dlp changelog
 2024.11.18: "use cookies instead"), `--cookies-from-browser` is dead.
- Re-kick rules: a BROWSER user-agent is mandatory (cf 1010 -> 403), and
 the kick only fires on `requested=1 && progress empty` (a `failed` row
 must be posted with progress cleared first).

## Conventions & gotchas
- UI: row re-renders (saves, moves, the poller) carry focus + caret across
 the innerHTML swap — never re-render `#rows` without the carry (typing
 was eaten twice before it).
- Player knobs persist per device in localStorage: `432.now` (bookmark),
 `432.fade`, `432.xfade`, `432.reverb`. The refresh restore lands PAUSED
 near the saved position (browsers forbid autoplay).
- Scars: python-urllib needs a browser User-Agent (CF bot rule 1010) on
 BOTH the api and the report-back; piece-assembled auth must be checked
 for length ("Be"+"earer " = 56 ≠ 55 = the silent 401).
- tsc needs `node scripts/ensure-natives.mjs` first (typescript-linux-x64).

## Open threads
→ The remote loader is LIVE: worker `/audio/<file>` → `audio.gqz.app`
 (tunnel `33e0ac16`) → the shelf. Remaining: PWA icons.
→ PWA icons (the manifest's icons array is empty = install prompt is weak).
→ The YouTube playlist tab (rate-trick only).
→ Service worker (offline shell).
→ Long-press on ± for fast steps; now-playing screen polish.
? Footer number order (ready/selected/total) awaiting Frank's confirm;
 Nuvole Bianche manual re-tune (68 vs 107 BPM) offered, unanswered.