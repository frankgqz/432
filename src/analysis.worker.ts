// the vote measurement on its own thread (Frank 2026-12-27: "analysing
// freezes other drop downs so I can't do other actions... is it possible to
// have it still allow other dropdown functions in some async way"). the
// number crunching used to block the main thread for seconds per song -
// here it only blocks this worker. one worker = measurements run one at a
// time, in arrival order.
import { analyzeTuning, analyzeKey, analyzeTempo } from "./tuning";
import { analyzeLufs } from "./loudness";

interface Req { id: number; chans: Float32Array[]; sampleRate: number; }
interface Res {
  id: number;
  cents: number | null; confidence: number | null;
  key: string | null; bpm: number | null; lufs: number | null;
}

self.addEventListener("message", (e: MessageEvent<Req>) => {
  const { id, chans, sampleRate } = e.data;
  const out: Res = { id, cents: null, confidence: null, key: null, bpm: null, lufs: null };
  try {
    const ch0 = chans[0];
    const tun = analyzeTuning(ch0, sampleRate);
    out.cents = tun.cents;
    out.confidence = tun.confidence;
    out.key = analyzeKey(ch0, sampleRate);
    out.bpm = analyzeTempo(ch0, sampleRate);
    out.lufs = analyzeLufs(chans, sampleRate);
  } catch { /* keep the nulls - the row keeps its ? */ }
  (self as unknown as Worker).postMessage(out);
});
