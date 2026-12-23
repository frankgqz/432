import { SoundTouchNode } from "@soundtouchjs/audio-worklet";
import processorUrl from "@soundtouchjs/audio-worklet/processor?url";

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
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 2.4);
  }
  return buf;
}

export class Engine {
  private ctx: AudioContext | null = null;
  master: GainNode | null = null; // public: keeps the graph head referenced
  private lane: GainNode | null = null;
  private trackGain: GainNode | null = null; // loudnorm: one static gain per track
  private node: SoundTouchNode | null = null;
  private endGain: GainNode | null = null; // the end-of-song fade (below)
  private low: BiquadFilterNode | null = null; // the tone: bass side
  private high: BiquadFilterNode | null = null; // the tone: treble side
  private conv: ConvolverNode | null = null; // the reverb's room (Frank 2026-12-23)
  private verbSend: GainNode | null = null;
  private el: HTMLAudioElement | null = null; // the song, as a media element
  private srcNode: MediaElementAudioSourceNode | null = null;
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
  trackCents: number | null = null; // the source's detected tuning (null = assume 440)
  tempo = 1;
  onEnded: (() => void) | null = null;

  private async ensure(): Promise<void> {
    if (!this.ctx) {
      const ctx = new AudioContext();
      await SoundTouchNode.register(ctx, processorUrl);
      const master = ctx.createGain();
      master.connect(ctx.destination);
      const node = new SoundTouchNode({ context: ctx });
      // the tone (Frank 2026-12-22: "neutral, bass or treble heavy") - two
      // shelves after the pitch/tempo work, so the knob hears the same tilt
      const low = ctx.createBiquadFilter();
      low.type = "lowshelf";
      low.frequency.value = 250;
      const high = ctx.createBiquadFilter();
      high.type = "highshelf";
      high.frequency.value = 3200;
      node.connect(low);
      low.connect(high);
      high.connect(master);
      // the reverb taps the tone stage into its own room (send starts silent)
      const conv = ctx.createConvolver();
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
      this.conv = conv;
      this.verbSend = verbSend;
      this.attachEl();
      this.attachKeepalive();
    }
    if (this.ctx.state === "suspended") await this.ctx.resume();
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
        void this.el.play().catch(() => {});
      }
      this.tickFade();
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
    src.connect(this.lane!);
    el.onended = () => {
      // only a REAL end chains on - a spurious ended must not advance
      if (this.playing && this.position >= this.duration - 0.5) this.onEnded?.();
    };
    this.el = el;
    this.srcNode = src;
  }

  private detachEl(): void {
    if (!this.el) return;
    try { this.el.pause(); } catch { /* already stopped */ }
    this.el.onended = null;
    this.el.removeAttribute("src");
    this.el.load();
    this.el.remove();
    try { this.srcNode?.disconnect(); } catch { /* already gone */ }
    this.el = null;
    this.srcNode = null;
  }

  async load(blob: Blob): Promise<void> {
    await this.ensure();
    this.detachEl();
    this.attachEl();
    if (this.objUrl) URL.revokeObjectURL(this.objUrl);
    this.objUrl = URL.createObjectURL(blob);
    this.el!.src = this.objUrl;
    this.offset = 0;
    this.blob = blob;
    this.buffer = null;
    this.decoding = null;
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
    return d && isFinite(d) ? d : this.buffer?.duration ?? 0;
  }

  get position(): number {
    if (!this.el) return 0;
    return this.playing ? Math.min(this.el.currentTime, this.duration) : this.offset;
  }

  private applyTuning(): void {
    if (!this.node) return;
    // auto-432 (roadmap #7): a 432 source shifts 0, a 442 source shifts
    // -39.8c, an unknown source assumes 440 and shifts -31.766c
    const cents = this.keySemis * 100 + (this.is432 ? CENTS_432 - (this.trackCents ?? 0) : 0);
    this.node.pitch.value = Math.pow(2, cents / 1200);
    this.node.playbackRate.value = this.tempo;
    if (this.el) this.el.playbackRate = this.tempo;
  }

  play(): void {
    if (!this.el || !this.el.src) return;
    if (Math.abs(this.el.currentTime - this.offset) > 0.25) this.el.currentTime = this.offset;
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
        if (this.playing && this.el && this.el.src && this.el.paused && !this.el.ended) {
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
    this.offset = Math.max(0, Math.min(sec, this.duration));
    if (this.el) this.el.currentTime = this.offset;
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

  setKey(semis: number): void { this.keySemis = Math.max(-12, Math.min(12, semis)); this.applyTuning(); }
  setTempo(t: number): void {
    // 1/16 steps (Frank 2026-12-22: "6.25% up and down from 100%")
    this.tempo = Math.round(Math.max(0.75, Math.min(1.5, t)) * 16) / 16;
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
    this.low.gain.setTargetAtTime(mode === "bass" ? 6 : mode === "treble" ? -2 : 0, t, 0.05);
    this.high.gain.setTargetAtTime(mode === "treble" ? 6 : mode === "bass" ? -2 : 0, t, 0.05);
  }

  // the room knob (Frank 2026-12-23: "reverb toggle") - dry stays intact;
  // the send rides its own gain so the toggle fades instead of clicking
  setReverb(on: boolean): void {
    this.reverbOn = on;
    if (!this.verbSend || !this.ctx) return;
    this.verbSend.gain.setTargetAtTime(on ? 0.4 : 0, this.ctx.currentTime, 0.08);
  }

  // the end-of-song fade (Frank 2026-12-22: "fade out in between songs").
  // the tail ramp is SCHEDULED on the audio thread - ramps survive background
  // tabs where timers and rAF don't (tonight's own lesson). the swap's fade-in
  // lifts the next song.
  static readonly FADE_OUT = 4;
  fadeEnabled = true; // the toggle (Frank 2026-12-22)
  tickFade(): void {
    if (!this.fadeEnabled) return;
    if (!this.ctx || !this.endGain || !this.el || !this.el.src) return;
    const d = this.duration;
    const p = this.position;
    if (!d || !isFinite(d) || d <= 0) return;
    const wall = Math.max(0, (d - p) / Math.max(0.5, this.tempo));
    const t = this.ctx.currentTime;
    const g = this.endGain.gain;
    if (wall > Engine.FADE_OUT + 0.75) {
      // outside the window: lay the tail ramp down, untouched until needed
      g.cancelScheduledValues(t);
      g.setValueAtTime(1, t);
      g.setValueAtTime(1, t + wall - Engine.FADE_OUT);
      g.linearRampToValueAtTime(0.0001, t + wall);
    } else {
      // inside the window (or a seek landed here): fade over what is left
      g.cancelScheduledValues(t);
      g.setValueAtTime(Math.max(0.0001, Math.min(1, wall / Engine.FADE_OUT)), t);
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