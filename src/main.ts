import "./style.css";
import { Engine } from "./audio";
import { allTracks, addTrack, removeTrack, type Track } from "./library";
import { analyzeTuningFromBuffer, tuningLabel } from "./tuning";
import { analyzeLufsFromBuffer } from "./loudness";
import { updateTuning, updateLufs } from "./library";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const engine = new Engine();

let tracks: Track[] = [];
let index = -1;

// ---------- the list ----------
async function refreshList(): Promise<void> {
  tracks = await allTracks();
  const list = $("list");
  list.innerHTML = "";
  tracks.forEach((t, i) => {
    const li = document.createElement("li");
    li.textContent = t.name.replace(/\.[a-z0-9]+$/i, "");
    const badge = document.createElement("span");
    badge.className = "badge";
    const tun = t.tuningConfidence != null ? { cents: t.tuningCents ?? 0, confidence: t.tuningConfidence } : undefined;
    badge.textContent = tuningLabel(tun);
    if (badge.textContent === "432") badge.classList.add("hot");
    li.appendChild(badge);
    if (i === index) li.classList.add("active");
    // long-press = remove (the phone idiom; a deliberate press, safe from
    // driver fumbles — Frank 2026-11-21: the delete affordance was missing)
    let pressTimer = 0;
    let longFired = false;
    li.onpointerdown = () => {
      longFired = false;
      pressTimer = window.setTimeout(() => {
        longFired = true;
        if (confirm(`Remove "${t.name.replace(/\.[a-z0-9]+$/i, "")}" from this device?`)) {
          void removeTrack(t.id).then(() => refreshList());
        }
      }, 550);
    };
    const cancelPress = () => clearTimeout(pressTimer);
    li.onpointerup = cancelPress;
    li.onpointercancel = cancelPress;
    li.onpointerleave = cancelPress;
    li.oncontextmenu = (e) => e.preventDefault();
    li.onclick = () => {
      if (longFired) { longFired = false; return; }
      void playIndex(i);
    };
    list.appendChild(li);
  });
}

// ---------- playback ----------
async function playIndex(i: number, viaSwap = true): Promise<void> {
  if (i < 0 || i >= tracks.length) return;
  const start = async () => {
    index = i;
    await engine.load(tracks[i].blob);
    engine.setTrackCents(tracks[i].tuningCents ?? null);
    engine.setTrackLufs(tracks[i].lufs ?? null);
    // tracks imported before the detector existed carry no verdict — the
    // decode is already done at play time, so vote now and save it (Frank
    // 2026-11-21: old "?" badges read as "the feature is missing")
    const cur = tracks[i];
    if (cur.tuningConfidence == null || cur.tuningConfidence <= 0.20) {
      try {
        const tun = analyzeTuningFromBuffer(engine.bufferForAnalysis());
        cur.tuningCents = tun.cents;
        cur.tuningConfidence = tun.confidence;
        engine.setTrackCents(cur.tuningCents);
        void updateTuning(cur.id, tun);
        void refreshList(); // the badge flips from ? to the verdict
      } catch { /* keep the ? */ }
    }
    // loudness joins the same heal lane: measure once, play at target
    if (cur.lufs == null) {
      try {
        const lufs = analyzeLufsFromBuffer(engine.bufferForAnalysis());
        cur.lufs = lufs;
        engine.setTrackLufs(lufs);
        void updateLufs(cur.id, lufs);
      } catch { /* keep raw loudness */ }
    }
    $("title").textContent = tracks[i].name.replace(/\.[a-z0-9]+$/i, "");
    setMedia();
  };
  if (viaSwap && engine.playing) await engine.swap(start);
  else { await start(); engine.play(); }
  updatePlayBtn();
  refreshActive();
}

function updatePlayBtn(): void {
  $("play").innerHTML = engine.playing ? "&#10073;&#10073;" : "&#9654;";
}

function refreshActive(): void {
  [...$("list").children].forEach((li, i) => li.classList.toggle("active", i === index));
}

function next(): void { void playIndex((index + 1) % tracks.length); }
function prev(): void {
  if (engine.position > 3) { engine.seek(0); return; }
  void playIndex((index - 1 + tracks.length) % tracks.length);
}

engine.onEnded = next;

// ---------- controls ----------
$("t432").onclick = () => {
  const on = $("t432").getAttribute("aria-pressed") !== "true";
  $("t432").setAttribute("aria-pressed", String(on));
  engine.set432(on);
};
$("keyUp").onclick = () => { engine.setKey(engine.keySemis + 1); $("keyVal").textContent = fmtKey(); };
$("keyDown").onclick = () => { engine.setKey(engine.keySemis - 1); $("keyVal").textContent = fmtKey(); };
$("bpmUp").onclick = () => { engine.setTempo(engine.tempo + 0.05); $("bpmVal").textContent = fmtBpm(); };
$("bpmDown").onclick = () => { engine.setTempo(engine.tempo - 0.05); $("bpmVal").textContent = fmtBpm(); };
$("play").onclick = () => {
  if (index < 0) { void playIndex(0); return; }
  if (engine.playing) { engine.pause(); } else { engine.play(); }
  updatePlayBtn();
};
$("next").onclick = next;
$("prev").onclick = prev;

function fmtKey(): string { return engine.keySemis > 0 ? "+" + engine.keySemis : String(engine.keySemis); }
function fmtBpm(): string { return Math.round(engine.tempo * 100) + "%"; }

// ---------- progress (tap the bar to seek) ----------
const fill = $("fill") as HTMLDivElement;
const elapsedEl = $("elapsed");
const leftEl = $("left");
function fmtTime(s: number): string {
  if (!isFinite(s) || s < 0) s = 0;
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return m + ":" + String(sec).padStart(2, "0");
}
function tick(): void {
  const d = engine.duration;
  const pos = engine.position;
  fill.style.width = d ? (pos / d) * 100 + "%" : "0%";
  elapsedEl.textContent = fmtTime(pos);
  leftEl.textContent = "\u2212" + (d ? fmtTime(d - pos) : "0:00");
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
$("bar").onclick = (e) => {
  const d = engine.duration;
  if (!d) return;
  const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
  engine.seek(((e.clientX - rect.left) / rect.width) * d);
};

// ---------- import ----------
$("import").onclick = () => $("fileInput").click();
($("fileInput") as HTMLInputElement).onchange = async (e) => {
  const files = (e.target as HTMLInputElement).files;
  if (!files) return;
  for (const f of files) {
    // the tuning vote happens once, at import (roadmap #6)
    let tuning: { cents: number; confidence: number } | null = null;
    let lufs: number | null = null;
    try {
      const ctx = new OfflineAudioContext(1, 1, 44100);
      const buf = await ctx.decodeAudioData(await f.arrayBuffer());
      tuning = analyzeTuningFromBuffer(buf);
      lufs = analyzeLufsFromBuffer(buf);
    } catch { /* undecodable stays unanalyzed */ }
    await addTrack(f.name, f, tuning, lufs);
  }
  await refreshList();
  ($("fileInput") as HTMLInputElement).value = "";
};

// ---------- car buttons (MediaSession) ----------
function setMedia(): void {
  if (!("mediaSession" in navigator) || index < 0) return;
  navigator.mediaSession.metadata = new MediaMetadata({ title: tracks[index].name.replace(/\.[a-z0-9]+$/i, ""), artist: "432" });
  navigator.mediaSession.setActionHandler("play", () => { engine.play(); updatePlayBtn(); });
  navigator.mediaSession.setActionHandler("pause", () => { engine.pause(); updatePlayBtn(); });
  navigator.mediaSession.setActionHandler("previoustrack", prev);
  navigator.mediaSession.setActionHandler("nexttrack", next);
}

void refreshList();
