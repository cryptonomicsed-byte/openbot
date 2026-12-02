import { randomUUID } from "node:crypto";
import { isDynamicRecord, isString } from "@openbot/contracts/runtime-values";
import { PLAYBACK_SAMPLE_RATE, pcm16ToFloat } from "./pcm";
import type { CartesiaEmotion } from "./tone";

export const CARTESIA_TTS_URL = "wss://api.cartesia.ai/tts/websocket";
export const CARTESIA_VERSION = "2026-08-14";
export const CARTESIA_MODEL = "sonic-3.6";
export const CARTESIA_KEY_NAME = "CARTESIA_API_KEY";

export interface CartesiaSocket {
  send(text: string): void;
  close(): void;
}

export interface CartesiaSocketEvents {
  onOpen(): void;
  onMessage(text: string): void;
  onRejected(statusCode: number): void;
  onClose(): void;
}

export type OpenCartesiaSocket = (url: string, apiKey: string, events: CartesiaSocketEvents) => CartesiaSocket;

export interface SpeechParams {
  readonly voiceId: string;
  readonly speed: number;
  readonly volume: number;
  readonly emotion: CartesiaEmotion | null;
  readonly language: string;
}

export interface SpeechSynthesizer {
  stream(text: string, params: SpeechParams, signal: AbortSignal): AsyncIterable<Float32Array>;
  close(): void;
}

export class CartesiaFailure extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export function cartesiaUrl(base = CARTESIA_TTS_URL): string {
  const url = new URL(base);
  url.searchParams.set("cartesia_version", CARTESIA_VERSION);
  return url.toString();
}

export function generationRequest(contextId: string, text: string, params: SpeechParams, model = CARTESIA_MODEL) {
  return {
    model_id: model,
    transcript: text,
    voice: { id: params.voiceId },
    output_format: { container: "raw", encoding: "pcm_s16le", sample_rate: PLAYBACK_SAMPLE_RATE },
    language: params.language,
    context_id: contextId,
    continue: false,
    generation_config: {
      speed: params.speed,
      volume: params.volume,
      ...(params.emotion ? { emotion: params.emotion } : {}),
    },
  };
}

interface ContextStream {
  readonly chunks: Float32Array[];
  done: boolean;
  failure: CartesiaFailure | null;
  carry: Uint8Array | null;
  wake: (() => void) | null;
}

export class CartesiaSynthesizer implements SpeechSynthesizer {
  readonly #socket: CartesiaSocket;
  readonly #ready: Promise<void>;
  readonly #contexts = new Map<string, ContextStream>();
  readonly #model: string;
  #failure: CartesiaFailure | null = null;
  #closed = false;

  constructor(options: { apiKey: string; open: OpenCartesiaSocket; url?: string; model?: string }) {
    this.#model = options.model ?? CARTESIA_MODEL;
    let settle: { resolve: () => void; reject: (failure: CartesiaFailure) => void } | null = null;
    this.#ready = new Promise<void>((resolve, reject) => {
      settle = { resolve, reject };
    });
    this.#ready.catch(() => {});
    this.#socket = options.open(cartesiaUrl(options.url), options.apiKey, {
      onOpen: () => settle?.resolve(),
      onMessage: (text) => this.#receive(text),
      onRejected: (statusCode) => {
        const failure = new CartesiaFailure(`http-${statusCode}`, "Cartesia refused the connection.");
        settle?.reject(failure);
        this.#failAll(failure);
      },
      onClose: () => {
        this.#closed = true;
        const failure = new CartesiaFailure("closed", "The Cartesia connection closed.");
        settle?.reject(failure);
        this.#failAll(failure);
      },
    });
  }

  async *stream(text: string, params: SpeechParams, signal: AbortSignal): AsyncIterable<Float32Array> {
    await this.#ready;
    if (this.#failure) throw this.#failure;
    const contextId = randomUUID();
    const context: ContextStream = { chunks: [], done: false, failure: null, carry: null, wake: null };
    this.#contexts.set(contextId, context);
    const cancel = () => {
      if (!this.#closed) this.#socket.send(JSON.stringify({ context_id: contextId, cancel: true }));
      context.done = true;
      context.wake?.();
    };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      this.#socket.send(JSON.stringify(generationRequest(contextId, text, params, this.#model)));
      for (;;) {
        if (signal.aborted) return;
        const chunk = context.chunks.shift();
        if (chunk) {
          yield chunk;
          continue;
        }
        if (context.failure) throw context.failure;
        if (context.done) return;
        await new Promise<void>((resolve) => {
          context.wake = resolve;
        });
        context.wake = null;
      }
    } finally {
      signal.removeEventListener("abort", cancel);
      this.#contexts.delete(contextId);
    }
  }

  close(): void {
    this.#closed = true;
    this.#socket.close();
  }

  #receive(text: string): void {
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (!isDynamicRecord(message) || !isString(message.context_id)) return;
    const context = this.#contexts.get(message.context_id);
    if (!context) return;
    if (message.type === "chunk" && isString(message.data)) {
      const bytes = Buffer.from(message.data, "base64");
      const joined = context.carry ? Buffer.concat([context.carry, bytes]) : bytes;
      const usable = joined.byteLength - (joined.byteLength % 2);
      context.carry = usable < joined.byteLength ? joined.subarray(usable) : null;
      if (usable > 0) context.chunks.push(pcm16ToFloat(joined.subarray(0, usable)));
    } else if (message.type === "error") {
      context.failure = new CartesiaFailure(
        isString(message.error_code) ? message.error_code : "error",
        isString(message.title) ? message.title : "Cartesia could not make the speech.",
      );
    }
    if (message.done === true || message.type === "done" || message.type === "error") context.done = true;
    context.wake?.();
  }

  #failAll(failure: CartesiaFailure): void {
    this.#failure = failure;
    for (const context of this.#contexts.values()) {
      context.failure = failure;
      context.wake?.();
    }
  }
}
