// the worklet is served VERBATIM from /st (like rubberband.wasm) - the
// ?url bundling emitted the wrong asset (a 748b polyfill) under its name, so
// addModule got a non-worklet and AudioWorkletNode("rb-pitch") failed to build.
// one source of truth: public/st/rb-processor.js
const rbProcessorUrl = "/st/rb-processor.js";

// The engine (Frank 2026-11-18): time-stretch from day one — pitch and tempo
// travel independently. 432 = the pitch side (A=432 ≈ −31.77 cents), ±bpm =
// the tempo side (source rate + node rate move together = pitch compensated).
//
// 2026-12-22: the sound flows through a REAL media element carrying the song
// file itself — the MediaStream bridge froze a few seconds after the phone
// minimized the app ("plays for a few seconds then stops"): browsers keep
// media elements alive in the background but freeze stream-fed pages.
const CENTS_432 = -31.766;

// 0.1s of 8kHz mono silence, as a wav blob url - the keepalive's fuel
function silenceUrl(): string {
  const n = 800;
  const buf = new Uint8Array(44 + n);
  const dv = new DataView(buf.buffer);
  const w = (o: number, s: string) => {
    for (let i = 0; i < s.length; i++) buf[o + i] = s.charCodeAt(i);
  };
  w(0, "RIFF");
  dv.setUint32(4, 36 + n, true);
  w(8, "WAVEfmt ");
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);
  dv.setUint16(22, 1, true);
  dv.setUint32(24, 8000, true);
  dv.setUint32(28, 8000, true);
  dv.setUint16(32, 1, true);
  dv.setUint16(34, 8, true);
  w(36, "data");
  dv.setUint32(40, n, true);
  buf.fill(128, 44); // 8-bit silence = the midpoint
  return URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
}

// the reverb's room (Frank 2026-12-23: "reverb toggle"): 2 seconds of
// exponentially decaying noise - generated, so no asset ships
function impulse(ctx: AudioContext): AudioBuffer {
  const len = Math.floor(ctx.sampleRate * 2);
  const buf = ctx.createBuffer(2, len, ctx.sampleRate);
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch);
    // 0.025 peak (Frank 2026-12-24: "bump up the effect, I still can't hear
    // it"): wet ~0.9x the dry RMS = the room stands beside the song. master
    // sits at 0.7 so the summed peaks stay clean - static, so the dynamics
    // Frank wants survive (his volume knob is the real fader).
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * 0.025 * Math.pow(1 - i / len, 1.8);
  }
  return buf;
}

export class Engine {
  private ctx: AudioContext | null = null;
  master: GainNode | null = null; // public: keeps the graph head referenced
  private lane: GainNode | null = null;
  private trackGain: GainNode | null = null; // loudnorm: one static gain per track
  private node: AudioWorkletNode | null = null; // the pitch stage (rubber band)
  private endGain: GainNode | null = null; // the end-of-song fade (below)
  private low: BiquadFilterNode | null = null; // the tone: bass side
  private high: BiquadFilterNode | null = null; // the tone: treble side
  private verbSend: GainNode | null = null; // the reverb's send (Frank 2026-12-23)
  private room: GainNode | null = null; // the room's own headroom (Frank 2026-12-24)
  private el: HTMLAudioElement | null = null; // the song, as a media element
  private srcNode: MediaElementAudioSourceNode | null = null;
  private elGain: GainNode | null = null; // this element's own volume (the crossfade)
  private blob2: Blob | null = null;
  // the bake ratio of the loaded file (1 = the source itself). a tempo bake
  // is already at speed, so the element only stretches the residue and the
  // getters report SONG seconds (Frank 2026-12-28: the bake cache design)
  private bakedAt = 1;
  private bakedAt2 = 1;
  // the crossfade pair (Frank 2026-12-23: "two songs overlapping by x seconds")
  private el2: HTMLAudioElement | null = null; // the incoming, staged silently
  private src2: MediaElementAudioSourceNode | null = null;
  private elGain2: GainNode | null = null;
  private objUrl2: string | null = null;
  private elOut: HTMLAudioElement | null = null; // the outgoing, fading away
  private srcOut: MediaElementAudioSourceNode | null = null;
  private gainOut: GainNode | null = null;
  private objUrlOut: string | null = null;
  private keep: HTMLAudioElement | null = null; // the silent keepalive (below)
  private healTimer = 0;
  private buffer: AudioBuffer | null = null; // the decode, for the tuning vote
  private blob: Blob | null = null;
  private decoding: Promise<AudioBuffer> | null = null;
  private objUrl: string | null = null;

  offset = 0;
  playing = false;
  keySemis = 0;
  is432 = true;
  eqMode: "flat" | "bass" | "treble" = "flat";
  reverbOn = false; // the room toggle (Frank 2026-12-23)
  xfade = 0; // crossfade overlap seconds (0 = off)
  crossing = false;
  outFading = false; // the outgoing's fade knob ramp is scheduled
  onTail: ((remaining: number) => void) | null = null; // the page arms the next song
  onCrossed: (() => void) | null = null; // the walk moved to the incoming
  trackCents: number | null = null; // the source's detected tuning (null = assume 440)
  tempo = 1;
  onEnded: (() => void) | null = null;

  private async ensure(): Promise<void> {
    if (!this.ctx) {
      // 48k pinned (Frank 2026-12-27, hygiene pass): the shelf masters ARE
      // 48k (probed 3/3) and phone output runs 48k - pinning kills the decode
      // resample a device-default rate would insert. falls back free.
      let ctx: AudioContext;
      // latencyHint "playback" = a bigger platform output buffer: the ONLY
      // absorber of late process() calls (Frank 2026-12-28 logs: 200ms stalls
      // from other apps starving the audio thread - the in-worklet ring can't
      // cover those, the device buffer must)
      try { ctx = new AudioContext({ sampleRate: 48000, latencyHint: "playback" }); }
      catch { ctx = new AudioContext({ latencyHint: "playback" }); }
      // rubber band's pitch stage: its worklet, booted from the wasm binary
      await ctx.audioWorklet.addModule(rbProcessorUrl);
      const node = new AudioWorkletNode(ctx, "rb-pitch", {
        numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2],
      });
      // the wasm binary travels to the worklet (worklets can't fetch everywhere)
      fetch("/st/rubberband.wasm")
        .then((r) => r.arrayBuffer())
        .then((b) => node.port.postMessage({ wasm: b }, [b]))
        .catch(() => { /* boot failed - the worklet passes audio through dry */ });
      const master = ctx.createGain();
      master.gain.value = 1; // output level: the fades have their own nodes (endGain/trackGain)
      // the room's headroom lives in its OWN node (Frank 2026-12-24: the 0.7
      // on the master cost every song 3 dB even with the room OFF - "all the
      // songs seem way quieter"). 0.7 only while the room is on; dry playback
      // stays full.
      const room = ctx.createGain();
      room.gain.value = 1;
      master.connect(room);
      room.connect(ctx.destination);
      // the tone (Frank 2026-12-22: "neutral, bass or treble heavy") - two
      // shelves after the pitch/tempo work, so the knob hears the same tilt
      const low = ctx.createBiquadFilter();
      low.type = "lowshelf";
      low.frequency.value = 350;
      const high = ctx.createBiquadFilter();
      high.type = "highshelf";
      high.frequency.value = 2500;
      node.connect(low);
      low.connect(high);
      high.connect(master);
      // the reverb taps the tone stage into its own room (send starts silent)
      const conv = ctx.createConvolver();
      // normalize OFF, and BEFORE the buffer: the spec scales the impulse
      // when `buffer` is SET - flipping normalize after does nothing (caught
      // by the A/B: wet RMS 0.092 vs 0.085 = noise variance, not 30x).
      // the spec's equal-power normalization otherwise scales 2s of noise
      // down ~30x - the room stayed a whisper whatever the send knob said
      // (Frank 2026-12-24: "still doesn't seem working")
      conv.normalize = false;
      conv.buffer = impulse(ctx);
      const verbSend = ctx.createGain();
      verbSend.gain.value = 0;
      verbSend.connect(conv);
      conv.connect(master);
      high.connect(verbSend);
      const lane = ctx.createGain();
      const trackGain = ctx.createGain();
      const endGain = ctx.createGain();
      lane.connect(trackGain);
      trackGain.connect(endGain);
      endGain.connect(node);
      this.ctx = ctx;
      this.master = master;
      this.node = node;
      this.lane = lane;
      this.trackGain = trackGain;
      this.endGain = endGain;
      this.low = low;
      this.high = high;
      this.verbSend = verbSend;
      this.room = room;
      this.attachEl();
      this.attachKeepalive();
      // the knob intents were stored before these nodes existed (setEq/
      // setReverb no-op without them) - apply them at BUILD too, or a saved
      // "reverb on" plays dry on every fresh load (Frank 2026-12-24)
      this.setEq(this.eqMode);
      this.setReverb(this.reverbOn);
    }
    if (this.ctx.state === "suspended") {
      // NOT awaited: without a user gesture chrome leaves resume() pending
      // forever, which stalled the refresh-restore before the title could
      // paint (Frank 2026-12-23) - sound simply starts at the first tap
      void this.ctx.resume();
    }
  }

  // the silent keepalive (Frank 2026-12-22: "next song stops after a few
  // seconds" when tabbed away): chrome suspends the Web Audio engine of a
  // HIDDEN tab shortly after the handoff. a plain looping silent <audio>
  // holds the tab's media rights, and its timeupdate events - which DO fire
  // in background tabs, unlike timers - are our wake channel out there:
  // each tick resumes a suspended context and revives a stalled element.
  private attachKeepalive(): void {
    const keep = document.createElement("audio");
    keep.loop = true;
    keep.setAttribute("playsinline", "");
    keep.style.display = "none";
    keep.src = silenceUrl();
    document.body.appendChild(keep);
    keep.ontimeupdate = () => {
      if (this.ctx && this.ctx.state === "suspended") void this.ctx.resume();
      if (this.playing && this.el && this.el.src && this.el.paused && !this.el.ended) {
        // an OS interruption (a ride alert, a call) pauses our element.
        // resuming IMMEDIATELY overlaps the two sounds and clips - Frank
        // 2026-12-28: "when I got some sound alert... then the sound in the
        // playback was all distorted". give the interruption a few seconds
        // to pass, THEN resume (a real stall just waits a beat longer).
        const now = performance.now();
        if (!this.pauseAt) this.pauseAt = now;
        if (now - this.pauseAt > 3000) {
          this.pauseAt = 0;
          this.healRate(); // interruptions reset rate/preservesPitch platform-side
          void this.el.play().catch(() => {});
        }
      } else this.pauseAt = 0;
      this.tickFade();
      // the crossfade: tell the page the tail is near (it stages the next
      // song), and start the overlap once the next is staged
      const wall = this.duration ? Math.max(0, (this.duration - this.position) / Math.max(0.5, this.tempo)) : 0;
      this.onTail?.(wall);
      if (this.xfade > 0 && this.el2 && wall > 0) {
        // the two knobs shape the gesture independently (Frank 2026-12-30:
        // "a crossfade has the overlap part (e.g. 5 seconds), then the fade
        // part (e.g. 8 seconds) ... so that both buttons have some effect")
        // - the OUTGOING fades over its last `fade` seconds (it may start
        // before the overlap), the INCOMING enters `xfade` seconds before
        // the end and rises over that window. fade 0 = flat overlap (the
        // "sounds mush on top of each other" option).
        if (!this.outFading && this.fadeSec > 0 && wall <= this.fadeSec) {
          this.outFading = true;
          const node = this.crossing ? this.gainOut : this.elGain;
          const g = node ? node.gain : null;
          if (g && this.ctx) {
            const t = this.ctx.currentTime;
            g.cancelScheduledValues(t);
            g.setValueAtTime(g.value, t);
            g.linearRampToValueAtTime(0.0001, t + Math.max(0.05, wall));
          }
        }
        if (!this.crossing && wall <= this.xfade) {
          this.startCrossfade();
        }
      }
    };
    this.keep = keep;
  }

  // one media element PER TRACK: a source node left attached across an
  // end-of-track src swap can go silent on android (Frank 2026-12-22: "plays
  // for maybe 5-10 seconds then stops") - fresh element, fresh source node.
  private attachEl(): void {
    const el = document.createElement("audio");
    el.setAttribute("playsinline", "");
    el.preload = "auto";
    el.style.display = "none";
    // the element's rate must shift pitch like a raw source (the tempo
    // compensation downstream assumes it)
    el.preservesPitch = false;
    (el as HTMLAudioElement & { mozPreservesPitch?: boolean }).mozPreservesPitch = false;
    document.body.appendChild(el);
    const src = this.ctx!.createMediaElementSource(el);
    const g = this.ctx!.createGain();
    src.connect(g);
    g.connect(this.lane!);
    el.onended = () => {
      // only a REAL end chains on - a spurious ended must not advance
      if (this.playing && this.position >= this.duration - 0.5) this.onEnded?.();
    };
    this.el = el;
    this.srcNode = src;
    this.elGain = g;
  }

  private kill(el: HTMLAudioElement | null, src: MediaElementAudioSourceNode | null,
    gain: GainNode | null, url: string | null): void {
    if (!el) return;
    try { el.pause(); } catch { /* already stopped */ }
    el.onended = null;
    el.removeAttribute("src");
    el.load();
    el.remove();
    try { src?.disconnect(); } catch { /* already gone */ }
    try { gain?.disconnect(); } catch { /* already gone */ }
    if (url) URL.revokeObjectURL(url);
  }

  private detachEl(): void {
    this.kill(this.el, this.srcNode, this.elGain, this.objUrl);
    this.el = null;
    this.srcNode = null;
    this.elGain = null;
    this.objUrl = null;
  }

  async load(blob: Blob, play: Blob | null = null, bakedAt = 1): Promise<void> {
    await this.ensure();
    this.detachEl();
    // a crossfade in flight dies with the manual change
    this.kill(this.el2, this.src2, this.elGain2, this.objUrl2);
    this.el2 = this.src2 = this.elGain2 = null;
    this.objUrl2 = null;
    this.bakedAt2 = 1;
    this.crossing = false;
    this.outFading = false;
    this.kill(this.elOut, this.srcOut, this.gainOut, this.objUrlOut);
    this.elOut = this.srcOut = this.gainOut = null;
    this.objUrlOut = null;
    this.crossing = false;
    // clear the worklet's carry-over (old ring frames + rubber band latency)
    // or the new song's audio piles onto the stale backlog, overflows, and
    // the drop-oldest catch-up plays it fast for a few seconds (Frank 2026-12-28)
    this.node?.port.postMessage({ reset: true });
    this.attachEl();
    // blob = the SOURCE (analysis reads it); play = what the element plays
    // (a tempo bake, or null for the source itself)
    this.objUrl = URL.createObjectURL(play ?? blob);
    this.el!.src = this.objUrl;
    this.offset = 0;
    this.blob = blob;
    this.bakedAt = bakedAt;
    this.buffer = null;
    this.decoding = null;
  }

  // hot-swap the playing file at the same song position (Frank 2026-12-29:
  // "when I change bpm up or down... the dot doesn't confirm it's playing a
  // rendered file") - when the knob lands on a cell whose render exists,
  // THAT file is what plays. fresh element + fresh source node (the
  // per-track law: a src swap on an attached node can go silent on
  // android), offset carried in song seconds, and the green dot then names
  // what is actually playing. play = null plays the source itself (the
  // 1.0 cell needs no render).
  swapPlay(play: Blob | null, bakedAt = 1): void {
    if (!this.el || !this.blob || this.crossing || !this.ctx) return;
    const at = this.position;
    const resume = this.playing;
    this.detachEl();
    this.attachEl();
    // clear the worklet carry-over (same reason as load(): stale ring
    // frames would pile onto the new source)
    this.node?.port.postMessage({ reset: true });
    this.objUrl = URL.createObjectURL(play ?? this.blob);
    this.el!.src = this.objUrl;
    this.offset = at;
    this.bakedAt = bakedAt;
    this.diagLog("swap", bakedAt, Math.round(at));
    if (resume) this.play(); // re-seeks to offset / bakedAt and re-tunes
    else this.applyTuning();
  }

  // the crossfade (Frank 2026-12-23): stage the next song silently, then let
  // the two overlap xfade seconds. both ramps are SCHEDULED on the audio
  // thread - they survive a backgrounded tab, like the end fade.
  // drop a staged crossfade incoming - the user unchecked it mid-arm
  // (Frank 2026-12-24: unchecking the next song must skip it even here)
  disarm(): void {
    this.kill(this.el2, this.src2, this.elGain2, this.objUrl2);
    this.el2 = null;
    this.src2 = null;
    this.elGain2 = null;
    this.objUrl2 = null;
  }

  armNext(blob: Blob, play: Blob | null = null, bakedAt = 1): void {
    if (!this.ctx) return;
    this.kill(this.el2, this.src2, this.elGain2, this.objUrl2);
    const el = document.createElement("audio");
    el.setAttribute("playsinline", "");
    el.preload = "auto";
    el.style.display = "none";
    el.preservesPitch = false;
    (el as HTMLAudioElement & { mozPreservesPitch?: boolean }).mozPreservesPitch = false;
    document.body.appendChild(el);
    this.objUrl2 = URL.createObjectURL(play ?? blob);
    el.src = this.objUrl2;
    const src = this.ctx.createMediaElementSource(el);
    const g = this.ctx.createGain();
    g.gain.value = 0.0001;
    src.connect(g);
    g.connect(this.lane!);
    this.el2 = el;
    this.src2 = src;
    this.elGain2 = g;
    this.blob2 = blob;
    this.bakedAt2 = bakedAt;
  }

  startCrossfade(): void {
    if (!this.el2 || !this.ctx || this.crossing) return;
    this.crossing = true;
    // promote the incoming: from this moment it IS the song
    const oldEl = this.el, oldSrc = this.srcNode, oldGain = this.elGain, oldUrl = this.objUrl;
    this.el = this.el2; this.srcNode = this.src2; this.elGain = this.elGain2;
    this.objUrl = this.objUrl2;
    this.blob = this.blob2;
    this.buffer = null;
    this.decoding = null;
    this.el2 = this.src2 = this.elGain2 = null;
    this.objUrl2 = null;
    this.elOut = oldEl; this.srcOut = oldSrc; this.gainOut = oldGain; this.objUrlOut = oldUrl;
    const t = this.ctx.currentTime;
    // the INCOMING rises over the overlap window; the OUTGOING's fade is
    // scheduled by the tick (its own knob - it can start before the overlap)
    const x = Math.max(0.2, this.xfade);
    const inn = this.elGain!.gain;
    inn.cancelScheduledValues(t);
    inn.setValueAtTime(0.0001, t);
    inn.linearRampToValueAtTime(1, t + x);
    oldEl!.onended = () => this.finishOut();
    // the incoming brings its own bake ratio along
    this.bakedAt = this.bakedAt2;
    this.bakedAt2 = 1;
    this.offset = 0;
    this.applyTuning();
    void this.el!.play().catch(() => { /* the watchdog nudges */ });
    this.onCrossed?.();
  }

  private finishOut(): void {
    this.kill(this.elOut, this.srcOut, this.gainOut, this.objUrlOut);
    this.elOut = this.srcOut = this.gainOut = null;
    this.objUrlOut = null;
    this.crossing = false;
    this.outFading = false;
  }

  // the decode, lazily — analysis work never blocks the sound
  // (Frank 2026-12-22: clicking a song "takes like a whole to register")
  bufferForAnalysis(): Promise<AudioBuffer> {
    if (this.buffer) return Promise.resolve(this.buffer);
    if (!this.decoding) {
      const blob = this.blob;
      const ctx = this.ctx;
      if (!blob || !ctx) return Promise.reject(new Error("nothing loaded"));
      this.decoding = blob
        .arrayBuffer()
        .then((ab) => ctx.decodeAudioData(ab))
        .then((b) => {
          this.buffer = b;
          return b;
        })
        .catch((e) => {
          this.decoding = null;
          throw e;
        });
    }
    return this.decoding;
  }

  // warm the audio path inside a user gesture (Frank 2026-12-22, android:
  // once the media element has played once it stays unlocked).
  async unlock(): Promise<void> {
    await this.ensure();
  }

  get duration(): number {
    const d = this.el?.duration;
    // a bake is longer/shorter than the song; × bakedAt reports song seconds
    return d && isFinite(d) ? d * this.bakedAt : this.buffer?.duration ?? 0;
  }

  get position(): number {
    if (!this.el) return 0;
    return this.playing ? Math.min(this.el.currentTime * this.bakedAt, this.duration) : this.offset;
  }

  // what the playbar's dot shows (Frank 2026-12-28): THREE honest states -
  // "baked" ONLY when a pre-render is playing at rate 1.0 (zero resample);
  // "residual" when a bake is loaded but the knob moved off its cell (the
  // element stretches again); "live" when the original is what plays.
  // Frank: "when I shift bpm up and down the green light stays on, it
  // doesn't check if it's actually green" - so it re-checks the rate.
  get playState(): "baked" | "residual" | "live" {
    if (this.bakedAt === 1) return "live";
    return Math.abs(this.tempo / this.bakedAt - 1) < 1e-6 ? "baked" : "residual";
  }
  get playRate(): number {
    return this.tempo / this.bakedAt;
  }

  // diag (Frank 2026-12-28): every corrector seek + rate change, capped ring -
  // the "overflow catchup" family lives here
  private diag: Array<[number, string, number, number]> = [];
  diagLog(kind: string, a: number, b: number): void {
    this.diag.push([performance.now() | 0, kind, a, b]);
    if (this.diag.length > 128) this.diag.shift();
  }

  // probe (Frank 2026-12-28): did the ring drop frames (= audio ran fast to
  // catch up)? reset() clears the counter at every track load, so a clean
  // transition shows dropped: 0.
  ringStats(): Promise<{ dropped: number; backlog: number; events: number[]; diag: Array<[number, string, number, number]>; rate: number; pos: number } | null> {
    return new Promise((res) => {
      const node = this.node;
      if (!node) return res(null);
      const on = (e: MessageEvent): void => {
        const d = (e.data || {}) as { stats?: { dropped: number; backlog: number; events?: number[] } };
        if (!d.stats) return;
        node.port.removeEventListener("message", on);
        res({
          dropped: d.stats.dropped,
          backlog: d.stats.backlog,
          events: d.stats.events ?? [],
          diag: this.diag.slice(-64),
          rate: this.el ? this.el.playbackRate : 0,
          pos: this.el ? this.el.currentTime : 0,
        });
      };
      node.port.addEventListener("message", on);
      node.port.start(); // start() is required or incoming messages never dispatch
      node.port.postMessage("stats");
    });
  }

  // self-heal the element tuning (Frank 2026-12-28: "the music plays fast
  // and... only fixes after I refresh") - an interruption can reset
  // playbackRate/preservesPitch platform-side; every revive and heartbeat
  // re-asserts and LOGS the drift ("heal") so the cause names itself
  private healRate(): void {
    const el = this.el;
    if (!el) return;
    const rate = this.tempo / this.bakedAt;
    if (Math.abs(el.playbackRate - rate) > 1e-6 || el.preservesPitch !== false) {
      this.diagLog("heal", el.playbackRate, rate);
      el.preservesPitch = false;
      (el as HTMLAudioElement & { mozPreservesPitch?: boolean }).mozPreservesPitch = false;
      el.playbackRate = rate;
    }
  }

  private applyTuning(): void {
    if (!this.node) return;
    // auto-432 (roadmap #7): a 432 source shifts 0, a 442 source shifts
    // -39.8c, an unknown source assumes 440 and shifts -31.766c
    const cents = this.keySemis * 100 + (this.is432 ? CENTS_432 - (this.trackCents ?? 0) : 0);
    // the element rate is the residual on top of the bake (tempo / bakedAt;
    // 1.0 when the bake matches exactly) - it pitches things up by its own
    // rate, the worklet divides that back out and adds the key/432 on top
    const rate = this.tempo / this.bakedAt;
    const p = this.node.parameters.get("pitchScale");
    if (p) p.value = Math.pow(2, cents / 1200) / rate;
    if (this.el) {
      const was = this.el.playbackRate;
      this.el.playbackRate = rate;
      if (was !== rate) this.diagLog("rate", was, rate);
    }
    this.onTune?.(); // the dot re-checks on EVERY rate change
  }

  // the playbar dot listens here (Frank 2026-12-28): knob moves must
  // re-test the rate, not trust the last load
  onTune: (() => void) | null = null;
  // when an OS interruption paused us (see attachKeepalive) - resume waits
  private pauseAt = 0;

  play(): void {
    if (!this.el || !this.el.src) return;
    // offset is SONG seconds; the element's clock is the baked file's
    if (Math.abs(this.el.currentTime * this.bakedAt - this.offset) > 0.25) {
      this.diagLog("seek", this.offset, this.el.currentTime * this.bakedAt);
      this.el.currentTime = this.offset / this.bakedAt;
    }
    void this.el.play().catch(() => {
      /* blocked: the watchdog below keeps nudging */
    });
    this.playing = true;
    this.applyTuning();
    this.tickFade();
    if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "playing";
    if (this.keep) void this.keep.play().catch(() => {});
    if (!this.healTimer) {
      // self-heal: "playing" but the element sits paused and not ended = the
      // OS or a gesture hiccup stopped it - nudge it back to life.
      this.healTimer = window.setInterval(() => {
        if (!this.playing || !this.el || !this.el.src) return;
        this.healRate(); // belt: a drift that no revive caught heals here anyway
        if (this.el.paused && !this.el.ended) {
          void this.el.play().catch(() => {});
        }
      }, 1500);
    }
  }

  pause(): void {
    if (this.el) {
      this.offset = this.position;
      this.el.pause();
    }
    this.playing = false;
    // a paused song must not run its armed end-fade on wall-clock time
    if (this.endGain && this.ctx) {
      const g = this.endGain.gain;
      g.cancelScheduledValues(this.ctx.currentTime);
      g.setValueAtTime(1, this.ctx.currentTime);
    }
    // the keepalive keeps running even here - the swap's own pause() lands
    // right in the handoff window the keepalive exists to protect
    if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "paused";
  }

  seek(sec: number): void {
    // don't clamp against an unknown duration - right after load metadata
    // hasn't landed and Math.min(sec, 0) would eat the refresh bookmark
    const d = this.duration;
    this.offset = d ? Math.max(0, Math.min(sec, d)) : Math.max(0, sec);
    if (this.el) {
      // song seconds -> the loaded file's own clock (1:1 when unbaked)
      try { this.el.currentTime = this.offset / this.bakedAt; } catch { /* metadata pending - play() re-seeks */ }
    }
    this.tickFade();
    if (this.playing) {
      void this.el?.play().catch(() => {
        /* blocked: the next tap retries */
      });
    }
  }

  // fade out, act, fade in — "fade in out between songs" (the roadmap's own words)
  async swap(action: () => Promise<void> | void): Promise<void> {
    const lane = this.lane;
    if (lane && this.playing) {
      const t = this.ctx!.currentTime;
      lane.gain.cancelScheduledValues(t);
      lane.gain.setValueAtTime(lane.gain.value, t);
      lane.gain.linearRampToValueAtTime(0.0001, t + 0.5);
      await new Promise((r) => setTimeout(r, 520));
    }
    this.pause();
    await action();
    if (lane) {
      const t = this.ctx!.currentTime;
      lane.gain.cancelScheduledValues(t);
      lane.gain.setValueAtTime(0.0001, t);
      lane.gain.linearRampToValueAtTime(1, t + 0.5);
    }
    this.play();
  }

  // combined-stress guard (Frank 2026-12-27: "keep tempo/key from both being
  // extreme at once") - each axis resamples the audio, so stacked extremes
  // compound the artifacts. budget: |keySemis|/12 + |tempo-1|/0.5 <= 1.5 -
  // either axis alone gets FULL range; only both pegged together gets
  // reined in (key 12 caps tempo at 0.75..1.25, tempo 1.5 caps key at +/-6).
  static readonly STRESS_BUDGET = 1.5;

  setKey(semis: number): void {
    const headroom = Engine.STRESS_BUDGET - Math.abs(this.tempo - 1) / 0.5;
    const cap = Math.max(0, Math.min(12, headroom * 12));
    this.keySemis = Math.max(-cap, Math.min(cap, Math.round(semis)));
    this.applyTuning();
  }
  setTempo(t: number): void {
    // 5% steps live on the +/- buttons and the mix matcher (both land on
    // the grid now); setTempo stays exact so a mid-song residual stretch
    // is never re-quantized behind the matcher's back
    t = Math.max(0.75, Math.min(1.5, t));
    const headroom = Engine.STRESS_BUDGET - Math.abs(this.keySemis) / 12;
    const dev = Math.max(0, Math.min(0.5, headroom * 0.5));
    this.tempo = Math.max(1 - dev, Math.min(1 + dev, t));
    this.applyTuning();
    this.tickFade();
  }
  setTrackCents(c: number | null): void { this.trackCents = c; this.applyTuning(); }

  // loudnorm (static): every track plays at TARGET_LUFS. One number measured
  // at import; attenuation is free, boost capped +6dB.
  static readonly TARGET_LUFS = -20;
  setTrackLufs(lufs: number | null): void {
    if (!this.trackGain) return;
    if (lufs == null) { this.trackGain.gain.value = 1; return; }
    const db = Math.min(Engine.TARGET_LUFS - lufs, 6);
    this.trackGain.gain.value = Math.pow(10, db / 20);
  }
  set432(on: boolean): void { this.is432 = on; this.applyTuning(); }

  // the tone knob: flat / bass / treble
  setEq(mode: "flat" | "bass" | "treble"): void {
    this.eqMode = mode;
    if (!this.low || !this.high || !this.ctx) return;
    const t = this.ctx.currentTime;
    // Frank 2026-12-24: "barely notice it" - 10dB shelves (was 6) with a
    // deeper counter-cut, and the corners sit where phone speakers carry
    // real energy (350 / 2500, was 250 / 3200)
    this.low.gain.setTargetAtTime(mode === "bass" ? 10 : mode === "treble" ? -4 : 0, t, 0.05);
    this.high.gain.setTargetAtTime(mode === "treble" ? 10 : mode === "bass" ? -4 : 0, t, 0.05);
  }

  // the room knob (Frank 2026-12-23: "reverb toggle") - dry stays intact;
  // the send rides its own gain so the toggle fades instead of clicking
  setReverb(on: boolean): void {
    this.reverbOn = on;
    if (!this.verbSend || !this.ctx) return;
    // 0.5 send (Frank 2026-12-27: "reverb toned down slightly", was 0.7)
    this.verbSend.gain.setTargetAtTime(on ? 0.5 : 0, this.ctx.currentTime, 0.08);
    // headroom only where the wet sum can clip - the room node, never the master
    if (this.room) this.room.gain.setTargetAtTime(on ? 0.7 : 1, this.ctx.currentTime, 0.08);
  }

  // the end-of-song fade (Frank 2026-12-22: "fade out in between songs").
  // the tail ramp is SCHEDULED on the audio thread - ramps survive background
  // tabs where timers and rAF don't (tonight's own lesson). the swap's fade-in
  // lifts the next song.
  fadeEnabled = true; // the toggle (Frank 2026-12-22)
  fadeSec = 4; // seconds (Frank 2026-12-23: "possible to set seconds for it")
  tickFade(): void {
    // a crossfade already handles song-to-song (Frank 2026-12-23) - the end
    // fade only runs when the songs do not overlap
    if (!this.fadeEnabled || this.xfade > 0) return;
    if (!this.ctx || !this.endGain || !this.el || !this.el.src) return;
    const d = this.duration;
    const p = this.position;
    if (!d || !isFinite(d) || d <= 0) return;
    const wall = Math.max(0, (d - p) / Math.max(0.5, this.tempo));
    const t = this.ctx.currentTime;
    const g = this.endGain.gain;
    if (wall > this.fadeSec + 0.75) {
      // outside the window: lay the tail ramp down, untouched until needed
      g.cancelScheduledValues(t);
      g.setValueAtTime(1, t);
      g.setValueAtTime(1, t + wall - this.fadeSec);
      g.linearRampToValueAtTime(0.0001, t + wall);
    } else {
      // inside the window (or a seek landed here): fade over what is left
      g.cancelScheduledValues(t);
      g.setValueAtTime(Math.max(0.0001, Math.min(1, wall / this.fadeSec)), t);
      g.linearRampToValueAtTime(0.0001, t + wall);
    }
  }

  // turning the fade OFF disarms a ramp that is already scheduled
  stopFade(): void {
    if (!this.ctx || !this.endGain) return;
    const g = this.endGain.gain;
    const t = this.ctx.currentTime;
    g.cancelScheduledValues(t);
    g.setValueAtTime(1, t);
  }
}