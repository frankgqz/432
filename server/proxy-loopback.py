"""432 proxy loopback (Frank's name 2026-12-24, was "home-exit"): youtube's
bot wall trusts home
ips, not datacenter ones - so the shelf's yt-dlp borrows frank-pc's.

two pieces, one process:
  1. a SOCKS5 server on 127.0.0.1:1080 - loopback only, no external face
  2. a supervised reverse tunnel: ssh -N -R 1080:127.0.0.1:1080 main
     the vm's localhost:1080 becomes a straw whose only drinkable end is
     this machine's internet. nothing flows INTO this machine.
     the straw pours only into google/youtube (and our own gqz.app) on
     80/443, public addresses - see target(). everything else is refused
     and logged, so a taken-over `main` gets youtube and nothing more.

runs at logon (Startup folder "432 proxy loopback.vbs"). log:
%TEMP%/proxy-loopback.log
"""
import ipaddress
import os
import socket
import struct
import subprocess
import threading

SOCKS_HOST, SOCKS_PORT = "127.0.0.1", 1080
LOG = os.path.join(os.environ.get("TEMP", "."), "proxy-loopback.log")
ALLOW = ("youtube.com", "youtube-nocookie.com", "youtu.be", "googlevideo.com",
         "ytimg.com", "ggpht.com", "googleapis.com", "google.com",
         "googleusercontent.com", "gqz.app")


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
            "-o", "ServerAliveInterval=30",
            "-o", "ServerAliveCountMax=3",
            "-o", "ExitOnForwardFailure=yes",
            "main",
        ])
        log("tunnel: exit " + str(p.returncode) + " - retry in 5s")
        threading.Event().wait(5)


if __name__ == "__main__":
    log("proxy-loopback starting")
    threading.Thread(target=tunnel, daemon=True).start()
    socks()