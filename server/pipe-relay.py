"""the straw's mouth inside the docker room (Frank 2026-12-24).

the reverse ssh tunnel lands on the vm's loopback (127.0.0.1:1080 for the
straw, 127.0.0.1:18877 for the jar door), but the shelf container lives on
the docker bridge and cannot see loopback. this relays both:
  172.17.0.1:1080  -> 127.0.0.1:1080   (the straw)
  172.17.0.1:18877 -> 127.0.0.1:18877  (the jar door)
reachable only from the container network, never from the internet.
systemd unit: home-pipe.
"""
import socket
import threading

PAIRS = [(("172.17.0.1", 1080), ("127.0.0.1", 1080)),
         (("172.17.0.1", 18877), ("127.0.0.1", 18877))]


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


def handle(c, upstream):
    try:
        up = socket.create_connection(upstream, timeout=10)
    except OSError:
        c.close()
        return
    threading.Thread(target=pipe, args=(c, up), daemon=True).start()
    pipe(up, c)


def serve(pair):
    listen, upstream = pair
    s = socket.socket()
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    s.bind(listen)
    s.listen(64)
    print("pipe-relay up on", listen, "->", upstream, flush=True)
    while True:
        c, _ = s.accept()
        threading.Thread(target=handle, args=(c, upstream), daemon=True).start()


for pair in PAIRS:
    threading.Thread(target=serve, args=(pair,), daemon=False).start()
threading.Event().wait()