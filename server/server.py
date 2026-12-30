"""the 432 shelf - a token-gated static audio server (stdlib only).

plain mechanisms, nothing clever: one bearer token (the only key), whole
audio files (the phone loader decodes them with decodeAudioData), a JSON
manifest for the loader, a tiny human index. no ranges, no sessions, no
database.

run (on the VM):
  docker build -t shelf server/
  docker run -d --name shelf --restart unless-stopped \
    -e SHELF_TOKEN=$(openssl rand -hex 24) \
    -v /srv/shelf:/shelf:ro -p 8080:8080 shelf
TLS: put caddy in front (e.g. audio.gqz.app) or serve only over the tailnet.
the token travels in the Authorization header - never in a URL that could
be logged or shared.
"""
import hmac
import json
import mimetypes
import os
import re
import subprocess
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

SHELF = Path(os.environ.get("SHELF_DIR", "/shelf")).resolve()
TOKEN = os.environ.get("SHELF_TOKEN", "")
PORT = int(os.environ.get("PORT", "8080"))


class Shelf(BaseHTTPRequestHandler):
    server_version = "shelf/1"

    def log_message(self, fmt, *args):
        # quiet by default: the watchdog lane reads stdout for alerts
        pass

    def _authorized(self):
        """Bearer token in the header (the phone loader) or ?token= (curl)."""
        if not TOKEN:
            return False  # fail closed: a tokenless server serves nothing
        want = f"Bearer {TOKEN}"
        got = self.headers.get("Authorization", "")
        if hmac.compare_digest(got, want):
            return True
        q = parse_qs(urlparse(self.path).query)
        cand = (q.get("token") or [""])[0]
        return hmac.compare_digest(cand, TOKEN)

    def _deny(self):
        self.send_response(401)
        self.send_header("WWW-Authenticate", 'Bearer realm="shelf"')
        self.send_header("Content-Length", "0")
        self.end_headers()

    def _send(self, code, body, ctype="text/plain; charset=utf-8"):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        # the relay extension fetches cross-origin with a bearer header
        self.send_response(204)
        self.send_header("Access-Control-Allow-Methods", "POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type")
        self.send_header("Access-Control-Max-Age", "86400")
        self.end_headers()

    def _cookies(self, body):
        """the cookie relay door: a Netscape export from the extension
        (the secondary-account profile) -> the live cookies file. its own
        token: COOKIE_TOKEN (upload-only power)."""
        ck = os.environ.get("COOKIE_TOKEN", "")
        want = f"Bearer {ck}"
        got = self.headers.get("Authorization", "")
        if not ck or not hmac.compare_digest(got, want):
            return self._deny()
        try:
            text = body.decode("utf-8")
        except Exception:
            return self._send(400, b"not utf-8")
        rows = [ln for ln in text.splitlines() if ln.strip() and not ln.startswith("#")]
        names, domains = set(), set()
        well = True
        for ln in rows:
            parts = ln.split("\t")
            if len(parts) < 7:
                well = False
                break
            domains.add(parts[0])
            names.add(parts[5].lower())
        key = {"sid", "hsid", "ssid", "login_info", "apisid"}
        # the stealer scar: validate BEFORE touching anything - a bad
        # upload must never clobber the last good file
        if (not well or len(rows) < 8
                or not any("youtube.com" in d for d in domains)
                or len(names & key) < 2):
            return self._send(400, b"rejected: not a usable youtube cookies export")
        dest = Path(os.environ.get("COOKIES_FILE", "/app/secrets/cookies.txt"))
        try:
            if dest.is_file():
                dest.with_name(dest.name + ".bak").write_bytes(dest.read_bytes())
            tmp = dest.with_name(dest.name + ".tmp")
            tmp.write_text(text, encoding="utf-8")
            os.replace(tmp, dest)
        except OSError as e:
            return self._send(500, f"write failed: {e}".encode())
        body = json.dumps({"ok": True, "rows": len(rows)}).encode()
        return self._send(200, body, "application/json")

    def do_POST(self):
        """the import door (/fetch) and the cookie relay door (/cookies)."""
        path = urlparse(self.path).path
        n = int(self.headers.get("Content-Length") or 0)
        data = self.rfile.read(n) if n else b""
        if path == "/cookies":
            return self._cookies(data)
        if not self._authorized():
            return self._deny()
        if path == "/analyze":
            # the accurate votes door (Frank 2026-12-27: "re-analyze
            # server as another option") - librosa measures the shelf
            # copy and answers with the download stamps' json shape
            try:
                payload = json.loads(data or b"{}")
            except Exception:
                return self._send(400, b"bad json")
            name = str(payload.get("file") or "")
            target = (SHELF / name).resolve()
            if SHELF not in target.parents or not target.is_file():
                return self._send(404, b"not found")
            try:
                from analyze import analyze_file
                out = analyze_file(str(target))
            except Exception as e:
                return self._send(500, ("analyze failed: " + str(e)[:120]).encode())
            return self._send(200, json.dumps(out).encode(), "application/json")
        if path != "/fetch":
            return self._send(404, b"not found")
        try:
            payload = json.loads(data or b"{}")
        except Exception:
            return self._send(400, b"bad json")
        t = payload.get("track") or {}
        link = str(t.get("link") or "")
        # the door is narrow: youtube links only (this is an import door,
        # never a generic fetch proxy)
        ok = bool(re.match(r"^https?://(www\.)?(youtube\.com/watch\?v=|youtu\.be/)", link)) \
            or bool(re.match(r"^[A-Za-z0-9_-]{11}$", link))
        # id required: the job reports back to the row it belongs to - a
        # headless kick without one mints junk rows per progress report
        if payload.get("render_only") or payload.get("unrender_only"):
            # render-only (Frank 2026-12-29): nothing is downloaded - the
            # shelf master is the input, so it must exist instead
            if not (t.get("name") and t.get("id") and t.get("file")):
                return self._send(400, b"bad track")
        elif not (t.get("name") and link and ok and t.get("id")):
            return self._send(400, b"bad track")
        # run detached: the job reports its own progress to the library api
        log = open("/app/job.log", "a")
        p = subprocess.Popen([sys.executable, "/app/job.py"],
                             stdin=subprocess.PIPE, stdout=log, stderr=subprocess.STDOUT,
                             start_new_session=True)
        p.stdin.write(json.dumps(payload).encode())
        p.stdin.close()
        log.close()
        body = json.dumps({"status": "started", "name": t["name"]}).encode()
        return self._send(202, body, "application/json")

    def do_GET(self):
        if not self._authorized():
            return self._deny()
        path = urlparse(self.path).path

        if path == "/manifest":
            items = []
            if SHELF.is_dir():
                for f in sorted(SHELF.iterdir()):
                    if f.is_file() and f.suffix.lower() in AUDIO:
                        st = f.stat()
                        items.append({"name": f.name, "size": st.st_size,
                                      "mtime": int(st.st_mtime)})
            body = json.dumps({"items": items}).encode()
            return self._send(200, body, "application/json")

        if path in ("/", "/index", "/index.html"):
            lines = ["the 432 shelf", ""]
            if SHELF.is_dir():
                for f in sorted(SHELF.iterdir()):
                    if f.is_file() and f.suffix.lower() in AUDIO:
                        lines.append(f"{f.name}  ({f.stat().st_size // 1024} KB)")
            return self._send(200, ("\n".join(lines) + "\n").encode())

        if path.startswith("/renders/"):
            # temporal renders (Frank 2026-12-29): opus 256 tempo cells in the
            # renders/ subfolder - derived files, one per 10% step
            name = unquote(path[len("/renders/"):])
            target = (SHELF / "renders" / name).resolve()
            rd = (SHELF / "renders").resolve()
            if rd not in target.parents or not target.is_file():
                return self._send(404, b"not found")
            if target.suffix.lower() != ".opus":
                return self._send(415, b"not a render")
            return self._send(200, target.read_bytes(), "audio/ogg")

        if path.startswith("/files/"):
            name = unquote(path[len("/files/"):])  # url-encoded names (spaces)
            target = (SHELF / name).resolve()
            if SHELF not in target.parents or not target.is_file():
                return self._send(404, b"not found")
            if target.suffix.lower() not in AUDIO:
                return self._send(415, b"not audio")
            data = target.read_bytes()
            ctype = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
            return self._send(200, data, ctype)

        self._send(404, b"not found")


AUDIO = {".mp3", ".flac", ".wav", ".m4a", ".ogg", ".opus", ".aac"}

if __name__ == "__main__":
    if not TOKEN:
        raise SystemExit("SHELF_TOKEN is required (the server fails closed)")
    print(f"shelf on :{PORT} from {SHELF}")
    ThreadingHTTPServer(("0.0.0.0", PORT), Shelf).serve_forever()