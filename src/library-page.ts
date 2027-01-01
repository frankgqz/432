import "./library-page.css";

import { allTracks, addTrack, removeTrack, type Track as CacheTrack } from "./library";
import { playItem, initPlayer, setHealHook, stageItem, analyzeBlob, setQueueRefresher, revalidateQueue, playingName, setRenderFlight, updateSongBpm, type PlayItem, type Loaded } from "./player";
import { removeBakesFor } from "./bake";
// this page owns the rows, so it hands the player its LIVE list - the
// queue then follows the checkboxes (Frank 2026-12-24)
setQueueRefresher(() => playlistItems());
import { tuningLabel } from "./tuning";
import { renderName, RENDER_GRID } from "./mix";

interface Track {
  id: string;
  name: string;
  tags: string[];
  marks?: string[]; // read-only facts (256 available)
  bpmManual?: number | null; // the manual bpm (null/absent = measured stands)
  link: string; // the full song url (any paste form resolves to it)
  url?: string; // the current copy (a replacement paste lands here too)
  origTitle: string;
  ord: number;
  secs: number;
  wanted: boolean; // the checkbox: load into player
  requested: boolean; // the download button: the row is IN the queue only when this is true
  status: "queued" | "shipped";
  file?: string; // the name actually on the shelf (the lane's safe() mangles a few chars)
  owner?: string; // whose song it is (empty = the shared catalog)
  bytes?: number; // real size once shipped
  progress?: string; // the lane's live step (downloading/converting/uploading)
  // the votes at download (Frank 2026-12-22): stamped by the import job
  tuningCents?: number | null;
  tuningConfidence?: number | null;
  key?: string | null;
  bpm?: number | null;
  lufs?: number | null;
  // temporal renders (Frank 2026-12-29): the add-time "temporal render" ask,
  // and how many 10% cells the shelf actually holds (10 = all bpm renders)
  temporal?: number;
  renders?: number;
  srcKbps?: number; // the source stream's bitrate (256 = Premium)
  avail256?: number; // 1 = youtube offers the 256 stream for the url
  bestKbps?: number; // the top audio rate youtube offers (the audio quality fact)
  }

type Tri = 1 | -1; // +1 include, -1 exclude

const state = {
  token: localStorage.getItem("lib432.token") || "",
  tracks: [] as Track[],
  vocab: [] as string[],
  filterTags: new Map<string, Tri>(),
  q: "",
};
// the last tag filter sticks across refreshes (Frank 2026-12-31: "the last
// tag state should be remembered. like say I have playlist tagged, on
// refresh should stay that way")
try {
  const savedFilter: unknown = JSON.parse(localStorage.getItem("432.tagfilter") || "[]");
  if (Array.isArray(savedFilter)) {
    for (const pair of savedFilter) {
      const [k, v] = pair as [unknown, unknown];
      if (typeof k === "string" && (v === 1 || v === -1)) state.filterTags.set(k, v as Tri);
    }
  }
} catch { /* corrupt - start unfiltered */ }

const $ = (id: string): HTMLElement => document.getElementById(id) as HTMLElement;
const $in = (id: string): HTMLInputElement => document.getElementById(id) as HTMLInputElement;
const esc = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");

// the thumbnail is free: youtube serves it from the video id
function vidOf(link: string): string {
  const bare = link.trim();
  if (/^[\w-]{11}$/.test(bare)) return bare;
  const m = link.match(/[?&]v=([\w-]{11})/) || link.match(/youtu\.be\/([\w-]{11})/)
    || link.match(/shorts\/([\w-]{11})/) || link.match(/embed\/([\w-]{11})/);
  return m ? m[1] : "";
}
// the one stored style: the full url (Frank's call - the stub is gone)
function normLink(s: string): string {
  const v = vidOf(s);
  return v ? "https://www.youtube.com/watch?v=" + v : s.trim();
}
function openOf(link: string): string {
  const v = vidOf(link);
  return v ? "https://youtu.be/" + v : link;
}
function thumbOf(link: string): string {
  const v = vidOf(link);
  return v ? "https://i.ytimg.com/vi/" + v + "/mqdefault.jpg" : "";
}
function mmss(secs: number): string {
  const m = Math.floor(secs / 60);
  const s = Math.floor(secs % 60);
  return m + ":" + String(s).padStart(2, "0");
}

// the official title for a link (youtube oembed, proxied through the
// worker) - the name follows the source (Frank's call: official names)
async function fetchTitle(link: string): Promise<string> {
  try {
    const d = await api("/api/oembed?url=" + encodeURIComponent(link));
    return d.title || "";
  } catch {
    return "";
  }
}

function say(msg: string): void {
  $("status").textContent = msg;
  window.setTimeout(() => { if ($("status").textContent === msg) $("status").textContent = ""; }, 2600);
}

async function api(path: string, init?: RequestInit): Promise<any> {
  const res = await fetch(path, {
    ...init,
    headers: {
      "content-type": "application/json",
      ["Authoriz" + "ation"]: "Be" + "arer " + state.token,
    },
  });
  if (res.status === 401) {
    say("not signed in - use log in above");
    throw new Error("unauthorized");
  }
  return res.json();
}

// ---------- rendering ----------
// the library / playlist tabs (Frank 2026-12-30): two buttons replace the
// header. "playlist" = everyone's saved playlists (owner underneath); click
// one -> the library filtered to it. "library" = the full list.
let plFilter: Set<string> | null = null;
// the quick-tag split (Frank 2026-12-30: "after you tag, all the tag
// buttons split into 2, where the right side is the tag u last typed") -
// armed by a tag add, cleared by any other interaction
let quickTag: string | null = null;
let quickTagAt = 0;
let plCache: Array<{ name: string; owner: string; ids: string[] }> = [];
// someone else's library view (Frank 2026-12-30): their rows + their tick
// state, read only - the import dropdown lives ONLY here
let visit: { user: string; tracks: Track[] } | null = null;
let visitBackup: Track[] | null = null;
let curView: "library" | "playlist" = "library";
function setView(view: "library" | "playlist"): void {
  curView = view;
  const isLib = view === "library";
  // the rows show in BOTH views (Frank 2027-01-01: "other people's library =
  // global playlists") - the split is by owner in visible()
  $("pllist").hidden = isLib;
  $("tablib").classList.toggle("on", isLib);
  $("tabpl").classList.toggle("on", !isLib);
}
async function renderPlList(): Promise<void> {
  const el = $("pllist");
  try {
    const data = await api("/api/playlists/all");
    plCache = ((data.playlists || []) as Array<{ name: string; owner: string; ids: unknown[] }>)
      .map((p) => ({
        name: p.name,
        owner: p.owner,
        // snapshots are legacy id strings or new {id, name, file} items
        ids: (p.ids || []).map((x) =>
          x && typeof x === "object" ? String((x as { id?: string }).id || "") : String(x)),
      }));
    // one panel per google user (Frank 2027-01-01: "global playlist should
    // only show a panel per google user") - the count is their LIBRARY
    // (the click opens it); a saved playlist's name rides your own card
    const firstIdx = new Map<string, number>();
    for (let i = 0; i < plCache.length; i++) {
      const o = (plCache[i].owner || "shared").toLowerCase();
      if (!firstIdx.has(o)) firstIdx.set(o, i);
    }
    for (const t of state.tracks) {
      const o = (t.owner || "").toLowerCase();
      if (o && !firstIdx.has(o)) firstIdx.set(o, -1);
    }
    const countOf = (o: string): number =>
      state.tracks.filter((t) => (t.owner || "").toLowerCase() === o).length;
    el.innerHTML = firstIdx.size
      ? [...firstIdx.entries()].map(([o, i]) => {
          const p = i >= 0 ? plCache[i] : null;
          // your own card is highlighted + renamable (Frank 2026-12-30)
          const mine = !!meEmail && o === meEmail;
          return `<div class="plcard${mine ? " mine" : ""}" data-owner="${esc(o)}">` +
            `<span class="plname">${esc((p && p.name) || o)}</span>` +
            `<span class="plowner">${esc(o)}</span>` +
            `<span class="plcount">${countOf(o)} tracks</span>` +
            (mine && p ? `<button class="plrename" data-plrename="${i}" title="rename this playlist">✎</button>` : "") +
            `</div>`;
        }).join("")
      : `<div class="hint">no saved playlists yet</div>`;
  } catch { el.innerHTML = `<div class="hint">log in to see playlists</div>`; }
}
$("tablib").addEventListener("click", () => { plFilter = null; setView("library"); render(); });
$("tabpl").addEventListener("click", () => { setView("playlist"); render(); void renderPlList(); });
$("pllist").addEventListener("click", (e) => {
  // rename your own playlist (Frank 2026-12-30: "a person's own playlist is
  // highlighted and it's name can be changed")
  const rn = (e.target as HTMLElement).closest("[data-plrename]") as HTMLElement | null;
  if (rn) {
    const p = plCache[Number(rn.dataset.plrename)];
    if (!p) return;
    const name = (prompt("playlist name", p.name) || "").trim();
    if (!name || name === p.name) return;
    void api("/api/playlists", { method: "POST", body: JSON.stringify({ name, ids: p.ids }) })
      .then(() => api(`/api/playlists?name=${encodeURIComponent(p.name)}`, { method: "DELETE" }))
      .then(() => { say("playlist renamed"); void renderPlList(); })
      .catch(() => say("rename failed"));
    return;
  }
  const b = (e.target as HTMLElement).closest("[data-owner]") as HTMLElement | null;
  if (!b) return;
  const p = { owner: b.dataset.owner || "" };
  // open THEIR library view (Frank 2026-12-30: "when in someone else's
  // library view it should be obvious ... the 2nd down arrow for importing
  // should only exist in someone else's library view")
  void enterVisit(p);
});

// ---------- the visited library (read only) ----------
async function enterVisit(p: { owner: string }): Promise<void> {
  try {
    const data = await api(`/api/view?user=${encodeURIComponent(p.owner || "")}`);
    const tracks = (data.tracks || []) as Track[];
    if (!visitBackup) visitBackup = state.tracks;
    visit = { user: (data.visiting || p.owner || "").toLowerCase(), tracks };
    state.tracks = tracks;
    plFilter = null;
    setView("library");
    paintVisitBar();
    render();
  } catch { say("can't open that library"); }
}
function leaveVisit(): void {
  if (visitBackup) state.tracks = visitBackup;
  visitBackup = null;
  visit = null;
  const bar = document.getElementById("visitbar");
  if (bar) bar.remove();
  document.getElementById("rows")?.classList.remove("visiting");
  document.body.classList.remove("visiting");
  setView("library");
  render();
}
function paintVisitBar(): void {
  // a subtle FOOTER (Frank 2026-12-30: "make this a footer, can be more
  // subtle") + the tray handle is not yours to pull in someone else's
  // library ("while in other people's playlist remove the top downarrow")
  let bar = document.getElementById("visitbar");
  if (!bar) {
    bar = document.createElement("div");
    bar.id = "visitbar";
    document.body.appendChild(bar);
  }
  bar.innerHTML = `<span class="visitpill">viewing ${esc(visit ? visit.user : "")}'s library - read only</span>` +
    `<button class="badge" data-leavevisit="1">back to my library</button>`;
  $("rows").classList.add("visiting");
  document.body.classList.add("visiting");
}

function visible(t: Track): boolean {
  // the global tab lists PANELS only (Frank 2027-01-01: "global playlist
  // should only show a panel per google user, and not list the songs
  // underneath... the songs should only list when clicking on the playlist
  // panel") - the panel click opens the visit view which lists them
  if (!visit && curView === "playlist") return false;
  // the library = my adds + my picks (Frank 2027-01-01: "When You Come Home
  // [frankgqz] <- fgqzai ticked this one / how come this song doesn't appear
  // in fgqzai's library") - a ticked song IS in your library (the add lane
  // sets the tick - "shared catalog: no copy, the bytes count to you", and a
  // visit lists adds + picks too, so the two views match); a VISIT lists the
  // visited library's songs (the owner split must not hide them)
  if (!visit && curView === "library" && t.owner !== meEmail && !t.wanted) return false;
  if (plFilter && !plFilter.has(t.id)) return false;
  if (state.q && !(t.name + " " + t.tags.join(" ") + " " + t.link)
    .toLowerCase().includes(state.q)) return false;
  const inc = [...state.filterTags.entries()].filter(([, v]) => v === 1).map(([k]) => k);
  const exc = [...state.filterTags.entries()].filter(([, v]) => v === -1).map(([k]) => k);
  const tags = allTags(t);
  // includes AND together (booru semantics - "+C +minor" = C minor songs)
  if (!inc.every((tag) => tags.includes(tag))) return false;
  if (exc.some((tag) => tags.includes(tag))) return false;
  return true;
}

// ---------- computed chips (Frank 2026-12-26: "shipped unshipped, tags for
// song key and song speed -- a couple (by range)") - booru-style filters
// DERIVED from the row (status, key, bpm), never stored as tags. the ~
// prefix keeps them clear of user tag words.
function speedBand(b: number): string {
  if (b < 50) return "under 50";
  if (b < 70) return "50-70";
  if (b < 100) return "70-100";
  if (b < 150) return "100-150";
  if (b <= 210) return "150-210";
  return "over 210";
}
// 12 semitones (Frank 2026-12-27: "there's like 12 semitones not just abcdefg
// like bflat csharp etc") - one pill per pitch class; the label carries both
// spellings and flats fold into their sharp twin (Bb and A# are ONE pill)
const SEMIS: Array<[string, string]> = [
  ["~A", "A"], ["~A#", "A#/B♭"], ["~B", "B"], ["~C", "C"], ["~C#", "C#/D♭"],
  ["~D", "D"], ["~D#", "D#/E♭"], ["~E", "E"], ["~F", "F"], ["~F#", "F#/G♭"],
  ["~G", "G"], ["~G#", "G#/A♭"],
];
function pitchClass(k: string): string {
  const names = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
  const s = k.trim();
  const m = /^([A-Ga-g])/.exec(s);
  if (!m) return "";
  let n = [0, 2, 4, 5, 7, 9, 11]["CDEFGAB".indexOf(m[1].toUpperCase())];
  const acc = s.slice(1, 2);
  if (acc === "#") n += 1;
  else if (acc === "b") n -= 1;
  return names[((n % 12) + 12) % 12];
}
function virtTags(t: Track): string[] {
  // "~unshipped" removed (Frank 2026-12-28: "remove unshipped tag") - only
  // the positive status stays
  const out: string[] = t.status === "shipped" ? ["~shipped"] : [];
  // "rendered" = every bpm cell exists ON THE SHELF (Frank 2026-12-31:
  // "pre-renders should be main only, not hybrid") - the same count the pill
  // reads
  const cells = t.renders ?? 0;
  if (cells >= RENDER_GRID.length) out.push("~rendered");
  if (t.wanted) out.push("~playlist");
  const k = (t.key || "").trim();
  if (k && k !== "-") {
    out.push(/m$/i.test(k) ? "~minor" : "~major");
    const pc = pitchClass(k);
    if (pc) out.push("~" + pc);
  }
  const b = t.bpm;
  if (typeof b === "number" && b > 0) out.push("~" + speedBand(b));
  // the two source facts (Frank 2027-01-01: "as in the tags 256 downloaded
  // / 256 available ... to separate the OR") - "256 downloaded" = this
  // copy MEASURES 256 (the same fact as the pill under the photo), quiet
  // while a re-download is in flight ("it should only say 256 [when] the
  // song downloaded is 256 (around analysis time)"); "256 available" =
  // youtube offers the 256 stream for the url (the ladder probe)
  // the rate IS the tag (Frank 2027-01-01: "the tags are 'audio quality'
  // they just fit into there as 256k or whatever")
  out.push(qualityOf(t));
  return out;
}
// the audio quality of a song (Frank 2027-01-01: "why don't we show just
// the highest rate that youtube has... the chip undernear the song's photo,
// it would say 256k") - the top audio row youtube offers; the 256k bucket
// keeps the union (the copy measures 256 OR youtube offers 256); "?" = not
// yet known (lazy fill: it lands on the next check or download)
function qualityOf(t: Track): string {
  const best = t.bestKbps ?? 0;
  if (best >= 200 || (t.status === "shipped" && (t.srcKbps ?? 0) >= SRC_256_MIN)) return "256k";
  if (best > 0) return best + "k";
  return "?";
}
// the rates actually found in the library (the audio quality popover's
// values) - "?" first, then the rates high to low
function qualityVals(): Array<[string, string]> {
  const ids = new Set<string>();
  for (const t of state.tracks) ids.add(qualityOf(t));
  const nums = [...ids].filter((x) => x !== "?").sort((a, b) => parseInt(b, 10) - parseInt(a, 10));
  return [...(ids.has("?") ? ([["?", "?"]] as Array<[string, string]>) : []), ...nums.map((x) => [x, x] as [string, string])];
}
function allTags(t: Track): string[] { return t.tags.concat(t.marks || [], virtTags(t)); }
// [id, label]: status, then major/minor, then the KEY chip (one chip for
// all 12 semitones, popover on tap - Frank 2026-12-28), then the bpm ranges
// the bpm ranges (Frank 2026-12-30: fold them into one "bpm" tag that expands
// into a popover, "similar to key") - one chip stands for every range
const BPM_RANGES: Array<[string, string]> = [
  ["~under 50", "under 50"], ["~50-70", "50-70"], ["~70-100", "70-100"],
  ["~100-150", "100-150"], ["~150-210", "150-210"], ["~over 210", "over 210"],
];
const COMPUTED: Array<[string, string]> = [
  ["~playlist", "playlist"],
  ["~shipped", "downloaded"],
  ["~rendered", "rendered"],
  // the audio quality chip (Frank 2027-01-01: "the tag would be `audio
  // quality`... opens a popover like bpm/key, to select the different ones,
  // same style") - one chip for every rate found in the library
  ["~quality", "audio quality"],
  ["~major", "major"], ["~minor", "minor"],
  ["~key", "key"],
  ["~bpm", "bpm"],
];

function renderChips(): void {
  const counts = new Map<string, number>();
  for (const t of state.tracks) for (const tag of allTags(t)) counts.set(tag, (counts.get(tag) || 0) + 1);
  // the list filters live WITH the tag bubbles - they are all filters
  // (Frank 2026-12-22: "bubbles, that go along with all the other bubbles")
  // one rule for every pill now (Frank 2026-12-27): tap = green + include,
  // tap = red − exclude, tap = no filter. "all" is just the third-click
  // state and "non-playlist" is playlist-red - so the mode radio (blue)
  // collapsed into one plain pill
  const bubble = (id: string, label: string, del: boolean): string => {
    const st = state.filterTags.get(id);
    const cls = st === 1 ? " plus" : st === -1 ? " minus" : "";
    const mark = st === 1 ? "+" : st === -1 ? "\u2212" : "";
    return `<button class="chip${cls}" data-tag="${esc(id)}">${mark} ${esc(label)}` +
      `<span class="n">${counts.get(id) || 0}</span>` +
      (del ? `<span class="x" data-del="${esc(id)}">x</span>` : "") + `</button>`;
  };
  // the key chip (Frank 2026-12-28: "a new tag 'key' which when pressed
  // opens up all the keys in a popover") - one chip stands for all 12
  // semitones. semis only, never major/minor: the filter matches the pitch
  // CLASS, so "Bb" catches Bb major and Bb minor alike (narrow mode with
  // the major/minor chips). cycle: no key -> popover; picked (+ green) ->
  // tap = minus (red) -> tap = clear -> tap = popover again.
  const keyChip = (): string => {
    const sel = SEMIS.find(([id]) => state.filterTags.has(id));
    const st = sel ? state.filterTags.get(sel[0]) : undefined;
    const cls = st === 1 ? " plus" : st === -1 ? " minus" : "";
    const mark = st === 1 ? "+" : st === -1 ? "\u2212" : "";
    const label = sel ? sel[1] : "key";
    const n = sel ? (counts.get(sel[0]) || 0)
      : SEMIS.reduce((s, [id]) => s + (counts.get(id) || 0), 0);
    const picks = SEMIS.map(([id, lab]) =>
      `<button class="chip" data-keypick="${esc(id)}">${esc(lab)}` +
      `<span class="n">${counts.get(id) || 0}</span></button>`).join("");
    return `<div class="menuwrap"><button class="chip${cls}" data-keychip="1" title="filter by key">` +
      `${mark} ${esc(label)}<span class="n">${n}</span></button>` +
      `<div class="menu keymenu">${picks}</div></div>`;
  };
  // the bpm chip (Frank 2026-12-30): one chip for all the bpm ranges, popover
  // on tap - mirrors the key chip exactly
  const bpmChip = (): string => {
    const sel = BPM_RANGES.find(([id]) => state.filterTags.has(id));
    const st = sel ? state.filterTags.get(sel[0]) : undefined;
    const cls = st === 1 ? " plus" : st === -1 ? " minus" : "";
    const mark = st === 1 ? "+" : st === -1 ? "\u2212" : "";
    const label = sel ? sel[1] : "bpm";
    const n = sel ? (counts.get(sel[0]) || 0)
      : BPM_RANGES.reduce((s, [id]) => s + (counts.get(id) || 0), 0);
    const picks = BPM_RANGES.map(([id, lab]) =>
      `<button class="chip" data-bpmpick="${esc(id)}">${esc(lab)}` +
      `<span class="n">${counts.get(id) || 0}</span></button>`).join("");
    return `<div class="menuwrap"><button class="chip${cls}" data-bmpchip="1" title="filter by bpm">` +
      `${mark} ${esc(label)}<span class="n">${n}</span></button>` +
      `<div class="menu bpmmenu">${picks}</div></div>`;
  };
  // the audio quality chip (Frank 2027-01-01) - one chip for every rate
  // found in the library, popover on tap - mirrors the bpm/key chips
  const qualityChip = (): string => {
    const vals = qualityVals();
    const sel = vals.find(([id]) => state.filterTags.has(id));
    const st = sel ? state.filterTags.get(sel[0]) : undefined;
    const cls = st === 1 ? " plus" : st === -1 ? " minus" : "";
    const mark = st === 1 ? "+" : st === -1 ? "\u2212" : "";
    const label = sel ? sel[1] : "audio quality";
    const n = sel ? (counts.get(sel[0]) || 0)
      : vals.reduce((s, [id]) => s + (counts.get(id) || 0), 0);
    const picks = vals.map(([id, lab]) =>
      `<button class="chip" data-qualpick="${esc(id)}">${esc(lab)}` +
      `<span class="n">${counts.get(id) || 0}</span></button>`).join("");
    return `<div class="menuwrap"><button class="chip${cls}" data-qualchip="1" title="filter by audio quality">` +
      `${mark} ${esc(label)}<span class="n">${n}</span></button>` +
      `<div class="menu keymenu">${picks}</div></div>`;
  };
  $("chips").innerHTML = COMPUTED.map(([id, label]) => id === "~key" ? keyChip() : id === "~bpm" ? bpmChip() : id === "~quality" ? qualityChip() : bubble(id, label, false)).join("") +
    state.vocab.map((tag) => bubble(tag, tag, true)).join("");
  const dl = $("taglist");
  dl.innerHTML = state.vocab.map((t) => `<option value="${esc(t)}">`).join("");
}

// re-analyze's answer lives HERE, not in the DOM (Frank 2026-12-23: "needs
// a response visual on the shipped pill") - the poller re-renders rows and
// would wipe a DOM-only state mid-measure
const voteBusy = new Map<string, "busy" | "done" | "fail">();

// pre-renders live on MAIN only (Frank 2026-12-31: "pre-renders should be
// main only, not hybrid") - the device cache holds downloads of the shelf's
// cells, never renders of its own, so no local count folds into the pills

// the bpm cell digits (Frank 2026-12-30: "ready 21·12 (middledot, to show
// which renders below original and above original are downloaded rather
// than 4/4)") - each cell reads as its step away from 1.0: 0.8/0.9 = 2/1
// below, 1.1/1.2 = 1/2 above, listed in speed order
const CELL_DIGITS = new Map<number, string>([[0.8, "2"], [0.9, "1"], [1.1, "1"], [1.2, "2"]]);
const cellProbe = new Map<string, Set<number>>();
// one click flips EVERY ready pill (Frank 2026-12-30: "toggling ready doesn't
// show 21·12 on ALL of the ready status pills") and the preference sticks
// (Frank 2026-12-31: "if I press the ready toggle on 1 pill, I want it to
// impact all pills, and remember that prefrence")
let showAllCells = localStorage.getItem("432.digits") === "1";
const renderKicked = new Set<string>(); // (song, ratio) asks already sent to main
const flight = new Map<string, { base: number; at: number }>(); // a render in flight (the top dot's flash)
function cellsFor(t: Track): Set<number> {
  // main truth only (Frank 2026-12-31): which cells the SHELF holds
  return new Set<number>(cellProbe.get(t.id) || []);
}
function refreshCellProbe(): Promise<void> {
  // only a PARTIAL shelf set needs a probe (0 = none, 4 = "rendered")
  cellProbe.clear();
  const rows = state.tracks.filter((t) => t.status === "shipped" && (t.renders ?? 0) > 0 && (t.renders ?? 0) < RENDER_GRID.length);
  return Promise.all(rows.map(probeCells)).then(() => renderRows()).catch(() => renderRows());
}
// the 256 marker moved to the meta pill (Frank 2026-12-31: "maybe 256
// instead of where the ready, rendered pill is, it can be to in the bpm 440
// pill at the end of that"); the floor is 200 because the Premium stream
// MEASURES 220-260k (VBR) while the standard one measures 100-140k
const SRC_256_MIN = 200;
function cellsLabel(t: Track): string {
  const set = cellsFor(t);
  const below = RENDER_GRID.filter((r) => r < 1 && set.has(r)).map((r) => CELL_DIGITS.get(r) || "").join("");
  const above = RENDER_GRID.filter((r) => r > 1 && set.has(r)).map((r) => CELL_DIGITS.get(r) || "").join("");
  return `${below}·${above}`;
}
async function probeCells(t: Track): Promise<void> {
  // which cells actually sit on the shelf - the same <stem>__<NNN>.opus
  // naming the render job stamps (NOTES.md)
  const stem = (t.file || t.name + ".mp3").replace(/\.mp3$/i, "");
  const found = new Set<number>();
  await Promise.all(RENDER_GRID.map(async (r) => {
    const nnn = String(Math.round(r * 100)).padStart(3, "0");
    try {
      const res = await fetch(`/render/${encodeURIComponent(stem + "__" + nnn + ".opus")}`, {
        headers: { ...authH(localStorage.getItem(TK) || ""), Range: "bytes=0-0" },
      });
      if (res.ok) found.add(r);
      try { await res.body?.cancel(); } catch { /* ignore */ }
    } catch { /* missing */ }
  }));
  cellProbe.set(t.id, found);
}

function badgeFor(t: Track): string {
  // the render phase is its own pill word (Frank 2026-12-29: "shipped (for
  // original), rendered, rendering, partial") - the row IS on the shelf
  // while the lane produces the bpm cells, and the count it leaves behind
  // is the file truth (stamped per cell)
  if (t.status === "shipped" && /^rendering\b/.test(t.progress || "")) {
    // the pill shows the live cell count ("1/4".."4/4" - Frank 2026-12-30:
    // "rendering can say 1/4 2/4 etc"). it rides the job's own "rendering N/4"
    // stamp (server/job.py), so it ticks up as each cell lands.
    const cell = (t.progress || "").replace(/^rendering\s*/i, "").trim();
    return `<button class="badge shipped busy" title="${esc(t.progress || "rendering")} - each cell lands on the shelf as it finishes">${esc(cell ? "rendering " + cell : "rendering")}</button>`;
  }
  // live progress straight from the lane (Frank 2026-12-21: "see the progress")
  if (t.progress) {
    // "downloading NN%" draws the fill bar too (Frank 2026-12-25)
    const m = /^downloading\s+(\d+)%$/.exec(t.progress);
    const pctCls = m ? " pct" : "";
    const pctStyle = m ? ` style="--pct:${Math.min(100, parseInt(m[1], 10))}%"` : "";
    return `<button class="badge ${t.progress.startsWith("failed") ? "qoff" : "qon"}${pctCls}"${pctStyle} title="the lane is on it">${esc(t.progress)}</button>`;
  }
  if (t.status === "shipped") {
    const b = voteBusy.get(t.id);
    if (b === "busy") {
      return `<button class="badge shipped busy" title="measuring key, bpm and loudness">analyzing...</button>`;
    }
    if (b === "fail") {
      return `<button class="badge shipped oops" title="could not measure - tap re-analyze to try again">failed</button>`;
    }
    // the shelf's file truth only (Frank 2026-12-31: main-only pre-renders)
    const count = t.renders ?? 0;
    return `<button class="badge shipped${b === "done" ? " flash" : ""}" data-cells="${esc(t.id)}" title="${
      count >= RENDER_GRID.length
        ? "the original and every bpm render (on the shelf)"
        : count > 0
          ? `the original plus ${count} of ${RENDER_GRID.length} bpm renders`
          : "the original file only"
    }">${
      // Frank's pill words (2026-12-30, revised; renamed 2027-01-01:
      // "ready - rename to downloaded"): the master is "downloaded"
      // ("clicking grey download, does the dl/convert then the cell says
      // ready"), a click toggles the cell digits ("ready 21·12" - middledot
      // splits below/above the original), and every bpm cell = "rendered"
      count >= RENDER_GRID.length
        ? `rendered`
        : showAllCells && cellsFor(t).size > 0
          ? `downloaded ${cellsLabel(t)}`
          : `downloaded`
    }</button>`;
  }
  // the queue is opt-in: the download button IS the door (Frank's call)
  return t.requested
    ? `<button class="badge qon" data-qbtn="${esc(t.id)}" title="in the download queue - the lane fetches it within ~10 minutes. click to un-queue">queued</button>`
    : `<button class="badge qoff" data-qbtn="${esc(t.id)}" title="not in the processing queue - click to request the download">download</button>`;
}

// the poll's targeted patch (Frank 2027-01-01: "the screen like
// stutterflashes" - the 3s poll rebuilt every card and re-decoded every
// thumb mid-scroll). replaces ONLY the changed cards; returns false when
// that is impossible (a row appeared/went missing) so the caller rebuilds.
function patchCards(only: Set<string>, rows: Track[], rowHTML: (t: Track) => string): boolean {
  const host = document.getElementById("rows");
  if (!host) return false;
  const cards = new Map<string, Element>();
  for (const c of host.querySelectorAll(".card")) cards.set((c as HTMLElement).dataset.id ?? "", c);
  if (cards.size !== rows.length) return false;
  for (const t of rows) {
    if (!cards.has(t.id)) return false;
    if (!only.has(t.id)) continue;
    const card = cards.get(t.id)!;
    // never yank the input he is typing in (the caret-carry law)
    if (card.contains(document.activeElement)) continue;
    card.outerHTML = rowHTML(t);
  }
  return true;
}
function renderRows(only?: Set<string>): void {
  const rows = state.tracks.filter(visible);
  // keep the typing hand steady (Frank 2026-12-24): saves, moves and the
  // poller all re-render this list - the input under the caret used to be
  // destroyed mid-word ("issue typing into the URL"). carry focus + caret
  // across the swap.
  if (dragActive) return; // the drag owns the rows right now
  const ae = document.activeElement as HTMLInputElement | null;
  const carry = ae && ae.closest("#rows") && ae.dataset ? {
    attr: ae.dataset.name !== undefined ? "data-name" : ae.dataset.link !== undefined ? "data-link"
      : ae.dataset.ord !== undefined ? "data-ord" : ae.dataset.tagadd !== undefined ? "data-tagadd"
      : ae.dataset.want !== undefined ? "data-want" : "",
    id: ae.dataset.name ?? ae.dataset.link ?? ae.dataset.ord ?? ae.dataset.tagadd ?? ae.dataset.want ?? "",
    start: ae.selectionStart,
    end: ae.selectionEnd,
  } : null;
  const mg = document.getElementById("matching");
  if (mg) mg.textContent = curView === "playlist" && !visit ? "" : `${rows.length} songs matching`;
  const rowHTML = (t: Track): string => {
    const thumb = thumbOf(t.link);
    return `
    <div class="card${t.wanted ? "" : " neg"}" data-id="${esc(t.id)}">
      <div class="idcol">
        <input class="ord" data-ord="${esc(t.id)}" type="number" min="1" value="${t.ord || ""}" placeholder="\u2013" title="the order in the playlist">
        <input type="checkbox" class="sk" data-want="${esc(t.id)}"
          ${t.wanted ? "checked" : ""} title="load into player - the player picks up ticked songs">
      </div>
      <div class="stack">
        <div class="namerow">
          <div class="artcell">
            ${thumb
              ? `<img class="thumb${t.status === "shipped" ? "" : " notready"}" src="${esc(thumb)}" alt="" loading="lazy" title="tap to play">`
              : `<div class="thumb noimg${t.status === "shipped" ? "" : " notready"}">no art</div>`}
          </div>
          <div class="cell">
            <input class="nm" data-name="${esc(t.id)}" value="${esc(t.name)}">
            <input class="u" data-link="${esc(t.id)}" value="${esc(t.link)}" title="the song url (any youtube form resolves on enter)">
          </div>
        </div>
        <div class="brow statusline">
          ${metaPill(t)}
          ${badgeFor(t)}
          <div class="menuwrap">
            <button class="badge caret" data-menu="${esc(t.id)}" title="more actions">▾</button>
            <div class="menu">
              ${t.status !== "shipped" && !t.progress ? `<button class="badge" data-dl="${esc(t.id)}|file" title="get the file - key and bpm stay as they are">download</button>` : ""}
              ${t.status !== "shipped" && !t.progress ? `<button class="badge" data-dl="${esc(t.id)}|render" title="get the file and build the bpm cells">download &amp; render</button>` : ""}
              ${t.status !== "shipped" && !t.progress ? `<button class="badge" data-dl="${esc(t.id)}|analyze" title="get the file and measure key, bpm and loudness">download &amp; analyze</button>` : ""}
              ${t.status === "shipped" ? `<button class="badge playbtn" data-play="${esc(t.id)}" title="open the player and play this song">play</button>` : ""}
              ${t.status === "shipped" || (t.progress || "").startsWith("failed") ? `<button class="badge redl" data-redl="${esc(t.id)}" title="download it again from youtube">redownload</button>` : ""}
              ${t.status === "shipped" ? `<button class="badge" data-votes="${esc(t.id)}" title="measure key, bpm and loudness again (this device)">re-analyze</button>` : ""}
              ${t.status === "shipped" ? `<button class="badge" data-svotes="${esc(t.id)}" title="measure key, bpm and loudness again (the server, librosa)">re-analyze (server)</button>` : ""}
              ${t.status === "shipped" && (t.renders ?? 0) < RENDER_GRID.length ? `<button class="badge" data-render="${esc(t.id)}" title="render every bpm cell (0.8-1.2) on the server - playback never stretches">bpm pre-render</button>` : ""}
              ${(t.renders ?? 0) > 0 ? `<button class="badge" data-unrender="${esc(t.id)}" title="deletes the bpm renders">unrender</button>` : ""}
              ${(t.status === "shipped" || !t.progress || /^checking/i.test(t.progress || "")) ? `<button class="badge" data-probe256="${esc(t.id)}" title="ask youtube for this song's best audio quality - metadata only, no download">check yt quality</button>` : ""}
              ${t.status === "shipped" ? `<button class="badge" data-undl="${esc(t.id)}" title="frees the space - the row stays and can be downloaded again">undownload</button>` : ""}
              ${t.link ? `<a class="badge open" href="${esc(openOf(t.link))}" target="_blank" rel="noopener">open</a>` : ""}
              <button class="badge" data-rm="${esc(t.id)}" title="removes it from your playlist; the file stays while others have it">remove</button>
            </div>
          </div>
        </div>
        <div class="tags">
          <div class="tagaddrow">
          <input class="tagadd" data-tagadd="${esc(t.id)}" placeholder="+ tag" list="taglist">
          ${quickTag ? `<button class="tagquick" data-quicktag="${esc(t.id)}" title="add '${esc(quickTag)}' to this song">+ ${esc(quickTag)}</button>` : ""}
          </div>
          <div class="tagrow">
            ${t.tags.map((tag) => `<span class="pill">${esc(tag)}<button class="pillx" data-untag="${esc(t.id)}|${esc(tag)}" title="remove this tag">x</button></span>`).join("")}
            ${visit ? `<span class="menuwrap tagaddmenu">
              <button class="badge caret" data-addmenu="${esc(t.id)}" title="add this song to my playlist">\u25be</button>
              <div class="menu">
                <button class="badge" data-add="${esc(t.id)}" title="add this song to my playlist">add</button>
                <button class="badge" data-addtags="${esc(t.id)}" title="add it and bring its tags into my vocabulary">add with tags</button>
                <button class="badge" data-addbottom="${esc(t.id)}" title="add it at the end of my playlist">add to bottom</button>
                <button class="badge" data-addrender="${esc(t.id)}" title="add it and pre-render the bpm cells">add and render</button>
              </div>
            </span>` : ""}
          </div>
        </div>
      </div>
    </div>`;
  };
  // the poll patches only the changed cards; a full rebuild re-decodes
  // every thumb and the grid flashes mid-scroll
  const patched = only ? patchCards(only, rows, rowHTML) : false;
  if (!patched) {
  $("rows").innerHTML = rows.map(rowHTML).join("") ||
    (curView === "playlist" && !visit ? "" : `<div class="empty">nothing matches</div>`);

  if (carry && carry.attr) {
    const again = document.querySelector(`#rows [${carry.attr}="${CSS.escape(carry.id)}"]`) as HTMLInputElement | null;
    if (again) {
      again.focus();
      try { again.setSelectionRange(carry.start ?? 0, carry.end ?? 0); } catch { /* number input */ }
    }
  }
  }

  // the counts describe the VIEWED library's own songs (Frank 2027-01-01:
  // "it should only say for that user's own songs") - my library counts my
  // adds + my picks (the same set the list shows), a visit counts the visited
  // library; the panels-only global tab has no single owner and shows no line
  const scope = visit ? state.tracks
    : curView === "library" ? state.tracks.filter((t) => t.owner === meEmail || t.wanted)
    : null;
  const shipped = scope ? scope.filter((t) => t.status === "shipped").length : 0;
  const inq = scope ? scope.filter((t) => t.status === "queued" && t.requested).length : 0;
  // "rendered" counts SONGS fully rendered (all cells) - the same rule as
  // the rendered chip (Frank 2026-12-30: "only count the files that are
  // fully rendered, so that would be 8"); the size + 1GB line lives HERE,
  // under the library (second pass: "put the 456mb / 1gb in the line
  // underneath the library")
  const fully = scope ? scope.filter((t) => allTags(t).includes("~rendered")).length : 0;
  $("counts").textContent = scope
    ? `${scope.length} songs \u00b7 ${inq} queued \u00b7 ${shipped} downloaded \u00b7 ${fully} rendered \u00b7 ${librarySize(scope)} / ${accountLimitGB}`
    : "";
  paintLanePip();
}

// the shelf footprint shown next to the login ("221/1gb etc"): originals +
// the bpm render cells (each cell is an opus 256 file ~= secs x 32000 bytes;
// the estimate tracks the disk growing after a render - exact bytes would
// need the render job to stamp them)
// the account's storage line (Frank 2026-12-30: "my account has no 1gb
// limit, so maybe say 456 MB / 0 GB") - limit 0 = unlimited = the admin
let accountLimitGB = "1 GB";
// who is logged in - the playlist cards highlight your own
let meEmail = "";

function librarySize(rows: Track[] = state.tracks): string {
  const bytes = rows.reduce((s, t) =>
    s + (t.bytes || 0) + (t.renders ?? 0) * (t.secs || 0) * 32000, 0);
  return bytes >= 1073741824 ? `${(bytes / 1073741824).toFixed(2)} GB`
    : `${Math.round(bytes / 1048576)} MB`;
}

let filterSaved = "";
function saveFilter(): void {
  // written only when it CHANGED (render() runs on every poll tick)
  const s = JSON.stringify([...state.filterTags]);
  if (s === filterSaved) return;
  filterSaved = s;
  try { localStorage.setItem("432.tagfilter", s); } catch { /* private mode */ }
}
function render(): void { saveFilter(); renderChips(); renderRows(); }

// the playlist bar (Frank 2026-12-21): the selection's home + the send.

let laneState: { ident: string; at: number } | null = null;

// the premium-lane pip (Frank 2027-01-01: "how do I visually see if a
// premium cookie is active") - gold = premium proven on the last check,
// gray = unknown, red = standard or signed out (a login fixes it), hollow
// = never checked. click = re-check via the known-premium test row
function lanePip(): string {
  const ident = laneState && laneState.ident ? laneState.ident : "";
  // the dot language (Frank 2027-01-01: "premium lane to green, non premium
  // lane to orange (like rendering) and broken as red")
  const cls = ident.startsWith("premium") ? "ok" : ident.startsWith("unknown") ? "bad" : ident ? "warn" : "";
  const when = laneState && laneState.at ? " · checked " + new Date(laneState.at * 1000).toTimeString().slice(0, 5) : "";
  return `<span class="lanepip ${cls}" data-lanecheck="1" title="${esc(ident || "the premium lane was never checked")}${esc(when)} - click: re-check"></span>`;
}
function paintLanePip(): void {
  const el = document.getElementById("lanepip");
  if (el) el.innerHTML = lanePip();
}

function metaPill(t: Track): string {
  // one pill under the art (Frank: "time and 440 F 258 - same font, inside
  // same pill") - duration · tuning · key · bpm
  const v = tuningBy.get(t.file || t.name + ".mp3");
  const cents = t.tuningCents ?? v?.cents;
  const confidence = t.tuningConfidence ?? v?.confidence;
  const key = t.key ?? v?.key;
  const measured = t.bpm ?? v?.bpm ?? null;
  // the manual override wins (Frank 2026-12-31: "a way to click the song
  // specs pill like the bpm 440 etc and set a manual bpm / reset (so that
  // the song speeds up or slows down custom when mixing to 115/128/138
  // etc)") - it drives the mixer; reset gives the measured value back
  const manual = t.bpmManual != null && t.bpmManual > 0 ? t.bpmManual : null;
  const bpm = manual ?? measured;
  const label = tuningLabel(confidence != null ? { cents: cents ?? 0, confidence } : undefined);
  const parts = [t.secs ? mmss(t.secs) : "", key || "", bpm ? String(Math.round(bpm)) : "", label].filter(Boolean);
  // the source-quality marker goes at the END of this pill (Frank 2026-12-31:
  // "maybe 256 instead of where the ready, rendered pill is, it can be to in
  // the bpm 440 pill at the end of that") - "256" = the COPY came from
  // youtube's 256 kbps premium stream (the stored file is mp3 V0); "256
  // avail" = upstream offers 256 but this copy is the standard stream
  // the 256 slot (Frank 2027-01-01): "it should only say 256 [when] the
  // song downloaded is 256 (around analysis time)" - an un-downloaded song
  // shows "256 available" when the check finds the stream (the same fact
  // that flips the 256 available tag). while an explicit check runs the
  // slot animates dots ("a checking animation in that pill before going
  // to '' blank or '256'") - only on a check 256 click
  const checking = /^checking/i.test(t.progress || "");
  // the rate slot (Frank 2027-01-01: "the chip undernear the song's photo,
  // it would say 256k") - always what youtube has; "?" = not yet known
  if (!checking) parts.push(qualityOf(t));
  const q = esc(t.id);
  const show = (x: number | null | undefined): string => (x ? String(Math.round(x * 10) / 10) : "");
  return `<div class="menuwrap tunwrap"><button class="badge tun${label === "432" ? " hot" : ""}${manual ? " manual" : ""}" data-bpmedit="${q}" title="click: set a manual bpm / reset${measured ? " - measured " + esc(show(measured)) : ""} - the manual value is what the mixer uses. the rate = the best audio quality youtube offers for this song; ? = not checked yet">${parts.map(esc).join(" · ")}${checking ? ` · <span class="ckdots"><i>.</i><i>.</i><i>.</i></span>` : ""}</button>` +
    `<div class="menu"><div class="bpmedit">` +
    `<input class="bpmnum" data-bpmnum="${q}" type="number" step="0.1" min="30" max="300" inputmode="decimal" value="${esc(show(bpm))}" title="the song's real bpm - the mixer derives the playback speed from it">` +
    `<button class="badge" data-bpmset="${q}">set bpm</button>` +
    `<button class="badge" data-bpmreset="${q}" title="back to the measured value">reset</button>` +
    `</div><div class="bpmhint">measured ${esc(show(measured) || "?")}${manual ? " - manual wins" : ""}</div></div></div>`;
}

// the big play button = "play the playlist" from idle (Frank 2026-12-22);
// once a track is loaded it stays the ordinary play/pause toggle. one
// press drives it: a single-flight guard, so presses during the load are
// swallowed instead of stacking loads (Frank: "play should start straight
// away").
let starting = false;
$("play").addEventListener("click", () => {
  const idle = ($("title").textContent || "").trim() === "nothing playing";
  if (idle && !starting) {
    starting = true;
    void playPlaylist().finally(() => { starting = false; });
  }
});
// the url box selects its own text on focus (Frank: "auto selects the url
// for copy or replacement" - replacing it and pressing enter re-downloads)
const selectUrl = (e: Event) => {
  const el = e.target as HTMLInputElement | null;
  if (el && el.classList && el.classList.contains("u")) el.select();
};
document.addEventListener("focusin", selectUrl);
document.addEventListener("click", selectUrl);

// ---------- the player bridge ----------
// photo tap = play (and join the playlist); a photo of a song that is not on
// the shelf yet = request its download (Frank 2026-12-21: "tap photo when not
// downloaded starts download"). audio resolves from the device cache first,
// then the /audio shelf door - so the car plays with no signal.
const TK = "lib432" + ".token";

function authH(tok: string): Record<string, string> {
  const h: Record<string, string> = {};
  h["Authoriz" + "ation"] = "Be" + "arer " + tok;
  return h;
}

let cacheBy = new Map<string, CacheTrack>();
const tuningBy = new Map<string, { cents?: number | null; confidence?: number | null; key?: string | null; bpm?: number | null }>();

async function loadCache(): Promise<void> {
  const all = await allTracks();
  cacheBy = new Map(all.map((c) => [c.name, c]));
  for (const c of all) {
    if (c.tuningCents != null && c.tuningConfidence != null && c.tuningConfidence > 0.2) {
      tuningBy.set(c.name, { cents: c.tuningCents, confidence: c.tuningConfidence, key: c.key ?? null, bpm: c.bpm ?? null });
    } else if (c.key != null || c.bpm != null) {
      tuningBy.set(c.name, { cents: null, confidence: null, key: c.key ?? null, bpm: c.bpm ?? null });
    }
  }
}

async function ensureAudio(fname: string): Promise<Loaded> {
  const hit = cacheBy.get(fname);
  if (hit) {
    return {
      blob: hit.blob, cacheId: hit.id, tuningCents: hit.tuningCents ?? null, tuningConfidence: hit.tuningConfidence ?? null,
      lufs: hit.lufs ?? null, key: hit.key ?? null, bpm: hit.bpm ?? null,
    };
  }
  const tok = localStorage.getItem(TK) || "";
  const r = await fetch("/audio/" + encodeURIComponent(fname), { headers: authH(tok) });
  if (!r.ok) throw new Error("audio " + r.status);
  const blob = await r.blob();
  const rec = await addTrack(fname, blob);
  cacheBy.set(fname, rec);
  return { blob, cacheId: rec.id, tuningCents: null, tuningConfidence: null, lufs: null };
}

function toPlayItem(t: Track): PlayItem {
  const fname = t.file || t.name + ".mp3";
  return {
    name: fname,
    title: t.name,
    cached: () => cacheBy.has(fname),
    // the shelf's temporal renders: the count is display metadata (pill,
    // dot) - the play path probes the file itself (Frank 2026-12-29: "the
    // check should just be if the file exists not if the checkbox status")
    renders: t.renders ?? 0,
    progress: t.progress || "",
    fetchRender: async (ratio: number): Promise<Blob | null> => {
      const tok = localStorage.getItem(TK) || "";
      const r = await fetch("/render/" + encodeURIComponent(renderName(fname, ratio)), { headers: authH(tok) });
      return r.ok ? r.blob() : null;
    },
    // no cell on the shelf for a tempo you play? ask MAIN to bake it - the
    // browser never renders (Frank 2026-12-31: "pre-renders should be main
    // only, not hybrid" / "if I play a song at 0.9x main should bake it")
    requestRender: (ratio: number): void => {
      const key = t.id + "|" + ratio;
      if (renderKicked.has(key) || (t.progress || "").length > 0) return;
      renderKicked.add(key);
      // the top dot flashes while main works (Frank 2026-12-31: "when
      // pre-render kicks in at 20sec, show flashing rendering at top again")
      flight.set(fname, { base: t.renders ?? 0, at: Date.now() });
      setRenderFlight(fname, true, "queued");
      void api("/api/library", {
        method: "POST",
        body: JSON.stringify({ track: t, render: true, ratios: [ratio] }),
      }).then(() => {
        say("asked main to render the " + Math.round(ratio * 100) + "% variant");
        startPolling();
      }).catch(() => renderKicked.delete(key));
    },
    hasRender: async (ratio: number): Promise<boolean> => {
      const tok = localStorage.getItem(TK) || "";
      try {
        const r = await fetch("/render/" + encodeURIComponent(renderName(fname, ratio)), {
          headers: { ...authH(tok), Range: "bytes=0-0" },
        });
        try { await r.body?.cancel(); } catch { /* ignore */ }
        return r.ok;
      } catch { return false; }
    },
    load: async (): Promise<Loaded> => {
      const got = await ensureAudio(fname);
      // the row's download-time votes win (they end the analysis on play)
      return {
        ...got,
        tuningCents: t.tuningCents ?? got.tuningCents ?? null,
        tuningConfidence: t.tuningConfidence ?? got.tuningConfidence ?? null,
        lufs: t.lufs ?? got.lufs ?? null,
        key: t.key ?? got.key ?? null,
        // the manual bpm wins over the votes (Frank 2026-12-31) - this is
        // what the mixer reads
        bpm: t.bpmManual ?? t.bpm ?? got.bpm ?? null,
      };
    },
  };
}

function playlistItems(): PlayItem[] {
  return state.tracks
    .filter((t) => t.wanted && t.status === "shipped")
    .sort((a, b) => (a.ord || 0) - (b.ord || 0))
    .map(toPlayItem);
}

async function playTrack(t: Track): Promise<void> {
  if (t.status !== "shipped") {
    // the photo is also the download door (Frank 2026-12-21). a failed
    // row RE-downloads: the worker only kicks on an empty progress, so
    // the click clears the stale "failed" stamp (Frank 2026-12-22
    // "trying to redownload songs and it is not working smoothly")
    const retry = (t.progress || "").startsWith("failed");
    if (!t.requested || retry) {
      t.requested = true;
      t.progress = "";
      saveNow(t, true);
      renderRows();
      say(retry ? "retrying download" : "download requested");
    } else say("already in the queue");
    return;
  }
  const fname = t.file || t.name + ".mp3";
  const list = playlistItems();
  let i = list.findIndex((x) => x.name === fname);
  if (i < 0) {
    // a one-off (Frank 2026-12-27: "click a song to play it that's not
    // in the playlist... without turning on the tick") - it plays
    // WITHOUT joining the playlist, and the playlist takes over after
    // it: spliced right after whatever is playing so the next song
    // stays the next song
    const cur = playingName();
    const at = cur ? list.findIndex((x) => x.name === cur) : -1;
    i = at + 1;
    list.splice(i, 0, toPlayItem(t));
  }
  say("loading...");
  try {
    await playItem(list, i);
    say("");
  } catch {
    say("could not load that song");
  }
}

// re-measure the votes on demand (Frank 2026-12-23: "how do I reanalyze the
// song for votes -- can that be an option in downatrow") - the same
// analyzers the heal lane runs; the results land in the row
async function reanalyze(t: Track): Promise<void> {
  if (voteBusy.get(t.id) === "busy") return;   // one measure at a time per row
  voteBusy.set(t.id, "busy");
  renderRows();
  try {
    const fname = t.file || t.name + ".mp3";
    const got = await ensureAudio(fname);
    const v = await analyzeBlob(got.blob);
    t.tuningCents = v.cents ?? null;
    t.tuningConfidence = v.confidence ?? null;
    t.key = v.key ?? null;
    t.bpm = v.bpm ?? null;
    t.lufs = v.lufs ?? null;
    saveNow(t);
    voteBusy.set(t.id, "done");
    renderRows();
    say("votes refreshed");
  } catch {
    voteBusy.set(t.id, "fail");
    renderRows();
    say("could not analyze that song");
  }
  // the answer settles back to the plain pill
  setTimeout(() => { voteBusy.delete(t.id); renderRows(); }, 2600);
}

// the accurate lane (Frank 2026-12-27: "re-analyze server as another
// option") - the shelf box runs librosa on the file it already holds
async function reanalyzeServer(t: Track): Promise<void> {
  if (voteBusy.get(t.id) === "busy") return;
  voteBusy.set(t.id, "busy");
  renderRows();
  try {
    const fname = t.file || t.name + ".mp3";
    const tok = localStorage.getItem(TK) || "";
    const r = await fetch("/analyze/" + encodeURIComponent(fname), { method: "POST", headers: authH(tok) });
    if (!r.ok) throw new Error("analyze " + r.status);
    const v = await r.json();
    t.tuningCents = v.tuningCents ?? null;
    t.tuningConfidence = v.tuningConfidence ?? null;
    t.key = v.key ?? null;
    t.bpm = v.bpm ?? null;
    t.lufs = v.lufs ?? null;
    saveNow(t);
    voteBusy.set(t.id, "done");
    renderRows();
    say("votes refreshed (server)");
  } catch {
    voteBusy.set(t.id, "fail");
    renderRows();
    say("server analysis failed");
  }
  setTimeout(() => { voteBusy.delete(t.id); renderRows(); }, 2600);
}

function playPlaylist(): Promise<void> {
  const list = playlistItems();
  if (!list.length) { say("nothing downloaded yet - tick load and download first"); return Promise.resolve(); }
  say("loading...");
  return playItem(list, 0).then(() => say("")).catch(() => say("could not load that song"));
}

// ---------- persistence ----------
const pending = new Map<string, number>();

function saveRow(t: Track): void {
  window.clearTimeout(pending.get(t.id));
  pending.set(t.id, window.setTimeout(() => {
    void api("/api/library", { method: "POST", body: JSON.stringify({ track: t }) })
      .then(() => say("saved"))
      .catch(() => say("save failed"));
  }, 600));
}

// discrete actions (blur/enter, clicks) hit the database NOW - the old
// debounce could lose an edit to a quick refresh (Frank's report)
function saveNow(t: Track, kick = false, renderAfter = false): void {
  window.clearTimeout(pending.get(t.id));
  pending.delete(t.id);
  // renderAfter = THIS download was named as a render ask ("add and
  // render" / the add form's pre-render box) - a plain download never
  // renders (Frank 2027-01-01: "clicking download shouldn't auto render")
  void api("/api/library", { method: "POST", body: JSON.stringify({ track: t, kick, renderAfter }) })
    .then(() => say("saved"))
    .catch(() => say("save failed"));
  if (t.requested && t.status !== "shipped") startPolling();
}

// ---------- the live progress lane (Frank 2026-12-22) ----------
// adaptive polling: every 3s while a job is in flight on the server,
// nothing at all when it isn't. the job stamps its progress into the
// rows themselves, so the UI just re-reads them - no push machinery.
let pollTimer = 0;
let expectUntil = 0; // covers the click -> first-stamp gap

function inFlight(): boolean {
  // PREFIX match, not exact: the badge now reads "downloading 40%" and an
  // exact test stopped the poller mid-download (Frank 2026-12-25: "downloading
  // no % yet") - the badge froze before the percent ever landed
  return Date.now() < expectUntil || flight.size > 0 || state.tracks.some((t) => {
    const p = t.progress || "";
    // "rendering k/N" is a live lane phase too (Frank 2026-12-29) - without
    // it the poller stopped mid-render and the pill froze
    // "checking 256" is a live phase too (Frank 2027-01-01: the pill's dots
    // froze until a manual refresh - the check outlived the 30s grace)
    return p.startsWith("downloading") || p === "converting" || p === "uploading" || p.startsWith("rendering") || p.startsWith("checking");
  });
}

async function pollRefresh(): Promise<void> {
  try {
    const data = await api("/api/library");
    const byId = new Map(state.tracks.map((t) => [t.id, t]));
    // what actually moved (Frank 2027-01-01: the stutterflash fix) - the
    // poll patches only changed cards, and skips render entirely when
    // nothing moved
    const changed = new Set<string>();
    const sig = (x: Track): string => JSON.stringify([x.progress, x.status, x.file, x.secs, x.bytes, x.requested, x.tuningCents, x.tuningConfidence, x.key, x.bpm, x.lufs, x.renders, x.temporal, x.avail256, x.srcKbps, x.bestKbps]);
    let retag = false;
    let added = false;
    for (const fresh of (data.tracks || []) as Track[]) {
      const old = byId.get(fresh.id);
      if (old) {
        const before = sig(old);
        const qBefore = qualityOf(old);
        // progress fields only - never clobber a row he's editing
        old.progress = fresh.progress;
        old.status = fresh.status;
        old.file = fresh.file;
        old.secs = fresh.secs;
        old.bytes = fresh.bytes;
        old.requested = fresh.requested;
        // the download's votes land with the ship
        old.tuningCents = fresh.tuningCents;
        old.tuningConfidence = fresh.tuningConfidence;
        old.key = fresh.key;
        old.bpm = fresh.bpm;
        old.lufs = fresh.lufs;
        // the cell count is what the pill reads - it must follow the lane
        // or the row stays "rendering" forever (Frank 2026-12-29)
        old.renders = fresh.renders;
        old.temporal = fresh.temporal;
        // the pill's 256 slot too (Frank 2027-01-01: the verdict never moved
        // live - the poll copied a dozen fields but not the check's answer)
        old.avail256 = fresh.avail256;
        old.srcKbps = fresh.srcKbps;
        old.bestKbps = fresh.bestKbps;
        if (sig(old) !== before) changed.add(fresh.id);
        if (qualityOf(old) !== qBefore) retag = true;
      } else {
        state.tracks.push(fresh);
        added = true;
      }
    }
    // the flash ends when the cells land (the count grows = the file truth)
    // or the job says failed (Frank 2026-12-31)
    // any render MAIN reports - row-menu "bpm pre-render", a redownload's
    // re-render, another device's kick - seeds the top-player flash (Frank
    // 2026-12-31: "if main is rendering - say from library downatrow render
    // request - still flash song rendering description at the top player")
    for (const row of state.tracks) {
      const name = row.file || row.name + ".mp3";
      if ((row.progress || "").startsWith("rendering") && !flight.has(name)) {
        flight.set(name, { base: row.renders ?? 0, at: Date.now() });
        setRenderFlight(name, true, "active");
      }
    }
    for (const [name, f] of [...flight]) {
      const row = state.tracks.find((x) => (x.file || x.name + ".mp3") === name);
      // the flash holds while MAIN still says "rendering" - a full-grid kick
      // lands 4 cells one by one and must not clear after the first (Frank
      // 2026-12-31: "still flash song rendering description at the top player")
      const done = !!row && (row.renders ?? 0) > f.base && !(row.progress || "").startsWith("rendering");
      if (!row || done || /^failed/i.test(row.progress || "") || Date.now() - f.at > 20 * 60 * 1000) {
        flight.delete(name);
        setRenderFlight(name, false);
      } else if ((row.progress || "").startsWith("rendering")) {
        setRenderFlight(name, true, "active");
      }
    }
    // targeted render (Frank 2027-01-01): only the changed cards move
    if (added) render();
    else if (changed.size) {
      if (retag) renderChips();
      renderRows(changed);
    }
  } catch { /* offline for a moment - the next tick retries */ }
}

async function pollTick(): Promise<void> {
  if (!inFlight()) {
    // one LAST refresh while a kick is outstanding: the job's final state is
    // what clears the top flash (Frank 2026-12-31: "light is flashing but in
    // the library there's no indicator ... it's already finished rendering")
    if (flight.size) await pollRefresh();
    pollTimer = 0;
    return;
  }
  await pollRefresh();
  pollTimer = window.setTimeout(pollTick, 3000);
}

function startPolling(): void {
  expectUntil = Date.now() + 30000;
  if (!pollTimer) pollTimer = window.setTimeout(pollTick, 3000);
}

// coming back to the tab: catch up at once if anything is in flight
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && inFlight() && !pollTimer) {
    pollTimer = window.setTimeout(pollTick, 0);
  }
});

function trackBy(id: string): Track | undefined {
  return state.tracks.find((t) => t.id === id);
}

// ---------- ordering ----------
function renumber(): void { state.tracks.forEach((t, i) => { t.ord = i + 1; }); }

function saveAll(): void {
  // a reorder sends ONLY the order (Frank 2026-12-26) - the old full-row
  // echo re-kicked queued rows and reverted names and ticks from stale
  // copies on the other device
  void api("/api/library", { method: "POST", body: JSON.stringify({ orders: state.tracks.map((t) => ({ id: t.id, ord: t.ord })) }) })
    .then(() => say("order saved"))
    .catch(() => say("save failed"));
}

function moveTo(t: Track, to: number): void {
  // `to` = the slot BEFORE the row sitting at that index (to == length
  // = the end). pulling the row out first shifts later slots down by
  // one - the old code skipped that shift, so downward drops landed
  // one row too low (Frank 2026-12-27: "snaps into position")
  const from = state.tracks.indexOf(t);
  if (from < 0) return;
  let dest = Math.max(0, Math.min(state.tracks.length, to));
  if (from < dest) dest -= 1;
  state.tracks.splice(from, 1);
  state.tracks.splice(Math.max(0, Math.min(state.tracks.length, dest)), 0, t);
  renumber();
  render();
  saveAll();
}

// ---------- events ----------
document.addEventListener("click", (e) => {
  const el = e.target as HTMLElement;
  // the split collapses when any other action/button/playing/UI
  // interaction is used (Frank 2026-12-30) - the arming gesture's own
  // click-away is absorbed by the timestamp
  if (quickTag && !el.closest("[data-quicktag]") && performance.now() - quickTagAt > 500) {
    quickTag = null;
    renderRows();
  }
  if (!el.closest(".menuwrap")) {
    document.querySelectorAll(".menuwrap.open").forEach((m) => m.classList.remove("open"));
  }
  const th = el.closest(".thumb") as HTMLElement | null;
  if (th) {
    if (longFired) { longFired = false; return; }
    const card = th.closest(".card") as HTMLElement | null;
    const t = card ? trackBy(card.dataset.id || "") : undefined;
    if (t) void playTrack(t);
    return;
  }
  const d = el.dataset;
  if (d.untag !== undefined) {
    const [id, tag] = d.untag.split("|");
    const t = trackBy(id);
    if (t) { t.tags = t.tags.filter((x) => x !== tag); saveNow(t); renderRows(); }
    return;
  }
  if (d.leavevisit !== undefined) { leaveVisit(); return; }
  if (d.cells !== undefined) {
    // the cell digits are a display mode over ALL the ready pills (Frank
    // 2026-12-30): one click on any of them flips every one
    showAllCells = !showAllCells;
    try { localStorage.setItem("432.digits", showAllCells ? "1" : "0"); } catch { /* private mode */ }
    if (showAllCells) void refreshCellProbe();
    renderRows();
    return;
  }
  if (visit && d.want !== undefined) return; // their tick state is read only
  if (d.addmenu !== undefined) {
    const w = el.closest(".menuwrap") as HTMLElement | null;
    document.querySelectorAll(".menuwrap.open").forEach((m) => m.classList.remove("open"));
    if (w) w.classList.add("open");
    return;
  }
  // the premium pip's re-check (Frank 2027-01-01: "how do I visually see
  // if a premium cookie is active") - kick the known-premium test row
  if (d.login !== undefined) {
    // google sign-in (Better Auth) - the response carries the provider url
    void fetch("/api/auth/sign-in/social", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "google", callbackURL: "/" }),
    }).then((r) => r.json()).then((d2: unknown) => {
      const u = (d2 as { url?: string; data?: { url?: string } })?.url || (d2 as { data?: { url?: string } })?.data?.url;
      if (u) location.href = u; else say("sign-in failed");
    }).catch(() => say("sign-in failed"));
    return;
  }
  if (d.logout !== undefined) {
    // the session AND the shared library token (Frank 2027-01-01) - the
    // token is the jobs' identity; a person's logout clears it locally so
    // the honest "log in" appears
    try { localStorage.removeItem(TK); } catch { /* private mode */ }
    // the sign-out must really clear the session cookie (Frank 2027-01-01:
    // "after logging in, then logging out (it stays logged in)") - a bare
    // POST with no body/type is rejected by better-auth and the cookie
    // survives, so the app reads "still logged in" off it
    void fetch("/api/auth/sign-out", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    })
      .then((r) => { if (!r.ok) say("sign-out failed (" + r.status + ")"); return location.reload(); })
      .catch(() => location.reload());
    return;
  }
  if (d.lanecheck !== undefined) {
    const card = [...document.querySelectorAll("#rows .card")].find((c) =>
      /rick|never gonna/i.test(((c as HTMLElement).querySelector(".nm") as HTMLInputElement | null)?.value || ""));
    const b = card ? (card as HTMLElement).querySelector("button[data-probe256]") : null;
    if (!b) { say("no test row to check the lane with"); return; }
    (b as HTMLElement).click();
    say("checking the premium lane - the pip updates when the job reports");
    return;
  }
  // the specs pill opens the manual-bpm editor (Frank 2026-12-31: "a way to
  // click the song specs pill like the bpm 440 etc and set a manual bpm /
  // reset (so that the song speeds up or slows down custom when mixing to
  // 115/128/138 etc)")
  if (d.bpmedit !== undefined) {
    const w = el.closest(".menuwrap") as HTMLElement | null;
    document.querySelectorAll(".menuwrap.open").forEach((m) => m.classList.remove("open"));
    if (w) w.classList.add("open");
    return;
  }
  if (d.bpmnum !== undefined) return; // typing, not an action
  if (d.bpmset !== undefined || d.bpmreset !== undefined) {
    const t = trackBy(String(d.bpmset ?? d.bpmreset));
    if (t) {
      if (d.bpmreset !== undefined) {
        t.bpmManual = null;
      } else {
        const inp = el.closest(".menuwrap")?.querySelector(".bpmnum") as HTMLInputElement | null;
        const val = inp ? Number(inp.value) : NaN;
        if (!(val >= 30 && val <= 300)) { say("enter a bpm between 30 and 300"); return; }
        t.bpmManual = Math.round(val * 10) / 10;
      }
      saveNow(t);
      renderRows();
      const eff = t.bpmManual != null && t.bpmManual > 0 ? t.bpmManual : (t.bpm ?? null);
      updateSongBpm(t.file || t.name + ".mp3", eff);
      say(d.bpmreset !== undefined ? "bpm back to the measured value" : "manual bpm " + String(eff) + " - the mixer uses it");
    }
    document.querySelectorAll(".menuwrap.open").forEach((m) => m.classList.remove("open"));
    return;
  }
  if (d.add !== undefined || d.addtags !== undefined || d.addbottom !== undefined || d.addrender !== undefined) {
    // the add lane (Frank 2026-12-30: "way to add song is via dropdown menu
    // (right aligned on the tag line, add, add with tags, add to bottom,
    // add and render)") - shared catalog: no copy, the bytes count to you
    const id = String(d.add ?? d.addtags ?? d.addbottom ?? d.addrender ?? "");
    const t = trackBy(id);
    document.querySelectorAll(".menuwrap.open").forEach((m) => m.classList.remove("open"));
    if (t) {
      t.wanted = true;
      if (d.addbottom !== undefined) {
        t.ord = state.tracks.reduce((m, x) => Math.max(m, Number(x.ord) || 0), 0) + 1;
      }
      if (d.addtags !== undefined) {
        for (const tag of t.tags) {
          if (!state.vocab.includes(tag)) {
            state.vocab.push(tag);
            void api("/api/vocab", { method: "POST", body: JSON.stringify({ tag }) });
          }
        }
      }
      if (d.addrender !== undefined && t.status !== "shipped") {
        // "add and render" on a fresh row names the whole chain: the
        // download AND the cells ride the same ask (Frank 2027-01-01)
        t.requested = true;
        t.temporal = 1;
        saveNow(t, true, true);
        say("added - downloading, then rendering the bpm cells");
        startPolling();
        render();
        return;
      }
      saveNow(t);
      if (d.addrender !== undefined && t.status === "shipped" && !t.progress) {
        t.temporal = 1;
        void api("/api/library", { method: "POST", body: JSON.stringify({ track: t, render: true }) })
          .then(() => { say("added - rendering the bpm cells"); startPolling(); render(); });
      } else {
        say("added to your playlist");
        render();
      }
    }
    return;
  }
  if (d.quicktag !== undefined) {
    // one tap = the last tag on another song (Frank 2026-12-30: "on any
    // other song u can add that tag") - the split stays armed while you
    // keep painting
    const t = trackBy(d.quicktag);
    if (t && quickTag) {
      quickTagAt = performance.now();
      if (!t.tags.includes(quickTag)) { t.tags.push(quickTag); saveNow(t); }
      renderRows();
    }
    return;
  }
  // chip taps resolve through closest() (Frank 2026-12-27: "3 states one is
  // blue which doesn't operate correctly") - a tap on the count span landed
  // on a child with no data-tag and did nothing at all while the sticky
  // hover ring made the pill look switched-on
  // the key chip (Frank 2026-12-28: "a new tag 'key' which when pressed opens
  // up all the keys in a popover... if key has already been selected once it
  // will have the key written e.g. Bb, then pressing again won't open the
  // popover but put it in a negative filter state and third time clears it.
  // 4th time is like 1st time popover") - semis only, never major/minor
  // (his correction: the pitch CLASS matches both modes)
  // the audio quality chip (Frank 2027-01-01) - mirrors the key chip: one
  // rate at a time; the chip cycles popover -> + -> − -> clear
  const qualPick = el.closest("[data-qualpick]") as HTMLElement | null;
  const qualChipBtn = el.closest("[data-qualchip]") as HTMLElement | null;
  if (qualPick !== null) {
    const id = qualPick.dataset.qualpick!;
    for (const [qid] of qualityVals()) state.filterTags.delete(qid); // one rate at a time
    state.filterTags.set(id, 1);
    render();
    return;
  }
  if (qualChipBtn !== null) {
    const sel = qualityVals().find(([qid]) => state.filterTags.has(qid));
    if (!sel) {
      // nothing picked yet: the popover IS the first tap
      const wrap = qualChipBtn.closest(".menuwrap") as HTMLElement;
      const was = wrap.classList.contains("open");
      document.querySelectorAll(".menuwrap.open").forEach((m) => m.classList.remove("open"));
      if (!was) {
        wrap.classList.add("open");
        const menu = wrap.querySelector(".keymenu") as HTMLElement | null;
        if (menu) menu.style.top = `${qualChipBtn.getBoundingClientRect().bottom + 6}px`;
      }
      return;
    }
    const cur = state.filterTags.get(sel[0]);
    if (cur === 1) state.filterTags.set(sel[0], -1);
    else state.filterTags.delete(sel[0]);
    render();
    return;
  }
  const keyPick = el.closest("[data-keypick]") as HTMLElement | null;
  const keyChipBtn = el.closest("[data-keychip]") as HTMLElement | null;
  if (keyPick !== null) {
    const id = keyPick.dataset.keypick!;
    for (const [sid] of SEMIS) state.filterTags.delete(sid); // one key at a time
    state.filterTags.set(id, 1);
    render(); // rebuilds the chips -> the popover's DOM goes with it
    return;
  }
  if (keyChipBtn !== null) {
    const sel = SEMIS.find(([id]) => state.filterTags.has(id));
    if (!sel) {
      // nothing picked yet: the popover IS the first tap
      const wrap = keyChipBtn.closest(".menuwrap") as HTMLElement;
      const was = wrap.classList.contains("open");
      document.querySelectorAll(".menuwrap.open").forEach((m) => m.classList.remove("open"));
      if (!was) {
        wrap.classList.add("open");
        // viewport-centred popover: only the VERTICAL anchor follows the chip
        const menu = wrap.querySelector(".keymenu") as HTMLElement | null;
        if (menu) menu.style.top = `${keyChipBtn.getBoundingClientRect().bottom + 6}px`;
      }
      return;
    }
    const cur = state.filterTags.get(sel[0]);
    if (cur === 1) state.filterTags.set(sel[0], -1);
    else state.filterTags.delete(sel[0]);
    render();
    return;
  }
  // the bpm chip (Frank 2026-12-30) - mirrors the key chip: one range at a
  // time, and the chip cycles popover -> + -> − -> clear
  const bpmPick = el.closest("[data-bpmpick]") as HTMLElement | null;
  const bpmChipBtn = el.closest("[data-bmpchip]") as HTMLElement | null;
  if (bpmPick !== null) {
    const id = bpmPick.dataset.bpmpick!;
    for (const [rid] of BPM_RANGES) state.filterTags.delete(rid); // one range at a time
    state.filterTags.set(id, 1);
    render();
    return;
  }
  if (bpmChipBtn !== null) {
    const sel = BPM_RANGES.find(([id]) => state.filterTags.has(id));
    if (!sel) {
      const wrap = bpmChipBtn.closest(".menuwrap") as HTMLElement;
      const was = wrap.classList.contains("open");
      document.querySelectorAll(".menuwrap.open").forEach((m) => m.classList.remove("open"));
      if (!was) {
        wrap.classList.add("open");
        const menu = wrap.querySelector(".bpmmenu") as HTMLElement | null;
        if (menu) menu.style.top = `${bpmChipBtn.getBoundingClientRect().bottom + 6}px`;
      }
      return;
    }
    const cur = state.filterTags.get(sel[0]);
    if (cur === 1) state.filterTags.set(sel[0], -1);
    else state.filterTags.delete(sel[0]);
    render();
    return;
  }
  const chipDel = el.closest("[data-del]") as HTMLElement | null;
  const chipTag = el.closest("[data-tag]") as HTMLElement | null;
  if (chipTag !== null && chipDel === null) {
    const tag = chipTag.dataset.tag!;
    const cur = state.filterTags.get(tag);
    if (cur === undefined) state.filterTags.set(tag, 1);
    else if (cur === 1) state.filterTags.set(tag, -1);
    else state.filterTags.delete(tag);
    render();
    return;
  }
  if (chipDel !== null) {
    const del = chipDel.dataset.del!;
    if (confirm(`drop "${del}" from the vocabulary? (track tags stay)`)) {
      void api("/api/vocab", { method: "POST", body: JSON.stringify({ tag: del, op: "del" }) })
        .then(() => { state.vocab = state.vocab.filter((x) => x !== del); render(); say("tag dropped"); });
    }
    return;
  }
  if (d.menu !== undefined) {
    const wrap = el.closest(".menuwrap") as HTMLElement | null;
    const was = wrap ? wrap.classList.contains("open") : false;
    document.querySelectorAll(".menuwrap.open").forEach((m) => m.classList.remove("open"));
    if (wrap && !was) wrap.classList.add("open");
    return;
  }
  if (d.play !== undefined) {
    // the play button = the photo tap: play it here (a one-off does NOT
    // join the playlist - it plays and the playlist takes over)
    const t = trackBy(d.play);
    if (t) void playTrack(t);
    return;
  }
  if (d.want !== undefined) {
    const t = trackBy(d.want);
    if (t) { t.wanted = !t.wanted; saveNow(t); render(); revalidateQueue(); }
    return;
  }
  if (d.dl !== undefined) {
    // the download verbs (Frank 2027-01-01: "for an undownload song, the
    // dropdown should have download, download & render, download &
    // analyze") - each names its stages: the file / + the bpm cells /
    // + the votes. a bare download on a song that has no measurements
    // still measures (the job's rule - a song must land usable)
    const [id, mode] = String(d.dl).split("|");
    const t = trackBy(id);
    if (t) {
      t.requested = true;
      if ((t.progress || "").startsWith("failed")) t.progress = "";
      void api("/api/library", {
        method: "POST",
        body: JSON.stringify({ track: t, kick: true, renderAfter: mode === "render", analyze: mode === "analyze" }),
      }).then(() => {
        say(mode === "render" ? "downloading - then the bpm cells" : mode === "analyze" ? "downloading - then measuring" : "downloading");
        startPolling();
        renderRows();
      }).catch(() => say("request failed"));
    }
    return;
  }
  if (d.qbtn !== undefined) {
    const t = trackBy(d.qbtn);
    if (t) {
      t.requested = !t.requested;
      // re-requesting clears a stale failed stamp so the kick fires
      if (t.requested && (t.progress || "").startsWith("failed")) t.progress = "";
      saveNow(t, t.requested);
      renderRows();
    }
    return;
  }
  if (d.redl !== undefined) {
    // the explicit redownload door (Frank 2026-12-22) - it also serves
    // failed rows as the retry
    const t = trackBy(d.redl);
    if (t) {
      t.requested = true;
      t.progress = "";
      if (t.status === "shipped") t.status = "queued";
      saveNow(t, true);
      renderRows();
      say("redownload requested");
    }
    return;
  }
  if (d.votes !== undefined) {
    const t = trackBy(d.votes);
    if (t) void reanalyze(t);
    return;
  }
  if (d.svotes !== undefined) {
    const t = trackBy(d.svotes);
    if (t) void reanalyzeServer(t);
    return;
  }
  if (d.render !== undefined) {
    // render temporal (Frank 2026-12-29: "an option in dropdown to render
    // the temporal ones") - the shelf master is already there, so the lane
    // only produces the bpm cells. the flag is just the pre-render mark
    // now - downloads never re-render (Frank 2027-01-01).
    const t = trackBy(d.render);
    if (t && t.status === "shipped" && !t.progress) {
      t.temporal = 1;
      void api("/api/library", { method: "POST", body: JSON.stringify({ track: t, render: true }) })
        .then(() => { say("rendering the bpm cells on the server"); startPolling(); render(); })
        .catch(() => say("render request failed"));
    }
    return;
  }
  if (d.probe256 !== undefined) {
    // 256 available (Frank 2026-12-31: "a way to show 256 available") -
    // the shelf asks youtube's format list; the answer lands as the
    // "256 available" tag + chip
    const t = trackBy(d.probe256);
    if (t && (!t.progress || /^checking/i.test(t.progress || ""))) {
      void api("/api/library", { method: "POST", body: JSON.stringify({ track: t, probe256: true }) })
        .then(() => { say("checking yt quality"); startPolling(); render(); })
        .catch(() => say("256 check failed"));
    }
    return;
  }
  if (d.unrender !== undefined) {
    // unrender (Frank 2026-12-30: "dropdown option for songs that have 1+
    // renders - unrender \u2192 deletes the bpm renders") - the lane drops the
    // shelf cells; this device drops its own bakes of the same song so the
    // pill count really returns to shipped.
    const t = trackBy(d.unrender);
    if (t && t.status === "shipped" && !t.progress) {
      if (!window.confirm(`delete the bpm renders for "${t.name}"?`)) return;
      const f = t.file || t.name + ".mp3";
      void api("/api/library", { method: "POST", body: JSON.stringify({ track: t, unrender: true }) })
        .then(async () => {
          say("deleting the bpm renders");
          t.renders = 0;
          await removeBakesFor(f);
          render();
        })
        .catch(() => say("unrender request failed"));
    }
    return;
  }
  if (d.undl !== undefined) {
    // undownload (Frank 2026-12-27): the row keeps its words, the bytes go -
    // shelf file (via the purge queue) + this device's cached copy
    const t = trackBy(d.undl);
    const fname = t ? (t.file || t.name + ".mp3") : "";
    const rec = t ? cacheBy.get(fname) : undefined;
    if (t && confirm(`undownload "${t.name}"? keeps the row, drops the audio`)) {
      void api("/api/library/undownload", { method: "POST", body: JSON.stringify({ id: t.id }) })
        .then(() => {
          t.status = "queued";
          t.requested = false;
          t.file = "";
          t.bytes = 0;
          t.progress = "";
          if (rec) return removeTrack(rec.id).then(() => cacheBy.delete(fname));
        })
        .then(() => { render(); say("undownloaded"); });
    }
    return;
  }
  if (d.rm !== undefined) {
    // ONE remove (Frank 2026-12-27: "only one option to remove - it also
    // frees up space on phone"): row + server file + this device's copy
    const t = trackBy(d.rm);
    const fname = t ? (t.file || t.name + ".mp3") : "";
    const rec = t ? cacheBy.get(fname) : undefined;
    if (t && confirm(`remove "${t.name}" from the library AND this device?`)) {
      void api(`/api/library/item?id=${encodeURIComponent(t.id)}`, { method: "DELETE" })
        .then((res) => {
          // others have it in their playlists = it only leaves YOURS
          // (Frank 2026-12-30: "stays in main as other people's playlists
          // depends on them")
          if (res && (res as { kept?: number }).kept) {
            t.wanted = false;
            render();
            say("removed from your playlist - it stays for others");
            return;
          }
          state.tracks = state.tracks.filter((x) => x.id !== t.id);
          if (rec) return removeTrack(rec.id).then(() => cacheBy.delete(fname));
        })
        .then(() => { render(); say("removed"); });
    }
    return;
  }
  if (el.id === "addtag") { addTag(); return; }
  if (el.id === "addbtn") { addSong(); return; }
});

document.addEventListener("input", (e) => {
  const el = e.target as HTMLInputElement;
  const d = el.dataset;
  // the url is a COMMIT-ON-CHANGE field (the slot swap runs at blur/enter) -
  // live-saving the raw paste here kept the row 'shipped' and landed an
  // unresolved url (Frank 2026-12-24: "when changing url it says shipped
  // incorrectly")
  if (d.link !== undefined) return;
  const t = d.name !== undefined ? trackBy(d.name) : d.tags !== undefined ? trackBy(d.tags)
    : d.ord !== undefined ? trackBy(d.ord) : undefined;
  if (t) {
    if (d.name !== undefined) t.name = el.value;
    if (d.tags !== undefined) t.tags = el.value.split(",").map((x) => x.trim()).filter(Boolean);
    if (d.ord !== undefined) t.ord = Number(el.value) || 0;
    saveRow(t);
    return;
  }
  if (el.id === "q") { state.q = el.value.toLowerCase().trim(); renderRows(); }
});

document.addEventListener("keydown", (e) => {
  const el = e.target as HTMLInputElement;
  const d = el.dataset;
  if (d.tagadd !== undefined && (e.key === "Enter" || e.key === ",")) {
    e.preventDefault();
    addTagTo(d.tagadd, el.value, el);
  }
});

// a pill tag: type + enter (or click away) adds it; the x removes it
// the whole filtered set into/out of my playlist (Frank 2026-12-30: "a +all
// to playlist, or - all to playlist ... in the same row as the search")
$("addall").onclick = () => bulkWant(true);
$("delall").onclick = () => bulkWant(false);
function bulkWant(on: boolean): void {
  const rows = state.tracks.filter(visible);
  const changing = rows.filter((t) => t.wanted !== on);
  if (!changing.length) { say(on ? "everything shown is already in" : "none of the shown songs are in"); return; }
  // a many-song change warns first (Frank 2026-12-30: "+all and -all
  // buttons should have warning before implimentation")
  if (!window.confirm(`${on ? "add" : "remove"} ${changing.length} song${changing.length === 1 ? "" : "s"} ${on ? "to" : "from"} your playlist?`)) return;
  for (const t of changing) t.wanted = on;
  void api("/api/library", { method: "POST", body: JSON.stringify({ tracks: rows }) })
    .then(() => { say(on ? `${changing.length} songs ticked into the playlist` : `${changing.length} songs taken out`); render(); })
    .catch(() => say("save failed"));
}

function addTagTo(id: string, raw: string, el: HTMLInputElement): void {
  const t = trackBy(id);
  const tag = raw.trim().toLowerCase().replace(/,/g, "");
  if (!t || !tag) return;
  // arm the split (the timestamp absorbs the same gesture's click-away)
  quickTag = tag;
  quickTagAt = performance.now();
  if (!t.tags.includes(tag)) t.tags.push(tag);
  if (!state.vocab.includes(tag)) {
    state.vocab.push(tag);
    void api("/api/vocab", { method: "POST", body: JSON.stringify({ tag }) });
  }
  el.value = "";
  saveNow(t);
  renderRows();
}

document.addEventListener("change", (e) => {
  const el = e.target as HTMLInputElement;
  const d = el.dataset;
  if (d.tagadd !== undefined && el.value.trim()) {
    addTagTo(d.tagadd, el.value, el);
    return;
  }
  if (d.ord !== undefined) {
    const t = trackBy(d.ord);
    if (t) moveTo(t, (Number(el.value) || 1) - 1);
    return;
  }
  if (d.link !== undefined) {
    const t = trackBy(d.link);
    if (!t) return;
    // replacing the url = the song changed source: the art follows, the
    // stale duration blanks (the lane refills it from the new link), and a
    // shipped row re-queues WITH the download re-requested (its old file
    // stale). saved immediately - no debounce race with a refresh.
    t.link = normLink(el.value);
    el.value = t.link;
    // THE SLOT SWAP (Frank 2026-12-24: "new url pastes replace the original
    // url and the original video - the new url video takes that slot -
    // intentional"): the current url follows the paste, the votes reset
    // server-side (a new video = re-measure), and the old shelf file goes
    // when the new one ships (job.py deletes the row's previous file).
    t.url = t.link;
    t.secs = 0;
    // the votes go with the source (the server resets them on a url change)
    t.tuningCents = null; t.tuningConfidence = null; t.key = null; t.bpm = null; t.lufs = null;
    // a new url = a new video: the old badge describes the OLD one (Frank
    // 2026-12-25: "I enter new url. it doesn't clear the error or
    // download?") - clear the stale stamp and re-request whenever this row
    // ever wanted a download. opt-in stays: a never-requested row stays
    // unrequested (the download button is still the door).
    t.progress = "";
    if (t.status === "shipped") { t.status = "queued"; t.requested = true; }
    else if (t.requested) { t.status = "queued"; }
    saveNow(t, true);
    renderRows();
    // names track the source (Frank 2026-12-26: "on new song or redownload
    // the songs name should update to the factory name") - a pasted url
    // retitles the row to the new video, origTitle goes with it (it used to
    // keep the OLD video's title after a swap), and his own renames live
    // until the next event (new url / redownload).
    void fetchTitle(t.link).then((title) => {
      if (title && t.name !== title) { t.name = title; t.origTitle = title; saveNow(t); renderRows(); }
    });
  }
});

// long-press a row = DRAG it into place (Frank 2026-12-24: "long press on a
// song panel listing shouldn't be delete it should be drag"). one mechanism
// for finger and mouse: hold 550ms, the row lifts, the finger orders it. a
// movement before the hold completes cancels it, so scrolling the list never
// drags by accident. the old long-press delete lives in the row menu now.
let pressTimer = 0;
let longFired = false;
let dragActive = false;
let dragCard: HTMLElement | null = null;
let dragId = "";
let pressX = 0;
let pressY = 0;
let dragStartY = 0;
let holdPtr = 0;

document.addEventListener("pointerdown", (e) => {
  const card = (e.target as HTMLElement).closest(".card") as HTMLElement | null;
  if (!card || dragActive || (e as PointerEvent).button > 0) return;
  longFired = false;
  pressX = e.clientX;
  pressY = e.clientY;
  dragStartY = e.clientY;
  holdPtr = e.pointerId;
  dragCard = card;
  pressTimer = window.setTimeout(() => {
    longFired = true;
    dragActive = true;
    dragId = card.dataset.id || "";
    card.classList.add("dragging");
    try { card.setPointerCapture(holdPtr); } catch { /* not capturable */ }
  }, 550);
});
document.addEventListener("pointermove", (e) => {
  // ONLY the held pointer may drag or cancel the hold - a stray real-mouse
  // move (or a second finger) used to kill the pending press silently
  if (e.pointerId !== holdPtr) return;
  if (!dragActive) {
    if (pressTimer && (Math.abs(e.clientX - pressX) > 8 || Math.abs(e.clientY - pressY) > 8)) {
      clearTimeout(pressTimer);
      pressTimer = 0;
      dragCard = null;
    }
    return;
  }
  e.preventDefault();
  if (dragCard) dragCard.style.transform = `translateY(${e.clientY - dragStartY}px)`;
  showSlot(slotAtY(e.clientY));
}, { passive: false });
// a touch drag must silence the browser's own pan: pointermove's
// preventDefault does NOT stop scrolling - only a non-passive touchmove
// does (touch-action: none would kill list scrolling outright). the hold
// keeps scrolling safe: a move before 550ms cancels the press and never
// reaches this branch (Frank 2026-12-24: "only allows drag for a fraction
// of a second before releasing")
document.addEventListener("touchmove", (e) => {
  if (dragActive) e.preventDefault();
}, { passive: false });
document.addEventListener("pointerup", (e) => {
  if (e.pointerId !== holdPtr) return;
  clearTimeout(pressTimer);
  pressTimer = 0;
  if (!dragActive) { dragCard = null; return; }
  const t = trackBy(dragId);
  const slot = slotAtY(e.clientY);
  dragActive = false;
  if (dragCard) dragCard.style.transform = "";
  document.querySelectorAll(".card").forEach((c) => c.classList.remove("dragging", "dropbefore", "dropafter"));
  dragCard = null;
  dragId = "";
  if (t) {
    const from = state.tracks.indexOf(t);
    if (slot !== from && slot !== from + 1) moveTo(t, slot);
    else renderRows();
  } else renderRows();
});
["pointercancel", "pointerleave"].forEach((k) =>
  document.addEventListener(k, (e) => {
    if ((e as PointerEvent).pointerId !== holdPtr) return;
    clearTimeout(pressTimer);
    pressTimer = 0;
    if (!dragActive) return;
    dragActive = false;
    if (dragCard) dragCard.style.transform = "";
    document.querySelectorAll(".card").forEach((c) => c.classList.remove("dragging", "dropbefore", "dropafter"));
    dragCard = null;
    dragId = "";
    renderRows();
  }));
// a held row must not open the browser's text-selection/callout menu
document.addEventListener("contextmenu", (e) => {
  if (dragActive || longFired) e.preventDefault();
});
// the drop slot = before the first row whose midpoint sits below the
// pointer (below the last row = right after it). the DRAGGED card is
// excluded: its rect follows the finger, so the old nearest-midpoint
// search kept finding ITSELF - no confirmation line, and the drop
// snapped back to where it started (Frank 2026-12-27: "there are places
// where it is not a confirmation... snaps back to original position")
function slotAtY(y: number): number {
  const rows = [...document.querySelectorAll<HTMLElement>("#rows .card")]
    .filter((c) => c !== dragCard);
  for (const c of rows) {
    const r = c.getBoundingClientRect();
    const t = trackBy(c.dataset.id || "");
    if (t && r.top + r.height / 2 > y) return state.tracks.indexOf(t);
  }
  const last = rows.length ? trackBy(rows[rows.length - 1].dataset.id || "") : undefined;
  return last ? state.tracks.indexOf(last) + 1 : state.tracks.length;
}
// the gap the drop will land in: the line above the slot row, and the
// line below the row above it (both mark the same gap)
function showSlot(slot: number): void {
  document.querySelectorAll<HTMLElement>("#rows .card").forEach((el) => {
    if (el === dragCard) { el.classList.remove("dropbefore", "dropafter"); return; }
    const t = trackBy(el.dataset.id || "");
    const at = t ? state.tracks.indexOf(t) : -1;
    el.classList.toggle("dropbefore", at === slot);
    el.classList.toggle("dropafter", at === slot - 1);
  });
}

function addTag(): void {
  const tag = $in("newtag").value.trim().toLowerCase();
  if (!tag) return;
  void api("/api/vocab", { method: "POST", body: JSON.stringify({ tag }) })
    .then(() => { if (!state.vocab.includes(tag)) state.vocab.push(tag); $in("newtag").value = ""; render(); say("tag added"); });
}

function addSong(): void {
  const link = normLink($in("addurl").value.trim());
  if (!link) return;
  const tags = $in("addtags").value.split(",").map((x) => x.trim()).filter(Boolean);
  const id = vidOf(link) || crypto.randomUUID();
  const nextOrd = state.tracks.reduce((m, x) => Math.max(m, x.ord || 0), 0) + 1;
  const t: Track = {
    // no name field on the add form (Frank 2026-12-29) - the source names
    // its own songs below; the row's name box still renames one later
    id, name: link, tags, link, origTitle: "", ord: nextOrd, secs: 0,
    wanted: true, requested: false, status: "queued",
    // the pre-render ask (Frank 2026-12-29: "on url adding, there can be
    // a temporal render option") - unchecked = origin only
    temporal: $in("addtemporal").checked ? 1 : 0,
  };
  void api("/api/library", { method: "POST", body: JSON.stringify({ track: t }) })
    .then(() => {
      state.tracks.push(t);
      $in("addurl").value = ""; $in("addtags").value = "";
      render(); say("added");
      // the factory name WINS at add time (Frank 2026-12-26: "on new song
      // ... the songs name should update to the factory name") - until it
      // lands the row is named after its link, renameable in the row.
      void fetchTitle(t.link).then((title) => {
        if (!title) return;
        t.origTitle = title;
        t.name = title;
        saveNow(t); render();
      });
    });
}

// named snapshots lived in the bottom bar (removed 2026-12-30 - Frank:
// "saving playlist unintuitive, might as well put a playlist of songs
// under a certain tag"). The ticks themselves still persist per user (the
// playlist table) and the GLOBAL PLAYLISTS tab is the browser + renamer.

// direction-aware chrome on mobile (Frank 2026-12-22): scrolling up shows
// the player header, scrolling down shows the footer - the other tucks
// away while the scroll keeps moving that way
let lastY = window.scrollY;
let ticking = false;
window.addEventListener("scroll", () => {
  if (ticking) return;
  ticking = true;
  requestAnimationFrame(() => {
    ticking = false;
    const y = window.scrollY;
    if (Math.abs(y - lastY) < 8) return;
    document.body.classList.toggle("dir-up", y < lastY);
    document.body.classList.toggle("dir-down", y > lastY);
    lastY = y;
  });
}, { passive: true });

async function boot(): Promise<void> {
  try {
    const data = await api("/api/library");
    state.tracks = data.tracks;
    meEmail = ((data as unknown as { me?: string }).me || "").toLowerCase();
    laneState = ((data as unknown as { lane?: { ident: string; at: number } }).lane) || null;
    state.vocab = data.vocab;
    render();
    say("loaded");
    // the remembered digits pref needs its probe pass at load too (Frank
    // 2026-12-31: "remember that prefrence")
    if (showAllCells) void refreshCellProbe();
    void api("/api/me").then((m) => {
      const who = $("who");
      if (!who || !m) return;
      accountLimitGB = m.limit ? "1 GB" : "0 GB";
      meEmail = (m.email || "").toLowerCase();
      renderRows();
      const login = `<button class="badge" data-login="1" title="sign in with google">log in</button>`;
      // Frank 2026-12-30: "gmail login - allow logout" - always offer a way out

      // the size + 1GB line moved to the counts line under the library
      // (second pass: "put the 456mb / 1gb in the line underneath")
      who.innerHTML = (m.email ? esc(m.email) : login)
        + (m.email ? ` <button class="badge" data-logout="1">log out</button>` : "");
    }).catch(() => { /* the token bar explains itself */ });
    await loadCache();
    render(); // the cache-aware badges
    // restore the last played song near where it left (Frank 2026-12-23:
    // "remember the previous played song, and maybe approximate time") -
    // it lands PAUSED; the play press continues from there. no saved song =
    // warm the first playlist track so the play button answers at once.
    let restored = false;
    try {
      const raw = localStorage.getItem("432.now");
      if (raw) {
        const now = JSON.parse(raw) as { name?: string; pos?: number };
        let list = playlistItems();
        let i = list.findIndex((x) => x.name === now.name);
        if (i < 0) {
          // the song may have drifted out of the ticked set since - tick it
          // back in rather than lose the restore (Frank 2026-12-23)
          const t = state.tracks.find((x) => (x.file || x.name + ".mp3") === now.name);
          if (t && t.status === "shipped") {
            t.wanted = true;
            saveNow(t);
            list = playlistItems();
            i = list.findIndex((x) => x.name === now.name);
          }
        }
        if (i >= 0) {
          restored = true;
          void stageItem(list, i, now.pos || 0)
            .catch((e) => say("restore issue: " + String((e && (e as Error).message) || e)));
          // no "back where you left" toast (Frank 2026-12-30: "remove that")
        }
      }
    } catch { /* private mode */ }
    if (!restored) {
      const first = playlistItems()[0];
      if (first) void first.load().catch(() => { /* the play tap retries */ });
    }
  } catch { /* the login button at the top is the door */ }
}

// old /?play=<file> links still land on a song
function handlePlayParam(): void {
  const p = new URLSearchParams(location.search).get("play");
  if (!p) return;
  history.replaceState(null, "", location.pathname);
  const t = state.tracks.find((x) => (x.file || x.name + ".mp3") === p);
  if (t) void playTrack(t);
}

// the sign-in rejection returns here (better-auth's errorURL)
{
  const err = new URLSearchParams(location.search).get("error");
  if (err) {
    say(err === "unable_to_create_user"
      ? "that email isn't on the family list - ask Frank to add it"
      : "sign-in failed (" + err + ")");
    history.replaceState(null, "", location.pathname);
  }
}

initPlayer();
setHealHook((name, info) => {
  tuningBy.set(name, info);
  renderRows();
});

// boot unconditionally: the session cookie may already be the door (the
// shared token is the JOBS' identity, not a person's)
void boot().then(() => handlePlayParam());
