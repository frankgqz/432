import { SoundTouchNode } from "@soundtouchjs/audio-worklet";
import processorUrl from "@soundtouchjs/audio-worklet/processor?url";

// The engine (Frank 2026-11-18): time-stretch from day one — pitch and tempo
// travel independently. 432 = the pitch side (A=432 ≈ −31.77 cents), ±bpm =
// the tempo side (source rate + node rate move together = pitch compensated).
const CENTS_432 = -31.766;

export class Engine {
  private ctx: AudioContext | null = null;
  master: GainNode | null = null; // public: keeps the graph head referenced
  private lane: GainNode | null = null;
  private trackGain: GainNode | null = null; // loudnorm: one static gain per track
  private node: SoundTouchNode | null = null;
  private src: AudioBufferSourceNode | null = null;
  private buffer: AudioBuffer | null = null;
  private startedAt = 0;

  offset = 0;
  playing = false;
  keySemis = 0;
  is432 = true;
  trackCents: number | null = null; // the source's detected tuning (null = assume 440)
  tempo = 1;
  onEnded: (() => void) | null = null;

  private async ensure(): Promise<void> {
    if (!this.ctx) {
      const ctx = new AudioContext();
      await SoundTouchNode.register(ctx, processorUrl);
      const master = ctx.createGain();
      // iOS suspends pure Web Audio when the tab is minimized - a real
      // <audio> element fed by a media stream keeps the session alive and
      // grants lock-screen controls (Frank 2026-12-22: "playback with the
      // tab minimized on phone"). fallback = the plain direct output.
      const bridge = document.createElement("audio");
      bridge.setAttribute("playsinline", "");
      bridge.style.display = "none";
      const dest = ctx.createMediaStreamDestination();
      master.connect(dest);
      bridge.srcObject = dest.stream;
      document.body.appendChild(bridge);
      void bridge.play().catch(() => master.connect(ctx.destination));
      const node = new SoundTouchNode({ context: ctx });
      node.connect(master);
      const lane = ctx.createGain();
      const trackGain = ctx.createGain();
      lane.connect(trackGain);
      trackGain.connect(node);
      this.ctx = ctx; this.master = master; this.node = node; this.lane = lane; this.trackGain = trackGain;
    }
    if (this.ctx.state === "suspended") await this.ctx.resume();
  }

  async load(blob: Blob): Promise<void> {
    await this.ensure();
    this.buffer = await this.ctx!.decodeAudioData(await blob.arrayBuffer());
    this.offset = 0;
  }

  // warm the audio path inside a user gesture (Frank 2026-12-22, android:
  // the bridge's play() was losing the gesture race and falling back to raw
  // Web Audio, which the screen lock suspends). once the media element has
  // played once it stays unlocked.
  async unlock(): Promise<void> {
    await this.ensure();
  }

  get duration(): number { return this.buffer?.duration ?? 0; }

  // the decoded buffer, for the tuning vote at play time
  bufferForAnalysis(): AudioBuffer {
    if (!this.buffer) throw new Error("nothing loaded");
    return this.buffer;
  }

  get position(): number {
    if (!this.ctx || !this.buffer) return 0;
    const wall = this.playing ? this.ctx.currentTime - this.startedAt : 0;
    return Math.min(this.offset + wall * this.tempo, this.duration);
  }

  private applyTuning(): void {
    if (!this.node) return;
    // auto-432 (roadmap #7): a 432 source shifts 0, a 442 source shifts
    // -39.8c, an unknown source assumes 440 and shifts -31.766c
    const cents = this.keySemis * 100 + (this.is432 ? CENTS_432 - (this.trackCents ?? 0) : 0);
    this.node.pitch.value = Math.pow(2, cents / 1200);
    this.node.playbackRate.value = this.tempo;
  }

  private stopSource(): void {
    if (this.src) {
      this.src.onended = null;
      try { this.src.stop(); } catch { /* already stopped */ }
      this.src.disconnect();
      this.src = null;
    }
  }

  play(): void {
    if (!this.ctx || !this.buffer) return;
    this.stopSource();
    const src = this.ctx.createBufferSource();
    src.buffer = this.buffer;
    src.playbackRate.value = this.tempo;
    src.connect(this.lane!);
    src.onended = () => {
      if (this.playing && this.position >= this.duration - 0.3) this.onEnded?.();
    };
    src.start(0, this.offset);
    this.src = src;
    this.startedAt = this.ctx.currentTime;
    this.playing = true;
    this.applyTuning();
  }

  pause(): void {
    this.offset = this.position;
    this.stopSource();
    this.playing = false;
  }

  seek(sec: number): void {
    this.offset = Math.max(0, Math.min(sec, this.duration));
    if (this.playing) this.play();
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
    this.tempo = Math.max(0.75, Math.min(1.5, t));
    if (this.src) this.src.playbackRate.value = this.tempo;
    this.applyTuning();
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
}
