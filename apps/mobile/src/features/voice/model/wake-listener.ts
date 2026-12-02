import { matchWakePhrase } from "@openbot/contracts/wake-phrase";

/**
 * The recognizer behind the wake word. A port, so the listener can be tested, and so another
 * on-device engine (a keyword spotter) can replace the system recognizer later. Every engine must
 * keep audio on the phone: `onDevice` answers false when it cannot promise that, and the listener
 * then never starts.
 */
export interface WakeRecognizer {
  onDevice(): Promise<{ ok: true; lang: string } | { ok: false; reason: WakeUnavailableReason }>;
  /** Starts on-device recognition only. */
  start(lang: string): void;
  stop(): void;
  subscribe(events: {
    text: (transcript: string, final: boolean) => void;
    end: () => void;
    error: (code: string) => void;
  }): () => void;
}

export type WakeUnavailableReason = "no-recognizer" | "not-on-device" | "language-not-installed" | "permission";

export type WakeListenerState =
  | { kind: "off" }
  | { kind: "starting" }
  | { kind: "listening" }
  | { kind: "woke"; remainder: string }
  | { kind: "unavailable"; reason: WakeUnavailableReason };

export interface WakeListenerOptions {
  recognizer: WakeRecognizer;
  phrases: readonly string[];
  onWake: (remainder: string) => void;
  onState?: (state: WakeListenerState) => void;
  /** Schedules a restart after the recognizer ends; returns a cancel. */
  later?: (run: () => void, ms: number) => () => void;
  now?: () => number;
}

const RESTART_DELAY_MS = 300;
/** More restarts than this within a minute means the recognizer is failing: stop instead of looping. */
const RESTARTS_PER_MINUTE = 20;

const defaultLater = (run: () => void, ms: number) => {
  const timer = setTimeout(run, ms);
  return () => clearTimeout(timer);
};

/** Listens on the phone for the wake phrase, and only then wakes the voice call. */
export class WakeListener {
  readonly #options: WakeListenerOptions;
  readonly #later: (run: () => void, ms: number) => () => void;
  readonly #now: () => number;
  #state: WakeListenerState = { kind: "off" };
  #unsubscribe: (() => void) | null = null;
  #cancelRestart: (() => void) | null = null;
  #restarts: number[] = [];
  #lang = "";
  #generation = 0;

  constructor(options: WakeListenerOptions) {
    this.#options = options;
    this.#later = options.later ?? defaultLater;
    this.#now = options.now ?? Date.now;
  }

  get state(): WakeListenerState {
    return this.#state;
  }

  #set(state: WakeListenerState): void {
    this.#state = state;
    this.#options.onState?.(state);
  }

  async start(): Promise<void> {
    if (this.#state.kind === "starting" || this.#state.kind === "listening") return;
    const generation = ++this.#generation;
    this.#set({ kind: "starting" });
    const check = await this.#options.recognizer.onDevice();
    if (generation !== this.#generation) return;
    if (!check.ok) {
      this.#set({ kind: "unavailable", reason: check.reason });
      return;
    }
    this.#lang = check.lang;
    this.#unsubscribe = this.#options.recognizer.subscribe({
      text: (transcript) => this.#heard(transcript),
      end: () => this.#ended(),
      error: (code) => {
        if (code === "not-allowed") this.#fail("permission");
        else if (code === "language-not-supported") this.#fail("language-not-installed");
      },
    });
    this.#restarts = [];
    this.#set({ kind: "listening" });
    this.#options.recognizer.start(this.#lang);
  }

  #heard(transcript: string): void {
    if (this.#state.kind !== "listening") return;
    const match = matchWakePhrase(transcript, this.#options.phrases, { within: Number.POSITIVE_INFINITY });
    if (!match.woke) return;
    this.#release();
    this.#set({ kind: "woke", remainder: match.remainder });
    this.#options.onWake(match.remainder);
  }

  #ended(): void {
    if (this.#state.kind !== "listening") return;
    const now = this.#now();
    this.#restarts = [...this.#restarts.filter((at) => now - at < 60_000), now];
    if (this.#restarts.length > RESTARTS_PER_MINUTE) {
      this.#fail("no-recognizer");
      return;
    }
    this.#cancelRestart?.();
    this.#cancelRestart = this.#later(() => {
      this.#cancelRestart = null;
      if (this.#state.kind === "listening") this.#options.recognizer.start(this.#lang);
    }, RESTART_DELAY_MS);
  }

  #fail(reason: WakeUnavailableReason): void {
    this.#release();
    this.#set({ kind: "unavailable", reason });
  }

  #release(): void {
    this.#cancelRestart?.();
    this.#cancelRestart = null;
    this.#unsubscribe?.();
    this.#unsubscribe = null;
    this.#options.recognizer.stop();
  }

  stop(): void {
    this.#generation += 1;
    if (this.#state.kind === "off") return;
    if (this.#state.kind === "listening" || this.#state.kind === "starting") this.#release();
    this.#set({ kind: "off" });
  }
}
