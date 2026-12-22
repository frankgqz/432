// tempo ground truth (Frank 2026-12-22: "nuvole bianche is more like 50-60"):
// a slow STRONG pulse with fast weak ornament must read SLOW (the ballad
// case), a dance kick with hats must read the kick rate. run: npx tsx
import { analyzeTempo, analyzeKey, transposeKey } from "../src/tuning";

const SR = 44100;

function click(t: Float32Array, at: number, amp: number): void {
  // a short decaying tone burst = a clear onset
  const start = Math.round(at * SR);
  const len = Math.round(0.03 * SR);
  for (let i = 0; i < len && start + i < t.length; i++) {
    t[start + i] += amp * Math.exp(-i / (0.006 * SR)) * Math.sin((2 * Math.PI * 900 * i) / SR);
  }
}

function track(seconds: number, strongBpm: number, weakBpm: number, strongAmp: number, weakAmp: number): Float32Array {
  const t = new Float32Array(seconds * SR);
  for (let x = 0; x < seconds * strongBpm / 60; x++) click(t, (x * 60) / strongBpm, strongAmp);
  for (let x = 0; x < seconds * weakBpm / 60; x++) click(t, (x * 60) / weakBpm, weakAmp);
  return t;
}

const cases: Array<[string, Float32Array, number]> = [
  ["ballad: strong 60 + weak 240", track(30, 60, 240, 1.0, 0.15), 60],
  ["dance: strong 128 + weak 256", track(30, 128, 256, 1.0, 0.15), 128],
  ["even: 120 clicks only", track(30, 120, 240, 1.0, 0.3), 120],
];

for (const [name, sig, want] of cases) {
  const got = analyzeTempo(sig, SR);
  const ok = Math.abs(got - want) <= Math.max(2, want * 0.04);
  console.log(`${ok ? "PASS" : "FAIL"} | ${name} | want ${want} got ${got}`);
}

console.log("transposeKey Am +2 ->", transposeKey("Am", 2), "(want Bm)");
console.log("transposeKey C -1 ->", transposeKey("C", -1), "(want B)");