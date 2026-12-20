import { analyzeLufs } from "../src/loudness.ts";
import { readFileSync, writeFileSync } from "node:fs";

function sine(freq: number, amp: number, secs: number, rate: number): Float32Array {
  const n = Math.round(rate * secs);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = amp * Math.sin((2 * Math.PI * freq * i) / rate);
  return out;
}

const rate = 44100;
let fails = 0;
function check(name: string, got: number, want: number, tol: number) {
  const ok = Math.abs(got - want) <= tol;
  if (!ok) fails++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name} | got ${got.toFixed(2)} want ${want}+-${tol}`);
}

// 1kHz amplitude 0.5 mono: K-gain at 1kHz cancels the -0.691 offset, so
// this reads pure RMS: 10*log10(0.125) = -8.99 -> about -9.7 LUFS
check("1kHz a=0.5 mono (ffmpeg: -9.05)", analyzeLufs([sine(1000, 0.5, 5, rate)], rate), -9.05, 0.5);
const a = analyzeLufs([sine(1000, 0.5, 5, rate)], rate);
const b = analyzeLufs([sine(1000, 0.25, 5, rate)], rate);
check("halved amplitude = -6 LU", a - b, 6.0, 0.2);
const m = analyzeLufs([sine(1000, 0.5, 5, rate)], rate);
const st = analyzeLufs([sine(1000, 0.5, 5, rate), sine(1000, 0.5, 5, rate)], rate);
check("stereo = mono + 3 LU", st - m, 3.01, 0.2);
check("silence = floor", analyzeLufs([new Float32Array(rate * 2)], rate), -70, 0.5);

// dynamic case: quiet intro (3s at a=0.05) + loud body (7s at a=0.5) —
// the gate must drop the quiet blocks, so this reads NEAR the loud part
const quiet = sine(1000, 0.05, 3, rate);
const loudPart = sine(1000, 0.5, 7, rate);
const mixed = new Float32Array(quiet.length + loudPart.length);
mixed.set(quiet, 0); mixed.set(loudPart, quiet.length);
const gated = analyzeLufs([mixed], rate);
check("gating drops quiet intro", gated, -9.05, 0.5);

// ffmpeg ground truth (written to /tmp by the caller): same samples, same
// measurement, done by the reference implementation
const raw = readFileSync("/tmp/lufs-ref.f32");
const floats = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
const ff = analyzeLufs([floats], rate);
const want = JSON.parse(readFileSync("/tmp/lufs-ref.json", "utf8")).want;
check("vs ffmpeg loudnorm (input_i)", ff, want, 0.5);

if (fails) { console.log(fails + " FAILURES"); process.exit(1); }
console.log("ALL PASS");
