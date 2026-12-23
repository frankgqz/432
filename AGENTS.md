# 432 — frank's music library, one page (432.gqz.app)

Player (top) + library (below) for YouTube-sourced music. Live:
https://432.gqz.app · shelf on `main` (audio.gqz.app) · this repo = the
source of truth.

## Stack

Vite + TypeScript (no framework) → one bundled `assets/main-<hash>.js` +
css; Cloudflare Worker (`worker.js`) + D1 `432-library`; Python shelf
container on `main` (`server/`: `server.py` import door + `job.py`
pipeline — ffmpeg loudnorm, yt-dlp, deno `analyze.ts` for the votes).

## Load-bearing mechanics

- Pipeline: download button → worker POSTs `/fetch` (SHELF_TOKEN) to the
  shelf container → `job.py`: yt-dlp (straw first, direct fallback) →
  loudnorm(-20) → `/srv/432/<safe>.mp3` → row `shipped`, votes stamped at
  download (tuningCents/key/bpm/lufs via deno `analyze.ts`).
- The home-exit straw (why: youtube's bot wall "Sign in to confirm you're
  not a bot" trusts home IPs; `main` is a datacenter IP). Three pieces:
  1. frank-pc `server/home-exit.py` — loopback-only SOCKS
     127.0.0.1:1080 + supervised `ssh -N -R 1080:127.0.0.1:1080 main`
     (re-dials every 5s). Auto-start: Startup folder `home-exit.vbs`.
     Log: %TEMP%/home-exit.log.
  2. `main` `home-pipe.service` (/opt/home-pipe/pipe-relay.py) — relays
     172.17.0.1:1080 → 127.0.0.1:1080 for the container; its ExecStartPre
     keeps an iptables ACCEPT scoped to 172.16.0.0/12 (OCI's input chain
     REJECTs everything new otherwise — bring-up bug 2026-12-24).
  3. `job.py` PROXY = `socks5h://172.17.0.1:1080` (PROXY_URL env
     overrides), graceful direct fallback ("straw down - retrying
     direct").
- Cookie relay (`cookie-relay/`, MV3 extension in frank's `AI` Chrome
  profile, fgqzai account): 30-min alarm → keep-warm visit to youtube.com
  → Netscape export POST `/cookies` (COOKIE_TOKEN) →
  /home/ubuntu/432-secrets/cookies.txt. The belt for age-gated/members
  content; downloads no longer depend on it. If sessions die ("cookies
  rotated"): sign into youtube in that profile + reload the extension.
- The import door requires a row id (`server.py` `_fetch`) — headless
  kicks can never mint rows (the worker's randomUUID path serves only the
  UI add flow).
- Custom names are wiped by the official title at download request
  (frank's rule — the shelf file follows the source).

## Deploy

- Site: `npm run deploy` (wrangler). Probe live state with a cache-busting
  query — index.html is max-age=0 and a raced load renders a mixed state.
- Container on `main` (image `shelf-job`): code builds from
  /home/ubuntu/432-build (COPY server.py job.py analyze.ts tuning.ts
  loudness.ts). Recipe: `docker tag shelf-job shelf-job:rollback-<date>`
  → copy the changed files → `docker build -t shelf-job .` → recreate the
  `432` container with the inspect-generated run script (env values never
  leave the VM: /tmp/run432.sh built from `docker inspect 432`).
  Binds: /srv/432:/shelf + /home/ubuntu/432-secrets:/app/secrets:rw;
  port 8080 (behind the cloudflared tunnel to audio.gqz.app); restart
  unless-stopped.

## Conventions & gotchas

- Job errors: `yerr()` keeps the ERROR lines — the old tail window cut the
  message heads and cost two diagnoses.
- UI: row re-renders (saves, moves, the poller) carry focus + caret across
  the innerHTML swap — never re-render `#rows` without the carry (typing
  was eaten twice before it).
- Player knobs persist per device in localStorage: `432.now` (bookmark),
  `432.fade`, `432.xfade`, `432.reverb`. The refresh restore lands PAUSED
  near the saved position (browsers forbid autoplay).
- Frank's standing UI rules: no circled numbers; tags = pills (never CSV);
  the download queue is opt-in per row; deletes always confirm.
- tsc needs `node scripts/ensure-natives.mjs` first (typescript-linux-x64).