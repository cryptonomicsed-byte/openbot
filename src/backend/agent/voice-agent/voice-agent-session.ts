import { speechTextFromMarkdown } from "@openbot/contracts/speech-text";
import { BargeInInput, type TurnDetectorOptions } from "./barge-in";
import type { SpeechParams, SpeechSynthesizer } from "./cartesia-tts";
import { durationMs, MIC_SAMPLE_RATE, PLAYBACK_SAMPLE_RATE, resample } from "./pcm";
import { shiftPitch } from "./pitch-shift";
import { countWords, ProsodyTracker } from "./prosody";
import { SentenceChunker } from "./sentence-chunker";
import { SpeechLedger, type SpeechSplit, voiceInterruptNote } from "./speech-ledger";
import { replyEmotion, type UserMood, userMood } from "./tone";
import { SpokenBudget, verbosityPolicy } from "./verbosity";
import { DEFAULT_VOICE_SETTINGS, type VoiceControlRegistry, type VoiceSettings } from "./voice-controls";
import type { LocalTranscribe } from "./wake-filter";

export interface ReasoningRequest {
  readonly text: string;
  readonly interruptNote: string | null;
  readonly verbosity: string;
  readonly mood: UserMood;
  readonly signal: AbortSignal;
}

export interface ReasoningLayer {
  readonly label: string;
  reply(request: ReasoningRequest): AsyncIterable<string>;
}

export type VoiceAgentEvent =
  | { readonly type: "user"; readonly text: string }
  | { readonly type: "sentence"; readonly text: string; readonly emotion: string | null }
  | { readonly type: "interrupted"; readonly split: SpeechSplit }
  | { readonly type: "turn-complete"; readonly spoken: string; readonly unspoken: string }
  | { readonly type: "error"; readonly stage: "transcribe" | "reason" | "speech"; readonly message: string };

export interface VoiceAgentSessionOptions {
  readonly agentId: string;
  readonly reasoning: ReasoningLayer;
  readonly synthesizer: SpeechSynthesizer;
  readonly transcribe: LocalTranscribe;
  readonly play: (samples: Float32Array, sampleRate: number) => void;
  readonly stopPlayback: () => void;
  readonly emit: (event: VoiceAgentEvent) => void;
  readonly language?: string;
  readonly settings?: VoiceSettings;
  readonly controls?: VoiceControlRegistry;
  readonly turn?: Partial<TurnDetectorOptions>;
}

const PITCH_BLOCK_SAMPLES = Math.round(PLAYBACK_SAMPLE_RATE / 4);
const SYNTHESIS_AHEAD = 2;

interface ActiveReply {
  readonly controller: AbortController;
  readonly ledger: SpeechLedger;
}

interface SentenceJob {
  readonly index: number;
  readonly text: string;
  readonly params: SpeechParams;
  readonly pitch: number;
  readonly chunks: Float32Array[];
  started: boolean;
  done: boolean;
  failure: Error | null;
  wake: (() => void) | null;
}

export class VoiceAgentSession {
  readonly #options: VoiceAgentSessionOptions;
  readonly #input: BargeInInput;
  readonly #prosody = new ProsodyTracker();
  readonly #detach: (() => void) | null;
  #settings: VoiceSettings;
  #active: ActiveReply | null = null;
  #pendingSplit: SpeechSplit | null = null;
  #turns: Promise<void> = Promise.resolve();
  #stopped = false;

  constructor(options: VoiceAgentSessionOptions) {
    this.#options = options;
    this.#settings = options.settings ?? DEFAULT_VOICE_SETTINGS;
    this.#input = new BargeInInput({ turn: { ...options.turn, sampleRate: MIC_SAMPLE_RATE } });
    this.#detach =
      options.controls?.attach(options.agentId, {
        settings: () => this.#settings,
        update: (next) => {
          this.#settings = next;
        },
      }) ?? null;
  }

  get settings(): VoiceSettings {
    return this.#settings;
  }

  get replying(): boolean {
    return this.#active !== null;
  }

  get idle(): Promise<void> {
    return this.#turns;
  }

  capture(mic: Float32Array): void {
    if (this.#stopped) return;
    for (const event of this.#input.capture(mic)) {
      if (event.type === "speech-started") {
        if (this.#active) this.interrupt();
        continue;
      }
      if (event.speechMs < this.#input.minSpeechMs) continue;
      const { audio, speechMs, energy } = event;
      this.#queue(async () => {
        const text = await this.#transcribe(audio);
        if (text === null) return;
        this.#prosody.observe({ words: countWords(text), speechMs, energy });
        await this.#reply(text);
      });
    }
  }

  say(text: string): void {
    if (this.#stopped || !text.trim()) return;
    if (this.#active) this.interrupt();
    this.#queue(() => this.#reply(text.trim()));
  }

  interrupt(): void {
    const active = this.#active;
    if (!active) return;
    this.#active = null;
    active.controller.abort();
    this.#options.stopPlayback();
    this.#input.playbackStopped();
    const split = active.ledger.split();
    this.#pendingSplit = split;
    this.#options.emit({ type: "interrupted", split });
  }

  stop(): void {
    this.#stopped = true;
    this.interrupt();
    this.#input.reset();
    this.#detach?.();
  }

  #queue(run: () => Promise<void>): void {
    this.#turns = this.#turns.catch(() => undefined).then(run);
  }

  async #transcribe(audio: Float32Array): Promise<string | null> {
    try {
      const text = (await this.#options.transcribe(audio, MIC_SAMPLE_RATE)).trim();
      return text || null;
    } catch (error) {
      this.#options.emit({ type: "error", stage: "transcribe", message: errorText(error) });
      return null;
    }
  }

  async #reply(text: string): Promise<void> {
    if (this.#stopped) return;
    this.#options.emit({ type: "user", text });
    const split = this.#pendingSplit;
    this.#pendingSplit = null;
    const interruptNote = split ? voiceInterruptNote(split, text) : null;
    const mood = userMood(text);
    const policy = verbosityPolicy({
      surface: "voice",
      userText: text,
      interrupted: split !== null,
      userAskedForDetail: false,
    });
    const active: ActiveReply = { controller: new AbortController(), ledger: new SpeechLedger() };
    this.#active = active;
    const { signal } = active.controller;
    const budget = new SpokenBudget(policy);
    const chunker = new SentenceChunker();
    const jobs: SentenceJob[] = [];
    const wake: { player: (() => void) | null } = { player: null };
    let replyDone = false;
    const enqueue = (sentences: readonly string[]) => {
      for (const sentence of sentences) {
        const spoken = speechTextFromMarkdown(sentence).trim();
        if (!spoken || !budget.admit(spoken)) continue;
        active.ledger.queued(spoken);
        jobs.push(this.#job(jobs.length, spoken, mood));
      }
      this.#startJobs(jobs, active, signal);
      wake.player?.();
    };
    signal.addEventListener(
      "abort",
      () => {
        wake.player?.();
        for (const job of jobs) job.wake?.();
      },
      { once: true },
    );
    const player = this.#playJobs(
      jobs,
      active,
      signal,
      () => replyDone,
      (resume) => {
        wake.player = resume;
      },
    );
    let reply = "";
    try {
      for await (const delta of this.#options.reasoning.reply({
        text,
        interruptNote,
        verbosity: policy.guidance,
        mood,
        signal,
      })) {
        if (signal.aborted) break;
        reply += delta;
        active.ledger.replyText(speechTextFromMarkdown(reply).trim(), false);
        enqueue(chunker.push(delta));
      }
      if (!signal.aborted) enqueue(chunker.flush());
    } catch (error) {
      if (!signal.aborted) this.#options.emit({ type: "error", stage: "reason", message: errorText(error) });
    }
    active.ledger.replyText(speechTextFromMarkdown(reply).trim(), !signal.aborted);
    replyDone = true;
    wake.player?.();
    await player;
    if (this.#active !== active) return;
    this.#active = null;
    this.#input.playbackStopped();
    const done = active.ledger.split();
    this.#options.emit({ type: "turn-complete", spoken: done.spoken, unspoken: done.unspoken });
  }

  #job(index: number, text: string, mood: UserMood): SentenceJob {
    const settings = this.#settings;
    const mirror = settings.mirrorProsody ? this.#prosody.mirror() : { speed: 1, volume: 1 };
    const params: SpeechParams = {
      voiceId: settings.voiceId,
      speed: Math.min(1.5, Math.max(0.6, settings.speed * mirror.speed)),
      volume: Math.min(2, Math.max(0.5, settings.volume * mirror.volume)),
      emotion: settings.emotion === "auto" ? replyEmotion(text, mood) : settings.emotion,
      language: this.#options.language ?? "en",
    };
    return {
      index,
      text,
      params,
      pitch: settings.pitchSemitones,
      chunks: [],
      started: false,
      done: false,
      failure: null,
      wake: null,
    };
  }

  #startJobs(jobs: readonly SentenceJob[], active: ActiveReply, signal: AbortSignal): void {
    const firstOpen = jobs.findIndex((job) => !job.done);
    if (firstOpen === -1) return;
    for (const job of jobs.slice(firstOpen, firstOpen + SYNTHESIS_AHEAD)) {
      if (job.started) continue;
      job.started = true;
      void this.#synthesize(job, jobs, active, signal);
    }
  }

  async #synthesize(job: SentenceJob, jobs: readonly SentenceJob[], active: ActiveReply, signal: AbortSignal) {
    try {
      for await (const chunk of this.#options.synthesizer.stream(job.text, job.params, signal)) {
        job.chunks.push(chunk);
        active.ledger.synthesized(job.index, durationMs(chunk.length, PLAYBACK_SAMPLE_RATE), false);
        job.wake?.();
      }
      active.ledger.synthesized(job.index, 0, true);
    } catch (error) {
      job.failure = error instanceof Error ? error : new Error(String(error));
    } finally {
      job.done = true;
      job.wake?.();
      if (!signal.aborted) this.#startJobs(jobs, active, signal);
    }
  }

  async #playJobs(
    jobs: readonly SentenceJob[],
    active: ActiveReply,
    signal: AbortSignal,
    replyDone: () => boolean,
    setWake: (wake: () => void) => void,
  ): Promise<void> {
    let index = 0;
    for (;;) {
      if (signal.aborted) return;
      const job = jobs[index];
      if (!job) {
        if (replyDone()) return;
        await new Promise<void>((resolve) => setWake(resolve));
        continue;
      }
      if (job.chunks.length === 0 && !job.done) {
        await new Promise<void>((resolve) => {
          job.wake = resolve;
        });
        job.wake = null;
        continue;
      }
      this.#options.emit({ type: "sentence", text: job.text, emotion: job.params.emotion });
      await this.#playJob(job, active, signal);
      if (job.failure && !signal.aborted)
        this.#options.emit({ type: "error", stage: "speech", message: errorText(job.failure) });
      index += 1;
    }
  }

  async #playJob(job: SentenceJob, active: ActiveReply, signal: AbortSignal): Promise<void> {
    let pending: Float32Array[] = [];
    let pendingSamples = 0;
    const output = (final: boolean) => {
      if (pendingSamples === 0 || (!final && job.pitch !== 0 && pendingSamples < PITCH_BLOCK_SAMPLES)) return;
      const block = new Float32Array(pendingSamples);
      let at = 0;
      for (const part of pending) {
        block.set(part, at);
        at += part.length;
      }
      pending = [];
      pendingSamples = 0;
      const samples = job.pitch === 0 ? block : shiftPitch(block, job.pitch);
      this.#options.play(samples, PLAYBACK_SAMPLE_RATE);
      this.#input.playback(resample(samples, PLAYBACK_SAMPLE_RATE, MIC_SAMPLE_RATE));
      active.ledger.played(durationMs(samples.length, PLAYBACK_SAMPLE_RATE));
    };
    for (;;) {
      if (signal.aborted) return;
      const chunk = job.chunks.shift();
      if (chunk) {
        pending.push(chunk);
        pendingSamples += chunk.length;
        output(false);
        continue;
      }
      if (job.done) {
        output(true);
        return;
      }
      await new Promise<void>((resolve) => {
        job.wake = resolve;
      });
      job.wake = null;
    }
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
