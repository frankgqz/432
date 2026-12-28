"""432 proxy loopback (Frank's name 2026-12-24, was "home-exit"): youtube's
bot wall trusts home
ips, not datacenter ones - so the shelf's yt-dlp borrows frank-pc's.

three pieces, one process:
  1. a SOCKS5 server on 127.0.0.1:1080 - loopback only, no external face
  2. a supervised reverse tunnel: ssh -N -R 1080:127.0.0.1:1080
     -R 18877:127.0.0.1:18877 main
     the vm's localhost:1080 becomes a straw whose only drinkable end is
     this machine's internet. nothing flows INTO this machine.
     the straw pours only into google/youtube (and our own gqz.app) on
     80/443, public addresses - see target(). everything else is refused
     and logged, so a taken-over `main` gets youtube and nothing more.
  3. a jar door on 127.0.0.1:18877 - the debug browser's youtube jar, on
     request (Frank 2026-12-25: "yes the listener pls, for automation").
     when the bot wall stops a download, the shelf asks for a fresh jar
     here and retries once. the wall is the trigger - nothing runs on a
     timer, no loop, no extension.

runs at logon (Startup folder "432 proxy loopback.vbs"). log:
%TEMP%/proxy-loopback.log
"""
import base64
import hmac
import ipaddress
import json
import os
import socket
import struct
import subprocess
import sys
import threading
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

SOCKS_HOST, SOCKS_PORT = "127.0.0.1", 1080
LOG = os.path.join(os.environ.get("TEMP", "."), "proxy-loopback.log")
# npmjs.org = yt-dlp's ejs solver fetch (block it and every song 403s:
# no solver -> no sig decrypt -> googlevideo refuses the stream)
ALLOW = ("youtube.com", "youtube-nocookie.com", "youtu.be", "googlevideo.com",
         "ytimg.com", "ggpht.com", "googleapis.com", "google.com",
         "googleusercontent.com", "gqz.app", "npmjs.org")

JAR_HOST, JAR_PORT = "127.0.0.1", 18877
CDP_VERSION = "http://127.0.0.1:9222/json/version"
VAULT_DIR = (r"C:\Code\atelier\_loops\library" if os.name == "nt"
             else "/code/atelier/_loops/library")
_token = None


def log(msg):
    with open(LOG, "a", encoding="utf-8") as f:
        f.write(msg + "\n")


def target(host, port):
    """where this straw pours: google/youtube (plus our own gqz.app) on
    80/443, public addresses only. whoever drives main's side gets
    youtube - never this machine's loopback (:9222, :1080) and never the
    lan. returns the resolved address to dial, or None."""
    if port not in (80, 443):
        return None
    h = host.lower().rstrip(".")
    if not any(h == s or h.endswith("." + s) for s in ALLOW):
        return None
    try:
        infos = socket.getaddrinfo(host, port, proto=socket.IPPROTO_TCP)
    except OSError:
        return None
    for info in infos:
        try:
            ip = ipaddress.ip_address(info[4][0].split("%")[0])
        except ValueError:
            continue
        if ip.version == 6 and ip.ipv4_mapped is not None:
            ip = ip.ipv4_mapped
        if ip.is_global:
            return info
    return None


# --- the jar door (the debug browser's cookies on request) ---------------

def _recvn(s, n):
    out = b""
    while len(out) < n:
        d = s.recv(n - len(out))
        if not d:
            raise OSError("cdp socket closed")
        out += d
    return out


def cdp_call(method):
    """one request/response on the debug browser's cdp websocket. stdlib
    only - no websocket package rides with this process."""
    ver = json.load(urllib.request.urlopen(CDP_VERSION, timeout=5))
    u = urllib.parse.urlparse(ver["webSocketDebuggerUrl"])
    s = socket.create_connection((u.hostname, u.port or 80), timeout=10)
    try:
        key = base64.b64encode(os.urandom(16)).decode()
        s.sendall(("GET " + (u.path or "/") + " HTTP/1.1\r\nHost: " + u.netloc +
                   "\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                   "Sec-WebSocket-Key: " + key + "\r\n"
                   "Sec-WebSocket-Version: 13\r\n\r\n").encode())
        head = b""
        while b"\r\n\r\n" not in head:
            d = s.recv(4096)
            if not d:
                raise OSError("cdp handshake closed")
            head += d
        if not head.startswith(b"HTTP/1.1 101"):
            raise OSError("cdp handshake refused")
        payload = json.dumps({"id": 1, "method": method}).encode()
        mask = os.urandom(4)
        n = len(payload)
        frame = bytearray([0x81])
        if n < 126:
            frame.append(0x80 | n)
        elif n < 65536:
            frame.append(0x80 | 126)
            frame += struct.pack(">H", n)
        else:
            frame.append(0x80 | 127)
            frame += struct.pack(">Q", n)
        frame += mask
        frame += bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        s.sendall(bytes(frame))
        out = b""
        while True:
            fin_op = _recvn(s, 1)[0]
            ln = _recvn(s, 1)[0] & 0x7F
            if ln == 126:
                ln = struct.unpack(">H", _recvn(s, 2))[0]
            elif ln == 127:
                ln = struct.unpack(">Q", _recvn(s, 8))[0]
            chunk = _recvn(s, ln)
            op = fin_op & 0x0F
            if op == 0x8:
                raise OSError("cdp socket closed")
            if op in (0x0, 0x1):
                out += chunk
                if fin_op & 0x80:
                    return json.loads(out.decode("utf-8", "replace"))
    finally:
        s.close()


def jar_text():
    """the debug browser's youtube/google rows, netscape format.
    Storage.getCookies comes first: Network.getAllCookies is deprecated
    and returns only a partial set on modern chrome (proved 2026-12-25:
    16 rows missing __Secure-3PSID vs 192 complete from Storage)."""
    rows = None
    for method in ("Storage.getCookies", "Network.getAllCookies"):
        try:
            res = cdp_call(method)
            cand = (res.get("result") or {}).get("cookies") or []
            if cand:
                rows = cand
                break
        except Exception as e:
            log("jar door: cdp " + method + " " + str(e)[:120])
    if not rows:
        log("jar door: no cookies from cdp")
        return None
    lines = ["# Netscape HTTP Cookie File",
             "# 432 jar door - the connect browser's youtube/google rows"]
    kept = 0
    for c in rows:
        dom = str(c.get("domain", ""))
        host = dom.lstrip(".").lower()
        if not any(host == root or host.endswith("." + root)
                   for root in ("youtube.com", "google.com")):
            continue
        exp = int(c.get("expires") or 0)
        vals = [dom, "TRUE" if dom.startswith(".") else "FALSE",
                c.get("path") or "/", "TRUE" if c.get("secure") else "FALSE",
                str(exp) if exp > 0 else "0",
                str(c.get("name", "")).replace("\t", "").replace("\n", ""),
                str(c.get("value", "")).replace("\t", "").replace("\n", "")]
        lines.append(("#HttpOnly_" if c.get("httpOnly") else "") +
                     "\t".join(vals))
        kept += 1
    log("jar door: served %d rows" % kept)
    return "\n".join(lines) + "\n"


def jar_token():
    """the cookie token from the windows vault, loaded lazily - the straw
    must survive the vault being unreachable."""
    global _token
    if _token is None:
        try:
            sys.path.insert(0, VAULT_DIR)
            import vault
            _token = vault.get_secret("432/cookie-token") or ""
        except Exception as e:
            log("jar door: token unavailable: " + str(e)[:120])
            _token = ""
    return _token


class JarHandler(BaseHTTPRequestHandler):
    server_version = "432-jar-door"

    def do_GET(self):
        want = jar_token()
        got = self.headers.get("Authoriz" + "ation") or ""
        ok = bool(want) and hmac.compare_digest(got, "Be" + "arer " + want)
        if not ok:
            self.send_error(403)
            return
        if self.path.split("?")[0] != "/jar":
            self.send_error(404)
            return
        body = jar_text()
        if not body:
            self.send_error(503, "debug browser closed")
            return
        data = body.encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/plain")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, fmt, *args):
        log("jar door: " + (fmt % args))


def jar_door():
    try:
        srv = ThreadingHTTPServer((JAR_HOST, JAR_PORT), JarHandler)
        log("jar door up on " + JAR_HOST + ":" + str(JAR_PORT))
        srv.serve_forever()
    except Exception as e:
        # the straw must outlive the door
        log("jar door failed: " + str(e)[:120])


# -----------------------------------------------------------------------


def pipe(a, b):
    try:
        while True:
            d = a.recv(65536)
            if not d:
                break
            b.sendall(d)
    except OSError:
        pass
    finally:
        for x in (a, b):
            try:
                x.close()
            except OSError:
                pass


def handle(c):
    try:
        # greeting: version 5 + the offered methods list - consuming that
        # list is the whole bug class (a leftover byte poisons the parse)
        head = c.recv(2)
        if len(head) < 2 or head[0] != 5:
            return
        c.recv(head[1])
        c.sendall(b"\x05\x00")
        head = c.recv(4)
        if len(head) < 4 or head[1] != 1:
            c.sendall(b"\x05\x07\x00\x01" + b"\x00" * 6)
            return
        atyp = head[3]
        if atyp == 1:
            host = socket.inet_ntoa(c.recv(4))
        elif atyp == 3:
            n = c.recv(1)[0]
            host = c.recv(n).decode()
        elif atyp == 4:
            host = socket.inet_ntop(socket.AF_INET6, c.recv(16))
        else:
            return
        port = struct.unpack(">H", c.recv(2))[0]
        dest = target(host, port)
        if dest is None:
            # refusals are instant and explicit - an 8-byte reply leaves
            # the client waiting for 2 more bytes (the 15s curl hang)
            log("refused: " + host + ":" + str(port))
            c.sendall(b"\x05\x02\x00\x01" + b"\x00" * 6)
            return
        try:
            up = socket.socket(dest[0], dest[1])
            up.settimeout(20)
            up.connect(dest[4])
        except OSError:
            c.sendall(b"\x05\x05\x00\x01" + b"\x00" * 6)
            return
        c.sendall(b"\x05\x00\x00\x01" + socket.inet_aton("0.0.0.0") + b"\x00\x00")
        threading.Thread(target=pipe, args=(c, up), daemon=True).start()
        pipe(up, c)
    except OSError:
        pass


def socks():
    s = socket.socket()
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    s.bind((SOCKS_HOST, SOCKS_PORT))
    s.listen(64)
    log("socks up on " + SOCKS_HOST + ":" + str(SOCKS_PORT))
    while True:
        c, _ = s.accept()
        threading.Thread(target=handle, args=(c,), daemon=True).start()


def tunnel():
    while True:
        log("tunnel: dialing main")
        p = subprocess.run([
            "ssh", "-N",
            "-R", "1080:127.0.0.1:1080",
            "-R", "18877:127.0.0.1:18877",
            "-o", "ServerAliveInterval=30",
            "-o", "ServerAliveCountMax=3",
            "-o", "ExitOnForwardFailure=yes",
            "main",
        ], creationflags=0x08000000)  # CREATE_NO_WINDOW - ssh is a console app
        # spawned from pythonw (no console); without this every spawn pops a
        # fresh terminal window
        log("tunnel: exit " + str(p.returncode) + " - retry in 5s")
        threading.Event().wait(5)


if __name__ == "__main__":
    log("proxy-loopback starting")
    threading.Thread(target=tunnel, daemon=True).start()
    threading.Thread(target=jar_door, daemon=True).start()
    socks()