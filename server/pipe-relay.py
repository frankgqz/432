"""the straw's mouth inside the docker room (Frank 2026-12-24).

the reverse ssh tunnel lands on the vm's loopback (127.0.0.1:1080), but
the shelf container lives on the docker bridge and cannot see loopback.
this relays 172.17.0.1:1080 -> 127.0.0.1:1080: reachable only from the
container network, never from the internet. systemd unit: home-pipe.
"""
import socket
import threading

LISTEN = ("172.17.0.1", 1080)
UPSTREAM = ("127.0.0.1", 1080)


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
        up = socket.create_connection(UPSTREAM, timeout=10)
    except OSError:
        c.close()
        return
    threading.Thread(target=pipe, args=(c, up), daemon=True).start()
    pipe(up, c)


s = socket.socket()
s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind(LISTEN)
s.listen(64)
print("pipe-relay up on", LISTEN, "->", UPSTREAM, flush=True)
while True:
    c, _ = s.accept()
    threading.Thread(target=handle, args=(c,), daemon=True).start()