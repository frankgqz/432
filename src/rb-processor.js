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

// ProcessRealTime (1) | PitchHighConsistency (0x04000000)
const REALTIME_OPTS = 1 | 67108864;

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
    this.ring = [new Float32Array(16384), new Float32Array(16384)];
    this.ringW = 0;
    this.ringR = 0;
    this.port.onmessage = (e) => {
      if (e.data && e.data.wasm) this.boot(e.data);
      else if (e.data === "ping") this.port.postMessage({ pong: !!this.state });
    };
  }

  heap32() { return new Uint32Array(this.ex.memory.buffer); }
  heapf32() { return new Float32Array(this.ex.memory.buffer); }

  boot(data) {
    const imports = {
      env: { emscripten_notify_memory_growth: () => {} },
      wasi_snapshot_preview1: {
        fd_write: () => 0, fd_read: () => 0, fd_seek: () => 0, fd_close: () => 0,
        environ_sizes_get: (pCount, pSize) => {
          const h = this.heap32();
          h[pCount >> 2] = 0;
          h[pSize >> 2] = 0;
          return 0;
        },
        environ_get: () => 0,
        clock_time_get: (clk, prec, pOut) => {
          const h = this.heap32();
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
      const h = this.heap32();
      h[this.inPtr >> 2] = this.inBuf[0];
      h[(this.inPtr >> 2) + 1] = this.inBuf[1];
      h[this.outPtr >> 2] = this.outBuf[0];
      h[(this.outPtr >> 2) + 1] = this.outBuf[1];
    });
  }

  pushRing(src, len) {
    for (let c = 0; c < 2; c++) {
      const dst = this.ring[c];
      for (let i = 0; i < len; i++) dst[(this.ringW + i) & 16383] = src[c][i];
    }
    this.ringW = (this.ringW + len) & 16383;
  }

  popRing(dst, len, chs) {
    const avail = (this.ringW - this.ringR) & 16383;
    const take = Math.min(len, avail);
    for (let c = 0; c < chs; c++) {
      const src = this.ring[c];
      for (let i = 0; i < take; i++) dst[c][i] = src[(this.ringR + i) & 16383];
      dst[c].fill(0, take);
    }
    this.ringR = (this.ringR + take) & 16383;
  }

  process(inputs, outputs, params) {
    const out = outputs[0];
    if (!out || !out.length) return true;
    const inp = inputs[0];
    const n = inp && inp[0] ? inp[0].length : 0;
    const chs = Math.min(2, out.length);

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

    if (n > 0) {
      const h = this.heapf32();
      for (let c = 0; c < 2; c++) {
        const src = inp[Math.min(c, inp.length - 1)];
        h.set(src, this.inBuf[c] >> 2);
      }
      this.ex.rb_process(this.state, this.inPtr, n, 0);
    }

    // drain whatever rubber band has ready into the ring
    for (let guard = 0; guard < 8; guard++) {
      const avail = this.ex.rb_available(this.state);
      if (avail <= 0) break;
      const got = this.ex.rb_retrieve(this.state, this.outPtr, Math.min(avail, 4096));
      if (got <= 0) break;
      const h = this.heapf32();
      this.pushRing([
        h.subarray(this.outBuf[0] >> 2, (this.outBuf[0] >> 2) + got),
        h.subarray(this.outBuf[1] >> 2, (this.outBuf[1] >> 2) + got),
      ], got);
    }

    this.popRing(out, out[0].length, chs);
    return true;
  }
}

registerProcessor("rb-pitch", RBPitchProcessor);