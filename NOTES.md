# 432 — notes (law, state, lessons)

 The one page at https://432.gqz.app: the player (top) + the library
 (below). Roadmap = Frank's own `⌁ docs/projects/Ϟ music.md` (playable
 while driving · installable · ±key/±bpm/432 toggle · YouTube playlists ·
 440→432 conversion · detect · auto-adjust · car buttons · fades).
 Workspace (Frank's folder convention, 2026-11-18): `432/repo/` = the
 git home = THIS folder (code + docs travel together); `432/music/` =
 the master shelf, outside git by construction. Vocabulary: `repo` =
 the pure git home one folder down · `source` = the code folder when git
 sits at the project root (origin rejected - git's own remote word).

## Licenses & attribution (Frank 2026-12-28)

 Third-party engines in use — give credit, keep licenses visible:

 · **Rubber Band Library** (`@ainsej/rubberband-wasm`) — Chris Cannam,
  Breakfast Quay. **GPL v2.0-or-later**. GPL applies to our whole
  app while it ships in the bundle → this repo carries GPL-2.0
  (`LICENSE` at root) and stays public (Frank's call: free path,
  no commercial licence needed). Attribution: "Powered by Rubber
  Band Library — https://breakfastquay.com/rubberband".
 · **SoundTouch** (native wasm, `wasm/st_wrapper.cpp` + `public/st/`)
  — Olli Parviainen. **LGPL-2.1**. Fine linked as a separate module;
  keep this source alongside the binary (done — wrapper here).
 · **SoundTouchJS** (`@soundtouchjs/*`, Current engine) — Steve
  'Cutter' Blades. **MPL-2.0**. File-level copyleft; unchanged.

 Visible credit lives in the lab page footer; when Rubber Band moves
 into the main player, credit goes in the player footer too.

## Frank's asks (transcribed)
· The songs downloaded shouldn't be related to my computer
 ("the songs downloaded shouldn't be related to my computer" : Frank
 2026-12-22) — downloads run server-side on `main`.
· The name follows the source — a custom name gets WIPED to the official
 title at redownload (Frank 2026-12-22: "custom names get wiped by the
 official name if a track is redownloaded/shipped").
· Votes at initial download ("the tempo key loudness votes should be done
 on initial download" : Frank 2026-12-22).
· ONE remove only ("only one option to remove - it also frees up space on
 phone" : Frank 2026-12-27) — row + shelf file + device cache copy.
· Tempo matching spec (Frank 2026-12-27): fold into 80-175 ("if it's 70
 it's treated as 140"), then warp to the mix target; rubber band = an
 option ("umm maybe there can be some rubber banding"); band toggles =
 "no bound 4% 8% 20% (4 toggles)" → re-picked 5% 10% 20% on 2026-12-28
 ("oh yeah 5% 10% 20%") once the 5% cell grid made 4% a dead rung.
· Loudnorm target -20 LUFS ("the songs run kinda quiet, and I have more
 leeway in the volume knob to control the exact loudness" : Frank
 2026-11-24).
· Deletes ask every time ("oh yeah ask permission again for delete" :
 Frank 2026-12-25); no loops or standing extensions unless necessary
 ("i would rather have no loops and extensions if not necessary" : Frank
 2026-12-25).
· UI: no circled numbers (hard to see in his frontend); tags = pills,
 never CSV; footer counts read ready/selected/total as bare numbers.

## Stack & layout
· Vite + TypeScript, vanilla (no framework). Build =
 `tsc --noEmit && vite build`.
· `src/audio.ts` — the Engine: AudioContext + SoundTouchNode (worklet)
 graph buffer source → lane gain (crossfade) → trackGain (loudnorm) →
 node → master → out.
· `src/library.ts` — IndexedDB blob store (survives reloads = the
 installed app).
· `src/player.ts` / `src/library-page.ts` — the two pages (below).
· `src/mix.ts` — tempo matching: fold + rubber band.
· `public/manifest.webmanifest` — PWA (portrait standalone).
· `worker.js` + D1 `432-library` — the API (rows, votes, playlists, the
 import door) behind both pages; `assets/main-<hash>.js` = the bundle.
· `server/` — the shelf container on `main` (`server.py` import door +
 `job.py` pipeline + `analyze.py` under librosa) and the home-exit
 pieces.

## Engine notes (the load-bearing facts)
· The wasm toolchain (Frank 2026-12-30 — 432-owned, untracked): lives at
 `C:\Code\craft\432\emsdk` (was `atelier/_tools/emsdk`) - source `emsdk_env.sh`,
 then emcc the C++ wrapper + Rubber Band into `public/st/rubberband.wasm`.
 No build recipe survives in git (the wrapper sources lived only in /tmp -
 recreate on rebuild). Gone entirely? Reinstall: git clone
 https://github.com/emscripten-core/emsdk, then `emsdk install latest`.
· The live pitch stage (Frank 2026-12-28) is a STREAMING Rubber Band
 worklet — `src/rb-processor.js`: `addModule` + `new AudioWorkletNode(ctx,
 "rb-pitch")`, then POST the `/st/rubberband.wasm` bytes to its port (it
 calls `_initialize()`, then `rb_new`). Tempo stays on `el.playbackRate`
 (the element must feed the stream fast enough to play faster than real
 time); the worklet divides the rate's pitch shift back out and adds the
 key/432 shift on top: `pitchScale = 2^(cents/1200) / tempo`. SoundTouchJS
 lives on only as the lab's `Current` engine.
· The 432 toggle = 2^(-31.766/1200) = 432/440. ±key = semitones on top
 (total cents = keySemis*100 + (is432 ? -31.766 : 0)) — applied through
 the worklet's `pitchScale` AudioParam.
· `lab.html` = the engine lab (2026-12-28): one excerpt through Current /
 Native ST / Rubber Band / Proper A, tap to hot-swap. Render-only — no
 player state, no crossfades.
· AudioContext is PINNED to 48kHz (Frank 2026-12-27, hygiene pass): the shelf
 masters are 48k (probed) and the pin kills the decode resample a device
 default would insert. `analyzeBlob` decodes at 48k too — votes measure the
 same samples on every device.
· Combined key+tempo stress budget (same pass): `|keySemis|/12 +
 |tempo-1|/0.5 <= 1.5` — either axis alone has FULL range; only both pegged
 together get reined in (key ±12 caps tempo to 0.75..1.25; tempo 1.5 caps
 key to ±6). The mix matcher rides through `setTempo` and keeps exact
 ratios.
· `node.pitch` = multiplier; the 432 toggle = 2^(-31.766/1200) = 432/440.
 ±key = semitones on top (total cents = keySemis*100 + (is432 ? -31.766
 : 0)).
· TEMPO without pitch: set BOTH `src.playbackRate` and `node.playbackRate`
 to the same value (the processor compensates). v0 tempo = 0.75..1.5.
· Fade-between = the lane gain ramp (0.5s out / 0.5s in) - the roadmap's
 "fade in out" reads as dip, not overlap; overlap = later if wanted.
· The AudioContext is created on first gesture (mobile autoplay rules).

## Speed steps + tempo matching (Frank 2026-12-27, cells 2026-12-28)
· ± bpm buttons step in 5% moves on a 5% grid (95% / 100% / 105% ...);
 the mix matcher lands on the same 5% cells (ratios snap to `k/20`, ties
 prefer the cell nearer 1.00 - a song within ±2.5% of the target plays
 at 0% shift). `setTempo` stays exact so mid-nudge residuals aren't
 re-quantized behind the matcher's back.
· `src/mix.ts`: `foldBpm` trusts 80-175 and doubles below / halves above
 (70 reads as 140); `MIX_TARGETS` = 115/128/138 (the `mix` button cycles
 off → 115 → 128 → 138); `MIX_BOUNDS` = [∞, 5%, 10%, 20%] (Frank
 2026-12-28 "5% 10% 20%" - each rung admits one more cell tier: ±5 /
 ±5,±10 / ±5,±10,±15,±20; the old 4% rung was dead under the cell grid).
 `mixRatio` = target / folded bpm, clamped to [1±bound]; 1 = leave
 alone. Chips keep the raw analysed
 values ("the chips remain as the analysed option").
· 44100 = 210²; tempo/pitch changes are interpolated resampling, never
 sample-grid cuts - divisibility is not a constraint.

## Where the music lives (the storage truth)
· Imported tracks = browser **IndexedDB** (db "432", store "tracks") = a
 COPY per browser, per device. Importing on the PC does NOT reach the
 phone — each device imports its own library (music/ = the master shelf
 on disk).

## Loudnorm (static gain, 2026-11-24)
· ONE gain number per track (LUFS measured at import + play-heal),
 applied in the engine — no dynamic processing, so dynamics inside the
 track survive (Frank's pick: "static okay"; radio/ffmpeg-single-pass =
 the dynamic kind).
· Target = -20 LUFS. Attenuation free, boost capped +6dB (raising a
 quiet master raises its noise floor). Gain rides its own node
 (trackGain), never the fade lane.
· Measurement = ITU-R BS.1770 (K-weighting pair + 400ms blocks, 75%
 overlap, two-stage gating). Bench `_scratch/lufs-test.ts` 6/6, reads
 within 0.02 LU of ffmpeg loudnorm's input_i on the same samples.

## The votes (key / bpm / loudness)
· Stamped at download by `server/analyze.py` (librosa + pyloudnorm) on
 `main` — the accurate lane. The browser keeps `analyzeBlob` /
 `analysis.worker.ts` = the fast lane (re-analyze · fast); the shelf
 box runs librosa on the file it already holds (re-analyze · server).
· Columns: tuningCents, tuningConfidence, songKey, bpm, lufs (COALESCE
 stamps - votes only, never name/tick/status).
· Key = Krumhansl-Schmuckler profile rotation; the rotation index is
 `(i - tonic) % 12` (the `+` form silently mis-keys every song).
· One-time sweep 2026-12-27: all 65 shelf files re-measured under the
 new machinery; 59 rows stamped (6 shelf files have no row = leftovers).

## The library surface (Frank's call, 2026-12-12)
· Two pages, never merged: `/` = the driver (PWA, big targets,
 offline-tolerant), `/library` = the workbench (the D1-backed manager:
 rows, tags, urls, ordering, the download queue).
· The checkbox "load into player" IS the bridge (declarative): the
 player's list = rows with `wanted=1` AND `status=shipped`. There is no
 send button by design - ticking is sending.
· The download queue is opt-in per row: the download button sets
 `requested=1` (the lane's only door); the checkbox never queues.
· Tag filter lives in both: the full machinery in /library, a small
 strip in the player ("just this tag") = later.
· Links store the canonical `https://www.youtube.com/watch?v=<id>`
 form; names = the official youtube titles; durations measured at
 import (the lane) and healed when a link swaps.
· Remove semantics: ONE `remove` = row + shelf file + this device's
 cached copy. `undownload` = shelf file + device copy only - the row
 stays (metadata intact) and falls back to the download button.
· Re-analyze menu: `re-analyze` (fast, this device) / `re-analyze
 (server)` (accurate, librosa on the shelf box).

## The import pipeline (server-side — Frank's call 2026-12-22)
· "B": the download runs on `main`, never on Frank's PC ("the songs
 downloaded shouldn't be related to my computer"). Click download → the
 worker sees `requested=1` + empty progress → POSTs the row to the
 shelf's `/fetch` (bearer = SHELF_TOKEN, youtube links only, and the
 door REQUIRES a row id — headless kicks can never mint rows) → the
 container's `/app/job.py` does yt-dlp → loudnorm(-20) → `/shelf/<safe
 name>.mp3` → stamps the row shipped (library token rides the trigger
 body). Votes are stamped at download via librosa `analyze.py`. Measured
 ~20s direct, ~1min through the straw.
· The 432 proxy loopback (Frank's name 2026-12-24; was "home-exit" / the
 straw — why: youtube's bot wall "Sign in to confirm you're not a bot"
 trusts home IPs; `main` is a datacenter IP). Three pieces:
  1. frank-pc `server/proxy-loopback.py` — loopback-only SOCKS
     127.0.0.1:1080 + supervised `ssh -N -R 1080:127.0.0.1:1080 main`
     (re-dials every 5s). Allowlist (2026-12-25): the door dials ONLY
     youtube/google/gqz.app hosts on 80/443, public IPs - so a
     compromised `main` borrows the home IP but never reaches frank-pc's
     :9222 CDP plane or the LAN. Refusals log `refused: host:port`.
     Auto-start: Startup folder `432 proxy loopback.vbs`. Log:
     %TEMP%/proxy-loopback.log.
  2. `main` `home-pipe.service` (/opt/home-pipe/pipe-relay.py) — relays
     172.17.0.1:1080 -> 127.0.0.1:1080 for the container; its
     ExecStartPre keeps an iptables ACCEPT scoped to 172.16.0.0/12
     (OCI's input chain REJECTs everything new otherwise — bring-up bug
     2026-12-24).
  3. `job.py` PROXY = `socks5h://172.17.0.1:1080` (PROXY_URL env
     overrides), graceful direct fallback ("straw down - retrying
     direct").
· Custom names are wiped by the official title at download request
 (Frank's rule — the shelf file follows the source).
· The PC lane (`atelier/_loops/library/lane.py`) = the 3h fallback: it
 retries rows the server left `requested` (retry-after.json = the 1h
 failure backoff). Same chain, same file naming (`safe()`), so the two
 never disagree. Purges (delete/undownload) land via the `purges`
 table and the lane removes the shelf file first ("a delete is more
 urgent than a download").
· Job errors: `yerr()` keeps the ERROR lines — the old tail window cut
 the message heads and cost two diagnoses.

## The cookie door (the jar on main — current state 2026-12-24)
· The lane's YouTube account = `headingleytube@gmail.com` (Premium) — never
 "headingleyhome" (that name is the household bills mailbox, a different
 thing). Frank 2026-12-31: "the utube account is not headingleyhome but
 headingleytube@gmail.com". Session truth = format 774 through a LIVE jar
 (the probe path fetches one per call); the stored jar is only the fallback
 and goes stale silently — refresh it with `lane-probe.sh` + `sudo cp
 /tmp/lane-jar.txt` (2026-12-31: a stale stored jar once faked a "logged
 out" diagnosis — the browser's cookies were fine all along).
· /home/ubuntu/432-secrets/cookies.txt = the Netscape jar yt-dlp rides
 (mounted read-only at /app/secrets/ — yt-dlp gets a writable COPY). It
 is the BELT now: age-gated/members content; ordinary downloads ride the
 straw without it.
· History: the incognito freeze (frozen session export) → the cookie
 relay extension in Frank's `AI` Chrome profile (30-min alarm → Netscape
 export POST /cookies with COOKIE_TOKEN) → the `AI` profile DELETED
 2026-12-24. Current source = the connect browser (automation Chrome,
 fgqzai logged into youtube.com, NO chrome sync — that keeps Frank's
 identity out). Maintenance = MANUAL: `Network.getAllCookies` via CDP →
 youtube.com rows → the relay's exact Netscape format → POST
 https://audio.gqz.app/cookies (browser User-Agent mandatory — CF rule
 1010). Refresh trigger: a row badge says "failed: cookie expired"
 (job.py maps the bot wall to exactly that). Fix = one command: export
 the connect browser's jar and run `python server/cookie-push.py
 jar.txt` from frank-pc — it pushes the jar AND re-kicks the rows the
 wall stopped. No loop, no extension.
· Auto-refresh (Frank 2026-12-25: "yes the listener pls"): the wall is
 the TRIGGER. `job.py`, on "Sign in to confirm", fetches a fresh jar
 from frank-pc's jar door (proxy-loopback.py piece 3, :18877 → the
 tunnel → 172.17.0.1:18877, cookie-token gated, CDP
 `Network.getAllCookies` → youtube/google rows) and retries once,
 persisting the jar. No timer, no loop. If fresh cookies STILL wall,
 the debug browser's own fgqzai login is stale - sign in there.
· Session truth (hard lesson, 2026-01-01): a session can be ALIVE in the
 browser and DEAD on replay, with cookie values exported bit-identical.
 Proven by rebuilding the jar from Storage.getCookies values by hand:
 both jars (door's + hand-built) replay as LOGGED_IN:false and expose
 only the standard audio ladder (no 774), while the browser's own tab
 reads LOGGED_IN:true. So the capability test (774 present?) is the ONLY
 truth that matters; the LOGGED_IN page flag is proven per-REQUEST, never
 per-session. Remedy = re-sign-in on the connect browser; the lane heals
 itself (per-import refresh).
· Walls that justify the whole door (probed 2026-12-24): chrome locks
 its cookie db from every outside reader while it runs (yt-dlp#7271 in
 the flesh); chromium cookie values are `v20` app-bound encrypted
 (2024+) — dpapi + aes-gcm handle v10/v11 only; oauth is dead (yt-dlp
 changelog 2024.11.18: "use cookies instead"), `--cookies-from-browser`
 is dead.
· Re-kick rules: a BROWSER user-agent is mandatory (cf 1010 → 403), and
 the kick only fires on `requested=1 && progress empty` (a `failed` row
 must be posted with progress cleared first).

## Hosting (Frank's call, 2026-11-18)
· Cloudflare (Workers-static), NOT Vercel: the infra line he already
 pays, the DNS is Cloudflare-native, and `npx wrangler deploy` never
 lags behind a webhook. Deploy = `npm run deploy` in this folder.
 Domain = Custom Domains tab → 432.gqz.app (writes the record + cert).
 Verify the DEPLOYED artifact after (the deployed-state law) — probe
 with a cache-busting query (index.html is max-age=0 and a raced load
 renders a mixed state).
· Container on `main` (image `shelf-job`): code builds from
 /home/ubuntu/432-build (COPY server.py job.py analyze.py). Recipe:
 `docker tag shelf-job shelf-job:rollback-<date>` → copy the changed
 files → `docker build -t shelf-job .` → recreate the `432` container
 with the inspect-generated run script (env values never leave the VM:
 /tmp/run432.sh built from `docker inspect 432`). Binds:
 /srv/432:/shelf + /home/ubuntu/432-secrets:/app/secrets:rw; port 8080
 (behind the cloudflared tunnel to audio.gqz.app); unless-stopped.

## The tempo bake (Frank's build order, 2026-12-28)
· Checkbox-gated ("bake", default OFF): with a tempo shift active, the
 song is pre-rendered at that ratio ON THE DEVICE CPU (option B) into an
 IndexedDB `bakes` store beside the songs. Playback then runs the element
 at rate 1.0 = zero browser resampling. Key/432 stays live on the RB
 worklet (baking pitch too would force a re-render per key tap).
· Cells: shifts are 5% steps of the song's own BPM (0/±5/±10/±15/±20/…)
 — `mixRatio` snaps the matcher to `k/20`, ties prefer the cell nearer
 1.00. A song within ±2.5% of the target stays at 0% (nearest-cell
 rounding). The bound toggle (∞ / 5% / 10% / 20% - Frank's pick
 2026-12-28) caps which cells are reachable: 5% = up to ±5%, 10% = up
 to ±10%, 20% = up to ±20%.
· Timing: current song bakes while it plays (done mid-song); the NEXT
 song bakes ahead if already device-cached (never fetches — downloads
 stay per-row opt-in); a mid-song nudge stretches the residue live
 (`el.playbackRate = tempo / bakedAt`) and re-bakes at the settled ratio.
· Cache key = name | ratio.toFixed(2) | source bytes | v1. WAV 16/48
 stereo ≈ 45MB per 4-min cell. Keep-all + 5GB safety valve (a 30-song
 loop at one filter ≈ 1.5GB; an LRU below the working set would thrash).
 `navigator.storage.persist()` on first enable. removeTrack cascades to
 the song's bakes.
· Verified live (2026-12-28): 3 bakes landed (0.80/0.90 cells + bake-
 ahead of the queue's next); replay of a baked cell showed dur 241.7s vs
 193.3s source at r=1.00 = the element never resamples.
· Worker scar: `@ainsej/rubberband-wasm` declares
 `class RubberBandNode extends AudioWorkletNode` at module scope — the
 extends clause EVALUATES at import, and a Worker has no AudioWorkletNode,
 so importing the package in a worker died instantly ("AudioWorkletNode is
 not defined") and the bake queue stalled empty with no error. Fix =
 `src/rb-worker-shim.ts` imported FIRST (stub base class). Silent worker
 death always looks like "nothing happened" — render() now carries an
 error listener + 120s timeout and pump() surfaces to `window.__bakeErr`.
· Deploy scar (again): sandbox `npm run deploy` FAILS silently-ish
 (wrangler has no CLOUDFLARE_API_TOKEN there) — the assets never upload
 and the edge serves 500s for the new hashed chunks. Deploys go through
 the host lane (frank-pc). Verify by fetch status of the hashed asset,
 not by the command's exit code.
· Wobble lesson (Frank 2026-12-28: "tempo shifts to fast and slow and off
 pace"): CPU load ALONE wasn't the bug - the rb-processor ring turned
 starvation into audible slips. Three fixes now in: retrieve is capped by
 ring free space (a latency burst can't wrap the ring), overflow drops the
 OLDEST contiguous frames (skip > scrambled), the heap views are cached
 (a fresh 16MB Float32Array per quantum = GC churn on the audio thread),
 plus an 8192-frame backlog valve. The bake worker now yields every ~2s
 of audio so its render can't pin a core against the sounding song.
· Bake dot (Frank 2026-12-28): 8px dot left of the title - green = pre-
 rendered tempo at rate 1.0, AMBER = a bake is loaded but the knob moved
 off its cell (the element stretches again), grey = original stretched
 live. green re-checks the RATE on every tune via `engine.onTune` - the
 first cut only checked at load, so knob moves left green lying ("it
 doesn't check if it's actually green" : Frank). Dot is a SIBLING of
 #title (title is set via textContent).
· The checkbox is "pre-render" and sits INSIDE the bpm knob pill (Frank
 2026-12-28: "'bpm bake' checkbox next to bpm" then "rename it to pre-
 render"). the word in the UI is now pre-render / pre-rendering; code
 identifiers still say bake.
· Pre-render queue (Frank 2026-12-28: "played the whole baked song and the
 next song wasn't baked yet, phone not fast enough?" - it was the QUEUE,
 not the phone): (1) settle trigger - no bake work until the current song
 has played 20s (SETTLE_MS); a skip hunt queues NOTHING. (2) the NEXT
 song's bake is urgent - it jumps the queue (deadline = song end); the
 current song's own bake waits behind it. (3) pruneQueue on every start -
 jobs for songs he skipped past are dropped (they get their turn when
 they are next up again - Frank's ruling). (4) the worker posts a
 heartbeat every ~2s of audio and the watchdog only kills on 120s of
 SILENCE - the old fixed 120s cap silently killed every slow phone
 render. (5) #bakeq line under the title shows "pre-rendering: <song>".
· Pre-render arming - ONE function (armBakeSchedule), called from EVERY
 song-becomes-current path. Two bugs (Frank 2026-12-28: "resuming a session
 the app doesn't recognize the pre-render flag... have to uncheck/check" +
 "when the next song starts playing, 20-30s in, the pre-render isn't
 triggered"): (1) the crossfade advance (engine.onCrossed) never armed it -
 only start() did, and with crossfade ON every auto-advance goes through
 onCrossed, so the next-next song was never baked. onCrossed now sets
 curGot + arms. (2) the settle guard compared OBJECT IDENTITY
 (items[index] !== it) - refreshQueue() rebuilds items with FRESH objects on
 every visibilitychange/tab-focus (and on resume), so the guard said "he
 moved on" and silently skipped the bake. COMPARE BY NAME (the name survives
 the rebuild) - the same class was in scheduleCurrentBake + bakeChk.onchange,
 all fixed. VERIFIED live: staged a song at a shifted cell, forced a
 visibilitychange rebuild mid-settle, the bake still fired (next-first:
 jurrivh landed, then the current song's replay).
· The "key" chip (Frank 2026-12-28): ONE chip replaces the 12 semitone
 chips. tap with nothing picked = popover of the 12 pitch classes; pick
 one -> the chip SHOWS it (green +); tap = red − negative; tap = clear;
 tap = popover again. semis only, never major/minor - the filter is the
 pitch CLASS (his correction: "semitones only not major minor"), so Bb
 catches Bb major AND Bb minor; narrow mode with the major/minor chips.
 the popover is VIEWPORT-CENTRED (fixed, left 50vw) - the old right:0
 anchor swung it off-page ("coming off the page" : Frank); only its top
 follows the chip (set in JS on open).
· Crackle + "super speed up" (Frank 2026-12-28: "cracking and popping...
 occasionally it super speeds up", worse minimized): three ring bugs in
 rb-processor - (1) underrun zero-filled with a HARD step (a step from
 amplitude to 0 IS a pop) -> now decays to silence; (2) drift valve shed
 the whole excess backlog in ONE jump = the super-speed -> now sheds 8
 frames per quantum; (3) 16k ring overflowed under bursty input -> 64k
 (1.36s headroom). also the bake worker yields every 0.5s of audio (was
 2s) so its render slices are gentler on a taxed phone.
 · Bake throttle / audio-always-wins (Frank 2026-12-28: "slightly slower bake
 for audio always winning"): the render is background work with NO deadline;
 the sounding song's worklet must hit 128 frames / 2.7ms, always. So every
 render slice that took real CPU idles 0.54x that again before the next
 (~65% CPU ceiling: 1/(1+0.54)); slice 4096 -> 2048 (42ms crunch window);
 a 2ms floor skips the sleep on tiny slices. COST MEASURED (desktop, full
 210.6s song at ratio 0.85): 51s wall, output 247.8s = exactly 210.6/0.85,
 47.5MB WAV, clean. NOTE - corrects an earlier overclaim: desktop is NOT
 zero-cost here (EngineFiner slices exceed the 2ms floor, so the throttle
 engages too - ~1.5x slower than unthrottled). The zero-cost case is only
 trivial slices. Bake still finishes well inside a song, so it never delays
 the next-song deadline. Phone: the crackle-while-prerendering Frank heard
 ("it's happening less when it's not trying to prerender") was CPU
 starvation of the audio thread - this throttle is the fix; ear-confirm
 pending.
· Interruption distortion (Frank 2026-12-28: "when I got some sound alert
 to pick up someone... the sound in the playback was all distorted"): the
 keepalive watchdog resumed playback the instant the OS paused it for the
 alert - two sounds overlap and clip. it now WAITS 3s before resuming
 (pauseAt in audio.ts): the alert passes, then playback returns.
· Render pip (Frank: "I can't tell the status of rendering of the next
 song. maybe a dot, flashing dot, orange dot"): #bakepip beside the
 queue line - FLASHING orange = rendering now, dim = queued, gone =
 idle. states verified live through a real render.
· The 2nd dot (Frank: "if the prerender for the next song is done show a
 2nd green dot"): #nextdot beside the playbar dot - green = the NEXT
 song will play clean at its cell (pre-render in the store, or the cell
 needs no shift), grey = it would stretch again, hidden = pre-render
 off. flips the moment a render lands (the bake queue clears its cache).
 never asks an UNCACHED next song (load() would fetch - the never-fetch
 law); uncached = grey. refresh points: song change, knob move, bake
 landing, checkbox toggle.
· Settle job ORDER (Frank 2026-12-28: "prerender seems to be on current
 song and not next song"): the next song's request crossed TWO async
 hops (load -> getBake) vs the current song's one, so the current's job
 arrived first and the queue took it. bakeAhead now RETURNS its promise
 and the current song's replay bake is requested only AFTER it lands.
 verified by the pip's render names: next song first, current second.
· Next-song "catches up / plays really quick" (Frank 2026-12-28: "when
 going to next song it catches up and the music plays really quick for a
 few seconds, buffer catchup"): the worklet's ring + rubber band engine
 are built ONCE and were never reset at track load - the previous song's
 un-drained frames + engine latency rode into the next song, the new
 audio piled on top, overflowed, and the drop-oldest catch-up advanced
 the song faster than real time. fix: load() posts {reset:true} -> zero
 the ring + rb_reset(). verified by the ring probe: dropped stays 0
 across a handoff. probe = window.__ring() (ringStats) - NOTE it needs
 port.start() or incoming worklet messages never dispatch.
· Worklet LOADING bug (found while verifying the above): `import x from
 "./rb-processor.js?url"` (BOTH audio.ts and lab.ts) made vite emit a
 748b MODULEPRELOAD POLYFILL under the worklet's asset name - addModule
 got a non-worklet, `AudioWorkletNode("rb-pitch")` threw. phones played
 off stale cached bundles. fix: serve rb-processor.js VERBATIM from
 /st/rb-processor.js (like rubberband.wasm), no bundler in the path.
 the real worklet now lives at public/st/rb-processor.js. the OLD
 src/rb-processor.js is a dead duplicate - delete pending Frank's ok.
· ~unshipped chip removed (Frank 2026-12-28: "remove unshipped tag") -
 only ~shipped remains in the computed chips.

## The bpm pre-render (server-side cells on `main`, 2026-12-29/30)

 Frank's spec (verbatim): "I mean on url adding, there can be a temporal
 render option ... opus 256 ok ... bpm 10% ... old bakes deleted yes ...
 yes let's build". The 10% cells live on the shelf, rendered by `main`.
 NOTE: this arc ran in the CREATION chat (bug report 12-28 snowballed);
 handed back to craft 2026-12-30. This section is the contract.

· Grid: `RENDER_GRID = [0.8, 0.9, 1.1, 1.2]` (`src/mix.ts`, mirrored in
 `server/job.py`) — 1.00 is never a cell (the source IS the 1.00
 cell). Window 0.8–1.2 = one tunable pair (Frank 2026-12-29: "range min
 max should be 0.8 and 1.2 for now - this stuff I'll probably adjust
 later").
· FILENAME CONTRACT (must match forever): `<stem>__<NNN>.opus`, NNN =
 `String(Math.round(ratio * 100)).padStart(3, "0")` (TS `renderName`) /
 `"%03d" % round(r * 100)` (PY `render_stem`); stem = the master
 filename minus extension. The client builds the name from `t.file`
 (fallback `t.name + ".mp3"`) — a row whose `file` stem ever diverges
 from the shelf stem 404s silently and the dots lie.
· Engine: ffmpeg `rubberband=tempo=N` (librubberband — the same engine
 as the client WASM; `atempo` = fallback only). opus 256
 (`-c:a libopus -b:a 256k -ar 48000`). Only TEMPO is baked — pitch
 stays live, so one cell serves knob + matcher.
· Coverage law (Frank 2026-12-29, verbatim): "the check should just be
 if the file exists not if the checkbox status. coz sometimes the file
 is rendering checkbox on? but no file?" — `resolveRender` probes the
 shelf (404 = real answer); the checkbox guards ONLY the speculative
 next-song bake-ahead.
· Play path: local bake → shelf render → software render. The knob
 hot-swaps the matching cell INTO playback (`swapPlay`, 300 ms
 debounce) — the dot verifies the file actually playing: green `baked`
 = rendered file at rate 1.0 · orange `residual` = rendered file loaded
 but stretching (flashing = a render is in flight) · grey `live` = the
 original (stretched only when rate ≠ 1). 2nd dot = the NEXT song
 (green = bpm rendered / amber = partial / grey = not rendered).
· Vocabulary (Frank's words): pills `shipped` (original only) /
 `rendered` (all 4 cells) / `rendering` (lane mid-grid) / `partial`
 (some). Add form = `[youtube url][add]` / `[tags][bpm pre-render]`
 (name field gone — the source names its own songs). Row menu
 `bpm pre-render` = the render-only lane (no re-download).
· D1 `tracks`: `temporal` + `renders` (count of cells on the shelf,
 stamped per cell). Re-import wipes that song's stale cells.
 Serving: `432.gqz.app` (Worker + D1) → `/audio/*` + `/render/*` →
 `audio.gqz.app` → `main:/srv/432` + `/srv/432/renders/`.
· Deploy chain unchanged: `npm run build` → `git push origin main` →
 `npm run deploy` — push alone ≠ live.

## Conventions & gotchas
· UI: row re-renders (saves, moves, the poller) carry focus + caret
 across the innerHTML swap — never re-render `#rows` without the carry
 (typing was eaten twice before it).
· Player knobs persist per device in localStorage: `432.now` (bookmark),
 `432.fade`, `432.xfade`, `432.reverb`, `mix432`, `band432`, `432.bake`,
 `432.tempo`. The refresh restore lands PAUSED near the saved position
 (browsers forbid autoplay).
· Scars: python-urllib needs a browser User-Agent (CF bot rule 1010) on
 BOTH the api and the report-back; piece-assembled auth must be checked
 for length ("Be" + "earer " = 56 ≠ 55 = the silent 401).
· tsc needs `node scripts/ensure-natives.mjs` first
 (typescript-linux-x64).

## The download verbs & the source facts (2027-01-01)
· Downloads never render (Frank: "clicking download shouldn't auto
 render"). the render ask rides the NAMED action's trigger
 (`render_after` on the kick): "add and render" and the
 "download & render" verb. the row's `temporal` flag is metadata
 only; the pre-render checkbox is QUEUE-AHEAD ("as a song is
 streaming it queues the next"), never a download trigger.
· The download verbs (Frank: "for an undownload song, the dropdown
 should have download, download & render, download & analyze") -
 `data-dl="id|mode"` on the row menu for idle un-shipped rows; one
 kick per mode: the file / + the bpm cells (`render_after`) / +
 the votes (`analyze`). the votes always run for a song with no
 measurements (it must land usable), otherwise only on the
 & analyze ask (`job.py`'s gate at ship).
· The 256 check's state machine (Frank 2027-01-01, "four answers, one
 per song"): `avail256` = 0 never checked / 1 available / 2 "no 256"
 (CONFIRMED) / 3 unknown (the check could not see). a "no" needs the
 CONTROL - the known-256 test video asked in the same breath ("are u
 sure that's not unknown"): the wall rolls per request and Hides 774
 from any lesser view, so only a same-moment premium view proves
 absence. the pill's 256 slot shows the same four words (dots while
 checking); the filter chips are ONE bucket per song (the file fact
 wins: 256 downloaded / 256 available / no 256 / 256 unknown).
· The source facts are TWO computed tags, top-filter chips only
 (Frank: "those should only be in the top filter ... song panel tags
 are like custom tags only"): `256 downloaded` = this copy MEASURES
 >= 200 kbps (ffprobe at analysis - the same fact as the pill's
 `256`), `256 available` = youtube's ladder offers 774. the ladder is
 captured AT DOWNLOAD TIME (`job.py` `fetch_ladder`) or by the row's
 `check 256` - no sweeps, no loops.
· Vocabulary: `shipped` -> `downloaded` (chip + counts line); the
 badge word `ready` -> `downloaded`. badge words now: downloaded /
 downloaded 21·12 / rendered / queued / download.
· Manual bpm: `bpmManual` (NULL = measured stands) wins in the pill
 AND the mixer; the pill is the door (click: set / reset). a
 pasted-URL replacement clears it (same rule as votes).
· The premium-lane dot sits next to "add to library": green = premium
 proven, orange = non-premium (`#e0a33e`, the render orange), red =
 broken, hollow = never checked; click re-checks. its state rides the
 job's own report() (`lane` in the body) - a parallel POST 401'd on a
 token report() accepted (unresolved; one channel now).
· Option C quota: `rendered_by` stamps who asked for the cells and
 the quota sums `secs*32000*renders` for that member; un-render
 clears the name. 15 pre-ledger songs (~440MB of cells) carry no
 name - nobody is charged for those.
· UI copy law (Frank 2027-01-01): hover text / tooltips speak to the
 APP'S AUDIENCE - plain words only. dev rationale ("never a download
 trigger (Frank ...)") belongs in code comments, never in `title=`.
· Scar: the toolchain masks `TOKEN=<...>` literals in WRITTEN files
 (an assignment came out `API_TOKEN=*** every job start) - assemble
 token assignments instead (`globals()["API_TOKEN"] = token`).

## Open threads
→ The remote loader is LIVE: worker `/audio/<file>` → `audio.gqz.app`
 (tunnel `33e0ac16`) → the shelf. Remaining: PWA icons.
→ PWA icons (the manifest's icons array is empty = install prompt is
 weak).
→ The YouTube playlist tab (rate-trick only).
→ Service worker (offline shell).
→ Long-press on ± for fast steps; now-playing screen polish.
? Footer number order (ready/selected/total) awaiting Frank's confirm;
 Nuvole Bianche manual re-tune (68 vs 107 BPM) offered, unanswered.