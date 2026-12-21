import type { ViewMode } from '@/types/index.js';

type AmbientProfile = {
  droneHz: number;
  textureHz: number;
  noiseCutoffHz: number;
  textureGain: number;
};

const AUDIO_MUTED_STORAGE_KEY = 'gz.audio.muted';
/** How long to wait for a context to reach `running` before calling it unavailable. */
const AUDIO_RESUME_TIMEOUT_MS = 1500;

export const AUDIO_NO_SUPPORT_REASON = 'Web Audio is not supported in this browser.';
export const AUDIO_NO_DEVICE_REASON =
  'No audio output device is available (or the browser blocked audio).';

/** Called when an enable attempt cannot produce sound; `reason` is user-facing. */
export type AudioUnavailableListener = (reason: string) => void;
const AMBIENT_PROFILES: Record<ViewMode, AmbientProfile> = {
  'horizon-720': { droneHz: 58, textureHz: 0.11, noiseCutoffHz: 420, textureGain: 0.18 },
  god: { droneHz: 54, textureHz: 0.08, noiseCutoffHz: 380, textureGain: 0.16 },
  'sat-pov': { droneHz: 76, textureHz: 0.22, noiseCutoffHz: 620, textureGain: 0.24 },
  ground: { droneHz: 66, textureHz: 0.16, noiseCutoffHz: 1100, textureGain: 0.28 },
  moon: { droneHz: 49, textureHz: 0.06, noiseCutoffHz: 260, textureGain: 0.14 },
  skyline: { droneHz: 62, textureHz: 0.14, noiseCutoffHz: 900, textureGain: 0.24 },
};

/** Analyser bands Sky Strips' BEAT pattern reads, Hz. */
export const AUDIO_BASS_BAND_HZ: readonly [number, number] = [20, 150];
export const AUDIO_PRESENCE_BAND_HZ: readonly [number, number] = [2000, 5000];

export interface AudioBands {
  /** 0..1 mean level of the bass band. */
  bass: number;
  /** 0..1 mean level of the presence band. */
  presence: number;
}

/**
 * Mean of `getByteFrequencyData` bins whose centre frequency falls inside each
 * band, normalised to 0..1. Plain FFT bins — no beat-detection library.
 */
export function bandLevels(
  bins: ArrayLike<number>,
  sampleRate: number,
  fftSize: number,
): AudioBands {
  const hzPerBin = sampleRate / fftSize;
  const mean = ([lo, hi]: readonly [number, number]): number => {
    const first = Math.max(0, Math.ceil(lo / hzPerBin));
    const last = Math.min(bins.length - 1, Math.floor(hi / hzPerBin));
    if (last < first) return 0;
    let sum = 0;
    for (let i = first; i <= last; i++) sum += bins[i];
    return sum / ((last - first + 1) * 255);
  };
  return { bass: mean(AUDIO_BASS_BAND_HZ), presence: mean(AUDIO_PRESENCE_BAND_HZ) };
}

/**
 * Procedural audio engine for ambient layers and interaction/UI cues.
 * Safe by default: muted until user enables audio and a user gesture unlocks AudioContext.
 */
export class AudioEngine {
  private audioContext: AudioContext | null = null;
  private unlocked = false;
  private initializing = false;
  private muted = true;
  private currentMode: ViewMode = 'horizon-720';

  private masterGain: GainNode | null = null;
  private ambientGain: GainNode | null = null;
  private uiGain: GainNode | null = null;
  private interactionGain: GainNode | null = null;
  private analyser: AnalyserNode | null = null;
  private analyserBins: Uint8Array<ArrayBuffer> | null = null;

  private ambientLayers = new Map<ViewMode, GainNode>();
  private ambientSources: AudioScheduledSourceNode[] = [];
  private textureLfoByMode = new Map<ViewMode, OscillatorNode>();

  private unavailableListener: AudioUnavailableListener | null = null;

  constructor() {
    this.muted = this.loadMutedPreference();
  }

  /** Be told when audio cannot start (no API, no device, blocked). */
  onUnavailable(listener: AudioUnavailableListener | null): void {
    this.unavailableListener = listener;
  }

  /**
   * Back to muted without touching the saved preference (a missing device is
   * transient and must not turn audio off on a machine that has one), then tell
   * the UI so it cannot keep claiming AUDIO ON.
   */
  private reportUnavailable(reason: string): void {
    this.muted = true;
    this.unlocked = false;
    this.unavailableListener?.(reason);
  }

  private ensureContext(): AudioContext | string {
    if (this.audioContext) return this.audioContext;
    const Ctor: typeof AudioContext | undefined =
      typeof AudioContext !== 'undefined'
        ? AudioContext
        : (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return AUDIO_NO_SUPPORT_REASON;
    try {
      const ctx = new Ctor({ latencyHint: 'interactive' });
      this.setupGraph(ctx);
      this.audioContext = ctx;
      return ctx;
    } catch {
      return AUDIO_NO_DEVICE_REASON;
    }
  }

  /** `resume()` can stay pending forever with no output device, so bound the wait. */
  private async resumeBounded(ctx: AudioContext): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        ctx.resume(),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, AUDIO_RESUME_TIMEOUT_MS);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  isMuted(): boolean {
    return this.muted;
  }

  /**
   * `explicit` is true when the user just asked for audio (a click). Only then is
   * "still not running" reported: from passive activity it is the normal
   * autoplay-policy wait and stays silent.
   */
  async unlock(explicit = false): Promise<void> {
    if (this.unlocked || this.muted || this.initializing) return;
    this.initializing = true;

    let failure: string | null = null;
    try {
      const ctx = this.ensureContext();
      if (typeof ctx === 'string') {
        failure = ctx;
      } else {
        if (ctx.state !== 'running') {
          await this.resumeBounded(ctx);
        }
        this.unlocked = ctx.state === 'running';
        if (this.unlocked) {
          this.applyMutedState(false);
          this.applyAmbientMode(this.currentMode, false);
        } else if (explicit) {
          failure = AUDIO_NO_DEVICE_REASON;
        }
      }
    } catch {
      failure = AUDIO_NO_DEVICE_REASON;
    } finally {
      this.initializing = false;
    }
    if (failure) this.reportUnavailable(failure);
  }

  async setMuted(muted: boolean): Promise<void> {
    this.muted = muted;
    this.saveMutedPreference(muted);

    if (muted) {
      this.applyMutedState(true);
      return;
    }

    if (!this.unlocked) {
      await this.unlock(true);
      return;
    }

    if (this.audioContext && this.audioContext.state !== 'running') {
      try {
        await this.resumeBounded(this.audioContext);
      } catch {
        this.reportUnavailable(AUDIO_NO_DEVICE_REASON);
        return;
      }
      // `state` is mutated by the resume above; re-read it through a method so
      // TypeScript does not keep the narrowed pre-resume value.
      if (!this.canPlayState(this.audioContext)) {
        this.reportUnavailable(AUDIO_NO_DEVICE_REASON);
        return;
      }
    }

    this.applyMutedState(false);
  }

  setViewMode(mode: ViewMode): void {
    this.currentMode = mode;
    this.applyAmbientMode(mode, true);
  }

  playButtonTick(): void {
    this.playTick(this.uiGain, 900, 0.018, 0.0009);
  }

  playCaptureToggle(started: boolean): void {
    if (!this.canPlay()) return;
    const base = started ? 420 : 360;
    const second = started ? 560 : 300;
    this.playTick(this.uiGain, base, 0.12, 0.02);
    this.playTick(this.uiGain, second, 0.12, 0.03);
  }

  playPatternChange(mode: number): void {
    if (!this.canPlay()) return;
    const hue = [840, 990, 760][mode] ?? 900;
    this.playTick(this.interactionGain, hue, 0.04, 0.0012);
    this.playTick(this.interactionGain, hue * 1.33, 0.03, 0.02);
  }

  /** Soft cue when a Light Brush stroke starts. */
  playBrushStroke(): void {
    if (!this.canPlay()) return;
    this.playTick(this.interactionGain, 660, 0.05, 0.0012);
  }

  playModeWhoosh(): void {
    if (!this.canPlay()) return;
    const ctx = this.audioContext!;
    const noise = this.createNoiseSource(ctx, 0.16);
    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.Q.value = 0.8;
    filter.frequency.setValueAtTime(300, ctx.currentTime);
    filter.frequency.exponentialRampToValueAtTime(1400, ctx.currentTime + 0.24);

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0, ctx.currentTime);
    gain.gain.linearRampToValueAtTime(0.12, ctx.currentTime + 0.03);
    gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.24);

    noise.connect(filter);
    filter.connect(gain);
    gain.connect(this.interactionGain!);
    noise.start();
    noise.stop(ctx.currentTime + 0.25);
    noise.onended = () => {
      noise.disconnect();
      filter.disconnect();
      gain.disconnect();
    };
  }

  playFocusChime(altitudeKm: number): void {
    if (!this.canPlay()) return;
    const normalized = Math.max(0, Math.min(1, (altitudeKm - 250) / 1100));
    const baseHz = 520 + normalized * 220;
    this.playTick(this.interactionGain, baseHz, 0.06, 0.0014);
    this.playTick(this.interactionGain, baseHz * 1.5, 0.04, 0.032);
  }

  destroy(): void {
    for (const src of this.ambientSources) {
      try {
        src.stop();
      } catch {
        /* node may already be stopped */
      }
      src.disconnect();
    }
    this.ambientSources = [];

    for (const lfo of this.textureLfoByMode.values()) {
      try {
        lfo.stop();
      } catch {
        /* node may already be stopped */
      }
      lfo.disconnect();
    }
    this.textureLfoByMode.clear();
    this.ambientLayers.clear();

    this.masterGain?.disconnect();
    this.ambientGain?.disconnect();
    this.uiGain?.disconnect();
    this.interactionGain?.disconnect();
    this.analyser?.disconnect();
    this.analyser = null;
    this.analyserBins = null;

    void this.audioContext?.close().catch(() => undefined);
    this.audioContext = null;
    this.unlocked = false;
  }

  /**
   * Bass / presence levels of what is playing, or null while muted, locked or
   * suspended — callers treat null as silence.
   */
  getBands(): AudioBands | null {
    if (!this.canPlay() || !this.analyser || !this.analyserBins || !this.audioContext) return null;
    this.analyser.getByteFrequencyData(this.analyserBins);
    return bandLevels(this.analyserBins, this.audioContext.sampleRate, this.analyser.fftSize);
  }

  private canPlayState(ctx: AudioContext): boolean {
    return ctx.state === 'running';
  }

  private canPlay(): boolean {
    return (
      !this.muted && this.unlocked && !!this.audioContext && this.audioContext.state === 'running'
    );
  }

  private setupGraph(ctx: AudioContext): void {
    const master = ctx.createGain();
    const ambient = ctx.createGain();
    const ui = ctx.createGain();
    const interaction = ctx.createGain();

    master.gain.value = 0.0;
    ambient.gain.value = 0.2;
    ui.gain.value = 0.3;
    interaction.gain.value = 0.35;

    ambient.connect(master);
    ui.connect(master);
    interaction.connect(master);
    master.connect(ctx.destination);

    // Read-only tap after the master gain, for Sky Strips' BEAT pattern.
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    analyser.smoothingTimeConstant = 0.8;
    master.connect(analyser);
    this.analyser = analyser;
    this.analyserBins = new Uint8Array(analyser.frequencyBinCount);

    this.masterGain = master;
    this.ambientGain = ambient;
    this.uiGain = ui;
    this.interactionGain = interaction;

    this.createAmbientLayers(ctx);
  }

  private createAmbientLayers(ctx: AudioContext): void {
    for (const mode of Object.keys(AMBIENT_PROFILES) as ViewMode[]) {
      const profile = AMBIENT_PROFILES[mode];
      const modeGain = ctx.createGain();
      modeGain.gain.value = 0;
      modeGain.connect(this.ambientGain!);
      this.ambientLayers.set(mode, modeGain);

      const drone = ctx.createOscillator();
      drone.type = 'triangle';
      drone.frequency.value = profile.droneHz;
      const droneGain = ctx.createGain();
      droneGain.gain.value = 0.03;
      drone.connect(droneGain);
      droneGain.connect(modeGain);
      drone.start();
      this.ambientSources.push(drone);

      const texture = ctx.createOscillator();
      texture.type = 'sine';
      texture.frequency.value = profile.droneHz * 2.01;
      const textureGain = ctx.createGain();
      textureGain.gain.value = profile.textureGain * 0.015;
      const lfo = ctx.createOscillator();
      lfo.type = 'sine';
      lfo.frequency.value = profile.textureHz;
      const lfoDepth = ctx.createGain();
      lfoDepth.gain.value = profile.textureGain * 0.012;
      lfo.connect(lfoDepth);
      lfoDepth.connect(textureGain.gain);
      texture.connect(textureGain);
      textureGain.connect(modeGain);
      texture.start();
      lfo.start();
      this.ambientSources.push(texture);
      this.textureLfoByMode.set(mode, lfo);

      const noise = this.createNoiseSource(ctx, 2.2);
      const noiseFilter = ctx.createBiquadFilter();
      noiseFilter.type = 'lowpass';
      noiseFilter.frequency.value = profile.noiseCutoffHz;
      const noiseGain = ctx.createGain();
      noiseGain.gain.value = 0.01;
      noise.connect(noiseFilter);
      noiseFilter.connect(noiseGain);
      noiseGain.connect(modeGain);
      noise.start();
      this.ambientSources.push(noise);
    }
  }

  private applyAmbientMode(mode: ViewMode, smooth: boolean): void {
    if (!this.canPlay() || !this.audioContext) return;
    const now = this.audioContext.currentTime;
    const tau = smooth ? 0.45 : 0.14;
    for (const [layerMode, gainNode] of this.ambientLayers) {
      const target = layerMode === mode ? 1.0 : 0.0;
      gainNode.gain.cancelScheduledValues(now);
      gainNode.gain.setTargetAtTime(target, now, tau);
    }
  }

  private applyMutedState(muted: boolean): void {
    if (!this.audioContext || !this.masterGain) return;
    const now = this.audioContext.currentTime;

    if (muted) {
      this.masterGain.gain.cancelScheduledValues(now);
      this.masterGain.gain.setTargetAtTime(0.0, now, 0.03);
      void this.audioContext.suspend().catch(() => undefined);
      return;
    }

    if (this.audioContext.state !== 'running') return;
    this.masterGain.gain.cancelScheduledValues(now);
    this.masterGain.gain.setTargetAtTime(0.7, now, 0.12);
  }

  private playTick(
    targetGain: GainNode | null,
    frequencyHz: number,
    duration: number,
    delay: number,
  ): void {
    if (!this.canPlay() || !targetGain || !this.audioContext) return;
    const ctx = this.audioContext;
    const now = ctx.currentTime + Math.max(0, delay);
    const osc = ctx.createOscillator();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(frequencyHz, now);
    osc.frequency.exponentialRampToValueAtTime(frequencyHz * 0.96, now + duration);

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.08, now + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);

    osc.connect(gain);
    gain.connect(targetGain);
    osc.start(now);
    osc.stop(now + duration + 0.01);
    osc.onended = () => {
      osc.disconnect();
      gain.disconnect();
    };
  }

  private createNoiseSource(ctx: AudioContext, durationSec: number): AudioBufferSourceNode {
    const length = Math.max(1, Math.floor(ctx.sampleRate * durationSec));
    const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < data.length; i++) {
      data[i] = (Math.random() * 2 - 1) * 0.5;
    }
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = true;
    return source;
  }

  private loadMutedPreference(): boolean {
    try {
      const raw = localStorage.getItem(AUDIO_MUTED_STORAGE_KEY);
      if (raw === null) return true;
      return raw === 'true';
    } catch {
      return true;
    }
  }

  private saveMutedPreference(muted: boolean): void {
    try {
      localStorage.setItem(AUDIO_MUTED_STORAGE_KEY, muted ? 'true' : 'false');
    } catch {
      // Ignore persistence failures.
    }
  }
}
