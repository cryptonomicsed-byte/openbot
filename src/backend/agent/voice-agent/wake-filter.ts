import { matchWakePhrase, type WakeDetection, wakePhrases } from "@openbot/contracts/wake-phrase";
import { TurnDetector, type TurnDetectorOptions } from "./barge-in";
import { MIC_SAMPLE_RATE } from "./pcm";

export { matchWakePhrase, type WakeDetection, wakePhrases };

export interface WakeEngine {
  readonly name: string;
  readonly local: boolean;
  detect(audio: Float32Array, sampleRate: number): Promise<WakeDetection>;
}

export type LocalTranscribe = (audio: Float32Array, sampleRate: number) => Promise<string>;

export class TranscriptWakeEngine implements WakeEngine {
  readonly name = "local-transcript";
  readonly local = true;
  readonly #transcribe: LocalTranscribe;
  readonly #phrases: readonly string[];

  constructor(transcribe: LocalTranscribe, phrases: readonly string[]) {
    this.#transcribe = transcribe;
    this.#phrases = phrases;
  }

  async detect(audio: Float32Array, sampleRate: number): Promise<WakeDetection> {
    return matchWakePhrase(await this.#transcribe(audio, sampleRate), this.#phrases);
  }
}

export interface WakeFilterOptions {
  readonly engine: WakeEngine;
  readonly forward: (audio: Float32Array) => void;
  readonly woke?: (remainder: string) => void;
  readonly slept?: () => void;
  readonly awakeMs?: number;
  readonly maxWakeUtteranceMs?: number;
  readonly turn?: Partial<TurnDetectorOptions>;
  readonly now?: () => number;
}

const AWAKE_MS = 8_000;
const MAX_WAKE_UTTERANCE_MS = 4_000;

export type WakeState = "asleep" | "checking" | "awake";

export class WakeFilter {
  readonly #options: WakeFilterOptions;
  readonly #vad: TurnDetector;
  readonly #now: () => number;
  #state: WakeState = "asleep";
  #awakeUntil = 0;

  constructor(options: WakeFilterOptions) {
    if (!options.engine.local) throw new Error("The wake engine must run on this device.");
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#vad = new TurnDetector({
      sampleRate: MIC_SAMPLE_RATE,
      maxUtteranceMs: options.maxWakeUtteranceMs ?? MAX_WAKE_UTTERANCE_MS,
      ...options.turn,
    });
  }

  get state(): WakeState {
    return this.#state;
  }

  keepAwake(): void {
    if (this.#state === "awake") this.#awakeUntil = this.#now() + (this.#options.awakeMs ?? AWAKE_MS);
  }

  sleep(): void {
    if (this.#state === "asleep") return;
    this.#state = "asleep";
    this.#vad.reset();
    this.#options.slept?.();
  }

  async push(audio: Float32Array): Promise<void> {
    if (this.#state === "awake") {
      if (this.#now() <= this.#awakeUntil) {
        this.#options.forward(audio);
        return;
      }
      this.sleep();
    }
    if (this.#state === "checking") return;
    for (const event of this.#vad.push(audio, false)) {
      if (event.type !== "speech-stopped" || event.speechMs < this.#vad.minSpeechMs) continue;
      this.#state = "checking";
      const detection = await this.#options.engine.detect(event.audio, MIC_SAMPLE_RATE).catch(() => ({
        woke: false,
        remainder: "",
      }));
      if (this.#state !== "checking") return;
      if (!detection.woke) {
        this.#state = "asleep";
        continue;
      }
      this.#state = "awake";
      this.#awakeUntil = this.#now() + (this.#options.awakeMs ?? AWAKE_MS);
      this.#options.woke?.(detection.remainder);
      return;
    }
  }
}
