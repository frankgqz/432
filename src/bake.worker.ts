// the bake worker (Frank 2026-12-28): render a song's tempo variant OFFLINE
// on its own thread - the render is a phone-CPU minute and must never block
// the page or the sounding song. one worker = bakes run one at a time, in
// arrival order.
//
// input: the decoded PCM + a ratio cell (0.90, 1.05, ...). output: a WAV
// blob, already at the target tempo - the element will play it at rate 1.0.
// pitch is NOT baked (key/432 stays live on the player's worklet).
import "./rb-worker-shim"; // MUST be first: stubs AudioWorkletNode before the package's extends
import { RubberBandInterface, RubberBandOption } from "@ainsej/rubberband-wasm";

interface Req { id: number; chans: Float32Array[]; sampleRate: number; ratio: number; }
interface Res { id: number; blob: Blob | null; error?: string; }

let rbPromise: Promise<RubberBandInterface> | null = null;
async function rb(): Promise<RubberBandInterface> {
  if (!rbPromise) {
    const bytes = await (await fetch("/st/rubberband.wasm")).arrayBuffer();
    const module = await WebAssembly.compile(bytes);
    rbPromise = RubberBandInterface.initialize(module);
  }
  return rbPromise;
}

// 16-bit WAV, stereo interleaved - the bake is a playback file, not an
// archive; 16/48 keeps a 4-min bake near 45MB in the cache
function wav(chans: Float32Array[], sampleRate: number, frames: number): Blob {
  const n = chans.length;
  const dataBytes = frames * n * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const v = new DataView(buf);
  const s = (o: number, t: string) => { for (let i = 0; i < t.length; i++) v.setUint8(o + i, t.charCodeAt(i)); };
  s(0, "RIFF"); v.setUint32(4, 36 + dataBytes, true); s(8, "WAVE");
  s(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true);
  v.setUint16(22, n, true); v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * n * 2, true); v.setUint16(32, n * 2, true);
  v.setUint16(34, 16, true); s(36, "data"); v.setUint32(40, dataBytes, true);
  let o = 44;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < n; c++) {
      const x = Math.max(-1, Math.min(1, chans[c][i]));
      v.setInt16(o, x < 0 ? x * 0x8000 : x * 0x7fff, true);
      o += 2;
    }
  }
  return new Blob([buf], { type: "audio/wav" });
}

self.addEventListener("message", async (e: MessageEvent<Req>) => {
  const { id, chans, sampleRate, ratio } = e.data;
  const out: Res = { id, blob: null };
  try {
    const R = await rb();
    const ch = chans.length;
    // offline + finest engine + precise stretch + HQ pitch - the quality
    // ceiling, one time per (song, cell); the lab's "baked" button is this
    const opts = RubberBandOption.RubberBandOptionProcessOffline
      | RubberBandOption.RubberBandOptionStretchPrecise
      | RubberBandOption.RubberBandOptionEngineFiner
      | RubberBandOption.RubberBandOptionPitchHighQuality;
    const st = R.rubberband_new(sampleRate, ch, opts, 1 / ratio, 1.0);
    const CH = 4096;
    const chanPtr = R.malloc(ch * 4);
    const scratch = Array.from({ length: ch }, () => R.malloc(CH * 4));
    for (let c = 0; c < ch; c++) R.memWritePtr(chanPtr + c * 4, scratch[c]);

    const total = chans[0].length;
    const outFrames = Math.ceil(total / ratio) + 8192;
    const data: Float32Array[] = Array.from({ length: ch }, () => new Float32Array(outFrames));
    let written = 0;
    let pos = 0;
    // yield every ~2s of audio: a full-song render otherwise pins a core for
    // minutes and starves the sounding song's audio thread (Frank 2026-12-28:
    // "the tempo shifts to fast and slow... phone cpu is being taxed")
    let sinceYield = 0;
    while (pos < total) {
      const n = Math.min(CH, total - pos);
      for (let c = 0; c < ch; c++) R.memWrite(scratch[c], chans[c].subarray(pos, pos + n));
      R.rubberband_process(st, chanPtr, n, pos + n >= total ? 1 : 0);
      for (;;) {
        const avail = R.rubberband_available(st);
        if (avail <= 0) break;
        const got = R.rubberband_retrieve(st, chanPtr, Math.min(avail, CH));
        if (got <= 0) break;
        for (let c = 0; c < ch; c++) {
          // .slice(): memReadF32 returns a LIVE VIEW into reused wasm memory
          const seg = R.memReadF32(scratch[c], got).slice();
          data[c].set(seg, written);
        }
        written += got;
      }
      pos += n;
      sinceYield += n;
      if (sinceYield >= sampleRate * 2) {
        sinceYield = 0;
        // heartbeat: a slow phone renders for minutes - the main thread's
        // watchdog stays asleep as long as this ticks (2026-12-28: the old
        // fixed 120s cap silently killed every slow render)
        (self as unknown as Worker).postMessage({ id, progress: pos / total });
        await new Promise((r) => setTimeout(r, 0)); // let the scheduler breathe
      }
    }
    R.rubberband_delete(st);
    out.blob = wav(data.map((d) => d.subarray(0, written)), sampleRate, written);
  } catch (err) {
    out.error = String(err);
  }
  (self as unknown as Worker).postMessage(out);
});
