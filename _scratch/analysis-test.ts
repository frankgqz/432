// tempo debug: which signal part biases the beat? three cases + a landscape.
import { analyzeKey, analyzeTempo } from "../src/tuning";

const sr = 44100;
const secs = 8;
const n = sr * secs;

function triad(): Float32Array {
  const mono = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const env = 0.6 + 0.4 * Math.sin(2 * Math.PI * 0.25 * t);
    mono[i] = env * (
      3 * Math.sin(2 * Math.PI * 220 * t) +
      1.5 * Math.sin(2 * Math.PI * 261.63 * t) +
      1.5 * Math.sin(2 * Math.PI * 329.63 * t)
    ) / 6;
  }
  return mono;
}

function clicks(): Float32Array {
  const mono = new Float32Array(n);
  for (let b = 0; b * 0.5 < secs; b++) {
    const start = Math.floor(b * 0.5 * sr);
    for (let s = 0; s < 2205 && start + s < n; s++) {
      mono[start + s] += (Math.random() * 2 - 1) * 0.35 * (1 - s / 2205);
    }
  }
  return mono;
}

function scan(samples: Float32Array, label: string): void {
  const hop = 512;
  const n2 = Math.floor(samples.length / hop);
  const env = new Float64Array(n2);
  for (let i = 0; i < n2; i++) {
    let e = 0;
    const start = i * hop;
    for (let s = 0; s < hop; s += 2) { const v = samples[start + s]; e += v * v; }
    env[i] = Math.sqrt(e);
  }
  const flux = new Float64Array(n2);
  for (let i = 1; i < n2; i++) flux[i] = Math.max(0, env[i] - env[i - 1]);
  const rate = sr / hop;
  const win = Math.max(2, Math.round(rate));
  const hp = new Float64Array(n2);
  let run = 0;
  for (let i = 0; i < n2; i++) {
    run += flux[i];
    if (i >= win) run -= flux[i - win];
    hp[i] = flux[i] - run / Math.min(i + 1, win);
  }
  const rows: Array<[number, number, number]> = [];
  for (let lag = Math.floor(rate * 60 / 180); lag <= Math.ceil(rate * 60 / 60) && lag < n2 / 2; lag++) {
    let sum = 0;
    for (let i = 0; i + lag < n2; i++) sum += hp[i] * hp[i + lag];
    rows.push([lag, sum / (n2 - lag), (60 * rate) / lag]);
  }
  rows.sort((a, b) => b[1] - a[1]);
  console.log(label, "| analyzeTempo:", analyzeTempo(samples, sr), "| top:",
    rows.slice(0, 6).map(([lag, s, bpm]) => `${lag}(${Math.round(bpm)}:${s.toFixed(2)})`).join(" "));
}

const a = triad(), b = clicks();
scan(a, "triad only   ");
scan(b, "clicks only  ");
const both = new Float32Array(n);
for (let i = 0; i < n; i++) both[i] = a[i] + b[i];
scan(both, "triad+clicks ");
console.log("key(both):", JSON.stringify(analyzeKey(both, sr)));