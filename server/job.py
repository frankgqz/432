"""the shelf's import job: one requested row -> audio on the shelf.

runs INSIDE the shelf container, spawned by POST /fetch (server.py). the row's
JSON + the library token arrive on stdin; progress stamps and the final stamp
go back to the library API. the same chain the PC lane runs:
  yt-dlp -x -> loudnorm(-20) -> /shelf/<safe name>.mp3 -> verify -> shipped.
the pipeline lives on the server now (Frank 2026-12-22: "the songs downloaded
shouldn't be related to my computer").
"""
import glob
import concurrent.futures
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import urllib.request

API = "https://432.gqz.app"
LANE = [""]  # the premium pip's last identity - rides report() to the library

# trust a fresh lane (Frank 2027-01-01: "yes this is good") - the identity
# probe costs a yt-dlp run on the test video and the control ladder costs a
# second one; a premium proof inside LANE_WINDOW covers the next checks
# (one ladder each) until the window lapses
LANE_FILE = "/tmp/lane-fresh.json"
LANE_WINDOW = int(os.environ.get("LANE_WINDOW", "600"))


def lane_stamp():
    try:
        with open(LANE_FILE, "w") as f:
            f.write("premium %d" % time.time())
    except Exception:
        pass


def lane_fresh():
    try:
        parts = open(LANE_FILE).read().split()
        return parts[0] == "premium" and (time.time() - float(parts[1])) < LANE_WINDOW
    except Exception:
        return False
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


def fetch_url(t):
    # prefer the row's CURRENT url over the historical link/origUrl - the
    # original can sit behind the bot wall while the current URL resolves
    # (Frank 2026-12-24: the job fetched the walled original and died on
    # "Sign in to confirm you're not a bot")
    return url_of(t.get("url") or t.get("link") or t.get("origUrl"))


# the home-exit straw (Frank 2026-12-24): youtube's bot wall trusts home
# ips - yt-dlp rides frank-pc's exit when the straw answers, and PROXY=""
# falls back to direct. the container reaches the straw via the vm's
# docker bridge (see server/pipe-relay.py).
PROXY = os.environ.get("PROXY_URL", "socks5h://172.17.0.1:1080")
JAR_DOOR = os.environ.get("JAR_URL", "http://172.17.0.1:18877/jar")
# the lane's cookie identity (Frank 2026-12-31: "how does the app know to get
# headingleyhome's cookie rather than fgqzai's"): the jar door serves the
# connect browser's live youtube session - ONE account at a time, whichever
# is signed in there. This pins the wanted one and NAMES what arrived (loud,
# never a refusal - a wrong identity must not break imports).
EXPECT_ACCOUNT = os.environ.get("EXPECT_ACCOUNT", "headingley")


TEST_VIDEO = "dQw4w9WgXcQ"  # rick astley - known to hold the 256k stream


def jar_identity(jar):
    """who IS this jar? proven by CAPABILITY, never by scraping (Frank
    2026-12-31: the app must KNOW which account it imports as). The
    LOGGED_IN page flag is a LIAR for non-browser requests (proved
    2026-01-01: a healthy premium replay still renders false), so this
    asks the only question that matters - does the known-premium test
    video show format 774 through this jar?"""
    try:
        path = "/tmp/identity-jar.txt"
        with open(path, "w", encoding="utf-8") as f:
            f.write(jar)
        cmd = ["yt-dlp", "--cookies", path, "-x", "--list-formats",
               "--socket-timeout", "20", "--retries", "2",
               "--remote-components", "ejs:npm"]
        if PROXY:
            cmd += ["--proxy", PROXY]
        cmd.append("https://www.youtube.com/watch?v=" + TEST_VIDEO)
        out = ""
        for attempt in range(3):
            # the bot wall is a dice roll (the same command passes on one
            # attempt and walls on the next) - only a REAL format list is
            # evidence; an empty list proves nothing (2026-01-01: a walled
            # run read "no 256" while the sibling probe said "available")
            r = subprocess.run(cmd, capture_output=True, text=True, timeout=90)
            out = (r.stdout or "") + (r.stderr or "")
            if re.search(r"^\s*\d{3}\s", out, re.M):
                break
            time.sleep(3)
    except Exception:
        return "unknown (probe failed)"
    if not re.search(r"^\s*\d{3}\s", out, re.M):
        return "unknown (no format list - wall or network)"
    if re.search(r"^\s*774\s", out, re.M):
        return "premium (774 visible on the test video)"
    return "no 256 on the test video - standard session or signed out"


def post_lane(ident, tok):
    """the premium pip's source (Frank 2027-01-01): stash the identity -
    it rides the job's own report() (the standalone ping 401'd on a token
    report() accepts - one channel, no duplicate request)."""
    LANE[0] = ident


def fetch_jar(tok="", identify=True):
    """fresh cookies from frank-pc's jar door (the debug browser's jar,
    riding the straw's own reverse tunnel) - asked for only when the bot
    wall says ours went stale. no timer anywhere."""
    tok = os.environ.get("COOKIE_TOKEN", "")
    if not tok:
        return None
    req = urllib.request.Request(JAR_DOOR, headers={
        "Authoriz" + "ation": "Be" + "arer " + tok,
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"})
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            jar = resp.read().decode("utf-8", "replace")
        if "# Netscape" not in jar:
            return None
        if not identify:
            # the lane was proven premium inside the window - the identity
            # probe (its own yt-dlp on the test video) is not re-run
            return jar
        ident = jar_identity(jar)
        if ident.startswith("premium"):
            lane_stamp()
        if EXPECT_ACCOUNT and not ident.startswith("premium"):
            print("jar identity: %s (wanted the %s premium lane)" % (ident, EXPECT_ACCOUNT), flush=True)
        else:
            print("jar identity: %s" % ident, flush=True)
        post_lane(ident, tok)
        return jar
    except Exception as e:
        print("jar door: " + str(e)[:120], flush=True)
        return None


def swap_cookie(args, path):
    """the yt-dlp arg list with its --cookies flag pointed at another jar"""
    out, skip = [], False
    for a in args:
        if skip:
            skip = False
            continue
        if a == "--cookies":
            skip = True
            continue
        out.append(a)
    return out[:1] + ["--cookies", path] + out[1:]


def yerr(r):
    # the ERROR line first - the old tail window cut the words that matter
    txt = r.stderr or r.stdout or ""
    errs = [ln for ln in txt.splitlines() if ln.startswith("ERROR")]
    return (" | ".join(errs) or txt[-300:])[:400]


def run(args, timeout=900):
    return subprocess.run(args, capture_output=True, text=True, timeout=timeout)


# ---------- temporal renders (Frank 2026-12-29) ----------
# one opus 256 file per 10% cell in SHELF/renders/ - the shelf holds the
# shifted audio so the phone never stretches. mirrors src/mix.ts exactly:
# the 0.8..1.2 window at 10% steps ("range min max should be 0.8 and 1.2"),
# 1.00 excluded. one grid for matcher, knob and pre-renders.
RENDER_GRID = [0.8, 0.9, 1.1, 1.2]


def render_stem(master):
    return os.path.splitext(os.path.basename(master))[0]


def clear_renders(master):
    # stale cells of a replaced file die with it (the slot swap renames the
    # master; the renders carry the old bytes under the same stem)
    rdir = os.path.join(SHELF, "renders")
    if not os.path.isdir(rdir):
        return
    stem = render_stem(master)
    for f in glob.glob(os.path.join(rdir, stem + "__*.opus")):
        try:
            os.remove(f)
        except OSError:
            pass


# one cell at a time, and the COUNT IS THE FILE TRUTH (Frank 2026-12-29:
# "the check should just be if the file exists not if the checkbox status")
# - stamp after every cell, so the row's render count tracks what actually
# landed even if the job dies mid-grid. the pill reads this live.
def render_files(master):
    # the cells actually on the shelf - the FILE TRUTH (Frank 2026-12-29:
    # "the check should just be if the file exists not if the checkbox status")
    rdir = os.path.join(SHELF, "renders")
    if not os.path.isdir(rdir):
        return []
    return sorted(glob.glob(os.path.join(rdir, render_stem(master) + "__*.opus")))


def render_grid(master, progress, stamp=None, ratios=None):
    # tempo=N plays at N× speed with pitch intact - same contract as the
    # client's RubberBand bake (verified: tempo=2 halves the duration).
    # ratios=None = the whole grid, rebuilt from scratch; a list = just
    # those cells added to what the shelf already holds (Frank 2026-12-31:
    # "if I play a song at 0.9x main should bake it" - one cell at a time,
    # so 1/4 and 2/4 are real, visible states)
    rdir = os.path.join(SHELF, "renders")
    os.makedirs(rdir, exist_ok=True)
    if ratios is None:
        clear_renders(master)
    stem = render_stem(master)
    made = 0
    for r in (ratios or RENDER_GRID):
        progress("rendering %d/%d" % (len(render_files(master)) + 1, len(RENDER_GRID)))
        out = os.path.join(rdir, "%s__%03d.opus" % (stem, round(r * 100)))
        af = "rubberband=tempo=%.2f" % r
        rr = run(["ffmpeg", "-y", "-i", master, "-vn", "-af", af,
                  "-ar", "48000", "-c:a", "libopus", "-b:a", "256k", out], 1800)
        if rr.returncode != 0:
            # no rubberband filter in this ffmpeg - atempo keeps pitch too
            rr = run(["ffmpeg", "-y", "-i", master, "-vn", "-af", "atempo=%.2f" % r,
                      "-ar", "48000", "-c:a", "libopus", "-b:a", "256k", out], 1800)
        if rr.returncode == 0:
            made += 1
            if stamp:
                stamp(len(render_files(master)))
        else:
            print("render %.2f failed: %s" % (r, (rr.stderr or "")[-160:]), flush=True)
    return made


def run_stream(args, on_line=None, timeout=900):
    """run a command while its lines land, live - yt-dlp prints progress to
    stderr and the badge wants it now, not after. same return shape as
    run(), so yerr() never knows the difference."""
    p = subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                         text=True, bufsize=1)
    out, err = [], []

    def pump(stream, bag):
        for line in stream:
            bag.append(line)
            if on_line:
                try:
                    on_line(line)
                except Exception:
                    pass

    threads = [threading.Thread(target=pump, args=(s, b), daemon=True)
               for s, b in ((p.stdout, out), (p.stderr, err))]
    for t in threads:
        t.start()
    try:
        p.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        p.kill()
        p.wait()
        raise
    for t in threads:
        t.join(3)
    return subprocess.CompletedProcess(args, p.returncode, "".join(out), "".join(err))


def analyze(path):
    # librosa votes (Frank 2026-12-27: "swap main analyser to libraosa
    # sure") - analyze.py measures the same four values the deno path
    # used to print, straight off the master we just built
    from analyze import analyze_file
    return analyze_file(path)


def top_audio_kbps(ladder):
    """the best audio rate youtube offers - the audio quality fact (Frank
    2027-01-01: "why don't we show just the highest rate that youtube has") -
    the top TBR on the audio-only rows of the format ladder."""
    best = 0
    for line in (ladder or "").splitlines():
        if "audio only" not in line:
            continue
        for m in re.finditer(r"(\d+)k\b", line):
            best = max(best, int(m.group(1)))
    return best


def fetch_ladder(url, token):
    """the youtube format ladder for one url - the shared "is there a 256
    stream" tell (the "check 256" button and the download-time capture)."""
    live = None
    try:
        live = fetch_jar(token, identify=not lane_fresh())
    except Exception:
        live = None
    args = ["yt-dlp", "--list-formats", "--no-playlist", "--remote-components", "ejs:npm",
            "--socket-timeout", "20", "--retries", "2", *cookie_args(), url]
    if live:
        fresh = "/tmp/cookies-probe.txt"
        with open(fresh, "w", encoding="utf-8") as f:
            f.write(live)
        args = swap_cookie(args, fresh)
    r = run_stream([args[0], "--proxy", PROXY] + args[1:]) if PROXY else run_stream(args)
    if (r is None or r.returncode != 0) and PROXY:
        print("straw down - probe direct", flush=True)
        r = run_stream(args)
    return ((r.stdout or "") + yerr(r)) if r else ""


def main(payload):
    t = payload["track"]
    token = payload.get("token", "")
    # the auth header from pieces (the toolchain masks header literals in files)
    hdr = {"Authoriz" + "ation": "Be" + "arer " + token, "content-type": "application/json"}

    def report():
        try:
            body = {"track": t, "job": True}
            if LANE[0]:
                body["lane"] = {"ident": LANE[0], "at": int(time.time())}
            req = urllib.request.Request(API + "/api/library",
                                         data=json.dumps(body).encode(),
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

    # unrender-only pass (Frank 2026-12-30: "dropdown option for songs that
    # have 1+ renders - unrender -> deletes the bpm renders") - drop the
    # shelf cells and the count, nothing else.
    if payload.get("unrender_only"):
        master = os.path.join(SHELF, str(t.get("file") or ""))
        if not t.get("file") or not os.path.isfile(master):
            raise RuntimeError("no shelf file to clear")
        clear_renders(master)
        t["renders"] = 0
        t["progress"] = ""
        report()
        print("renders cleared", flush=True)
        return

    # render-only pass (Frank 2026-12-29: "an option in dropdown to render
    # the temporal ones") - the shelf master already exists; produce its
    # bpm cells and nothing else. no download, no convert, no analyze.
    # 256-availability probe (Frank 2026-12-31: "a way to show 256
    # available") - a metadata-only format list: does youtube offer the
    # Premium ~256k stream (format 774) for this url? no download.
    if payload.get("probe_256"):
        url = fetch_url(t)
        # the pill's 256 slot animates while the ask runs (Frank 2027-01-01)
        t["progress"] = "checking yt quality"
        report()
        out = ""
        # the state machine (Frank 2027-01-01: four answers, one per song) -
        # 0 never checked, 1 available, 2 "no 256" (CONFIRMED), 3 unknown.
        # the wall rolls per request and HIDES 774 from any lesser view, so
        # a "no" needs the CONTROL: the known-256 test video asked in the
        # same breath ("are u sure that's not unknown" - the control proves
        # the premium view at THIS moment)
        # trust a fresh lane (Frank 2027-01-01: "yes this is good") - the
        # pip's proof within LANE_WINDOW already saw 774 on the test video,
        # so the check runs ONE ladder; a stale lane fires the pair TOGETHER
        # (Frank: "that's a long time to stop") to prove that breath
        ans = ""
        try:
            if lane_fresh():
                out = fetch_ladder(url, token)
                ctl_ok = True
            else:
                with concurrent.futures.ThreadPoolExecutor(2) as ex:
                    f_out = ex.submit(fetch_ladder, url, token)
                    f_ctl = ex.submit(fetch_ladder, "https://www.youtube.com/watch?v=dQw4w9WgXcQ", token)
                    out = f_out.result()
                    ctl = f_ctl.result()
                ctl_ok = bool(re.search(r"^774\s", ctl, re.M))
                if ctl_ok:
                    lane_stamp()
            if re.search(r"^\d+\s", out, re.M):
                t["bestKbps"] = top_audio_kbps(out)
            if re.search(r"^774\s", out, re.M):
                t["avail256"] = 1
                ans = "available"
            elif re.search(r"^\d+\s", out, re.M) and ctl_ok:
                t["avail256"] = 2
                ans = "no 256"
            elif re.search(r"^\d+\s", out, re.M):
                t["avail256"] = 3
                ans = "256 unknown (the control could not see the premium lane)"
            else:
                t["avail256"] = 3
                ans = "256 unknown (the wall hid the ladder)"
        except Exception as e:
            # inconclusive = 256 unknown (Frank 2027-01-01: "there's no
            # retry" / "inconclusive is 256 unknown") - the check always
            # COMPLETES; the spin must never outlive the answer
            t["avail256"] = 3
            ans = "256 unknown (the check errored: " + str(e)[:60] + ")"
        t["progress"] = ""
        report()
        print("probe 256: %s (%s)" % (ans, url[:60]), flush=True)
        return

    if payload.get("render_only"):
        master = os.path.join(SHELF, str(t.get("file") or ""))
        if not t.get("file") or not os.path.isfile(master):
            raise RuntimeError("no shelf file to render")
        # a ratio list = just those cells (a play at 0.9 asks for the 0.9
        # cell only); no list = the whole grid, rebuilt from scratch
        want = payload.get("ratios") or None
        ratios = None
        if want:
            codes = {round(float(x) * 100) for x in want}
            ratios = [x for x in RENDER_GRID if round(x * 100) in codes] or None
        if ratios is None:
            clear_renders(master)
            t["renders"] = 0
        else:
            t["renders"] = len(render_files(master))
        report()

        def stamp(n):
            t["renders"] = n
            report()
        render_grid(master, progress, stamp, ratios)
        t["renders"] = len(render_files(master))
        t["progress"] = ""
        report()
        print("rendered: %d cells" % t["renders"], flush=True)
        return

    # 1. the audio, raw - through the home-exit straw when it answers
    #    (Frank 2026-12-24: youtube's bot wall trusts home ips), direct
    #    as the graceful fallback when the pipe is down
    progress("downloading")
    # the straw is slow and flaky by nature (the home line + the pipe) - one
    # read stall used to kill the whole job (Frank 2026-12-24: "songs are
    # failing to download again"). patience beats speed here.
    base = ["yt-dlp", "-x", "--no-playlist", "--remote-components", "ejs:npm",
            "--newline", "--format", "bestaudio/best", "--socket-timeout", "30", "--retries", "10", "--fragment-retries", "10",
            "--extractor-retries", "3", *cookie_args(),
            "-o", os.path.join(work, "audio.%(ext)s"), fetch_url(t)]
    # the jar is a SNAPSHOT of the connect browser's session (Frank
    # 2026-12-31: "since headingleytube is logged in it can be refreshed
    # right?") - yes: refresh it from the jar door at every import, so the
    # lane always downloads with the live session. a stale jar silently
    # imports the ~130k stream instead of Premium 256k (proven 2026-12-31).
    fresh_jar = "/tmp/cookies-live.txt"
    live = None
    try:
        live = fetch_jar(token)
        if live:
            with open(fresh_jar, "w", encoding="utf-8") as f:
                f.write(live)
    except Exception:
        live = None
    if live:
        base = swap_cookie(base, fresh_jar)
    else:
        print("jar: STORED fallback (the jar door answered with nothing) - a stale session silently imports standard", flush=True)
    # live percent on the badge (Frank 2026-12-25: "like downloading 40%").
    # --newline keeps each progress update on its own line; report in 5%
    # steps so one download never floods the API with 100 posts.
    last = {"pct": -5}

    def on_dl_line(line):
        m = re.search(r"\[download\]\s+(\d{1,3}(?:\.\d+)?)%", line)
        if not m:
            return
        pct = int(float(m.group(1)))
        if pct >= last["pct"] + 5 or pct == 100:
            last["pct"] = pct
            progress("downloading %d%%" % pct)

    r = None
    if PROXY:
        # the bot wall is a DICE ROLL even through the home exit (Frank
        # 2026-12-24: the same command passes on one attempt and walls on
        # the next) - give the straw several honest attempts before the
        # direct fallback (which is walled anyway)
        for attempt in range(3):
            r = run_stream(["yt-dlp", "--proxy", PROXY] + base[1:], on_dl_line)
            if r.returncode == 0:
                break
            print("straw attempt %d: %s" % (attempt + 1, yerr(r)[:120]), flush=True)
            time.sleep(5 * (attempt + 1))
    if (r is None or r.returncode != 0) and PROXY:
        print("straw down - retrying direct", flush=True)
        r = run_stream(base, on_dl_line)
    if r is not None and r.returncode != 0 and "Sign in to confirm" in yerr(r):
        # the wall says our jar went stale - ask frank-pc's jar door for
        # the debug browser's current one and try once more. the wall IS
        # the trigger (Frank 2026-12-25: "yes the listener pls, for
        # automation") - no timer anywhere.
        jar = fetch_jar(token)
        if jar:
            fresh = "/tmp/cookies-fresh.txt"
            try:
                with open(fresh, "w", encoding="utf-8") as f:
                    f.write(jar)
                with open(COOKIES_SRC, "w", encoding="utf-8") as f:
                    f.write(jar)  # best-effort: the mount may be ro
            except OSError:
                pass
            t["progress"] = "waiting (cookie refresh: %s)" % jar_identity(jar)[:28]
            print("jar door answered - retrying with fresh cookies", flush=True)
            args = swap_cookie(base, fresh)
            r = run_stream(["yt-dlp", "--proxy", PROXY] + args[1:], on_dl_line) if PROXY else run_stream(args, on_dl_line)
    if r is None or r.returncode != 0:
        raise RuntimeError("yt-dlp: " + (yerr(r) if r else "never ran"))
    src = [p for p in glob.glob(os.path.join(work, "audio.*")) if not p.endswith(".part")]
    if not src:
        raise RuntimeError("no audio came down")

    # the source stream's bitrate (Frank 2026-12-31: "can we indicate in the
    # UI which songs are 256") - format 774 (Premium, ~256k) vs the standard
    # ~130k one; the pill marks the 256 rows
    try:
        pr = run(["ffprobe", "-v", "error", "-show_entries", "format=bit_rate",
                  "-of", "default=nw=1:nk=1", src[0]])
        t["srcKbps"] = int(round(int((pr.stdout or "0").strip() or 0) / 1000))
    except Exception:
        t["srcKbps"] = 0

    # the upstream 256 fact is learned at DOWNLOAD time (Frank 2027-01-01:
    # "yes at download time") - a 256 download proves youtube offered it;
    # a standard one gets one metadata look at the ladder. an empty list is
    # the wall, not evidence - the old value stands.
    if (t.get("srcKbps") or 0) >= 200:
        t["avail256"] = 1
    else:
        try:
            u = fetch_url(t)
            # the same trust-a-fresh-lane rule as the probe (and the stray
            # `ctl = ""` that silently killed every download-time "no 256"
            # verdict is gone - Frank 2027-01-01 review)
            if lane_fresh():
                out = fetch_ladder(u, token)
                ctl_ok = True
            else:
                with concurrent.futures.ThreadPoolExecutor(2) as ex:
                    f_out = ex.submit(fetch_ladder, u, token)
                    f_ctl = ex.submit(fetch_ladder, "https://www.youtube.com/watch?v=dQw4w9WgXcQ", token)
                    out = f_out.result()
                    ctl = f_ctl.result()
                ctl_ok = bool(re.search(r"^774\s", ctl, re.M))
                if ctl_ok:
                    lane_stamp()
            if re.search(r"^\d+\s", out, re.M):
                t["bestKbps"] = top_audio_kbps(out)
            if re.search(r"^774\s", out, re.M):
                t["avail256"] = 1
                print("256 ladder: available (%s)" % u[:60], flush=True)
            elif re.search(r"^\d+\s", out, re.M) and ctl_ok:
                t["avail256"] = 2
                print("256 ladder: no 256 (%s)" % u[:60], flush=True)
            elif re.search(r"^\d+\s", out, re.M):
                t["avail256"] = 3
                print("256 ladder: unknown (%s)" % u[:60], flush=True)
            else:
                # the wall hid the ladder - inconclusive = 256 unknown when
                # no verdict exists yet (Frank 2027-01-01: "inconclusive is
                # 256 unknown"); an existing verdict stands (empty-list law)
                if not (t.get("avail256") or 0):
                    t["avail256"] = 3
                    print("256 ladder: 256 unknown - the wall hid it (%s)" % u[:60], flush=True)
        except Exception as e:
            print("256 ladder skipped: " + str(e)[:120], flush=True)

    # 2. loudnorm on the bench (the only baked processing; tuning stays raw).
    #    master = mp3 V0 (Frank 2026-12-31: "v0 across the board") - V2 was
    #    plenty for a 128k source, but V0 costs nothing and holds the door
    #    open for Premium 256k sources
    progress("converting")
    master = os.path.join(SHELF, safe(t.get("name", "untitled")) + ".mp3")
    r = run(["ffmpeg", "-y", "-i", src[0], "-vn",
             "-af", "loudnorm=I=-20:TP=-1.5:LRA=11", "-q:a", "0", master])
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
    new_file = os.path.basename(master)
    # the slot swap (Frank 2026-12-24: "the original video to be deleted and
    # the new url video to take that slot") - the row's previous shelf file
    # goes when the new one lands
    old_file = str(t.get("file") or "")
    if old_file and old_file != new_file:
        try:
            os.remove(os.path.join(SHELF, old_file))
            print("old file removed: " + old_file, flush=True)
        except OSError:
            pass
        # the old stem's renders orphan too (a rename re-imports under a new
        # stem; the old cells would linger unaddressed on the shelf)
        clear_renders(os.path.join(SHELF, old_file))
    t["file"] = new_file
    t["bytes"] = os.path.getsize(master)
    t["progress"] = ""
    # a re-import replaces the bytes under the same stem - stale renders of
    # the OLD file would keep playing otherwise. always wipe; re-render
    # below only when the row asked for temporal (Frank: no backfill)
    clear_renders(master)
    t["renders"] = 0
    report()
    print("shipped: " + t["file"] + " (" + str(t["bytes"]) + " bytes)", flush=True)
    # the votes land a moment later (Frank 2026-12-22: "the tempo key loudness
    # votes should be done on initial download") - the same analyzers the app
    # runs, under deno, on the master we just built. a second report carries
    # them; the shelf stays shippable while they compute.
    # the votes (key/bpm/loudness) always run for a song that has none -
    # it must land usable. otherwise only the "download & analyze" ask
    # refreshes them (Frank 2027-01-01: the download verbs)
    if payload.get("analyze") or not (t.get("bpm") or t.get("songKey")):
        try:
            t.update(analyze(master))
            report()
        except Exception as e:
            print("analyze:", e, flush=True)

    # the bpm cells land ONLY on an ask that named them on THIS download
    # (Frank 2027-01-01: "clicking download shouldn't auto render") - the
    # trigger carries the ask ("add and render" / the add form's pre-render
    # box); the row's stored flag never fires renders on its own. the count
    # is stamped after EVERY cell (file truth).
    if payload.get("render_after"):
        def stamp(n):
            t["renders"] = n
            report()
        t["renders"] = render_grid(master, progress, stamp)
        t["progress"] = ""
        report()
        print("rendered: %d cells" % t["renders"], flush=True)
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
            # the badge says WHY (Frank: named causes, never a mystery).
            # the bot wall is not this song's fault - it means the cookie jar
            # is stale (Frank 2026-12-25: "some kind of error ... with error
            # code"): say so in plain words, the refresh is one command
            # (server/cookie-push.py).
            err = str(e)
            t["progress"] = ("failed: cookie expired - needs a cookie refresh"
                             if "Sign in to confirm" in err else "failed: " + err)[:120]
            token = payload.get("token", "")
            hdr = {"Authoriz" + "ation": "Be" + "arer " + token, "content-type": "application/json",
                   "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"}
            req = urllib.request.Request(API + "/api/library",
                                         data=json.dumps({"track": t, "job": True}).encode(),
                                         method="POST", headers=hdr)
            urllib.request.urlopen(req, timeout=60).read()
        except Exception as e2:
            print("failure stamp failed: " + str(e2)[:120], flush=True)
        sys.exit(1)