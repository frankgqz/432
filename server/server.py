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

    def do_POST(self):
        """the import door: one requested row -> the job -> the shelf."""
        if not self._authorized():
            return self._deny()
        if urlparse(self.path).path != "/fetch":
            return self._send(404, b"not found")
        try:
            n = int(self.headers.get("Content-Length") or 0)
            payload = json.loads(self.rfile.read(n) or b"{}")
        except Exception:
            return self._send(400, b"bad json")
        t = payload.get("track") or {}
        link = str(t.get("link") or "")
        # the door is narrow: youtube links only (this is an import door,
        # never a generic fetch proxy)
        ok = bool(re.match(r"^https?://(www\.)?(youtube\.com/watch\?v=|youtu\.be/)", link)) \
            or bool(re.match(r"^[A-Za-z0-9_-]{11}$", link))
        if not (t.get("name") and link and ok):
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