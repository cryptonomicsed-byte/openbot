import { DEFAULT_SPEECH_SETTINGS } from "@openbot/contracts/ipc";
import { describe, expect, it } from "vitest";
import { parseAgentVoiceAudio, parseAgentVoiceStart, parseAgentVoiceStop } from "../main/ipc/voice-inputs";
import { decodeAgentVoiceEvent, decodeAgentVoiceSession, decodeSpeechSettings } from "./app-decoding";

const SPEECH = { ...DEFAULT_SPEECH_SETTINGS };

describe("agent voice payloads from the renderer", () => {
  it("accepts 16-bit mono PCM frames and refuses odd, oversized or badly rated audio", () => {
    const pcm = new Uint8Array(4_096);
    expect(parseAgentVoiceAudio({ sessionId: "s1", pcm, sampleRate: 48_000 })).toEqual({
      sessionId: "s1",
      pcm,
      sampleRate: 48_000,
    });
    expect(() => parseAgentVoiceAudio({ sessionId: "s1", pcm: new Uint8Array(3), sampleRate: 48_000 })).toThrow();
    expect(() => parseAgentVoiceAudio({ sessionId: "s1", pcm: new Uint8Array(200_000), sampleRate: 48_000 })).toThrow();
    expect(() => parseAgentVoiceAudio({ sessionId: "s1", pcm, sampleRate: 1_000_000 })).toThrow();
    expect(() => parseAgentVoiceAudio({ sessionId: "s1", pcm, sampleRate: 44_100.5 })).toThrow();
    expect(() => parseAgentVoiceAudio({ sessionId: "", pcm, sampleRate: 48_000 })).toThrow();
    expect(() => parseAgentVoiceAudio({ sessionId: "s1", pcm: [0, 0], sampleRate: 48_000 })).toThrow();
  });

  it("needs an agent to start and a session to stop", () => {
    expect(parseAgentVoiceStart({ agentId: "a1" })).toEqual({ agentId: "a1" });
    expect(() => parseAgentVoiceStart({ agentId: "" })).toThrow();
    expect(() => parseAgentVoiceStart({ agentId: "a1", apiKey: "x" })).not.toThrow();
    expect(parseAgentVoiceStart({ agentId: "a1", apiKey: "x" })).toEqual({ agentId: "a1" });
    expect(() => parseAgentVoiceStop({})).toThrow();
  });
});

describe("agent voice payloads from the main process", () => {
  it("decodes each event and refuses unknown or malformed ones", () => {
    const pcm = new Uint8Array(8);
    expect(decodeAgentVoiceEvent({ type: "audio", sessionId: "s1", pcm, sampleRate: 24_000 })).toEqual({
      type: "audio",
      sessionId: "s1",
      pcm,
      sampleRate: 24_000,
    });
    expect(decodeAgentVoiceEvent({ type: "step", sessionId: "s1", step: "speaking" })).toEqual({
      type: "step",
      sessionId: "s1",
      step: "speaking",
    });
    expect(decodeAgentVoiceEvent({ type: "ended", sessionId: "s1", error: null })).toEqual({
      type: "ended",
      sessionId: "s1",
      error: null,
    });
    expect(() => decodeAgentVoiceEvent({ type: "step", sessionId: "s1", step: "dancing" })).toThrow();
    expect(() =>
      decodeAgentVoiceEvent({ type: "audio", sessionId: "s1", pcm: new Uint8Array(3), sampleRate: 24_000 }),
    ).toThrow();
    expect(() => decodeAgentVoiceEvent({ type: "key", sessionId: "s1" })).toThrow();
    expect(decodeAgentVoiceSession({ sessionId: "s1", voice: "Colby" })).toEqual({ sessionId: "s1", voice: "Colby" });
  });

  it("keeps the agent voice choice only when it is on", () => {
    expect(decodeSpeechSettings({ ...SPEECH, agentVoice: true }).agentVoice).toBe(true);
    expect("agentVoice" in decodeSpeechSettings({ ...SPEECH, agentVoice: "yes" })).toBe(false);
    expect("agentVoice" in decodeSpeechSettings(SPEECH)).toBe(false);
    expect(decodeSpeechSettings({ ...SPEECH, agentVoiceWake: true }).agentVoiceWake).toBe(true);
    expect("agentVoiceWake" in decodeSpeechSettings({ ...SPEECH, agentVoiceWake: 1 })).toBe(false);
  });
});
