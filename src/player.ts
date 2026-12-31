// the player block (the top of the page): the engine, the transport, and the
// walk through the playlist. it plays whatever the page hands it - each item
// resolves its own audio (device cache first, the /audio shelf door second).
// the old main.ts's list lived here; the rows below are the list now.
import { Engine } from "./audio";
import { MIX_TARGETS, MIX_BOUNDS, mixRatio, snap10, RENDER_GRID, RATIO_MIN, RATIO_MAX } from "./mix";
import { getBake, putBake, persistStore, pruneQueue, onBake, purgeOldBakes } from "./bake";
import { transposeKey } from "./tuning";
import { updateTuning, updateLufs, updateAnalysis } from "./library";

export interface Loaded {
  blob: Blob;
  cacheId: string | null;
  tuningCents?: number | null;
  tuningConfidence?: number | null;
  lufs?: number | null;
  key?: string | null;
  bpm?: number | null;
}

export interface AnalysisInfo {
  cents?: number | null;
  confidence?: number | null;
  key?: string | null;
  bpm?: number | null;
}

export interface PlayItem {
  name: string;   // the walk key = the shelf file name
  title: string;  // what the block shows
  load: () => Promise<Loaded>;
  cached?: () => boolean; // already on THIS device (bake-ahead never fetches)
  // temporal renders (Frank 2026-12-29): how many of the 10% cells the shelf
  // holds for this song - fetch them instead of baking on-device
  renders?: number;
  progress?: string; // the job's live stamp ("rendering 2/4") = in flight
  fetchRender?: (ratio: number) => Promise<Blob | null>;
  // main-only pre-renders (Frank 2026-12-31: "pre-renders should be main
  // only, not hybrid" / "if I play a song at 0.9x main should bake it") -
  // the browser never bakes, it ASKS the shelf for the missing cell
  requestRender?: (ratio: number) => void;
  // is this cell on the shelf? a 1-byte status probe (the check is the file)
  hasRender?: (ratio: number) => Promise<boolean>;
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const engine = new Engine();
// tab switches in the diag log: the alt-tab crackle correlation (Frank
// 2026-12-28) becomes timestamps instead of a hunch
document.addEventListener("visibilitychange", () => {
  engine.diagLog("vis", document.hidden ? 1 : 0, 0);
});
// bake markers in the diag line: a late spike while "bake 1.x" is up convicts
// the pre-render worker (Frank 2026-12-28: the mid-song stall hunt)
let bakeRendering: string | null = null;
onBake((s) => {
  engine.diagLog("bake", s.rendering ? 1 : 0, s.queued);
  bakeRendering = s.rendering; // the 2nd dot's "orange flashing = in flight"
  // onBake calls back ONCE at registration (module boot), before items/index
  // are initialized - an unguarded paintNextDot hit their TDZ and threw,
  // killing the whole bundle (library gone). guard the boot call; later
  // emits repaint normally.
  try { paintNextDot(); } catch { /* boot: not ready yet */ }
});
// live ring probe (verification only): window.__ring() -> { dropped, backlog }
(window as unknown as Record<string, unknown>).__ring = () => engine.ringStats();

let items: PlayItem[] = [];
let index = -1;
let healHook: ((name: string, info: AnalysisInfo) => void) | null = null;

// the rows paint badges from the votes; this is how the heal lane
// tells them a vote landed (Frank 2026-11-21: "?" badges read as missing)
export function setHealHook(fn: (name: string, info: AnalysisInfo) => void): void {
  healHook = fn;
}

export function currentName(): string | null {
  return index >= 0 && index < items.length ? items[index].name : null;
}

function applyMeta(i: number, got: Loaded): void {
  engine.setTrackCents(got.tuningCents ?? null);
  engine.setTrackLufs(got.lufs ?? null);
  curKey = got.key || "";
  paintKey();
  curBpm = got.bpm ?? null;
  if (mixIdx) applyMix();
  $("title").textContent = items[i].title;
  paintDot();
  paintNextDot(); // the "next" behind this one just changed
  setMedia();
}

// a main render in flight - the library page owns the kick and tells the
// dots when one starts and ends (Frank 2026-12-31: "when pre-render kicks in
// at 20sec, show flashing rendering at top again - went away")
const renderFlight = new Map<string, "queued" | "active">();
export function setRenderFlight(name: string, on: boolean, phase: "queued" | "active" = "active"): void {
  if (on) renderFlight.set(name, phase); else renderFlight.delete(name);
  paintBakeQ();
  // a render landed or started: the next-song dot must re-ask (Frank
  // 2026-12-31: "2nd light hasn't turned green") - its probe cache used to
  // outlive the render
  nextDotCache.clear();
  try { paintDot(); paintNextDot(); } catch { /* boot: not ready yet */ }
}
// the pre-render line under the title (Frank 2026-12-31: "previously it was
// displaying the name of the track being rendered") - the main job's names;
// the pip is the status (Frank's pips rule): flashing = rendering right now,
// dim = waiting its turn, gone = idle
function paintBakeQ(): void {
  const pip = $("bakepip");
  const txt = $("bakeqtext");
  const names = [...renderFlight.keys()].map((n) => n.replace(/\.[^.]+$/, ""));
  const active = [...renderFlight.values()].some((v) => v === "active");
  pip.className = names.length ? (active ? "on" : "queued") : "off";
  txt.textContent = names.length ? `pre-rendering: ${names.join(" · ")}` : "";
  txt.title = names.length ? "main is rendering this song's tempo variant" : "";
}

// the first dot (Frank 2026-12-30): what FILE you're hearing for the playing
// song. green = the original (source, no pre-render exists) OR a pre-render
// that's loaded; orange = a pre-render exists on the shelf but you're hearing
// the source (not loaded); orange flashing = a render is in flight for it.
function paintDot(): void {
  const el = $("bakedot");
  const it = index >= 0 ? items[index] : null;
  if (!it) { el.className = ""; el.title = ""; return; }
  const st = engine.playState;
  const preRenderLoaded = st !== "live"; // baked/residual = a pre-render is loaded
  const renderExists = (it.renders ?? 0) > 0;
  // 1.00 = the source IS the right file (no render needed) -> green, even if
  // renders exist (Frank 2026-12-30: "if the bpm is 100% this dot should be green")
  const sourceExact = Math.abs(engine.playRate - 1) < 1e-6;
  const flash = swapPending || renderFlight.has(it.name); // orange flashing = a render is in flight for it
  const green = !flash && (preRenderLoaded || sourceExact || !renderExists);
  const orange = !flash && !green; // source stretched + a render exists but not loaded
  el.classList.toggle("baked", green);
  el.classList.toggle("residual", orange || flash);
  el.classList.toggle("pending", flash);
  el.title = flash ? "a render is in flight for this song"
    : preRenderLoaded ? "playing a pre-render (loaded)"
    : renderExists ? "a pre-render exists but not loaded (hearing the source)"
    : "playing the original (no pre-render exists)";
}

// the 2nd dot (Frank 2026-12-30): the NEXT song's pre-render readiness.
// green = render ready (hot-swaps in at the crossfade); green flashing = the
// next song is downloading; grey = no render exists; orange flashing = a
// render is in flight; hidden = nothing queued behind. shelf truth is read
// from the row's count (file truth) - a status probe never fetches.
const nextDotCache = new Map<string, boolean>();
let nextDotGen = 0;
function paintNextDot(): void {
  const el = $("nextdot");
  const gen = ++nextDotGen;
  const put = (cls: string, tip: string): void => {
    if (gen === nextDotGen) { el.className = cls; el.title = tip; }
  };
  if (index < 0 || !items.length) return put("", "");
  const nxt = items[(index + 1) % items.length];
  if (!nxt) return put("", ""); // hidden = nothing queued behind
  const n = nxt.renders ?? 0;
  // orange flashing = the next song's render is in flight (the bake queue)
  // a render in flight = the row's job stamp (main-only, Frank 2026-12-31)
  if (renderFlight.has(nxt.name) || bakeRendering === nxt.name || (nxt.progress || "").startsWith("rendering")) return put("partial pending", "next song: a render is in flight");
  // shelf truth first - metadata only, never a fetch
  if (n >= RENDER_GRID.length) return put("ready", "next song: bpm rendered (ready)");
  // green flashing = the next song is downloading (not on this device yet)
  if (!nxt.cached?.()) return put("ready pending", "next song: downloading");
  void nxt.load().then((got) => {
    const ratio = wantRatio(got.bpm);
    // the 1.00 cell needs no pre-render at all - the original plays untouched
    if (Math.abs(ratio - 1) < 1e-9) return put("ready", "next song: no shift needed");
    const key = `${nxt.name}|${ratio}|${got.blob.size}`;
    const finish = (baked: boolean): void => {
      put(baked ? "ready" : "wait",
        baked ? "next song: render ready (plays clean)" : "next song: render not existing (will stretch)");
    };
    const hit = nextDotCache.get(key);
    if (hit !== undefined) return finish(hit);
    // main truth: does the SHELF hold this cell (1-byte probe), never the
    // device cache - the dots describe the library (Frank 2026-12-31)
    return (nxt.hasRender ? nxt.hasRender(ratio) : Promise.resolve(false)).then((b) => {
      nextDotCache.set(key, b);
      finish(b);
    });
  }).catch(() => put("", ""));
}

async function start(i: number): Promise<void> {
  index = i;
  armedIdx = -1;
  armedGot = null;
  const it = items[i];
  const got = await it.load();
  curGot = got;
  // a tempo bake is already at speed: the element plays it at rate 1.0 and
  // the browser never resamples. no bake = play the source live-stretched
  // (today's chain) and bake in the background for the next play.
  const ratio = wantRatio(got.bpm);
  const bake = await resolveRender(it, got, ratio);
  await engine.load(got.blob, bake, bake ? ratio : 1);
  applyMeta(i, got);
  // first play STAMPS run behind the sound (Frank 2026-12-22: clicking a
  // song "takes like a whole to register") - the decode + votes are
  // background work; they land a few seconds in and heal the badges.
  void stamp(got, it);
  armBakeSchedule(it, got, ratio);
}

// The one place a cell's audio is resolved (Frank 2026-12-29: "if bpm
// changed and no temporal render on disk, render bpm changed with
// software"): local bake first (offline car play), then the shelf's
// temporal render (downloaded once, cached like any bake), else null -
// the caller plays live-stretched and the software fallback fills it in.
async function resolveRender(it: PlayItem, got: Loaded, ratio: number): Promise<Blob | null> {
  if (Math.abs(ratio - 1) < 1e-9) return null;
  const local = await getBake(it.name, ratio, got.blob.size);
  if (local) return local;
  // THE CHECK IS THE FILE (Frank 2026-12-29: "the check should just be if
  // the file exists not if the checkbox status") - probe the shelf itself,
  // never the row's flags: "sometimes the file is rendering[,] checkbox
  // on[,] but no file". a 404 is a real answer -> software fallback below.
  if (it.fetchRender) {
    try {
      const remote = await it.fetchRender(ratio);
      if (remote) {
        await putBake(it.name, ratio, got.blob.size, remote);
        return remote;
      }
    } catch { /* shelf unreachable - fall through to software */ }
  }
  return null;
}

// ---------- the bake schedule (Frank 2026-12-28: checkbox, not always-on) ----------
// "bake next song on temporal adjustment" - the next song bakes during the
// current one (it is done long before the handoff), the current one bakes
// for its own next play, and a mid-song tempo nudge re-bakes once it settles.
// neutral tempo (1.00) never bakes - nothing to fix there.
let bakeOn = false;
let curGot: Loaded | null = null;
let bakeTimer = 0;

function wantRatio(bpm: number | null | undefined): number {
  // the ratio this song WILL play at: the matcher's cell per song, or the
  // manual knob (already on the 10% grid) carried across songs
  return mixIdx ? mixRatio(bpm, MIX_TARGETS[mixIdx - 1], MIX_BOUNDS[bandIdx]) : snap10(engine.tempo);
}

function ensureBake(name: string, blob: Blob, ratio: number): void {
  if (Math.abs(ratio - 1) < 1e-9) return;
  // THE CHECK IS THE FILE (Frank 2026-12-29: "the check should just be if
  // the file exists not if the checkbox status. coz sometimes the file is
  // rendering checkbox on? but no file?"): local bake first, then the
  // shelf's cell, then software - a cell no file covers gets rendered no
  // matter what any checkbox says. the pre-render checkbox now guards only
  // the speculative NEXT-song bake-ahead (see bakeAhead).
  void getBake(name, ratio, blob.size).then((b) => {
    if (b) return;
    const it = items.find((x) => x.name === name);
    // main-only (Frank 2026-12-31): no on-device baking - ask the shelf to
    // make the cell; playback stays live-stretched until it lands
    const soft = (): void => { it?.requestRender?.(ratio); };
    if (it?.fetchRender) {
      void it.fetchRender(ratio).then((remote) => {
        if (remote) void putBake(name, ratio, blob.size, remote);
        else soft();
      }).catch(soft);
      return;
    }
    soft();
  });
}

// The ONE place the pre-render schedule is armed. Called from every path a
// song becomes current: start() (click/next/prev/restore) AND engine.onCrossed
// (the crossfade handoff). Bug (Frank 2026-12-28): the crossfade path never
// armed it, so after an auto-advance the next-next song was never baked
// ("20 or 30 seconds in, the pre-render isn't triggered"), and the restore
// path read bakeOn before initPlayer set it. Both now route through here.
function armBakeSchedule(it: PlayItem, got: Loaded, ratio: number): void {
  // the current cell's fallback runs regardless of any checkbox (Frank
  // 2026-12-29: the check is the file, not the checkbox status) - only the
  // speculative NEXT-song look-ahead is opt-in (see bakeAhead).
  // only THIS song and the one queued after it still matter - work for
  // songs he skipped past is worthless and used to sit ahead of the one
  // he needed (Frank 2026-12-28: "played the whole baked song and the
  // next song wasn't baked yet")
  pruneQueue(new Set([it.name, items[(index + 1) % items.length]?.name ?? ""]));
  // Frank's settle trigger ("a song has to be playing for like a certain
  // time for the next song to start baking? would that be the trigger?" -
  // yes): no bake work until playback has settled. a skip hunt queues
  // NOTHING; a skipped song gets baked another day, when it is next up.
  // COMPARE BY NAME, never object identity: refreshQueue() rebuilds `items`
  // with fresh objects on every visibilitychange/tab-focus (and on resume),
  // so `items[index] !== it` used to be true right after a resume and the
  // timer silently skipped the bake (Frank 2026-12-28: "when resuming a
  // session the app doesn't recognize the status of the pre-render flag -
  // I have to uncheck and then check it"). the NAME survives the rebuild.
  const name = it.name;
  const stillCurrent = (): boolean => index >= 0 && items[index]?.name === name;
  window.clearTimeout(settleTimer);
  settleTimer = window.setTimeout(() => {
    if (!stillCurrent()) return; // he moved on
    // ORDER MATTERS (Frank 2026-12-28: "prerender seems to be on current
    // song and not next song"): the next song's request crosses two async
    // hops (load -> getBake) while the current song's own has one - the
    // current's job arrived first and the queue took it. queue the
    // DEADLINE job first, and only ask for the current song's own replay
    // bake AFTER it has landed.
    bakeAhead().then(() => {
      if (stillCurrent()) ensureBake(name, got.blob, ratio);
    });
  }, SETTLE_MS);
}

// the next song bakes NOW if it is already on this device. never fetches:
// a bake must not turn into an unrequested download (Frank 2026-12-25).
// urgent = its deadline is the current song's end, so it jumps the queue.
// returns when the request has LANDED (or been skipped) so callers can
// sequence behind it. THIS is the speculative work the pre-render checkbox
// guards (Frank 2026-12-29: the play path's own fallback is file-checked,
// not checkbox-checked).
function bakeAhead(): Promise<void> {
  if (!bakeOn) return Promise.resolve();
  const nxt = items[(index + 1) % items.length];
  if (!nxt || !nxt.cached?.()) return Promise.resolve();
  // the shelf covers this song's cells - no software work to do (the play
  // path fetches the render it needs)
  if ((nxt.renders ?? 0) > 0) return Promise.resolve();
  return nxt.load().then((got) =>
    getBake(nxt.name, wantRatio(got.bpm), got.blob.size).then((b) => {
      if (!b) nxt.requestRender?.(wantRatio(got.bpm));
    })
  ).catch(() => { /* no bake, no harm */ });
}

// Frank's settle trigger (2026-12-28): bake work only starts once the
// current song has been settled in for this long. a skip hunt queues
// nothing at all.
const SETTLE_MS = 20000;
let settleTimer = 0;

// a mid-song tempo nudge stretches the residue live; the SETTLED ratio gets
// a bake so the next play is pristine (Frank: linger = re-bake)
function scheduleCurrentBake(): void {
  window.clearTimeout(bakeTimer);
  // the knob must land ON a file: take the settled cell into PLAYBACK too,
  // not just the cache (Frank 2026-12-29: "the dot doesn't confirm it's
  // playing a rendered file")
  scheduleSwap();
  // linger 15s after the LAST knob move (Frank 2026-12-28: "still wait a
  // bit" while playing with bpm) - fiddling pushes the bake away, never near
  bakeTimer = window.setTimeout(() => {
    const it = items[index];
    const g = curGot;
    if (!it || !g) return;
    // a tempo nudge moves the NEXT song's target cell too - re-queue it
    // (deadline) FIRST, then the current song's own settled replay. same
    // next-first order as the settle timer; both used to race and the
    // playing song's request landed first (Frank: "still sometimes
    // rendering the playing song not the next").
    const ratio = snap10(engine.tempo);
    bakeAhead().then(() => {
      // by NAME (the object identity dies if refreshQueue rebuilds items)
      if (items[index]?.name === it.name) ensureBake(it.name, g.blob, ratio);
    });
  }, 15000);
}

// the knob must land ON a file (Frank 2026-12-29: "when I change bpm up or
// down... the dot doesn't confirm it's playing a rendered file"). the
// earlier build filled the CACHE on a knob move but never took the render
// into PLAYBACK - the song stretched the old cell to the end while the
// pill said "rendered". this swaps the settled cell INTO the playing
// element at the same position, so the dot verifies what is actually
// playing. debounced: rapid knob taps coalesce into one swap (each swap is
// an element restart, and the render may need a fetch first).
let swapTimer = 0;
let swapGen = 0;
let swapPending = false;
function scheduleSwap(): void {
  const gen = ++swapGen;
  // flashing = active (Frank's dot language): the render for THIS bpm is
  // in flight and swaps into playback when it lands - a solid dot means no
  // better file is coming right now
  swapPending = true;
  paintDot();
  window.clearTimeout(swapTimer);
  swapTimer = window.setTimeout(() => {
    const it = items[index];
    const g = curGot;
    if (!it || !g) {
      if (gen === swapGen) { swapPending = false; paintDot(); }
      return;
    }
    void swapToCell(it, g, gen);
  }, 300); // rapid knob taps coalesce - one swap after the last tap
}

async function swapToCell(it: PlayItem, got: Loaded, gen: number): Promise<void> {
  const done = (): void => {
    if (gen !== swapGen) return; // a newer knob move owns the dot now
    swapPending = false;
    paintDot();
  };
  // the target is the tempo ACTUALLY set - the cell whose file plays at
  // rate 1.0 (wantRatio would fight a mid-song knob move while the mix
  // matcher is on)
  const ratio = snap10(engine.tempo);
  // 1.0 needs no render - the SOURCE is the exact file (take it when a bake
  // is loaded and stretching)
  if (Math.abs(ratio - 1) < 1e-9) {
    if (engine.playState !== "live") engine.swapPlay(null, 1);
    return done();
  }
  // already playing this very cell at 1.0 - nothing to prove or fix
  if (engine.playState === "baked") return done();
  const bake = await resolveRender(it, got, ratio);
  // the world may have moved while the file was in flight (song changed or
  // the knob moved again - the newer timer owns the swap then)
  if (items[index]?.name !== it.name) return done();
  if (Math.abs(snap10(engine.tempo) - ratio) > 1e-9) return done();
  if (bake) engine.swapPlay(bake, ratio);
  // no file anywhere: leave the stretch honest (solid grey/amber dot) and
  // let the fallback fill the cell - the onBake hook re-runs this when the
  // software render lands
  done();
}

// the crossfade walk (Frank 2026-12-23): "two songs overlapping by x
// seconds"): the tail nears -> stage the next song's audio; the engine
// starts the overlap on its own; here the walk simply moves.
let armedIdx = -1;
let armedName = "";
let armedGot: Loaded | null = null;
engine.onTail = (wall) => {
  if (engine.xfade <= 0 || armedIdx >= 0) return;
  refreshQueue(); // the next-up must follow the checkboxes too
  if (index + 1 >= items.length) return;
  if (wall <= engine.xfade + 4) {
    armedIdx = index + 1;
    armedName = items[armedIdx].name;
    const want = armedIdx;
    items[want].load().then(async (got) => {
      if (armedIdx !== want) return; // a skip beat us
      armedGot = got;
      // the incoming plays baked too: local cache, then the shelf render
      const ratio = wantRatio(got.bpm);
      const bake = await resolveRender(items[want], got, ratio);
      if (armedIdx !== want) return; // the await above may have been skipped past
      engine.armNext(got.blob, bake, bake ? ratio : 1);
      // this IS the next song and it plays in seconds - urgent, so it never
      // sits behind the current song's opportunistic bake. play path =
      // file-checked, never checkbox-checked (Frank 2026-12-29)
      if (!bake) ensureBake(items[want].name, got.blob, ratio);
    }).catch(() => { armedIdx = -1; });
  }
};
engine.onCrossed = () => {
  const got = armedGot;
  // resolve by NAME: the queue may have been re-checked between arming
  // and crossing (an index would point at the wrong song then)
  const i = items.findIndex((x) => x.name === armedName);
  armedIdx = -1;
  armedName = "";
  armedGot = null;
  if (!got) return;
  if (i >= 0) index = i;
  curGot = got; // the new current song owns the bake schedule now
  applyMeta(index, got);
  void stamp(got, items[index]);
  // the crossfade handoff is a song-becomes-current event exactly like
  // start() - it must arm the pre-render too (Frank 2026-12-28: "when the
  // next song starts playing, 20 or 30 seconds in, the pre-render isn't
  // triggered" - because only start() armed it, never this path)
  armBakeSchedule(items[index], got, wantRatio(got.bpm));
};

async function stamp(got: Loaded, it: PlayItem): Promise<void> {
  // the same self-heal lane the player has always had: first play stamps
  // the tuning verdict + loudness into the cache entry
  const info: AnalysisInfo = {
    cents: got.tuningCents ?? null,
    confidence: got.tuningConfidence ?? null,
    key: got.key ?? null,
    bpm: got.bpm ?? null,
  };
  // no homework when every vote is already there (Frank 2026-12-22: the
  // votes live at download now) - decoding an already-voted song in the
  // background was landing CPU in the first seconds of the next track.
  const needTuning = !!got.cacheId && (got.tuningConfidence == null || got.tuningConfidence <= 0.20);
  const needKeyBpm = !!got.cacheId && (got.key == null || got.bpm == null);
  const needLufs = !!got.cacheId && got.lufs == null;
  if (!needTuning && !needKeyBpm && !needLufs) {
    healHook?.(it.name, info);
    return;
  }
  try {
    const buf = await engine.bufferForAnalysis();
    // one worker round-trip for whatever is missing - this math used
    // to block the page here too (Frank 2026-12-27)
    const v = await measure(pcmOf(buf), buf.sampleRate);
    if (needTuning && v.cents != null && v.confidence != null) {
      engine.setTrackCents(v.cents);
      void updateTuning(got.cacheId!, { cents: v.cents, confidence: v.confidence });
      info.cents = v.cents;
      info.confidence = v.confidence;
    }
    if (needKeyBpm && v.key != null && v.bpm != null) {
      // the original key + tempo (Frank 2026-12-22: "yes please")
      void updateAnalysis(got.cacheId!, { key: v.key, bpm: v.bpm });
      info.key = v.key || null;
      info.bpm = v.bpm || null;
    }
    if (needLufs && v.lufs != null) {
      engine.setTrackLufs(v.lufs);
      void updateLufs(got.cacheId!, v.lufs);
    }
    if (info.key) { curKey = info.key; paintKey(); }
    healHook?.(it.name, info);
  } catch {
    /* no decode available - keep the ? */
  }
}

export async function playItem(list: PlayItem[], i: number, viaSwap = true): Promise<void> {
  items = list;
  if (i < 0 || i >= items.length) return;
  const go = async () => { await start(i); };
  if (viaSwap && engine.playing) await engine.swap(go);
  else { await go(); engine.play(); }
  updatePlayBtn();
}

// the vote measurement runs in a WORKER (Frank 2026-12-27: "analysing
// freezes other drop downs so I can not do other actions... in some
// async way"). the decode stays on the main thread (native + async);
// the number crunching is what froze the page for seconds per song. one
// worker keeps measurements one at a time - the UI never waits on it.
interface Measured {
  cents: number | null; confidence: number | null;
  key: string | null; bpm: number | null; lufs: number | null;
}
function pcmOf(buf: AudioBuffer): Float32Array[] {
  const chans: Float32Array[] = [];
  for (let c = 0; c < buf.numberOfChannels; c++) chans.push(buf.getChannelData(c).slice());
  return chans;
}
let measurer: Worker | null = null;
let measureSeq = 0;
const pendingMeasures = new Map<number, (m: Measured) => void>();
function measure(chans: Float32Array[], sampleRate: number): Promise<Measured> {
  if (!measurer) {
    measurer = new Worker(new URL("./analysis.worker.ts", import.meta.url), { type: "module" });
    measurer.addEventListener("message", (e: MessageEvent) => {
      const done = pendingMeasures.get(e.data.id);
      if (done) { pendingMeasures.delete(e.data.id); done(e.data as Measured); }
    });
  }
  const id = ++measureSeq;
  return new Promise((resolve) => {
    pendingMeasures.set(id, resolve);
    measurer!.postMessage({ id, chans, sampleRate }, chans.map((c) => c.buffer as ArrayBuffer));
  });
}

// measure a song's votes standalone (the row menu's re-analyze, Frank
// 2026-12-23) - the same analyzers the heal lane runs
export async function analyzeBlob(blob: Blob): Promise<AnalysisInfo & { lufs: number | null }> {
  // 48k like the engine (Frank 2026-12-27 hygiene) - analysis sees the same
  // samples on every device whatever the OS default rate is
  const ac = new AudioContext({ sampleRate: 48000 });
  try {
    const buf = await ac.decodeAudioData(await blob.arrayBuffer());
    return await measure(pcmOf(buf), buf.sampleRate);
  } finally { void ac.close(); }
}

// restore-on-refresh (Frank 2026-12-23: "remember the previous played song,
// and maybe approximate time") - lands paused near where it left; the play
// press continues from there. never autoplays.
export async function stageItem(list: PlayItem[], i: number, pos: number): Promise<void> {
  items = list;
  if (i < 0 || i >= items.length) return;
  // the bookmark must land whatever stumbles on the way (Frank 2026-12-23:
  // a swallowed load error ate the seek)
  try { await start(i); } catch (e) { console.warn("stage", e); }
  if (pos > 1) engine.seek(pos);
  updatePlayBtn();
}

function updatePlayBtn(): void {
  $("play").innerHTML = engine.playing ? "❙❙" : "▶";
}

// the queue follows the CHECKBOXES live (Frank 2026-12-24: "when I uncheck
// songs... in the car next and previous still has them") - items used to be
// a snapshot from load time. the pages hand over their live list; a refresh
// keeps the playing song's slot by name (if it left the playlist, its old
// position does the talking).
let queueRefresher: (() => PlayItem[]) | null = null;
export function setQueueRefresher(fn: () => PlayItem[]): void { queueRefresher = fn; }
export function playingName(): string | null {
  return index >= 0 && items[index] ? items[index].name : null;
}
// the manual-bpm editor's live hook (Frank 2026-12-31: "set a manual bpm /
// reset (so that the song speeds up or slows down custom when mixing to
// 115/128/138 etc)") - editing the PLAYING song re-derives the mix at once
export function updateSongBpm(name: string, bpm: number | null): void {
  if (playingName() !== name) return;
  curBpm = bpm;
  if (mixIdx) applyMix();
}
function refreshQueue(): void {
  if (!queueRefresher) return;
  const fresh = queueRefresher();
  if (!fresh.length) return;
  const curName = index >= 0 && items[index] ? items[index].name : null;
  const ni = curName ? fresh.findIndex((x) => x.name === curName) : -1;
  // an ALREADY-armed crossfade target must drop too (Frank 2026-12-24:
  // "uncheckbox the next song... skip that song") - even in the arm window
  if (armedName && !fresh.some((x) => x.name === armedName)) {
    engine.disarm();
    armedIdx = -1;
    armedName = "";
    armedGot = null;
  }
  if (index >= 0 && curName && ni < 0) {
    // the playing song left the wanted list (a one-off preview, or it
    // just got unchecked) - it STAYS in the queue while it sounds and
    // drops at the next refresh, once the play head moved on (Frank
    // 2026-12-27: play "without turning on the tick")
    const keep = items[index];
    const at = Math.min(index, fresh.length);
    fresh.splice(at, 0, keep);
    index = at;
    items = fresh;
    return;
  }
  if (index >= 0) index = ni >= 0 ? ni : Math.min(index, fresh.length - 1);
  items = fresh;
}

// the pages re-validate the queue at the checkbox itself, not only at the
// next advance
export function revalidateQueue(): void { refreshQueue(); }

function next(): void {
  refreshQueue();
  if (items.length) {
    void playItem(items, (index + 1) % items.length)
      .catch((e) => console.warn("advance failed", e));
  }
}
function prev(): void {
  if (engine.position > 3) { engine.seek(0); return; }
  refreshQueue();
  if (items.length) {
    void playItem(items, (index - 1 + items.length) % items.length)
      .catch((e) => console.warn("advance failed", e));
  }
}
engine.onEnded = next;
// back on the tab = re-sync (the unchecking happened in the other view)
document.addEventListener("visibilitychange", () => { if (!document.hidden) refreshQueue(); });

function fmtKey(): string { return engine.keySemis > 0 ? "+" + engine.keySemis : String(engine.keySemis); }
function fmtBpm(): string {
  // 5% steps (Frank 2026-12-27): 95% / 100% / 105% / 110% ... - the mix
  // matcher lands between the steps, so those show one decimal
  const neat = Math.abs(engine.tempo * 20 - Math.round(engine.tempo * 20)) < 1e-6;
  return (neat ? String(Math.round(engine.tempo * 2000) / 20) : String(Math.round(engine.tempo * 1000) / 10)) + "%";
}
function applyMix(): void {
  engine.setTempo(mixRatio(curBpm, MIX_TARGETS[mixIdx - 1], MIX_BOUNDS[bandIdx]));
  $("bpmVal").textContent = fmtBpm();
  scheduleCurrentBake();
}
function paintMix(): void {
  $("mixBtn").textContent = "mix · " + (mixIdx ? String(MIX_TARGETS[mixIdx - 1]) : "off");
  $("bandBtn").textContent = "bound · " + (bandIdx ? Math.round(MIX_BOUNDS[bandIdx] * 100) + "%" : "∞");
}

// tempo matching (Frank 2026-12-27: "bpm for the purpose of the bpm
// normilzation to be more around the mid range... a slight speed up or
// decrease") - the mix toggle owns the tempo at each song start
let mixIdx = 0;   // 0 = off, 1..3 = MIX_TARGETS
let bandIdx = 0;  // MIX_BOUNDS order: ∞ / 4% / 8% / 20%
let curBpm: number | null = null;

// the sounding key after the KEY knob (Frank 2026-12-22: "say the actual key")
let curKey = "";
function paintKey(): void {
  const kn = document.getElementById("keyName");
  if (kn) kn.textContent = transposeKey(curKey, engine.keySemis);
}

function setMedia(): void {
  if (!("mediaSession" in navigator) || index < 0) return;
  navigator.mediaSession.metadata = new MediaMetadata({
    title: items[index].title,
    artist: "432",
    artwork: [{ src: "/icons/icon-512.png", sizes: "512x512", type: "image/png" }],
  });
  navigator.mediaSession.setActionHandler("play", () => { engine.play(); updatePlayBtn(); });
  navigator.mediaSession.setActionHandler("pause", () => { engine.pause(); updatePlayBtn(); });
  navigator.mediaSession.setActionHandler("previoustrack", prev);
  navigator.mediaSession.setActionHandler("nexttrack", next);
  // the car's ±10s buttons ride the SEEK actions, not the track skips
  // (Frank 2026-12-24: "forward and back 10 second buttons not sure if
  // they are wired") - they were not
  navigator.mediaSession.setActionHandler("seekforward", (d) => {
    const off = (d && d.seekOffset) || 10;
    engine.seek(Math.min(engine.duration || engine.position + off, engine.position + off));
    updatePlayBtn();
  });
  navigator.mediaSession.setActionHandler("seekbackward", (d) => {
    const off = (d && d.seekOffset) || 10;
    engine.seek(Math.max(0, engine.position - off));
    updatePlayBtn();
  });
  navigator.mediaSession.setActionHandler("seekto", (d) => {
    if (d && typeof d.seekTime === "number") { engine.seek(d.seekTime); updatePlayBtn(); }
  });
}

function fmtTime(s: number): string {
  if (!isFinite(s) || s < 0) s = 0;
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return m + ":" + String(sec).padStart(2, "0");
}

export function initPlayer(): void {
  // old pre-temporal bakes die once per device (Frank 2026-12-29)
  void purgeOldBakes();
  // the bar stays; the extras row (key/bpm) is a top-of-page affair
  // (Frank 2026-12-22: "when scrolled to the top there will be additional switches")
  const onScroll = () => {
    const app = document.getElementById("app");
    if (!app) return;
    // hysteresis (Frank 2026-12-30: "very fast alternating between the
    // playback options bar showing and hiding") - a small deadband stops
    // chatter at the 12px line; overflow-anchor:none (css) kills the
    // scroll-anchoring feedback loop that made it oscillate at Hz
    const y = window.scrollY;
    // the tuck changes the document height (Frank 2026-12-30: "scrolling
    // down in global playlists get's some funny business") - on a short
    // page the browser clamps scrollY when the header collapses, and the
    // tuck fights the scroll. only tuck where the page can hold it.
    const room = document.documentElement.scrollHeight - window.innerHeight;
    const safe = room > 220 && y < room - 200;
    if (safe && y > 12) app.classList.add("stuck");
    else if (!safe || y < 4) app.classList.remove("stuck");
  };
  window.addEventListener("scroll", onScroll, { passive: true });
  onScroll();
  // the arrow tray (Frank 2026-12-30): "a arrow tray thing sticking at the
  // bottom, that when clicked slides out the rest of the options"
  const traybtn = document.getElementById("traybtn");
  if (traybtn) traybtn.addEventListener("click", () => {
    const app = document.getElementById("app");
    if (!app) return;
    const open = app.classList.toggle("tray-open");
    const arrow = document.getElementById("trayarrow");
    if (arrow) arrow.textContent = open ? "\u25b4" : "\u25be";
    traybtn.setAttribute("aria-expanded", String(open));
  });
  // the first touch unlocks the audio path (android background playback)
  const warm = () => {
    void engine.unlock();
    window.removeEventListener("pointerdown", warm);
    window.removeEventListener("keydown", warm);
  };
  window.addEventListener("pointerdown", warm);
  window.addEventListener("keydown", warm);
  $("t432").onclick = () => {
    const on = $("t432").getAttribute("aria-pressed") !== "true";
    $("t432").setAttribute("aria-pressed", String(on));
    engine.set432(on);
  };
  $("keyUp").onclick = () => { engine.setKey(engine.keySemis + 1); $("keyVal").textContent = fmtKey(); paintKey(); };
  $("keyDown").onclick = () => { engine.setKey(engine.keySemis - 1); $("keyVal").textContent = fmtKey(); paintKey(); };
  $("bpmUp").onclick = () => { engine.setTempo(Math.min(RATIO_MAX, Math.round(engine.tempo * 10) / 10 + 0.1)); $("bpmVal").textContent = fmtBpm(); try { localStorage.setItem("432.tempo", String(engine.tempo)); } catch { /* private mode */ } scheduleCurrentBake(); };
  $("bpmDown").onclick = () => { engine.setTempo(Math.max(RATIO_MIN, Math.round(engine.tempo * 10) / 10 - 0.1)); $("bpmVal").textContent = fmtBpm(); try { localStorage.setItem("432.tempo", String(engine.tempo)); } catch { /* private mode */ } scheduleCurrentBake(); };
  $("mixBtn").onclick = () => {
    mixIdx = (mixIdx + 1) % (MIX_TARGETS.length + 1);
    localStorage.setItem("mix432", String(mixIdx));
    paintMix();
    if (mixIdx) applyMix();
  };
  $("bandBtn").onclick = () => {
    bandIdx = (bandIdx + 1) % MIX_BOUNDS.length;
    localStorage.setItem("band432", String(bandIdx));
    paintMix();
    if (mixIdx) applyMix();
  };
  mixIdx = Math.max(0, Math.min(MIX_TARGETS.length, Number(localStorage.getItem("mix432")) || 0));
  bandIdx = Math.max(0, Math.min(MIX_BOUNDS.length - 1, Number(localStorage.getItem("band432")) || 0));
  paintMix();
  // the bake checkbox (Frank 2026-12-28: "a checkbox (for bake next song on
  // temporal adjustment) rather than an always on") - default OFF; when on,
  // a shifted tempo gets its song pre-rendered in the background so the next
  // play runs the element at 1.0 with zero resampling.
  const bakeChk = $("bakeChk") as HTMLInputElement;
  try { bakeChk.checked = localStorage.getItem("432.bake") === "on"; } catch { /* private mode */ }
  bakeOn = bakeChk.checked;
  engine.onTune = () => { paintDot(); paintNextDot(); }; // the dots re-check on every knob move
  // the pre-render queue line (Frank 2026-12-28: "some kind of indicator
  // that it's baking the next song") - reads the queue, dies when idle.
  // the pip is the status (Frank: "I can't tell the status of rendering of
  // the next song. maybe a dot, flashing dot, orange dot etc."): flashing
  // orange = rendering right now, dim = waiting its turn, gone = nothing
  onBake((s) => {
    const pip = $("bakepip");
    const txt = $("bakeqtext");
    pip.className = s.rendering ? "on" : s.queued ? "queued" : "off";
    txt.textContent = s.rendering ? `pre-rendering: ${s.rendering}`
      : s.queued ? `pre-rendering: ${s.queued} queued` : "";
    txt.title = s.rendering ? "rendering the next song's tempo variant on this device" : "";
    // a render landed (or a job queued/dropped) - the next-song dot may flip
    nextDotCache.clear();
    paintNextDot();
    // a software render just landed: if the knob is parked on that cell
    // right now, take it into PLAYBACK (Frank 2026-12-29) - the dot turns
    // green because the rendered file is now what's playing
    scheduleSwap();
  });
  if (bakeOn) persistStore();
  bakeChk.onchange = () => {
    bakeOn = bakeChk.checked;
    try { localStorage.setItem("432.bake", bakeOn ? "on" : "off"); } catch { /* private mode */ }
    paintNextDot(); // hide/show the 2nd dot with the feature
    if (bakeOn) {
      persistStore();
      const it = items[index];
      const g = curGot;
      if (it && g) {
        // next-first, then this song's own replay (was current-first = the
        // "renders the playing song" bug Frank hit on toggle)
        bakeAhead().then(() => {
          // by NAME (the object identity dies if refreshQueue rebuilds items)
          if (bakeOn && items[index]?.name === it.name) ensureBake(it.name, g.blob, wantRatio(g.bpm));
        });
      } else {
        bakeAhead();
      }
    }
  };
  // the tempo knob survives a reload too (Frank 2026-12-28: it was the one
  // control silently resetting to 100% - the car filter should stick)
  const savedTempo = Number(localStorage.getItem("432.tempo") || "0");
  if (savedTempo >= RATIO_MIN && savedTempo <= RATIO_MAX) engine.setTempo(savedTempo);
  $("bpmVal").textContent = fmtBpm();
  // the tone: neutral / bass-heavy / treble-heavy (Frank 2026-12-22)
  const eqModes = ["flat", "bass", "treble"] as const;
  $("eqBtn").onclick = () => {
    const i = (eqModes.indexOf(engine.eqMode) + 1) % eqModes.length;
    engine.setEq(eqModes[i]);
    $("eqBtn").textContent = "eq · " + eqModes[i];
  };
  $("play").onclick = () => {
    if (index < 0 && items.length) { void playItem(items, 0); return; }
    if (engine.playing) { engine.pause(); } else { engine.play(); }
    updatePlayBtn();
  };
  $("next").onclick = next;
  $("prev").onclick = prev;

  const fill = $("fill") as HTMLDivElement;
  let lastNow = 0;
  const saveNowPos = () => {
    if (index < 0 || !items[index]) return;
    // never clobber a real bookmark with a zero (a mid-load pause point)
    if (!engine.playing && engine.position <= 0) return;
    try {
      localStorage.setItem("432.now", JSON.stringify({ name: items[index].name, pos: Math.round(engine.position) }));
    } catch { /* private mode */ }
  };
  // rAF STOPS in background tabs (our own lesson) - a refresh after a
  // quick minimize must still leave the bookmark behind (Frank 2026-12-23)
  document.addEventListener("visibilitychange", () => { if (document.hidden) saveNowPos(); });
  window.addEventListener("pagehide", saveNowPos);
  const tick = () => {
    const d = engine.duration;
    const pos = engine.position;
    fill.style.width = d ? (pos / d) * 100 + "%" : "0%";
    $("elapsed").textContent = fmtTime(pos);
    $("left").textContent = "\u2212" + (d ? fmtTime(d - pos) : "0:00");
    // remember where we were - ~3s granularity is the "approximate time"
    if (engine.playing && Date.now() - lastNow > 3000) {
      lastNow = Date.now();
      saveNowPos();
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  // the end-of-song fade LENGTH (Frank 2026-12-23: "possible to set seconds
  // for it") - a cycle knob like eq: off / 2s / 4s / 6s / 8s / 10s
  const fadeBtn = $("fadeBtn");
  const fadeSteps = [0, 2, 4, 6, 8, 10];
  const setFade = (secs: number) => {
    engine.fadeSec = secs;
    engine.fadeEnabled = secs > 0;
    if (!engine.fadeEnabled) engine.stopFade();
    else engine.tickFade();
    fadeBtn.textContent = secs > 0 ? "fade · " + secs + "s" : "fade · off";
    try { localStorage.setItem("432.fade", secs > 0 ? String(secs) : "off"); } catch { /* private mode */ }
  };
  let fadeStart = 4;
  try {
    const raw = localStorage.getItem("432.fade");
    if (raw === "off") fadeStart = 0;
    else if (raw && !isNaN(Number(raw))) fadeStart = Number(raw);
  } catch { /* private mode */ }
  setFade(fadeStart);
  fadeBtn.onclick = () => setFade(fadeSteps[(fadeSteps.indexOf(engine.fadeSec) + 1) % fadeSteps.length]);

  // the crossfade (Frank 2026-12-23: "two songs overlapping by x seconds") -
  // a cycle knob too: off / 3s / 5s / 8s
  const xfBtn = $("xfadeBtn");
  const xfSteps = [0, 3, 5, 8];
  const setXf = (secs: number) => {
    engine.xfade = secs;
    xfBtn.textContent = secs > 0 ? "xfade · " + secs + "s" : "xfade · off";
    try { localStorage.setItem("432.xfade", secs > 0 ? String(secs) : "off"); } catch { /* private mode */ }
  };
  let xfStart = 0;
  try {
    const raw = localStorage.getItem("432.xfade");
    if (raw && !isNaN(Number(raw))) xfStart = Number(raw);
  } catch { /* private mode */ }
  setXf(xfStart);
  xfBtn.onclick = () => setXf(xfSteps[(xfSteps.indexOf(engine.xfade) + 1) % xfSteps.length]);

  // the room knob (Frank 2026-12-23: "reverb toggle") - remembered like fade
  const revBtn = $("revBtn");
  const setRev = (on: boolean) => {
    engine.setReverb(on);
    revBtn.textContent = "reverb · " + (on ? "on" : "off");
    try { localStorage.setItem("432.reverb", on ? "on" : "off"); } catch { /* private mode */ }
  };
  try { setRev(localStorage.getItem("432.reverb") === "on"); } catch { setRev(false); }
  revBtn.onclick = () => setRev(!engine.reverbOn);

  // seek rides the padded wrapper: the 4px bar alone is a sliver to
  // hit (Frank 2026-12-22: "the seek bar can be easier to press")
  $("barpad").onclick = (e) => {
    const d = engine.duration;
    if (!d) return;
    const rect = $("bar").getBoundingClientRect();
    engine.seek(((e.clientX - rect.left) / rect.width) * d);
  };
}

// ?debug overlay (Frank 2026-12-28: "how do I log the phone's buffer") -
// open the app with ?debug, reproduce the glitch, then screenshot this panel
// and send it (or hit copy log and paste). no backend, no server.
if (location.search.indexOf("debug") >= 0) {
  // the whole debug UI lives in the BOTTOM strip - the first version parked
  // the copy button top-right ON TOP of the play button and muted the app
  // (Frank 2026-12-28: "the copy log is over the play button")
  const wrap = document.createElement("div");
  wrap.style.cssText =
    "position:fixed;left:8px;right:8px;bottom:8px;z-index:99;display:flex;" +
    "flex-direction:column;gap:4px;pointer-events:none";
  const btn = document.createElement("button");
  btn.textContent = "copy log";
  btn.style.cssText =
    "align-self:flex-end;pointer-events:auto;padding:6px 10px;" +
    "border-radius:8px;border:0;background:#363;color:#fff;font:12px sans-serif";
  const box = document.createElement("pre");
  box.id = "debuglog";
  box.style.cssText =
    "margin:0;pointer-events:auto;max-height:34vh;overflow:auto;background:#000c;" +
    "color:#9f9;font:11px/1.35 monospace;padding:8px 10px;border-radius:8px;" +
    "white-space:pre-wrap;user-select:text";
  btn.onclick = () => navigator.clipboard.writeText(box.textContent || "");
  wrap.appendChild(btn);
  wrap.appendChild(box);
  document.body.appendChild(wrap);
  setInterval(() => {
    void engine.ringStats().then((s) => {
      if (!s) return;
      const diag = s.diag
        .map((d) => `${(d[0] / 1000) | 0}s ${d[1]} ${d[2].toFixed(2)}>${d[3].toFixed(2)}`)
        .join(" | ");
      const ev = s.events;
      const rows: string[] = [];
      for (let i = 0; i + 7 < ev.length; i += 8) {
        rows.push(`q${ev[i]} back=${ev[i + 1]} avail=${ev[i + 2]} got=${ev[i + 3]} drop=${ev[i + 4]} shed=${ev[i + 5]} late=${ev[i + 6]} work=${ev[i + 7]}`);
      }
      box.textContent = [
        `dropped=${s.dropped} backlog=${s.backlog} rate=${s.rate.toFixed(3)} pos=${s.pos.toFixed(1)}`,
        `diag: ${diag}`,
        `ring(q back avail got drop shed late work): late>30=jank; work spike=our math`,
        ...rows,
      ].join("\n");
    });
  }, 1500);
}
