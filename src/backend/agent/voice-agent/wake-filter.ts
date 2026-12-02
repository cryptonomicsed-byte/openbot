import { TurnDetector, type TurnDetectorOptions } from "./barge-in";
import { MIC_SAMPLE_RATE } from "./pcm";

export interface WakeDetection {
  readonly woke: boolean;
  readonly remainder: string;
}

export interface WakeEngine {
  readonly name: string;
  readonly local: boolean;
  detect(audio: Float32Array, sampleRate: number): Promise<WakeDetection>;
}

export type LocalTranscribe = (audio: Float32Array, sampleRate: number) => Promise<string>;

const normalize = (text: string) =>
  text
    .toLocaleLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/gu, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

function editDistance(left: string, right: string): number {
  const row = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i++) {
    let diagonal = row[0] ?? 0;
    row[0] = i;
    for (let j = 1; j <= right.length; j++) {
      const above = row[j] ?? 0;
      row[j] = Math.min(above + 1, (row[j - 1] ?? 0) + 1, diagonal + (left[i - 1] === right[j - 1] ? 0 : 1));
      diagonal = above;
    }
  }
  return row[right.length] ?? 0;
}

export function matchWakePhrase(transcript: string, phrases: readonly string[]): WakeDetection {
  const words = normalize(transcript).split(" ").filter(Boolean);
  for (const phrase of phrases) {
    const target = normalize(phrase).split(" ").filter(Boolean);
    if (target.length === 0) continue;
    const limit = Math.max(0, Math.min(words.length - target.length, 3));
    for (let start = 0; start <= limit; start++) {
      const heard = words.slice(start, start + target.length).join(" ");
      const wanted = target.join(" ");
      const tolerance = Math.max(1, Math.ceil(wanted.length / 4));
      if (heard.length > 0 && editDistance(heard, wanted) <= tolerance)
        return { woke: true, remainder: words.slice(start + target.length).join(" ") };
    }
  }
  return { woke: false, remainder: "" };
}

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

export function wakePhrases(agentName: string): string[] {
  const name = agentName.trim();
  return name ? [`hey ${name}`, `ok ${name}`, name] : ["hey openbot"];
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
