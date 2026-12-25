"""cookie refresh, on demand - no loop, no extension (Frank 2026-12-25:
"i would rather have no loops and extensions if not necessary").

the failure badge is the alarm ("failed: cookie expired - needs a cookie
refresh"); this is the fix, run by hand when it appears:

  1. export the connect browser's youtube jar (CDP Network.getAllCookies
     -> the youtube.com/google.com rows, Netscape format) into a text file
  2. python server/cookie-push.py jar.txt
       -> pushes the jar to the shelf door, then re-kicks the rows the
          wall stopped while the jar was stale.

prints one line either way. the push half is the only required half; the
re-kick is best-effort and never fails the push.
"""
import json
import os
import sys
import urllib.request

VAULT = r"C:\Code\atelier\_loops\library" if os.name == "nt" else "/code/atelier/_loops/library"
sys.path.insert(0, VAULT)
import vault  # the Windows credential vault (vault.py beside the loop tools)

COOKIE_URL = "https://audio.gqz.app/cookies"
API = "https://432.gqz.app"
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"
WALL_MARKS = ("cookie expired", "Sign in to confirm")


def main(jar_path):
    jar = open(jar_path, encoding="utf-8").read()
    req = urllib.request.Request(
        COOKIE_URL, data=jar.encode(), method="POST",
        headers={"User-Agent": UA,
                 "Authorization": "Bearer " + vault.get_secret("432/cookie-token"),
                 "content-type": "text/plain"})
    out = json.loads(urllib.request.urlopen(req, timeout=30).read())
    line = "cookie-push: %s rows -> jar pushed" % out.get("rows", "?")

    # re-kick what the wall stopped. best-effort: a failure here must never
    # undo the push that already landed.
    try:
        tok = vault.get_secret("432/library-token")
        hdr = {"Authorization": "Bearer " + tok, "User-Agent": UA,
               "content-type": "application/json"}
        rows = json.loads(urllib.request.urlopen(
            urllib.request.Request(API + "/api/library", headers=hdr), timeout=30).read())
        rows = rows if isinstance(rows, list) else (rows.get("tracks") or rows.get("rows") or rows.get("items") or [])
        kicked = 0
        for t in rows:
            p = t.get("progress") or ""
            if not p.startswith("failed") or not any(m in p for m in WALL_MARKS):
                continue
            t["requested"] = True
            t["progress"] = ""
            body = json.dumps({"track": t, "kick": True}).encode()
            urllib.request.urlopen(urllib.request.Request(
                API + "/api/library", data=body, method="POST", headers=hdr), timeout=30).read()
            kicked += 1
        line += "; re-kicked %d waiting row%s" % (kicked, "" if kicked == 1 else "s")
    except Exception as e:
        line += "; re-kick skipped (%s)" % str(e)[:60]
    print(line)


if __name__ == "__main__":
    if len(sys.argv) != 2:
        print("usage: cookie-push.py <jar.txt>")
        sys.exit(2)
    main(sys.argv[1])