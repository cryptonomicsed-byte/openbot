import { randomUUID } from "node:crypto";
import type { AgentVoiceAudio, AgentVoiceEvent, AgentVoiceSession } from "@openbot/contracts/ipc";
import { sourceText } from "@openbot/i18n/source";
import { redactText } from "@openbot/logging";
import type { OpenCartesiaSocket, SpeechSynthesizer } from "../backend/agent/voice-agent/cartesia-tts";
import { CartesiaSynthesizer } from "../backend/agent/voice-agent/cartesia-tts";
import {
  floatToPcm16,
  MIC_SAMPLE_RATE,
  pcm16ToFloat,
  resample,
  wavFromSamples,
} from "../backend/agent/voice-agent/pcm";
import type {
  VoiceAgentEvent,
  VoiceAgentSession,
  VoiceAgentSessionOptions,
} from "../backend/agent/voice-agent/voice-agent-session";
import { COLBY_VOICE_NAME } from "../backend/agent/voice-agent/voice-controls";
import type { VoiceKeyLookup } from "../backend/agent/voice-agent/voice-key";
import { TranscriptWakeEngine, WakeFilter, wakePhrases } from "../backend/agent/voice-agent/wake-filter";

/** The renderer window that owns a call: it sends the microphone and plays the reply. */
export interface AgentVoiceOwner {
  readonly id: number;
  send(event: AgentVoiceEvent): void;
}

export type AgentVoiceCall = Pick<VoiceAgentSession, "capture" | "interrupt" | "stop">;

export interface AgentVoiceService {
  hasAgent(agentId: string): boolean;
  agentName?(agentId: string): string | null;
  voiceAgentKey(agentId: string): Promise<VoiceKeyLookup>;
  startVoiceAgentSession(
    agentId: string,
    transport: Omit<VoiceAgentSessionOptions, "agentId" | "reasoning" | "controls">,
  ): AgentVoiceCall;
}

export interface AgentVoiceHostDependencies {
  service: AgentVoiceService;
  /** Transcribes a 16 kHz mono WAV with the user's dictation model. */
  transcribe(wav: Uint8Array): Promise<string>;
  openSocket: OpenCartesiaSocket;
  synthesizer?: (apiKey: string, open: OpenCartesiaSocket) => SpeechSynthesizer;
  newId?: () => string;
  /**
   * The wake phrase setting. "local" gives a transcriber that runs on this computer: until it hears
   * "hey <agent>", no audio reaches the call. "cloud" means the phrase is on but only a cloud model
   * could hear it, so the call does not start.
   */
  wake?: () =>
    | { status: "off" }
    | { status: "cloud" }
    | { status: "local"; transcribe(wav: Uint8Array): Promise<string> };
}

interface Call {
  readonly owner: AgentVoiceOwner;
  readonly session: AgentVoiceCall;
  readonly synthesizer: SpeechSynthesizer;
  readonly wake: WakeFilter | null;
}

function keyError(lookup: Exclude<VoiceKeyLookup, { status: "found" }>): Error {
  return new Error(
    sourceText(lookup.status === "missing" ? "error.voice.agent.noKey" : "error.voice.agent.keyUnreadable"),
  );
}

/**
 * Runs agent voice calls in the main process: the agent's own model reasons, Cartesia speaks each
 * sentence as the reply streams, and the renderer only moves audio. The Cartesia key never leaves here.
 */
export class AgentVoiceHost {
  readonly #deps: AgentVoiceHostDependencies;
  readonly #calls = new Map<string, Call>();

  constructor(deps: AgentVoiceHostDependencies) {
    this.#deps = deps;
  }

  get size(): number {
    return this.#calls.size;
  }

  async start(agentId: string, owner: AgentVoiceOwner): Promise<AgentVoiceSession> {
    const { service } = this.#deps;
    if (!service.hasAgent(agentId)) throw new Error(sourceText("error.voice.agent.remote"));
    const key = await service.voiceAgentKey(agentId);
    if (key.status !== "found") throw keyError(key);
    const wakeSetting = this.#deps.wake?.() ?? { status: "off" as const };
    if (wakeSetting.status === "cloud") throw new Error(sourceText("error.voice.agent.wakeNeedsLocal"));
    for (const [sessionId, call] of this.#calls) if (call.owner.id === owner.id) this.stop(sessionId);
    const sessionId = (this.#deps.newId ?? randomUUID)();
    const synthesizer = (this.#deps.synthesizer ?? ((apiKey, open) => new CartesiaSynthesizer({ apiKey, open })))(
      key.value,
      this.#deps.openSocket,
    );
    const send = (event: AgentVoiceEvent) => {
      if (this.#calls.get(sessionId)?.owner === owner) owner.send(event);
    };
    const session = service.startVoiceAgentSession(agentId, {
      synthesizer,
      transcribe: (audio, sampleRate) =>
        this.#deps.transcribe(wavFromSamples(resample(audio, sampleRate, MIC_SAMPLE_RATE), MIC_SAMPLE_RATE)),
      play: (samples, sampleRate) => {
        send({ type: "audio", sessionId, pcm: floatToPcm16(samples), sampleRate });
      },
      stopPlayback: () => send({ type: "flush", sessionId }),
      emit: (event) => {
        if (event.type !== "error") this.#calls.get(sessionId)?.wake?.keepAwake();
        for (const out of this.#events(sessionId, event)) send(out);
      },
    });
    const wake =
      wakeSetting.status === "local"
        ? new WakeFilter({
            engine: new TranscriptWakeEngine(
              (audio, sampleRate) =>
                wakeSetting.transcribe(wavFromSamples(resample(audio, sampleRate, MIC_SAMPLE_RATE), MIC_SAMPLE_RATE)),
              wakePhrases(service.agentName?.(agentId) ?? ""),
            ),
            forward: (audio) => session.capture(audio),
          })
        : null;
    this.#calls.set(sessionId, { owner, session, synthesizer, wake });
    send({ type: "step", sessionId, step: "listening" });
    return { sessionId, voice: COLBY_VOICE_NAME };
  }

  audio(input: AgentVoiceAudio, ownerId: number): void {
    const call = this.#calls.get(input.sessionId);
    if (!call || call.owner.id !== ownerId) return;
    const audio = resample(pcm16ToFloat(input.pcm), input.sampleRate, MIC_SAMPLE_RATE);
    if (call.wake) void call.wake.push(audio);
    else call.session.capture(audio);
  }

  interrupt(sessionId: string, ownerId: number): void {
    const call = this.#calls.get(sessionId);
    if (call?.owner.id === ownerId) call.session.interrupt();
  }

  stop(sessionId: string, ownerId?: number, error: string | null = null): void {
    const call = this.#calls.get(sessionId);
    if (!call || (ownerId !== undefined && call.owner.id !== ownerId)) return;
    this.#calls.delete(sessionId);
    call.session.stop();
    call.synthesizer.close();
    call.owner.send({ type: "ended", sessionId, error });
  }

  stopOwner(ownerId: number): void {
    for (const [sessionId, call] of [...this.#calls]) if (call.owner.id === ownerId) this.stop(sessionId);
  }

  stopAll(): void {
    for (const sessionId of [...this.#calls.keys()]) this.stop(sessionId);
  }

  *#events(sessionId: string, event: VoiceAgentEvent): Iterable<AgentVoiceEvent> {
    switch (event.type) {
      case "user":
        yield { type: "transcript", sessionId, role: "user", text: event.text };
        yield { type: "step", sessionId, step: "thinking" };
        return;
      case "sentence":
        yield { type: "transcript", sessionId, role: "assistant", text: event.text };
        yield { type: "step", sessionId, step: "speaking" };
        return;
      case "interrupted":
        yield { type: "step", sessionId, step: "listening" };
        return;
      case "turn-complete":
        yield { type: "step", sessionId, step: "listening" };
        return;
      case "error":
        yield { type: "error", sessionId, message: redactText(event.message) };
        yield { type: "step", sessionId, step: "listening" };
        return;
    }
  }
}
