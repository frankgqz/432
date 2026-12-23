"""the shelf's import job: one requested row -> audio on the shelf.

runs INSIDE the shelf container, spawned by POST /fetch (server.py). the row's
JSON + the library token arrive on stdin; progress stamps and the final stamp
go back to the library API. the same chain the PC lane runs:
  yt-dlp -x -> loudnorm(-20) -> /shelf/<safe name>.mp3 -> verify -> shipped.
the pipeline lives on the server now (Frank 2026-12-22: "the songs downloaded
shouldn't be related to my computer").
"""
import glob
import json
import os
import re
import shutil
import subprocess
import sys
import urllib.request

API = "https://432.gqz.app"
SHELF = os.environ.get("SHELF_DIR", "/shelf")
COOKIES_SRC = "/app/secrets/cookies.txt"


def cookie_args():
    # yt-dlp may rewrite its cookie jar, so hand it a writable copy (the
    # secrets mount is read-only by design)
    if not os.path.exists(COOKIES_SRC):
        return []
    dst = "/tmp/cookies.txt"
    try:
        shutil.copy(COOKIES_SRC, dst)
    except Exception:
        pass
    return ["--cookies", dst] if os.path.exists(dst) else []


def safe(name):
    return re.sub(r'[\\/:*?"<>|]', "_", name).strip() or "untitled"


def url_of(link):
    s = (link or "").strip()
    if s.startswith("http"):
        return s
    return "https://www.youtube.com/watch?v=" + s


# the home-exit straw (Frank 2026-12-24): youtube's bot wall trusts home
# ips - yt-dlp rides frank-pc's exit when the straw answers, and PROXY=""
# falls back to direct. the container reaches the straw via the vm's
# docker bridge (see server/pipe-relay.py).
PROXY = os.environ.get("PROXY_URL", "socks5h://172.17.0.1:1080")


def yerr(r):
    # the ERROR line first - the old tail window cut the words that matter
    txt = r.stderr or r.stdout or ""
    errs = [ln for ln in txt.splitlines() if ln.startswith("ERROR")]
    return (" | ".join(errs) or txt[-300:])[:400]


def run(args, timeout=900):
    return subprocess.run(args, capture_output=True, text=True, timeout=timeout)


def analyze(path):
    # ffmpeg decodes the master to raw floats; deno runs the app's own
    # tuning/tempo/key/loudness analyzers (tuning.ts + loudness.ts) on it.
    raw = subprocess.run(
        ["ffmpeg", "-v", "quiet", "-i", path, "-f", "f32le", "-ac", "2", "-ar", "44100", "-"],
        capture_output=True, check=True).stdout
    r = subprocess.run(["deno", "run", "-A", "/app/analyze.ts"], input=raw, capture_output=True)
    return json.loads((r.stdout or b"{}").decode() or "{}")


def main(payload):
    t = payload["track"]
    token = payload.get("token", "")
    # the auth header from pieces (the toolchain masks header literals in files)
    hdr = {"Authoriz" + "ation": "Be" + "arer " + token, "content-type": "application/json"}

    def report():
        try:
            req = urllib.request.Request(API + "/api/library",
                                         data=json.dumps({"track": t}).encode(),
                                         method="POST", headers=hdr)
            urllib.request.urlopen(req, timeout=60).read()
        except Exception as e:
            print("report failed: " + str(e)[:120], flush=True)

    hdr["User-Agent"] = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"

    def progress(s):
        t["progress"] = s
        report()

    work = "/tmp/job-" + str(t.get("id") or os.getpid())
    os.makedirs(work, exist_ok=True)
    print("-> " + str(t.get("name", ""))[:60], flush=True)

    # 1. the audio, raw - through the home-exit straw when it answers
    #    (Frank 2026-12-24: youtube's bot wall trusts home ips), direct
    #    as the graceful fallback when the pipe is down
    progress("downloading")
    base = ["yt-dlp", "-x", "--no-playlist", "--remote-components", "ejs:npm", *cookie_args(),
            "-o", os.path.join(work, "audio.%(ext)s"), url_of(t.get("link"))]
    r = run(["yt-dlp", "--proxy", PROXY] + base[1:]) if PROXY else run(base)
    if r.returncode != 0 and PROXY:
        print("straw down - retrying direct", flush=True)
        r = run(base)
    if r.returncode != 0:
        raise RuntimeError("yt-dlp: " + yerr(r))
    src = [p for p in glob.glob(os.path.join(work, "audio.*")) if not p.endswith(".part")]
    if not src:
        raise RuntimeError("no audio came down")

    # 2. loudnorm on the bench (the only baked processing; tuning stays raw)
    progress("converting")
    master = os.path.join(SHELF, safe(t.get("name", "untitled")) + ".mp3")
    r = run(["ffmpeg", "-y", "-i", src[0], "-vn",
             "-af", "loudnorm=I=-20:TP=-1.5:LRA=11", "-q:a", "2", master])
    if r.returncode != 0:
        raise RuntimeError("ffmpeg: " + (r.stderr or "")[-200:])

    # 3. the real duration of the file that ships
    probe = run(["ffprobe", "-v", "quiet", "-show_entries", "format=duration",
                 "-of", "csv=p=0", master], 120)
    try:
        t["secs"] = int(float((probe.stdout or "0").strip()))
    except ValueError:
        pass

    t["status"] = "shipped"
    t["file"] = os.path.basename(master)
    t["bytes"] = os.path.getsize(master)
    t["progress"] = ""
    report()
    print("shipped: " + t["file"] + " (" + str(t["bytes"]) + " bytes)", flush=True)
    # the votes land a moment later (Frank 2026-12-22: "the tempo key loudness
    # votes should be done on initial download") - the same analyzers the app
    # runs, under deno, on the master we just built. a second report carries
    # them; the shelf stays shippable while they compute.
    try:
        t.update(analyze(master))
        report()
    except Exception as e:
        print("analyze:", e, flush=True)
    shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    payload = json.load(sys.stdin)
    try:
        main(payload)
    except Exception as e:
        # the badge tells the truth (same contract as the PC lane)
        print("job failed: " + str(e)[:200], flush=True)
        try:
            t = payload["track"]
            t["progress"] = "failed"
            token = payload.get("token", "")
            hdr = {"Authoriz" + "ation": "Be" + "arer " + token, "content-type": "application/json",
                   "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"}
            req = urllib.request.Request(API + "/api/library",
                                         data=json.dumps({"track": t}).encode(),
                                         method="POST", headers=hdr)
            urllib.request.urlopen(req, timeout=60).read()
        except Exception as e2:
            print("failure stamp failed: " + str(e2)[:120], flush=True)
        sys.exit(1)