// the download's votes (Frank 2026-12-22: "the tempo key loudness votes
// should be done on initial download"). the SAME analyzers the app runs,
// executed on the shelf box under deno: ffmpeg pipes the master in as
// f32le stereo 44.1k on stdin, the verdict goes out as JSON on stdout.
// field names match the tracks table columns exactly.
import { analyzeTuningFromBuffer, analyzeKeyFromBuffer, analyzeTempoFromBuffer } from "./tuning.ts";
import { analyzeLufsFromBuffer } from "./loudness.ts";

const chunks: Uint8Array[] = [];
for await (const c of Deno.stdin.readable) chunks.push(c);
let n = 0;
for (const c of chunks) n += c.length;
const raw = new Uint8Array(n);
let off = 0;
for (const c of chunks) {
  raw.set(c, off);
  off += c.length;
}
const f = new Float32Array(raw.buffer, raw.byteOffset, Math.floor(raw.byteLength / 4));
const frames = Math.floor(f.length / 2);
const chans = [new Float32Array(frames), new Float32Array(frames)];
for (let i = 0; i < frames; i++) {
  chans[0][i] = f[i * 2];
  chans[1][i] = f[i * 2 + 1];
}
// a minimal AudioBuffer shim - the analyzers only read channels + rate
const buf = {
  numberOfChannels: 2,
  sampleRate: 44100,
  length: frames,
  duration: frames / 44100,
  getChannelData: (i: number) => chans[i],
} as any;

const out: Record<string, unknown> = {};
try {
  const t = analyzeTuningFromBuffer(buf);
  out.tuningCents = t.cents;
  out.tuningConfidence = t.confidence;
} catch { /* no verdict */ }
try {
  out.key = analyzeKeyFromBuffer(buf);
} catch { /* no verdict */ }
try {
  out.bpm = analyzeTempoFromBuffer(buf);
} catch { /* no verdict */ }
try {
  out.lufs = analyzeLufsFromBuffer(buf);
} catch { /* no verdict */ }
console.log(JSON.stringify(out));