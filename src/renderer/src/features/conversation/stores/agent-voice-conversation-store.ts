import type { AgentVoiceEvent, AgentVoiceStep, OpenBotDesktopApi } from "@openbot/contracts/ipc";
import { toast } from "@openbot/ui";
import type { VoicePhase, VoiceTalkMode } from "@openbot/ui/features/conversation/VoicePill";
import { currentText } from "@openbot/ui/text";
import { createStore, onCleanup } from "solid-js";
import { SPEECH_LEVEL_COUNT } from "../../speech/speech-playback";
import { voiceCaptureError } from "../voice-status";

const LEVEL_INTERVAL_MS = 80;
const LEVEL_FLOOR_DB = -60;
const LEVEL_RANGE_DB = 50;
const CAPTURE_FRAMES = 2048;
const TURN_END_SILENCE_MS = 1_500;

export type AgentVoicePort = Pick<
  OpenBotDesktopApi["voice"],
  "startAgentVoice" | "agentVoiceAudio" | "stopAgentVoice" | "interruptAgentVoice" | "onAgentVoiceEvent"
>;

function agentVoicePort(): AgentVoicePort {
  return window.openbot.voice;
}

type CallStep = "starting" | AgentVoiceStep;

interface CallState {
  step: CallStep;
  muted: boolean;
  talking: boolean;
  error: string | null;
  levels: number[];
}

function quietLevels(): number[] {
  return new Array(SPEECH_LEVEL_COUNT).fill(0);
}

function loudness(analyser: AnalyserNode, samples: Float32Array<ArrayBuffer>): number {
  analyser.getFloatTimeDomainData(samples);
  let sum = 0;
  for (const sample of samples) sum += sample * sample;
  const rms = Math.sqrt(sum / samples.length);
  const db = rms > 0 ? 20 * Math.log10(rms) : Number.NEGATIVE_INFINITY;
  return Math.min(1, Math.max(0, (db - LEVEL_FLOOR_DB) / LEVEL_RANGE_DB));
}

/** Mono float samples to 16-bit little-endian PCM. */
export function pcm16(samples: Float32Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(samples.length * 2);
  const view = new DataView(out.buffer);
  for (let index = 0; index < samples.length; index++) {
    const clamped = Math.max(-1, Math.min(1, samples[index] ?? 0));
    view.setInt16(index * 2, Math.round(clamped * 32767), true);
  }
  return out;
}

export function floatsFromPcm16(pcm: Uint8Array): Float32Array<ArrayBuffer> {
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const out = new Float32Array(pcm.byteLength >> 1);
  for (let index = 0; index < out.length; index++) out[index] = view.getInt16(index * 2, true) / 32768;
  return out;
}

/**
 * A voice call with the agent itself: the main process transcribes, lets the agent's own model answer
 * and streams Cartesia speech back sentence by sentence. This side captures the microphone and plays audio.
 */
export function createAgentVoiceConversation(deps: { agentId: string; serverId: string; port?: AgentVoicePort }) {
  const port = deps.port ?? agentVoicePort();
  const [state, setState] = createStore<CallState>({
    step: "starting",
    muted: false,
    talking: false,
    error: null,
    levels: quietLevels(),
  });
  let disposed = false;
  let failed = false;
  let sessionId: string | null = null;
  let microphone: MediaStream | undefined;
  let context: AudioContext | undefined;
  let capture: ScriptProcessorNode | undefined;
  let microphoneMeter: AnalyserNode | undefined;
  let replyMeter: AnalyserNode | undefined;
  let replyOutput: GainNode | undefined;
  let meterTimer: ReturnType<typeof setInterval> | undefined;
  let playing: AudioBufferSourceNode[] = [];
  let playAt = 0;
  let step: CallStep = "starting";
  let muted = false;
  let pushToTalk = false;
  let talking = false;
  const early: AgentVoiceEvent[] = [];
  const endedToastId = `agent-voice-ended-${deps.serverId}-${deps.agentId}`;

  function setStep(next: CallStep): void {
    step = next;
    setState((draft) => {
      draft.step = next;
    });
  }

  function fail(message: string | null): void {
    failed = true;
    release();
    setStep("listening");
    muted = true;
    setState((draft) => {
      draft.muted = true;
      draft.error = message;
      draft.levels = quietLevels();
    });
  }

  function flushPlayback(): void {
    for (const source of playing) {
      try {
        source.stop();
      } catch {}
    }
    playing = [];
    playAt = 0;
  }

  function play(pcm: Uint8Array, sampleRate: number): void {
    if (!context || !replyOutput) return;
    const samples = floatsFromPcm16(pcm);
    if (samples.length === 0) return;
    const buffer = context.createBuffer(1, samples.length, sampleRate);
    buffer.copyToChannel(samples, 0);
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(replyOutput);
    const startAt = Math.max(context.currentTime, playAt);
    source.start(startAt);
    playAt = startAt + buffer.duration;
    playing.push(source);
    source.addEventListener("ended", () => {
      playing = playing.filter((entry) => entry !== source);
    });
  }

  function onEvent(event: AgentVoiceEvent): void {
    if (disposed) return;
    if (sessionId === null) {
      early.push(event);
      return;
    }
    if (event.sessionId !== sessionId) return;
    switch (event.type) {
      case "step":
        setStep(event.step);
        return;
      case "audio":
        play(event.pcm, event.sampleRate);
        return;
      case "flush":
        flushPlayback();
        return;
      case "error":
        toast.error(event.message);
        return;
      case "transcript":
        return;
      case "ended": {
        sessionId = null;
        const { t, errorMessage } = currentText();
        fail(null);
        if (event.error)
          toast.error(errorMessage(new Error(event.error), t("error.voice.agent.ended")), { id: endedToastId });
        return;
      }
    }
  }

  const stopEvents = port.onAgentVoiceEvent(onEvent);

  function startMeter(): void {
    const samples = new Float32Array(512);
    meterTimer = setInterval(() => {
      const analyser = step === "speaking" ? replyMeter : microphoneMeter;
      const level = analyser && !(step !== "speaking" && muted) ? loudness(analyser, samples) : 0;
      setState((draft) => {
        draft.levels = [...draft.levels.slice(1), level];
      });
    }, LEVEL_INTERVAL_MS);
  }

  async function start(): Promise<void> {
    failed = false;
    try {
      microphone = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
        video: false,
      });
    } catch (error) {
      if (!disposed) fail(voiceCaptureError(error));
      return;
    }
    if (disposed) {
      release();
      return;
    }
    try {
      context = new AudioContext();
      const source = context.createMediaStreamSource(microphone);
      microphoneMeter = context.createAnalyser();
      microphoneMeter.fftSize = 512;
      source.connect(microphoneMeter);
      replyOutput = context.createGain();
      replyMeter = context.createAnalyser();
      replyMeter.fftSize = 512;
      replyOutput.connect(replyMeter);
      replyOutput.connect(context.destination);
      capture = context.createScriptProcessor(CAPTURE_FRAMES, 1, 1);
      const sampleRate = context.sampleRate;
      capture.addEventListener("audioprocess", (event) => {
        if (!sessionId || muted || disposed) return;
        const samples = event.inputBuffer.getChannelData(0);
        void port.agentVoiceAudio({ sessionId, pcm: pcm16(samples), sampleRate }).catch(() => undefined);
      });
      source.connect(capture);
      const silent = context.createGain();
      silent.gain.value = 0;
      capture.connect(silent);
      silent.connect(context.destination);
      const session = await port.startAgentVoice({ agentId: deps.agentId }, deps.serverId);
      if (disposed) {
        void port.stopAgentVoice({ sessionId: session.sessionId }).catch(() => undefined);
        return;
      }
      sessionId = session.sessionId;
      for (const event of early.splice(0)) onEvent(event);
      startMeter();
      if (step === "starting") setStep("listening");
    } catch (error) {
      if (disposed) return;
      const { t, errorMessage } = currentText();
      fail(errorMessage(error, t("conversation.voice.error")));
    }
  }

  function release(): void {
    if (meterTimer) clearInterval(meterTimer);
    meterTimer = undefined;
    if (sessionId) void port.stopAgentVoice({ sessionId }).catch(() => undefined);
    sessionId = null;
    flushPlayback();
    capture?.disconnect();
    capture = undefined;
    for (const track of microphone?.getTracks() ?? []) track.stop();
    microphone = undefined;
    microphoneMeter = undefined;
    replyMeter = undefined;
    replyOutput = undefined;
    void context?.close().catch(() => undefined);
    context = undefined;
  }

  function applyMute(next: boolean): void {
    muted = next;
    for (const track of microphone?.getAudioTracks() ?? []) track.enabled = !muted;
    setState((draft) => {
      draft.muted = muted;
    });
    if (!muted && failed && !disposed) {
      failed = false;
      toast.dismiss(endedToastId);
      setState((draft) => {
        draft.error = null;
      });
      setStep("starting");
      void start();
    }
  }

  /** Ends the spoken turn: the call hears the pause that its turn detector waits for. */
  function sendSilence(): void {
    if (!sessionId || !context) return;
    const sampleRate = context.sampleRate;
    const frame = pcm16(new Float32Array(CAPTURE_FRAMES));
    const frames = Math.ceil((sampleRate * TURN_END_SILENCE_MS) / 1000 / CAPTURE_FRAMES);
    for (let index = 0; index < frames; index++)
      void port.agentVoiceAudio({ sessionId, pcm: frame, sampleRate }).catch(() => undefined);
  }

  function setTalking(next: boolean): void {
    talking = next;
    setState((draft) => {
      draft.talking = next;
    });
  }

  function interrupt(): void {
    if (step !== "speaking" && step !== "thinking") return;
    flushPlayback();
    if (sessionId) void port.interruptAgentVoice({ sessionId }).catch(() => undefined);
    setStep("listening");
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    toast.dismiss(endedToastId);
    stopEvents();
    release();
  }
  onCleanup(dispose);

  void start();

  const phase = (): VoicePhase => state.step;
  return {
    phase,
    muted: () => state.muted,
    talking: () => state.talking,
    error: () => state.error,
    downloadProgress: () => null,
    levels: () => state.levels,
    toggleMute: () => applyMute(!muted),
    setTalkMode(mode: VoiceTalkMode): void {
      const push = mode === "push";
      if (push === pushToTalk) return;
      pushToTalk = push;
      setTalking(false);
      if (push !== muted) applyMute(push);
    },
    startTalking(): void {
      if (!pushToTalk || talking) return;
      setTalking(true);
      interrupt();
      if (muted) applyMute(false);
    },
    stopTalking(): void {
      if (!pushToTalk || !talking) return;
      setTalking(false);
      sendSilence();
      if (!muted) applyMute(true);
    },
    cancelTalking(): void {
      if (!pushToTalk || !talking) return;
      setTalking(false);
      if (!muted) applyMute(true);
    },
    interrupt,
  };
}
