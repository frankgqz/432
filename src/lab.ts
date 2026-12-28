// Engine Lab (Frank 2026-12-28): hear the same excerpt through three engines
// A = current SoundTouchJS worklet · C = native SoundTouch (wasm) · B = Rubber Band (wasm)
import { processOffline } from "@soundtouchjs/audio-worklet";
import processorUrl from "@soundtouchjs/audio-worklet/processor?url";
import { RubberBandInterface, RubberBandOption } from "@ainsej/rubberband-wasm";
// worklet served verbatim from /st (see audio.ts) - the ?url bundling bug
const rbProcessorUrl = "/st/rb-processor.js";

const EXCERPT_SECS = 20;
const $ = (id: string) => document.getElementById(id) as HTMLElement;

let audio: AudioBuffer | null = null;
const rendered: Record<string, AudioBuffer | null> = { a: null, b: null, c: null };
let src: AudioBufferSourceNode | null = null;
let playing = "";

const tok = localStorage.getItem("lib432.token") || "";
const auth = { Authorization: "Bearer " + tok };

// ---------- track source ----------
async function fillTracks() {
  const sel = $("track") as HTMLSelectElement;
  try {
    const lib = await (await fetch("/api/library", { headers: auth })).json();
    const rows = (lib.tracks || lib.rows || lib || []) as any[];
    sel.innerHTML = rows.map((t) =>
      `<option value="${encodeURIComponent(t.file || t.name + ".mp3")}">${t.name}</option>`).join("");
  } catch { sel.innerHTML = `<option value="">(library unavailable)</option>`; }
}
async function loadTrack(url: string) {
  const buf = await (await fetch(url, { headers: auth })).arrayBuffer();
  audio = await new AudioContext({ sampleRate: 48000 }).decodeAudioData(buf);
  say(`loaded — ${audio.duration.toFixed(0)}s`);
}
($("track") as HTMLSelectElement).onchange = (e) =>
  loadTrack("/audio/" + (e.target as HTMLSelectElement).value).catch((e) => say(String(e), true));
$("file").addEventListener("change", async (e) => {
  const f = (e.target as HTMLInputElement).files?.[0];
  if (!f) return;
  audio = await new AudioContext({ sampleRate: 48000 }).decodeAudioData(await f.arrayBuffer());
  say(`loaded ${f.name}`);
});

function excerpt(): AudioBuffer {
  if (!audio) throw new Error("load a track first");
  const start = +(($("start") as HTMLInputElement).value) * audio.sampleRate;
  const n = Math.min(EXCERPT_SECS * audio.sampleRate, audio.length - start);
  const out = new AudioBuffer({ numberOfChannels: audio.numberOfChannels, length: n, sampleRate: audio.sampleRate });
  for (let ch = 0; ch < audio.numberOfChannels; ch++) out.copyToChannel(audio.getChannelData(ch).subarray(start, start + n), ch);
  return out;
}

// ---------- engine A: current (SoundTouchJS worklet) ----------
async function renderCurrent(buf: AudioBuffer, tempo: number, semis: number): Promise<AudioBuffer> {
  return processOffline({ input: buf, processorUrl, pitchSemitones: semis, playbackRate: tempo });
}

// ---------- engine A: proper offline render (same engine, quality knobs to 11) ----------
// lanczos (windowed-sinc) interpolation + 3x overlap + exhaustive seam search —
// the defaults (quickSeek) exist only to save real-time CPU
async function renderProper(buf: AudioBuffer, tempo: number, semis: number): Promise<AudioBuffer> {
  return processOffline({
    input: buf, processorUrl,
    pitchSemitones: semis, playbackRate: tempo,
    interpolationStrategy: "lanczos",
    stretchParameters: { overlapMs: 24, quickSeek: false },
  });
}

// ---------- engine C: native SoundTouch (wasm) ----------
async function renderNative(buf: AudioBuffer, tempo: number, semis: number): Promise<AudioBuffer> {
  const glueUrl = "/st/soundtouch-wasm.js";
  const glue: any = await import(/* @vite-ignore */ glueUrl);
  const mod: any = await glue.default({ locateFile: (p: string) => "/st/" + p });
  const ch = buf.numberOfChannels, frames = buf.length;
  const st = mod._st_create(ch, buf.sampleRate);
  mod._st_set_tempo(st, tempo);
  mod._st_set_pitch_semitones(st, semis);

  // interleave channels into wasm heap
  const inPtr = mod._malloc(frames * ch * 4);
  const heap = mod.HEAPF32;
  const base = inPtr >> 2;
  const chans = Array.from({ length: ch }, (_, i) => buf.getChannelData(i));
  for (let i = 0; i < frames; i++)
    for (let c = 0; c < ch; c++) heap[base + i * ch + c] = chans[c][i];
  mod._st_put(st, inPtr, frames);
  mod._st_flush(st);

  const cap = Math.ceil(frames * 2) + 4096;
  const outPtr = mod._malloc(cap * ch * 4);
  let got = 0, total = 0;
  const parts: Float32Array[] = [];
  do {
    got = mod._st_receive(st, outPtr, cap);
    if (got > 0) parts.push(mod.HEAPF32.slice(outPtr >> 2, (outPtr >> 2) + got * ch));
    total += got;
  } while (got > 0);

  const out = new AudioBuffer({ numberOfChannels: ch, length: total, sampleRate: buf.sampleRate });
  const flat = new Float32Array(total * ch);
  let off = 0;
  for (const p of parts) { flat.set(p, off); off += p.length; }
  for (let c = 0; c < ch; c++) {
    const d = out.getChannelData(c);
    for (let i = 0; i < total; i++) d[i] = flat[i * ch + c];
  }
  mod._st_destroy(st);
  mod._free(inPtr); mod._free(outPtr);
  return out;
}

// ---------- engine B: Rubber Band (wasm) ----------
let rbPromise: Promise<any> | null = null;
async function rb(): Promise<RubberBandInterface> {
  if (!rbPromise) {
    const bytes = await (await fetch("/st/rubberband.wasm")).arrayBuffer();
    const module = await WebAssembly.compile(bytes);
    rbPromise = RubberBandInterface.initialize(module);
  }
  return rbPromise;
}

async function renderRubber(buf: AudioBuffer, tempo: number, semis: number): Promise<AudioBuffer> {
  const R = await rb();
  const ch = buf.numberOfChannels, sr = buf.sampleRate;
  // offline + finest engine + high-quality pitch — the quality ceiling
  const opts = RubberBandOption.RubberBandOptionProcessOffline
    | RubberBandOption.RubberBandOptionStretchPrecise
    | RubberBandOption.RubberBandOptionEngineFiner
    | RubberBandOption.RubberBandOptionPitchHighQuality;
  const st = R.rubberband_new(sr, ch, opts, 1 / tempo, Math.pow(2, semis / 12));
  const CH = 4096;
  const chanPtr = R.malloc(ch * 4);
  const scratch = Array.from({ length: ch }, () => R.malloc(CH * 4));
  for (let c = 0; c < ch; c++) R.memWritePtr(chanPtr + c * 4, scratch[c]);

  const parts: Float32Array[][] = Array.from({ length: ch }, () => []);
  const chans = Array.from({ length: ch }, (_, i) => buf.getChannelData(i));
  let pos = 0, total = 0;
  while (pos < buf.length) {
    const n = Math.min(CH, buf.length - pos);
    for (let c = 0; c < ch; c++) R.memWrite(scratch[c], chans[c].subarray(pos, pos + n));
    R.rubberband_process(st, chanPtr, n, pos + n >= buf.length ? 1 : 0);
    for (;;) {
      const avail = R.rubberband_available(st);
      if (avail <= 0) break;
      const got = R.rubberband_retrieve(st, chanPtr, Math.min(avail, CH));
      if (got <= 0) break;
      for (let c = 0; c < ch; c++) parts[c].push(R.memReadF32(scratch[c], got).slice());
      total += got;
    }
    pos += n;
  }
  R.rubberband_delete(st);

  const out = new AudioBuffer({ numberOfChannels: ch, length: total, sampleRate: sr });
  for (let c = 0; c < ch; c++) {
    const d = out.getChannelData(c);
    let o = 0;
    for (const seg of parts[c]) { d.set(seg, o); o += seg.length; }
  }
  return out;
}

// ---------- tempo bake A/B (Frank 2026-12-28: settle-test before building the bake) ----------
// LIVE = today's player, rendered offline: the browser resamples at playbackRate
// (the tape effect, pitching up by tempo), the shipped worklet divides that out
// and adds the key — the app's exact formula: pitchScale = 2^(semis/12) / tempo.
// BAKE = the proposal: Rubber Band offline bakes the tempo into the file (pitch
// untouched), then the worklet applies ONLY the key live — key taps stay
// instant, only tempo gets baked.
// At key 0 the worklet's job differs sharply: live compensates /tempo (e.g.
// -3.86 st at 1.25x), bake is pure. Moving the key slider shows how the two
// chains split the pitch work differently (they can even trade places when key
// cancels the tape pitch-up) — judge the pair at your usual setting too.
async function renderWorkletPass(buf: AudioBuffer, pitchScale: number, playbackRate: number): Promise<AudioBuffer> {
  const frames = Math.ceil(buf.length / playbackRate) + 4096;
  const ctx = new OfflineAudioContext(buf.numberOfChannels, frames, buf.sampleRate);
  await ctx.audioWorklet.addModule(rbProcessorUrl);
  const node = new AudioWorkletNode(ctx, "rb-pitch", {
    numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [buf.numberOfChannels],
  });
  const wasm = await (await fetch("/st/rubberband.wasm")).arrayBuffer();
  node.port.postMessage({ wasm }, [wasm]);
  for (let i = 0; i < 50; i++) { // wait for the wasm boot ping
    const ok = await new Promise<boolean>((r) => {
      node.port.onmessage = (e) => r(!!(e.data && e.data.pong));
      node.port.postMessage("ping");
      setTimeout(() => r(false), 100);
    });
    if (ok) break;
  }
  node.parameters.get("pitchScale")!.value = pitchScale;
  const src = ctx.createBufferSource();
  src.buffer = buf;
  src.playbackRate.value = playbackRate;
  src.connect(node);
  node.connect(ctx.destination);
  src.start();
  return ctx.startRendering();
}

function keyScale(semis: number): number {
  return Math.pow(2, semis / 12);
}

async function renderLive2Step(buf: AudioBuffer, tempo: number, semis: number): Promise<AudioBuffer> {
  return renderWorkletPass(buf, keyScale(semis) / tempo, tempo); // the app's exact formula
}

async function renderBake(buf: AudioBuffer, tempo: number, semis: number): Promise<AudioBuffer> {
  const baked = await renderRubber(buf, tempo, 0); // tempo into the file, pitch untouched
  return semis === 0 ? baked : renderWorkletPass(baked, keyScale(semis), 1); // key stays live
}

const tRendered: Record<string, AudioBuffer | null> = { live: null, bake: null };
let tSrc: AudioBufferSourceNode | null = null;
function tSay(msg: string, err = false) {
  const el = $("tStatus");
  el.textContent = msg;
  el.className = err ? "err" : "";
}
$("tRender").addEventListener("click", async () => {
  try {
    const buf = excerpt();
    const tempo = +(($("tempo") as HTMLInputElement).value);
    const semis = +(($("key") as HTMLInputElement).value);
    tSay(`rendering live 2-step at ${tempo.toFixed(2)}x / ${semis} st...`);
    tRendered.live = await renderLive2Step(buf, tempo, semis);
    tSay(`rendering baked at ${tempo.toFixed(2)}x / ${semis} st...`);
    tRendered.bake = await renderBake(buf, tempo, semis);
    tSay(`pair ready at ${tempo.toFixed(2)}x / ${semis} st - tap to switch`);
  } catch (e) { tSay(String(e), true); }
});
function tPlay(key: string) {
  const b = tRendered[key];
  if (!b) { tSay("render the pair first", true); return; }
  if (tSrc) { try { tSrc.stop(); } catch {} tSrc = null; }
  const ac = new AudioContext({ sampleRate: 48000 });
  tSrc = ac.createBufferSource();
  tSrc.buffer = b;
  tSrc.connect(ac.destination);
  tSrc.start();
  tSay(`playing ${key === "live" ? "live 2-step (today)" : "baked (proposal)"}`);
  $("tLive").classList.toggle("on", key === "live");
  $("tBake").classList.toggle("on", key === "bake");
}
$("tLive").addEventListener("click", () => tPlay("live"));
$("tBake").addEventListener("click", () => tPlay("bake"));
$("tStop").addEventListener("click", () => {
  if (tSrc) { try { tSrc.stop(); } catch {} tSrc = null; }
  tSay("stopped");
});

// ---------- UI ----------
function say(msg: string, err = false) {
  const el = $("status");
  el.textContent = msg;
  el.className = err ? "err" : "";
}
(window as any).__lab = { rendered, pair: tRendered };
const eng: Record<string, (b: AudioBuffer, t: number, s: number) => Promise<AudioBuffer>> = {
  a: renderCurrent, b: renderRubber, c: renderNative, p: renderProper,
};
const engName: Record<string, string> = { a: "Current", b: "Rubber Band", c: "Native ST", p: "Proper (A)" };
const KEYS = ["a", "b", "c", "p"];

$("render").addEventListener("click", async () => {
  try {
    const buf = excerpt();
    const tempo = +(($("tempo") as HTMLInputElement).value);
    const semis = +(($("key") as HTMLInputElement).value);
    for (const k of KEYS) {
      say(`rendering ${engName[k]}…`);
      rendered[k] = await eng[k](buf, tempo, semis);
    }
    say("all four ready — tap an engine, then Play");
  } catch (e) { say(String(e), true); }
});

function play(key: string) {
  if (!rendered[key]) { say("render first", true); return; }
  stop();
  const ac = new AudioContext({ sampleRate: 48000 });
  src = ac.createBufferSource();
  src.buffer = rendered[key]!;
  src.connect(ac.destination);
  src.start();
  playing = key;
  say(`playing ${engName[key]}`);
  for (const k of KEYS) $("eng" + k.toUpperCase()).classList.toggle("on", k === key);
}
function stop() {
  if (src) { try { src.stop(); } catch {} src = null; }
}
$("play").addEventListener("click", () => play(playing || "a"));
$("stop").addEventListener("click", () => { stop(); say("stopped"); });
for (const k of KEYS) {
  $("eng" + k.toUpperCase()).addEventListener("click", () => play(k));
}
($("key") as HTMLInputElement).oninput = (e) => ($("keyVal").textContent = (e.target as HTMLInputElement).value);
($("tempo") as HTMLInputElement).oninput = (e) =>
  ($("tempoVal").textContent = (+((e.target as HTMLInputElement).value)).toFixed(2) + "×");
($("start") as HTMLInputElement).oninput = (e) => ($("startVal").textContent = (e.target as HTMLInputElement).value);

fillTracks();