// Tuning detection (Frank's roadmap #6/#7, 2026-11-18): every note in a tuned
// song sits the same distance off the standard grid — measure the notes and
// take the vote. Harmonics vote like their fundamentals (exact multiples), so
// even noisy peaks land on the same histogram. Pure math, no dependencies —
// analyzeTuning runs on plain arrays so node can test it (the synth suite).

export interface Tuning {
  cents: number;       // the source's offset from the 440 grid, [-50, 50)
  confidence: number;  // the peak's vote share, 0..1
}

// iterative radix-2 FFT, in place
function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < half; k++) {
        const ur = re[i + k], ui = im[i + k];
        const vr = re[i + k + half] * cr - im[i + k + half] * ci;
        const vi = re[i + k + half] * ci + im[i + k + half] * cr;
        re[i + k] = ur + vr; im[i + k] = ui + vi;
        re[i + k + half] = ur - vr; im[i + k + half] = ui - vi;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
}

export function analyzeTuning(samples: Float32Array, sampleRate: number, maxFrames = 240): Tuning {
  const size = 4096;          // the analysis window
  const FFT = size * 4;       // zero-padded 4x: bin centers are ~2.7Hz apart
  const frames = Math.min(maxFrames, Math.floor(samples.length / size));
  const hist = new Float64Array(100); // cents -50..+49
  let total = 0;
  const hop = frames > 1 ? Math.floor((samples.length - size) / (frames - 1)) : 0;

  for (let i = 0; i < frames; i++) {
    const start = i * hop;
    const re = new Float64Array(FFT);
    const im = new Float64Array(FFT);
    for (let s = 0; s < size; s++) {
      const hann = 0.5 - 0.5 * Math.cos((2 * Math.PI * s) / (size - 1));
      re[s] = samples[start + s] * hann;
    }
    fft(re, im);

    const half = FFT >> 1;
    const mags = new Float64Array(half);
    let max = 0;
    for (let b = 2; b < half; b++) {
      mags[b] = Math.hypot(re[b], im[b]);
      if (mags[b] > max) max = mags[b];
    }
    if (max <= 0) continue;
    const thresh = max * 0.06;

    // local maxima, strongest 8 per frame
    const peaks: Array<[number, number]> = [];
    for (let b = 2; b < half - 1; b++) {
      if (mags[b] > thresh && mags[b] > mags[b - 1] && mags[b] >= mags[b + 1]) {
        peaks.push([b, mags[b]]);
      }
    }
    peaks.sort((a, b) => b[1] - a[1]);
    for (const [b, m] of peaks.slice(0, 8)) {
      // parabolic interpolation between bins (log-magnitude) — bin centers
      // quantize to whole bins and that cost ±5c at the low end
      const eps = 1e-12;
      const a = Math.log(mags[b - 1] + eps);
      const bb = Math.log(mags[b] + eps);
      const c = Math.log(mags[b + 1] + eps);
      const den = a - 2 * bb + c;
      const delta = den !== 0 ? 0.5 * (a - c) / den : 0;
      const f = ((b + delta) * sampleRate) / FFT;
      if (f < 110 || f > 2500) continue; // low notes vote through their harmonics
      const midi = 69 + 12 * Math.log2(f / 440);
      const residual = midi - Math.round(midi); // the off-grid part
      const c2 = Math.round(residual * 100);
      const bin = (((c2 + 50) % 100) + 100) % 100; // wrap to [-50, 50)
      hist[bin] += m * m; // m^2: loud fundamentals outvote stray percussion
      total += m * m;
    }
  }

  if (total <= 0) return { cents: 0, confidence: 0 };

  // smooth ±2 cents, then the peak = the tuning they agree on
  const smooth = new Float64Array(100);
  for (let i = 0; i < 100; i++) {
    let s = 0;
    for (let d = -2; d <= 2; d++) s += hist[(((i + d) % 100) + 100) % 100];
    smooth[i] = s;
  }
  let best = 0;
  for (let i = 1; i < 100; i++) if (smooth[i] > smooth[best]) best = i;

  let near = 0;
  for (let d = -5; d <= 5; d++) near += hist[(((best + d) % 100) + 100) % 100];
  return { cents: best - 50, confidence: near / total };
}

export function analyzeTuningFromBuffer(buffer: AudioBuffer): Tuning {
  const ch0 = buffer.getChannelData(0);
  const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : null;
  const mono = new Float32Array(ch0.length);
  if (ch1) {
    for (let i = 0; i < ch0.length; i++) mono[i] = (ch0[i] + ch1[i]) * 0.5;
  } else {
    mono.set(ch0);
  }
  return analyzeTuning(mono, buffer.sampleRate);
}

// the human-readable verdict for a track badge
export function tuningLabel(t: Tuning | null | undefined): string {
  if (!t || t.confidence <= 0.20) return "?"; // +-5c window: songs vote 0.6+, noise ~0.11
  if (Math.abs(t.cents - (-31.766)) <= 4) return "432";
  if (Math.abs(t.cents) <= 4) return "440";
  return (t.cents > 0 ? "+" : "") + t.cents + "c";
}

// ---------- key + tempo (Frank 2026-12-22: "the original key signature and
// the original bpm?") - same spirit as the tuning vote: pure math, no deps,
// stamped at first play. the key comes from a chroma vote against the
// Krumhansl-Schmuckler profiles; the tempo from onset-envelope autocorrelation
// with a 120bpm preference (real tracks often live at the half/double).

const KS_MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const KS_MINOR = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
const KEY_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

function pearson(chroma: Float64Array, prof: number[], tonic: number): number {
  let sx = 0, sy = 0, sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < 12; i++) {
    const x = chroma[i];
    const y = prof[(i - tonic + 12) % 12]; // the profile's tonic on this pitch class
    sx += x; sy += y; sxy += x * y; sxx += x * x; syy += y * y;
  }
  const num = 12 * sxy - sx * sy;
  const den = Math.sqrt((12 * sxx - sx * sx) * (12 * syy - sy * sy));
  return den > 0 ? num / den : 0;
}

export function analyzeKey(samples: Float32Array, sampleRate: number, maxFrames = 160): string {
  const size = 4096;
  const frames = Math.min(maxFrames, Math.floor(samples.length / size));
  if (frames < 4) return "";
  const hop = frames > 1 ? Math.floor((samples.length - size) / (frames - 1)) : 0;
  const chroma = new Float64Array(12);
  for (let i = 0; i < frames; i++) {
    const start = i * hop;
    const re = new Float64Array(size);
    const im = new Float64Array(size);
    for (let s = 0; s < size; s++) {
      const hann = 0.5 - 0.5 * Math.cos((2 * Math.PI * s) / (size - 1));
      re[s] = samples[start + s] * hann;
    }
    fft(re, im);
    const half = size >> 1;
    for (let b = 1; b < half; b++) {
      const f = (b * sampleRate) / size;
      if (f < 55 || f > 2000) continue;
      const m = Math.hypot(re[b], im[b]);
      const pc = ((Math.round(69 + 12 * Math.log2(f / 440)) % 12) + 12) % 12;
      chroma[pc] += m * m;
    }
  }
  let bestKey = "", bestScore = -2;
  for (let tonic = 0; tonic < 12; tonic++) {
    for (const prof of [KS_MAJOR, KS_MINOR]) {
      const score = pearson(chroma, prof, tonic);
      if (score > bestScore) { bestScore = score; bestKey = KEY_NAMES[tonic] + (prof === KS_MINOR ? "m" : ""); }
    }
  }
  return bestScore > 0.3 ? bestKey : "";
}

export function analyzeTempo(samples: Float32Array, sampleRate: number): number {
  // onset strength = spectral flux: a steady tone keeps its bin magnitudes
  // (zero flux), only real attacks move them. a naive energy envelope gives
  // sustained tones fake periodicity - the synth test caught exactly that.
  const size = 1024, hop = 512;
  const n = Math.floor((samples.length - size) / hop);
  if (n < 200) return 0;
  const half = size >> 1;
  const flux = new Float64Array(n);
  const prev = new Float64Array(half);
  for (let i = 0; i < n; i++) {
    const re = new Float64Array(size);
    const im = new Float64Array(size);
    const start = i * hop;
    for (let s = 0; s < size; s++) {
      const hann = 0.5 - 0.5 * Math.cos((2 * Math.PI * s) / (size - 1));
      re[s] = samples[start + s] * hann;
    }
    fft(re, im);
    let f = 0;
    for (let b = 1; b < half; b++) {
      const m = Math.hypot(re[b], im[b]);
      const d = m - prev[b];
      if (d > 0) f += d;
      prev[b] = m;
    }
    flux[i] = f;
  }
  // high-pass the flux (1s moving average): slow swells otherwise bias the
  // beat correlation toward whatever lag their shape happens to favor
  const win = Math.max(2, Math.round(sampleRate / hop));
  const hp = new Float64Array(n);
  let run = 0;
  for (let i = 0; i < n; i++) {
    run += flux[i];
    if (i >= win) run -= flux[i - win];
    hp[i] = flux[i] - run / Math.min(i + 1, win);
  }
  const rate = sampleRate / hop; // envelope samples per second
  // whole-song scan in windows, then a vote (Frank 2026-12-22: "do they
  // scan the whole song? nuvole bianche is more like 50-60 bpm") - one
  // global correlation smears across drift and sections.
  const seg = (lag: number, w: number, len: number): number => {
    let s = 0;
    const end = Math.min(w + len, n);
    for (let i = w; i + lag < end; i++) s += hp[i] * hp[i + lag];
    return s / Math.max(1, end - w - lag);
  };
  // metrical consensus, tried and REJECTED on the synth ground truth: crediting
  // a candidate with its subdivisions' peaks makes every slow double win
  // (dance 128 read 64). raw amplitude-paired correlation separates the
  // ballad's slow accent (1.0 x 1.0 pairs at 60, 1.0 x 0.15 at 120) and only
  // the weak prior breaks the dance's genuine 64/128 symmetry - which is the
  // right place for that decision. the 120 prior is weak now (sigma 1.2); at
  // sigma 0.7 it was exactly the 2x bias Frank felt.
  const lagScore = (lag: number, w: number, len: number): number => seg(lag, w, len);
  const minLag = Math.max(2, Math.floor(rate * 60 / 210));
  const maxLag = Math.ceil(rate * 60 / 40);
  const bestIn = (w: number, len: number): number => {
    let bestBpm = 0, bestScore = -1;
    for (let lag = minLag; lag <= maxLag && lag < len / 2; lag++) {
      const bpm = (60 * rate) / lag;
      const pref = Math.exp(-0.5 * Math.pow(Math.log2(bpm / 110) / 1.2, 2));
      const score = lagScore(lag, w, len) * pref;
      if (score > bestScore) { bestScore = score; bestBpm = bpm; }
    }
    return bestBpm;
  };
  const wLen = Math.min(n, Math.max(512, Math.round(30 * rate))); // ~30s windows
  const votes: number[] = [];
  for (let w = 0; w + wLen <= n; w += Math.floor(wLen / 2)) {
    const bpm = bestIn(w, wLen);
    if (bpm > 0) votes.push(bpm);
  }
  if (!votes.length) {
    const bpm = bestIn(0, n);
    return bpm ? Math.round(bpm) : 0;
  }
  // octave-align every vote to the first, then take the median
  const ref = votes[0];
  const aligned = votes.map((b) => {
    let x = b;
    while (x < ref * 0.75) x *= 2;
    while (x > ref * 1.5) x /= 2;
    return x;
  });
  aligned.sort((a, b) => a - b);
  return Math.round(aligned[aligned.length >> 1]);
}

export function transposeKey(key: string, semis: number): string {
  // the sounding key after the KEY knob (Frank 2026-12-22: "say the actual key")
  if (!key) return "";
  const minor = key.endsWith("m");
  const base = minor ? key.slice(0, -1) : key;
  const idx = KEY_NAMES.indexOf(base);
  if (idx < 0) return key;
  const shift = ((semis % 12) + 12) % 12;
  return KEY_NAMES[(idx + shift) % 12] + (minor ? "m" : "");
}

function monoOf(buffer: AudioBuffer): Float32Array {
  const ch0 = buffer.getChannelData(0);
  const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : null;
  const mono = new Float32Array(ch0.length);
  if (ch1) for (let i = 0; i < ch0.length; i++) mono[i] = (ch0[i] + ch1[i]) * 0.5;
  else mono.set(ch0);
  return mono;
}

export function analyzeKeyFromBuffer(buffer: AudioBuffer): string {
  return analyzeKey(monoOf(buffer), buffer.sampleRate);
}

export function analyzeTempoFromBuffer(buffer: AudioBuffer): number {
  return analyzeTempo(monoOf(buffer), buffer.sampleRate);
}
