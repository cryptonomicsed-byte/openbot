import { EchoCanceller, type EchoCancellerOptions } from "./echo-canceller";
import { FRAME_MS, MIC_SAMPLE_RATE, rms } from "./pcm";

export interface TurnDetectorOptions {
  readonly sampleRate: number;
  readonly threshold: number;
  readonly prefixPaddingMs: number;
  readonly silenceDurationMs: number;
  readonly minSpeechMs: number;
  readonly maxUtteranceMs: number;
  readonly playbackBoost: number;
  readonly playbackOnsetFrames: number;
}

export const DEFAULT_TURN_DETECTOR: TurnDetectorOptions = {
  sampleRate: MIC_SAMPLE_RATE,
  threshold: 0.5,
  prefixPaddingMs: 300,
  silenceDurationMs: 500,
  minSpeechMs: 200,
  maxUtteranceMs: 30_000,
  playbackBoost: 0.2,
  playbackOnsetFrames: 4,
};

export type TurnEvent =
  | { readonly type: "speech-started"; readonly atMs: number; readonly bargeIn: boolean }
  | {
      readonly type: "speech-stopped";
      readonly atMs: number;
      readonly speechMs: number;
      readonly energy: number;
      readonly audio: Float32Array;
    };

const QUIET_ONSET_FRAMES = 2;

export class TurnDetector {
  readonly #options: TurnDetectorOptions;
  readonly #frameSamples: number;
  readonly #prefixFrames: number;
  #carry: Float32Array = new Float32Array(0);
  #prefix: Float32Array[] = [];
  #utterance: Float32Array[] = [];
  #speaking = false;
  #onsetFrames = 0;
  #silenceMs = 0;
  #speechMs = 0;
  #energySum = 0;
  #elapsedMs = 0;
  #noiseFloor = 0.004;

  constructor(options: Partial<TurnDetectorOptions> = {}) {
    this.#options = { ...DEFAULT_TURN_DETECTOR, ...options };
    this.#frameSamples = Math.round((this.#options.sampleRate * FRAME_MS) / 1000);
    this.#prefixFrames = Math.max(1, Math.round(this.#options.prefixPaddingMs / FRAME_MS));
  }

  get speaking(): boolean {
    return this.#speaking;
  }

  get minSpeechMs(): number {
    return this.#options.minSpeechMs;
  }

  push(samples: Float32Array, playbackActive: boolean): TurnEvent[] {
    const events: TurnEvent[] = [];
    const buffer = new Float32Array(this.#carry.length + samples.length);
    buffer.set(this.#carry);
    buffer.set(samples, this.#carry.length);
    let offset = 0;
    while (offset + this.#frameSamples <= buffer.length) {
      this.#frame(buffer.subarray(offset, offset + this.#frameSamples), playbackActive, events);
      offset += this.#frameSamples;
    }
    this.#carry = buffer.slice(offset);
    return events;
  }

  reset(): void {
    this.#carry = new Float32Array(0);
    this.#endTurn();
  }

  #openThreshold(playbackActive: boolean): number {
    const threshold = Math.min(
      1,
      Math.max(0, this.#options.threshold + (playbackActive ? this.#options.playbackBoost : 0)),
    );
    return Math.max(0.005 + threshold * 0.02, this.#noiseFloor * (2.5 + threshold * 7));
  }

  #frame(frame: Float32Array, playbackActive: boolean, events: TurnEvent[]): void {
    this.#elapsedMs += FRAME_MS;
    const level = rms(frame);
    const open = this.#openThreshold(playbackActive);
    if (!this.#speaking) {
      this.#prefix.push(frame.slice());
      if (this.#prefix.length > this.#prefixFrames) this.#prefix.shift();
      if (level <= open) {
        this.#noiseFloor = Math.min(0.05, Math.max(0.0005, this.#noiseFloor * 0.95 + level * 0.05));
        this.#onsetFrames = 0;
        return;
      }
      this.#onsetFrames += 1;
      const needed = playbackActive ? this.#options.playbackOnsetFrames : QUIET_ONSET_FRAMES;
      if (this.#onsetFrames < needed) return;
      this.#speaking = true;
      this.#speechMs = FRAME_MS * needed;
      this.#energySum = level * needed;
      this.#silenceMs = 0;
      this.#onsetFrames = 0;
      this.#utterance = [...this.#prefix];
      this.#prefix = [];
      events.push({ type: "speech-started", atMs: this.#elapsedMs, bargeIn: playbackActive });
      return;
    }
    this.#utterance.push(frame.slice());
    if (level > open * 0.6) {
      this.#silenceMs = 0;
      this.#speechMs += FRAME_MS;
      this.#energySum += level;
    } else this.#silenceMs += FRAME_MS;
    const utteranceMs = this.#utterance.length * FRAME_MS;
    if (this.#silenceMs < this.#options.silenceDurationMs && utteranceMs < this.#options.maxUtteranceMs) return;
    const audio = new Float32Array(this.#utterance.reduce((total, part) => total + part.length, 0));
    let at = 0;
    for (const part of this.#utterance) {
      audio.set(part, at);
      at += part.length;
    }
    const voicedFrames = Math.max(1, Math.round(this.#speechMs / FRAME_MS));
    events.push({
      type: "speech-stopped",
      atMs: this.#elapsedMs,
      speechMs: this.#speechMs,
      energy: this.#energySum / voicedFrames,
      audio,
    });
    this.#endTurn();
  }

  #endTurn(): void {
    this.#speaking = false;
    this.#utterance = [];
    this.#prefix = [];
    this.#silenceMs = 0;
    this.#speechMs = 0;
    this.#energySum = 0;
    this.#onsetFrames = 0;
  }
}

export class BargeInInput {
  readonly #echo: EchoCanceller;
  readonly #turns: TurnDetector;
  #assistantSpeaking = false;

  constructor(options: { turn?: Partial<TurnDetectorOptions>; echo?: Partial<EchoCancellerOptions> } = {}) {
    const sampleRate = options.turn?.sampleRate ?? MIC_SAMPLE_RATE;
    this.#echo = new EchoCanceller(sampleRate, options.echo);
    this.#turns = new TurnDetector({ ...options.turn, sampleRate });
  }

  get minSpeechMs(): number {
    return this.#turns.minSpeechMs;
  }

  playback(samples: Float32Array): void {
    this.#assistantSpeaking = true;
    this.#echo.playback(samples);
  }

  playbackStopped(): void {
    this.#assistantSpeaking = false;
    this.#echo.dropPlayback();
  }

  capture(mic: Float32Array): TurnEvent[] {
    const playbackActive = this.#assistantSpeaking && this.#echo.farEndActive;
    const cleaned = this.#echo.capture(mic);
    return this.#turns.push(cleaned, playbackActive);
  }

  reset(): void {
    this.#echo.reset();
    this.#turns.reset();
    this.#assistantSpeaking = false;
  }
}
