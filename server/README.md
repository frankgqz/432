# the 432 shelf server

the token-gated audio server that will run on `main` (the Oracle free ARM
box). stdlib-only python, one bearer token as the only key, whole audio
files (the phone loader decodes with `decodeAudioData`).

## the API

- `GET /manifest` → `{"items": [{"name", "size", "mtime"}]}` — the loader's
  shelf list (audio files only)
- `GET /files/<name>` → the bytes (whole file; non-audio refused with 415)
- `GET /` → a plain human index

auth: `Authorization: Bearer <token>` (or `?token=` for curl). no token, no
bytes — the server fails closed if `SHELF_TOKEN` is unset.

## VM-day recipe (the day `main` lands)

```sh
# 1. docker
curl -fsSL https://get.docker.com | sudo sh

# 2. the shelf home + the music (synced from the PC's 432/music folder)
sudo mkdir -p /srv/shelf
rsync -avz --progress /code/craft/432/music/ frank@<ip>:/srv/shelf/

# 3. the server
cd repo/server && docker build -t shelf .
docker run -d --name shelf --restart unless-stopped \
  -e SHELF_TOKEN=$(openssl rand -hex 24) \
  -v /srv/shelf:/shelf:ro -p 8080:8080 shelf
```

the token gets generated once on the VM and pasted into the phone loader's
settings — it never lives in code or notes.

## TLS (before the phone ever sees it)

two doors, pick one:

1. **caddy + a dns record** (recommended — the earlier proposal was
   `audio.gqz.app`): caddy terminates TLS automatically and proxies to
   :8080. the phone then loads over https anywhere.
2. **tailnet only**: install tailscale on the box, serve :8080 to the
   tailnet, and the phone (already a tailnet device) uses the tailnet IP.
   zero TLS work; only works when the phone's VPN is on.

plain http over the public internet is NOT one of the doors — the bearer
token would travel in the clear.

## the shelf sync (ongoing)

the PC side owns `432/music/` (import + loudnorm stay on the calibrated PC
bench per the processing split). pushing tracks up = one rsync (above).
a later chore can automate the sync; for now it's manual on purpose.

## retiring

this server is a step on the 432 build, not a platform. if the loader ever
outgrows it (playlists, seeking, transcoding), replace it rather than grow
it — the manifest contract is the only thing the phone depends on.