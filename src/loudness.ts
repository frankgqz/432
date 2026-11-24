// Loudness (ITU-R BS.1770 LUFS), measured once per track and played back as
// ONE static gain — Frank 2026-11-24: "static okay". Target -20 LUFS
// (first leaned -14, then chose -20: "the songs run kinda quiet, and I have
// more leeway in the volume knob" — the knob is the real fader in a car).
// Attenuation is free; boost capped +6dB (a boosted quiet master hisses).

interface Biquad { b0: number; b1: number; b2: number; a1: number; a2: number; }

// the K-weighting pair: stage 1 high shelf (+4dB above ~1.68kHz), stage 2
// RLB high-pass (~38Hz) — coefficients follow the spec's analog prototypes
function kWeighting(sampleRate: number): Biquad[] {
  const f1 = 1681.974450955533, G = 3.999843853973347, Q1 = 0.7071752369554196;
  const K = Math.tan((Math.PI * f1) / sampleRate);
  const Vh = Math.pow(10, G / 20);
  const Vb = Math.pow(Vh, 0.4996667741545416);
  const a0 = 1 + K / Q1 + K * K;
  const shelf: Biquad = {
    b0: (Vh + (Vb * K) / Q1 + K * K) / a0,
    b1: (2 * (K * K - Vh)) / a0,
    b2: (Vh - (Vb * K) / Q1 + K * K) / a0,
    a1: (2 * (K * K - 1)) / a0,
    a2: (1 - K / Q1 + K * K) / a0,
  };
  const f2 = 38.13547087602444, Q2 = 0.5003270373238773;
  const K2 = Math.tan((Math.PI * f2) / sampleRate);
  const a02 = 1 + K2 / Q2 + K2 * K2;
  const hp: Biquad = {
    b0: 1 / a02,
    b1: -2 / a02,
    b2: 1 / a02,
    a1: (2 * (K2 * K2 - 1)) / a02,
    a2: (1 - K2 / Q2 + K2 * K2) / a02,
  };
  return [shelf, hp];
}

function filterInto(src: Float32Array, f: Biquad): Float32Array {
  const out = new Float32Array(src.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let n = 0; n < src.length; n++) {
    const x = src[n];
    const y = f.b0 * x + f.b1 * x1 + f.b2 * x2 - f.a1 * y1 - f.a2 * y2;
    out[n] = y;
    x2 = x1; x1 = x; y2 = y1; y1 = y;
  }
  return out;
}

const loud = (z: number): number => -0.691 + 10 * Math.log10(Math.max(z, 1e-12));
const mean = (arr: number[]): number => arr.reduce((a, b) => a + b, 0) / arr.length;

// channels = one Float32Array per channel (BS.1770 weights 1 for L/R)
export function analyzeLufs(channels: Float32Array[], sampleRate: number): number {
  const k = kWeighting(sampleRate);
  const filtered = channels.map((ch) => k.reduce((sig, bq) => filterInto(sig, bq), ch));
  const len = filtered[0]?.length ?? 0;
  if (len === 0) return -70;

  // 400ms blocks, 75% overlap
  const block = Math.max(1, Math.round(sampleRate * 0.4));
  const hop = Math.max(1, Math.round(sampleRate * 0.1));
  const zs: number[] = [];
  if (len <= block) {
    let z = 0;
    for (const ch of filtered) {
      let sum = 0;
      for (let n = 0; n < len; n++) sum += ch[n] * ch[n];
      z += sum / len;
    }
    zs.push(z);
  } else {
    for (let s = 0; s + block <= len; s += hop) {
      let z = 0;
      for (const ch of filtered) {
        let sum = 0;
        for (let n = s; n < s + block; n++) sum += ch[n] * ch[n];
        z += sum / block;
      }
      zs.push(z);
    }
  }

  // two-stage gating: absolute at -70 LUFS, then relative at mean - 10 LU
  const gated = zs.filter((z) => loud(z) > -70);
  if (!gated.length) return -70;
  const rel = loud(mean(gated)) - 10;
  const final = gated.filter((z) => loud(z) > rel);
  return loud(mean(final.length ? final : gated));
}

export function analyzeLufsFromBuffer(buffer: AudioBuffer): number {
  const chans: Float32Array[] = [];
  for (let c = 0; c < buffer.numberOfChannels; c++) chans.push(buffer.getChannelData(c));
  return analyzeLufs(chans, buffer.sampleRate);
}
