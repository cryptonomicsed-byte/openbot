import type { AgentVoiceEvent } from "@openbot/contracts/ipc";
import { redactText } from "@openbot/logging";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import type { SpeechSynthesizer } from "../backend/agent/voice-agent/cartesia-tts";
import { floatToPcm16 } from "../backend/agent/voice-agent/pcm";
import type { VoiceAgentSessionOptions } from "../backend/agent/voice-agent/voice-agent-session";
import { readVoiceKey } from "../backend/agent/voice-agent/voice-key";
import type { SavedApiKey } from "../backend/agent-api-keys";
import { AgentVoiceHost, type AgentVoiceHostDependencies } from "./agent-voice-host";

const KEY = "test-cartesia-key-not-real-0001";

function keys(saved: SavedApiKey[]) {
  return { list: () => Effect.succeed(saved) };
}

function harness(
  lookup: () => ReturnType<AgentVoiceHostDependencies["service"]["voiceAgentKey"]>,
  wake?: AgentVoiceHostDependencies["wake"],
) {
  const captured: number[] = [];
  const synthKeys: string[] = [];
  let closed = 0;
  let session: VoiceAgentSessionOptions | null = null;
  const host = new AgentVoiceHost({
    service: {
      hasAgent: (agentId) => agentId === "agent-1",
      agentName: () => "Nova",
      voiceAgentKey: lookup,
      startVoiceAgentSession: (agentId, transport) => {
        session = { ...transport, agentId, reasoning: { label: "fake", reply: async function* () {} } };
        return {
          capture: (mic: Float32Array) => captured.push(mic.length),
          interrupt: () => {},
          stop: () => {},
        };
      },
    },
    transcribe: async () => "hello",
    openSocket: () => ({ send: () => {}, close: () => {} }),
    synthesizer: (apiKey): SpeechSynthesizer => {
      synthKeys.push(apiKey);
      return {
        stream: async function* () {},
        close: () => {
          closed += 1;
        },
      };
    },
    newId: () => "voice-1",
    ...(wake ? { wake } : {}),
  });
  const sent: AgentVoiceEvent[] = [];
  const owner = { id: 7, send: (event: AgentVoiceEvent) => sent.push(event) };
  return { host, owner, sent, captured, synthKeys, closed: () => closed, session: () => session };
}

describe("agent voice Cartesia key", () => {
  it("reads the saved CARTESIA_API_KEY and registers it for redaction", async () => {
    const found = await readVoiceKey(
      keys([{ name: "CARTESIA_API_KEY", path: "/keys/c" }]),
      "agent-1",
      async () => `${KEY}\n`,
    );
    expect(found).toEqual({ status: "found", value: KEY });
    expect(redactText(`failed with ${KEY}`)).not.toContain(KEY);
  });

  it("reports a missing or unreadable key instead of a value", async () => {
    expect(await readVoiceKey(keys([{ name: "OPENAI_API_KEY", path: "/k" }]), "agent-1")).toEqual({
      status: "missing",
    });
    expect(await readVoiceKey(null, "agent-1")).toEqual({ status: "missing" });
    const unreadable = await readVoiceKey(keys([{ name: "CARTESIA_API_KEY", path: "/k" }]), "agent-1", () =>
      Promise.reject(new Error("EACCES")),
    );
    expect(unreadable).toEqual({ status: "unreadable" });
  });
});

describe("agent voice host trust boundary", () => {
  it("gives the key only to the speech client, never to the renderer", async () => {
    const { host, owner, sent, synthKeys } = harness(async () => ({ status: "found", value: KEY }));
    const started = await host.start("agent-1", owner);
    expect(started).toEqual({ sessionId: "voice-1", voice: "Colby - Lively Guy" });
    expect(synthKeys).toEqual([KEY]);
    expect(JSON.stringify(started)).not.toContain(KEY);
    expect(JSON.stringify(sent)).not.toContain(KEY);
  });

  it("refuses to start without a saved key, with a message that names the key to save", async () => {
    const { host, owner, synthKeys } = harness(async () => ({ status: "missing" }));
    await expect(host.start("agent-1", owner)).rejects.toThrow(/CARTESIA_API_KEY/);
    expect(synthKeys).toEqual([]);
    expect(host.size).toBe(0);
  });

  it("refuses agents that are not on this computer", async () => {
    const { host, owner } = harness(async () => ({ status: "found", value: KEY }));
    await expect(host.start("agent-elsewhere", owner)).rejects.toThrow();
  });

  it("takes audio and stop requests only from the window that owns the call", async () => {
    const { host, owner, sent, captured, closed } = harness(async () => ({ status: "found", value: KEY }));
    await host.start("agent-1", owner);
    const pcm = floatToPcm16(new Float32Array(960));
    host.audio({ sessionId: "voice-1", pcm, sampleRate: 48_000 }, 99);
    expect(captured).toEqual([]);
    host.audio({ sessionId: "voice-1", pcm, sampleRate: 48_000 }, owner.id);
    expect(captured).toEqual([320]);
    host.stop("voice-1", 99);
    expect(host.size).toBe(1);
    host.stop("voice-1", owner.id);
    expect(host.size).toBe(0);
    expect(closed()).toBe(1);
    expect(sent.at(-1)).toEqual({ type: "ended", sessionId: "voice-1", error: null });
  });

  it("redacts secrets in errors it forwards to the renderer", async () => {
    const { host, owner, sent, session } = harness(async () => ({ status: "found", value: KEY }));
    await host.start("agent-1", owner);
    session()?.emit({ type: "error", stage: "speech", message: `Cartesia refused ${KEY}` });
    const error = sent.find((event) => event.type === "error");
    expect(error).toBeDefined();
    expect(JSON.stringify(error)).not.toContain(KEY);
  });
});

function tone(length: number): Float32Array {
  return Float32Array.from({ length }, (_, index) => 0.3 * Math.sin((2 * Math.PI * 200 * index) / 16_000));
}

describe("agent voice wake phrase", () => {
  it("does not start when only a cloud model could hear the phrase", async () => {
    const { host, owner, synthKeys } = harness(
      async () => ({ status: "found", value: KEY }),
      () => ({
        status: "cloud",
      }),
    );
    await expect(host.start("agent-1", owner)).rejects.toThrow(/local dictation model/);
    expect(synthKeys).toEqual([]);
    expect(host.size).toBe(0);
  });

  it("sends no audio to the call until the local model hears hey and the agent's name", async () => {
    let heard = "what is the time";
    let checks = 0;
    const { host, owner, captured } = harness(
      async () => ({ status: "found", value: KEY }),
      () => ({
        status: "local",
        transcribe: async () => {
          checks += 1;
          return heard;
        },
      }),
    );
    await host.start("agent-1", owner);
    const say = () => {
      host.audio({ sessionId: "voice-1", pcm: floatToPcm16(tone(8_000)), sampleRate: 16_000 }, owner.id);
      host.audio({ sessionId: "voice-1", pcm: floatToPcm16(new Float32Array(32_000)), sampleRate: 16_000 }, owner.id);
    };
    say();
    await expect.poll(() => checks).toBe(1);
    host.audio({ sessionId: "voice-1", pcm: floatToPcm16(new Float32Array(320)), sampleRate: 16_000 }, owner.id);
    expect(captured).toEqual([]);
    heard = "hey nova";
    say();
    await expect.poll(() => checks).toBe(2);
    host.audio({ sessionId: "voice-1", pcm: floatToPcm16(new Float32Array(320)), sampleRate: 16_000 }, owner.id);
    await expect.poll(() => captured).toEqual([320]);
  });
});
