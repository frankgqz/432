# 432 cookie relay

the auto cookie door: a tiny extension that exports THIS profile's
youtube.com cookies to the shelf (`https://audio.gqz.app/cookies`)
every 30 minutes - so yt-dlp always has a fresh login and nobody does
manual exports again.

## setup (once, ~3 minutes)

1. in Chrome: profile icon -> "Add" -> new profile (name it `432-dl`)
2. in that profile, log into youtube.com with a SECONDARY google
   account (never Frank's Premium one - the automation identity stays
   separate)
3. in that profile, open `chrome://extensions`, turn on "Developer
   mode", "Load unpacked" -> this folder (`cookie-relay/`)
4. open the extension's "Options" page -> paste the relay token ->
   save -> "export now"

the badge shows the row count on success (green) or `!` on failure.
keep that Chrome window running for auto-exports; when it's closed the
uploads pause but the last uploaded cookies keep working.

## the server side

`server.py` serves `POST /cookies` with its own `COOKIE_TOKEN` (kept in
the credential vault as `432/cookie-token`). it validates the upload
(>= 8 rows, youtube.com domains, the real session cookie names) BEFORE
touching anything - a bad upload is rejected and the live file is never
clobbered. the previous good file is kept as `cookies.txt.bak`.

## scars this rides on

- never clobber the last good cookies file (a stealer ship once
  overwrote it with 0 rows)
- a static export dies when the browser cuts new session tokens; a
  continuous relay tracks the renewals
- Chrome's cookie DB can't be read while Chrome runs and Edge encrypts
  it at the OS level - the cookies API (this extension) is the only
  reliable reader