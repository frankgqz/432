// rb-processor.js — Rubber Band streaming pitch stage (Frank 2026-12-28)
//
// Replaces the SoundTouchJS worklet as the pass-through processor between the
// <audio> element and the tone shelves. Same slot in the chain, better engine.
//
// Tempo stays on el.playbackRate: a stream can only advance through the file
// faster than real time if the element feeds it faster (buffer math — the
// worklet can't consume what hasn't arrived). That resamples, pitching things
// up by the rate factor; this node divides that back out and applies the key/
// 432 offset on top, via Rubber Band's phase vocoder instead of interpolation.
//
// 2026-12-28 night (Frank: "the tempo shifts to fast and slow and off pace"):
// the ring had three starvation bugs that turned CPU pressure into audible
// slips — (1) pushRing could wrap and overwrite unread frames (lost audio =
// the song runs ahead), (2) retrieve could burst 32k frames at a 16k ring,
// (3) a fresh 16MB heap view was allocated per quantum = GC churn on the
// audio thread. now: retrieve is capped by free space, overflow drops the
// OLDEST contiguous frames (a sliver of skip beats scrambled audio), the
// backlog has a drift valve, and the heap views are cached until wasm
// memory grows.

// ProcessRealTime (1) | PitchHighConsistency (0x04000000)
const REALTIME_OPTS = 1 | 67108864;
const RING = 65536, MASK = 65535; // one slot reserved so W==R means empty
// 64k frames (1.36s) of burst headroom: bursty input under CPU pressure used
// to overflow a 16k ring -> bulk frame drops (Frank 2026-12-28: "occasionally
// it super speeds up")
const BACKLOG_CAP = 8192; // 170ms: shed drift excess rather than grow lag

class RBPitchProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    // wide bounds: the lab stress-tests at extreme tempos where the
    // compensation pitchScale = 2^(semis/12) / tempo can legitimately hit 4..8
    return [{ name: "pitchScale", defaultValue: 1, minValue: 0.0625, maxValue: 16 }];
  }

  constructor() {
    super();
    this.ex = null;
    this.state = 0;
    this.scale = NaN;
    this.ring = [new Float32Array(RING), new Float32Array(RING)];
    this.ringW = 0;
    this.ringR = 0;
    this.dropped = 0;
    this.h32 = null;
    this.hf = null;
    // zero-alloc diag ring (Frank 2026-12-28: "some log of what is happening
    // to the buffer") - 96 events x [quantum, backlog, avail, got, drop, shed,
    // lateMs, workMs]; lateMs = gap between process() calls (>30 = platform
    // jank, below that is the device's normal pull cadence), workMs = how
    // long OUR math took (spike = the engine, flat = the platform)
    this.ev = new Int32Array(96 * 8);
    this.evW = 0;
    this.q = 0;
    this.lastT = 0;
    this.port.onmessage = (e) => {
      if (e.data && e.data.wasm) this.boot(e.data);
      else if (e.data === "ping") this.port.postMessage({ pong: !!this.state });
      else if (e.data && e.data.reset) this.reset();
      else if (e.data === "stats") {
        // probe: did we drop frames (= the audio ran fast to catch up)?
        // events = flat [q, backlog, avail, got, drop, shed, lateMs, workMs],
        // oldest first (Frank 2026-12-28: "a log of what is happening to the
        // buffer") - overflow drops and valve sheds are counted separately
        const cnt = Math.min(this.evW, 96);
        const events = [];
        for (let k = 0; k < cnt; k++) {
          const i = ((this.evW - cnt + k) % 96) * 8;
          for (let f = 0; f < 8; f++) events.push(this.ev[i + f]);
        }
        this.port.postMessage({
          stats: {
            dropped: this.dropped,
            backlog: (this.ringW - this.ringR) & MASK,
            events,
          },
        });
      }
    };
  }

  // a track load must leave NO backlog behind (Frank 2026-12-28: "when going
  // to next song it catches up and the music plays really quick for a few
  // seconds"). the previous song's un-drained ring frames + rubber band's
  // internal latency were riding into the next song; the new audio piled on
  // top, overflowed, and the drop-oldest catch-up sped it up. zero the ring
  // AND reset the engine so each song starts clean.
  reset() {
    this.ringW = 0;
    this.ringR = 0;
    this.dropped = 0;
    if (this.ex && this.state) {
      this.ex.rb_reset(this.state);
      this.scale = NaN; // re-apply pitch on the next quantum
    }
  }

  // wasm memory GROWS, which detaches the old views - rebuild only then.
  // cached views: a fresh Float32Array over the whole memory per call was
  // allocation churn 375x/sec on the audio thread (GC = glitches under load)
  views() {
    const buf = this.ex.memory.buffer;
    if (this.hf && this.hf.buffer === buf) return;
    this.h32 = new Uint32Array(buf);
    this.hf = new Float32Array(buf);
  }

  boot(data) {
    const imports = {
      env: { emscripten_notify_memory_growth: () => {} },
      wasi_snapshot_preview1: {
        fd_write: () => 0, fd_read: () => 0, fd_seek: () => 0, fd_close: () => 0,
        environ_sizes_get: (pCount, pSize) => {
          const h = new Uint32Array(this.ex.memory.buffer);
          h[pCount >> 2] = 0;
          h[pSize >> 2] = 0;
          return 0;
        },
        environ_get: () => 0,
        clock_time_get: (clk, prec, pOut) => {
          const h = new Uint32Array(this.ex.memory.buffer);
          h[pOut >> 2] = 0;
          h[(pOut >> 2) + 1] = 0;
          return 0;
        },
      },
    };
    WebAssembly.instantiate(data.wasm, imports).then(({ instance }) => {
      const ex = instance.exports;
      this.ex = ex;
      ex._initialize(); // the reactor entry - globals live here
      this.state = ex.rb_new(sampleRate, 2, REALTIME_OPTS, 1, 1);
      ex.rb_set_time_ratio(this.state, 1); // tempo lives upstream, on the element
      // planar io: a table of channel pointers + a staging buffer per channel
      this.inPtr = ex.wasm_malloc(8);
      this.outPtr = ex.wasm_malloc(8);
      this.inBuf = [ex.wasm_malloc(4096 * 4), ex.wasm_malloc(4096 * 4)];
      this.outBuf = [ex.wasm_malloc(4096 * 4), ex.wasm_malloc(4096 * 4)];
      this.views();
      this.h32[this.inPtr >> 2] = this.inBuf[0];
      this.h32[(this.inPtr >> 2) + 1] = this.inBuf[1];
      this.h32[this.outPtr >> 2] = this.outBuf[0];
      this.h32[(this.outPtr >> 2) + 1] = this.outBuf[1];
    });
  }

  free() { return MASK - ((this.ringW - this.ringR) & MASK); }

  pushRing(src, len) {
    const free = this.free();
    if (len > free) {
      // drop the OLDEST frames to make room. contiguous audio beats wrapped
      // garbage: a skip is momentary, scrambled frames are an artifact
      this.dropped += len - free;
      this.ringR = (this.ringR + (len - free)) & MASK;
    }
    for (let c = 0; c < 2; c++) {
      const dst = this.ring[c];
      for (let i = 0; i < len; i++) dst[(this.ringW + i) & MASK] = src[c][i];
    }
    this.ringW = (this.ringW + len) & MASK;
  }

  popRing(dst, len, chs) {
    const avail = (this.ringW - this.ringR) & MASK;
    const take = Math.min(len, avail);
    for (let c = 0; c < chs; c++) {
      const src = this.ring[c];
      for (let i = 0; i < take; i++) dst[c][i] = src[(this.ringR + i) & MASK];
      // underrun: decay to silence instead of a hard cut. a step from full
      // amplitude to 0 IS the "cracking and popping" (Frank 2026-12-28) -
      // the tail slides down instead of snapping
      if (take < len) {
        let last = take > 0 ? dst[c][take - 1] : 0;
        for (let i = take; i < len; i++) { last *= 0.85; dst[c][i] = last; }
      }
    }
    this.ringR = (this.ringR + take) & MASK;
  }

  process(inputs, outputs, params) {
    const out = outputs[0];
    if (!out || !out.length) return true;
    const inp = inputs[0];
    const n = inp && inp[0] ? inp[0].length : 0;
    const chs = Math.min(2, out.length);
    // jank probe: the platform must call us every 2.67ms. a longer gap = the
    // audio thread missed its deadline (the glitch happens AROUND us: the
    // ring stays clean while the speaker crackles - Frank 2026-12-28).
    // Date.now(), NEVER performance.now(): AudioWorkletGlobalScope is not a
    // WorkerGlobalScope and need not carry performance at all - a throw on
    // this line mutes the node silently (cost one evening to learn)
    const now = Date.now();
    const late = this.lastT ? Math.round(now - this.lastT) : 0;
    this.lastT = now;

    if (!this.ex || !this.state) {
      // wasm still booting — pass through dry rather than cut the audio
      for (let c = 0; c < out.length; c++) out[c].set(inp && inp[c] ? inp[c] : out[c].fill(0));
      return true;
    }

    const scale = params.pitchScale[0];
    if (scale !== this.scale) {
      this.ex.rb_set_pitch_scale(this.state, scale);
      this.scale = scale;
    }

    this.views();
    const h = this.hf;
    const d0 = this.dropped; // diag: split overflow drops from valve sheds
    let gotTot = 0, availMax = 0;
    if (n > 0) {
      for (let c = 0; c < 2; c++) {
        const src = inp[Math.min(c, inp.length - 1)];
        h.set(src, this.inBuf[c] >> 2);
      }
      this.ex.rb_process(this.state, this.inPtr, n, 0);
    }

    // drain whatever rubber band has ready into the ring - capped by FREE
    // SPACE so a latency burst can never wrap the ring (frames left in the
    // engine ride out the next quantum; nothing is corrupted)
    for (let guard = 0; guard < 8; guard++) {
      const free = this.free();
      if (free <= 0) break;
      const avail = this.ex.rb_available(this.state);
      if (avail <= 0) break;
      if (avail > availMax) availMax = avail;
      const got = this.ex.rb_retrieve(this.state, this.outPtr, Math.min(Math.min(avail, 4096), free));
      if (got <= 0) break;
      gotTot += got;
      this.pushRing([
        h.subarray(this.outBuf[0] >> 2, (this.outBuf[0] >> 2) + got),
        h.subarray(this.outBuf[1] >> 2, (this.outBuf[1] >> 2) + got),
      ], got);
    }

    // drift valve: a phase vocoder balances in/out only over the long run -
    // a creeping backlog becomes audible lag. shed GRADUALLY (a few frames
    // per quantum): the old bulk shed dropped hundreds of ms at once = the
    // jump-forward Frank called "occasionally it super speeds up"
    const back = (this.ringW - this.ringR) & MASK;
    const excess = back - BACKLOG_CAP;
    const shed = excess > 0 ? Math.min(excess, 8) : 0;
    if (shed > 0) {
      this.ringR = (this.ringR + shed) & MASK;
      this.dropped += shed;
    }

    this.popRing(out, out[0].length, chs);
    // diag ring: anomalous quanta + a 1.4s heartbeat, zero alloc. the self-
    // log threshold is 30ms because 5-25 is the phone's normal pull cadence
    // (logging it saturated the ring every 3.5s - Frank's logs 2026-12-28)
    this.q++;
    const dd = this.dropped - d0;
    const back2 = (this.ringW - this.ringR) & MASK;
    const work = Date.now() - now;
    if (dd > 0 || availMax > 4096 || late > 30 || this.q % 512 === 0) {
      const i = (this.evW % 96) * 8;
      this.ev[i] = this.q; this.ev[i + 1] = back2; this.ev[i + 2] = availMax;
      this.ev[i + 3] = gotTot; this.ev[i + 4] = dd - shed; this.ev[i + 5] = shed;
      this.ev[i + 6] = late; this.ev[i + 7] = work;
      this.evW++;
    }
    return true;
  }
}

registerProcessor("rb-pitch", RBPitchProcessor);
