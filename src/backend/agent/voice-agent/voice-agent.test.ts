import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { BargeInInput, TurnDetector } from "./barge-in";
import { type CartesiaSocketEvents, CartesiaSynthesizer, cartesiaUrl, generationRequest } from "./cartesia-tts";
import { EchoCanceller } from "./echo-canceller";
import { floatToPcm16, MIC_SAMPLE_RATE, PLAYBACK_SAMPLE_RATE, pcm16ToFloat, rms } from "./pcm";
import { shiftPitch } from "./pitch-shift";
import { ProsodyTracker } from "./prosody";
import { SentenceChunker } from "./sentence-chunker";
import { SpeechLedger, VOICE_TURN_START, voiceInterruptNote, voiceTurnNote } from "./speech-ledger";
import { replyEmotion, userMood } from "./tone";
import { SpokenBudget, verbosityPolicy } from "./verbosity";
import { type ReasoningRequest, type VoiceAgentEvent, VoiceAgentSession } from "./voice-agent-session";
import {
  applyVoiceSet,
  COLBY_VOICE_ID,
  DEFAULT_VOICE_SETTINGS,
  VoiceControlRegistry,
  voiceSetToolSchema,
} from "./voice-controls";
import { matchWakePhrase, type WakeEngine, WakeFilter } from "./wake-filter";

function noise(length: number, seed: number, gain: number): Float32Array {
  let state = seed;
  const out = new Float32Array(length);
  for (let index = 0; index < length; index++) {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    out[index] = (state / 2_147_483_648 - 0.5) * 2 * gain;
  }
  return out;
}

function tone(length: number, frequency: number, sampleRate: number, gain: number): Float32Array {
  const out = new Float32Array(length);
  for (let index = 0; index < length; index++)
    out[index] = Math.sin((2 * Math.PI * frequency * index) / sampleRate) * gain;
  return out;
}

function echoOf(far: Float32Array, delay: number, gain: number): Float32Array {
  const out = new Float32Array(far.length);
  for (let index = delay; index < far.length; index++) out[index] = (far[index - delay] ?? 0) * gain;
  return out;
}

function zeroCrossingRate(samples: Float32Array, sampleRate: number): number {
  let crossings = 0;
  for (let index = 1; index < samples.length; index++)
    if ((samples[index - 1] ?? 0) < 0 !== (samples[index] ?? 0) < 0) crossings += 1;
  return (crossings / 2 / samples.length) * sampleRate;
}

describe("echo cancellation", () => {
  it("removes the echo of the voice's own playback", () => {
    const canceller = new EchoCanceller(MIC_SAMPLE_RATE, { taps: 128 });
    const block = 320;
    let before = 0;
    let after = 0;
    for (let step = 0; step < 150; step++) {
      const far = noise(block, step + 1, 0.3);
      canceller.playback(far);
      const mic = echoOf(far, 0, 0.5);
      const cleaned = canceller.capture(mic);
      if (step >= 120) {
        before += rms(mic);
        after += rms(cleaned);
      }
    }
    const erleDb = 20 * Math.log10(before / after);
    expect(erleDb).toBeGreaterThan(20);
  });

  it("keeps near-end speech while the far end plays", () => {
    const canceller = new EchoCanceller(MIC_SAMPLE_RATE, { taps: 64 });
    for (let step = 0; step < 100; step++) {
      const far = noise(320, step + 7, 0.1);
      canceller.playback(far);
      canceller.capture(echoOf(far, 0, 0.5));
    }
    const far = noise(320, 999, 0.1);
    const speech = tone(320, 300, MIC_SAMPLE_RATE, 0.4);
    canceller.playback(far);
    const mic = echoOf(far, 0, 0.5).map((value, index) => value + (speech[index] ?? 0));
    expect(rms(canceller.capture(mic))).toBeGreaterThan(rms(speech) * 0.7);
  });
});

describe("barge-in", () => {
  it("does not take the echo of playback for user speech", () => {
    const input = new BargeInInput({ echo: { taps: 64 } });
    const events = [];
    for (let step = 0; step < 100; step++) {
      const far = noise(320, step + 3, 0.3);
      input.playback(far);
      events.push(...input.capture(echoOf(far, 0, 0.5)));
    }
    expect(events.filter((event) => event.type === "speech-started" && event.atMs > 400)).toEqual([]);
  });

  it("starts a barge-in when the user talks over playback", () => {
    const input = new BargeInInput({ echo: { taps: 64 } });
    for (let step = 0; step < 60; step++) {
      const far = noise(320, step + 3, 0.05);
      input.playback(far);
      input.capture(echoOf(far, 0, 0.5));
    }
    const events = [];
    for (let step = 0; step < 10; step++) {
      const far = noise(320, step + 500, 0.05);
      input.playback(far);
      const speech = tone(320, 220, MIC_SAMPLE_RATE, 0.5);
      events.push(...input.capture(echoOf(far, 0, 0.5).map((value, index) => value + (speech[index] ?? 0))));
    }
    expect(events.some((event) => event.type === "speech-started" && event.bargeIn)).toBe(true);
  });

  it("ends a turn after silence and gives the utterance audio", () => {
    const detector = new TurnDetector({ silenceDurationMs: 200 });
    const events = [
      ...detector.push(new Float32Array(3200), false),
      ...detector.push(tone(8000, 200, MIC_SAMPLE_RATE, 0.3), false),
      ...detector.push(new Float32Array(6400), false),
    ];
    const stopped = events.find((event) => event.type === "speech-stopped");
    expect(stopped?.type === "speech-stopped" && stopped.speechMs).toBeGreaterThanOrEqual(400);
  });
});

describe("sentence streaming", () => {
  it("gives each sentence as soon as it is complete and hides reasoning", () => {
    const chunker = new SentenceChunker();
    expect(chunker.push("<think>plan</think>Hello there. The ")).toEqual(["Hello there."]);
    expect(chunker.push("value is 3.5 now! And")).toEqual(["The value is 3.5 now!"]);
    expect(chunker.flush()).toEqual(["And"]);
  });
});

describe("tone and prosody", () => {
  it("answers an upset user calmly and a happy one warmly", () => {
    expect(replyEmotion("I fixed it.", userMood("This is broken again, so frustrating"))).toBe("calm");
    expect(replyEmotion("Done, it works.", userMood("ok"))).toBe("content");
    expect(replyEmotion("Want me to try?", userMood("hm"))).toBe("curious");
  });

  it("mirrors a fast, loud speaker with a faster, louder voice", () => {
    const tracker = new ProsodyTracker();
    tracker.observe({ words: 20, speechMs: 4000, energy: 0.2 });
    const mirror = tracker.mirror();
    expect(mirror.speed).toBeGreaterThan(1.2);
    expect(mirror.volume).toBeGreaterThan(1);
    const slow = new ProsodyTracker();
    slow.observe({ words: 4, speechMs: 4000, energy: 0.01 });
    expect(slow.mirror().speed).toBeLessThan(1);
  });
});

describe("voice controls", () => {
  it("shifts pitch by an octave and keeps the length", () => {
    const input = tone(PLAYBACK_SAMPLE_RATE, 220, PLAYBACK_SAMPLE_RATE, 0.5);
    const shifted = shiftPitch(input, 12);
    expect(shifted.length).toBe(input.length);
    expect(zeroCrossingRate(shifted, PLAYBACK_SAMPLE_RATE)).toBeGreaterThan(400);
    expect(zeroCrossingRate(shifted, PLAYBACK_SAMPLE_RATE)).toBeLessThan(480);
  });

  it("applies a mid-call change and refuses values out of range", () => {
    const next = applyVoiceSet(DEFAULT_VOICE_SETTINGS, voiceSetToolSchema.parse({ speed: 1.3, emotion: "excited" }));
    expect(next).toMatchObject({ voiceId: COLBY_VOICE_ID, speed: 1.3, emotion: "excited" });
    expect(voiceSetToolSchema.safeParse({ speed: 3 }).success).toBe(false);
    expect(voiceSetToolSchema.safeParse({ voiceId: "not-a-voice" }).success).toBe(false);
    expect(applyVoiceSet(next, { reset: true })).toEqual(DEFAULT_VOICE_SETTINGS);
  });
});

describe("spoken ledger", () => {
  it("splits a reply into heard, cut and unheard parts", () => {
    const ledger = new SpeechLedger();
    ledger.queued("First part.");
    ledger.queued("Second part.");
    ledger.queued("Third part.");
    ledger.replyText("First part. Second part. Third part. Fourth part.", true);
    ledger.synthesized(0, 1000, true);
    ledger.synthesized(1, 1000, true);
    ledger.played(1500);
    const split = ledger.split();
    expect(split).toEqual({
      spoken: "First part.",
      cutSentence: "Second part.",
      unspoken: "Third part. Fourth part.",
      replyFinished: true,
    });
    const note = voiceInterruptNote(split, "wait, stop");
    expect(note).toContain("The user then said: wait, stop");
    const block = voiceTurnNote("Voice reply: short.", note);
    expect(block?.startsWith(`${VOICE_TURN_START}\n`)).toBe(true);
    expect(block).toContain("The voice stopped inside: Second part.");
    expect(voiceTurnNote("", null)).toBeNull();
  });
});

describe("verbosity", () => {
  it("keeps voice replies short unless the user asks for detail", () => {
    const short = new SpokenBudget(
      verbosityPolicy({ surface: "voice", userText: "what time is it", interrupted: false, userAskedForDetail: false }),
    );
    expect([1, 2, 3, 4].map(() => short.admit("One short sentence here."))).toEqual([true, true, true, false]);
    expect(
      verbosityPolicy({
        surface: "voice",
        userText: "explain in detail",
        interrupted: false,
        userAskedForDetail: false,
      }).maxSpokenSentences,
    ).toBe(8);
    expect(
      verbosityPolicy({ surface: "text", userText: "", interrupted: false, userAskedForDetail: false }).guidance,
    ).toBe("");
  });
});

describe("wake filter", () => {
  it("matches the wake phrase with small transcription errors", () => {
    expect(matchWakePhrase("Hey Colbie, what's the weather", ["hey colby"])).toEqual({
      woke: true,
      remainder: "what s the weather",
    });
    expect(matchWakePhrase("they told me", ["hey colby"]).woke).toBe(false);
  });

  it("keeps audio on the device until the wake phrase", async () => {
    const forwarded: Float32Array[] = [];
    let heard = "nothing here";
    const engine: WakeEngine = { name: "fake", local: true, detect: async () => matchWakePhrase(heard, ["hey colby"]) };
    const filter = new WakeFilter({
      engine,
      forward: (audio) => forwarded.push(audio),
      turn: { silenceDurationMs: 100 },
    });
    const utterance = async () => {
      await filter.push(tone(8000, 200, MIC_SAMPLE_RATE, 0.3));
      await filter.push(new Float32Array(4000));
    };
    await utterance();
    await filter.push(new Float32Array(320));
    expect(filter.state).toBe("asleep");
    expect(forwarded).toEqual([]);
    heard = "hey colby";
    await utterance();
    expect(filter.state).toBe("awake");
    await filter.push(new Float32Array(320));
    expect(forwarded.length).toBe(1);
  });

  it("refuses an engine that does not run on the device", () => {
    const remote: WakeEngine = { name: "cloud", local: false, detect: async () => ({ woke: true, remainder: "" }) };
    expect(() => new WakeFilter({ engine: remote, forward: () => {} })).toThrow();
  });
});

const sentMessage = z.looseObject({ context_id: z.string(), cancel: z.literal(true).optional() });
type SentMessage = z.infer<typeof sentMessage>;

class FakeCartesia {
  events: CartesiaSocketEvents | null = null;
  readonly sent: SentMessage[] = [];
  readonly open = (_url: string, _key: string, events: CartesiaSocketEvents) => {
    this.events = events;
    queueMicrotask(() => events.onOpen());
    return {
      send: (text: string) => {
        const message = sentMessage.parse(JSON.parse(text));
        this.sent.push(message);
        if (message.cancel === true) return;
        const audio = Buffer.from(floatToPcm16(new Float32Array(2400).fill(0.1))).toString("base64");
        queueMicrotask(() => {
          events.onMessage(JSON.stringify({ type: "chunk", data: audio, done: false, context_id: message.context_id }));
          events.onMessage(JSON.stringify({ type: "done", done: true, context_id: message.context_id }));
        });
      },
      close: () => {},
    };
  };
}

describe("Cartesia speech", () => {
  it("sends one context per sentence with voice, speed and emotion", async () => {
    const fake = new FakeCartesia();
    const synthesizer = new CartesiaSynthesizer({ apiKey: "test-key", open: fake.open });
    const chunks: Float32Array[] = [];
    const params = { voiceId: COLBY_VOICE_ID, speed: 1.1, volume: 1, emotion: "content" as const, language: "en" };
    for await (const chunk of synthesizer.stream("Hello.", params, new AbortController().signal)) chunks.push(chunk);
    expect(chunks.reduce((total, chunk) => total + chunk.length, 0)).toBe(2400);
    expect(fake.sent[0]).toMatchObject({
      transcript: "Hello.",
      voice: { id: COLBY_VOICE_ID },
      generation_config: { speed: 1.1, emotion: "content" },
      output_format: { encoding: "pcm_s16le", sample_rate: PLAYBACK_SAMPLE_RATE },
    });
    expect(cartesiaUrl()).toContain("cartesia_version=");
    expect(JSON.stringify(generationRequest("c", "t", params))).not.toContain("test-key");
  });

  it("cancels the context when the reply is interrupted", async () => {
    const fake = new FakeCartesia();
    const synthesizer = new CartesiaSynthesizer({ apiKey: "k", open: fake.open });
    const controller = new AbortController();
    for await (const _chunk of synthesizer.stream(
      "Hi.",
      { ...DEFAULT_VOICE_SETTINGS, emotion: null, language: "en" },
      controller.signal,
    )) {
      controller.abort();
    }
    expect(fake.sent.some((message) => message.cancel === true)).toBe(true);
  });
});

describe("voice agent session", () => {
  function session(replies: string[][], holdAfterFirst = false) {
    const requests: ReasoningRequest[] = [];
    const events: VoiceAgentEvent[] = [];
    const played: number[] = [];
    const fake = new FakeCartesia();
    const controls = new VoiceControlRegistry();
    let reply = 0;
    const voice = new VoiceAgentSession({
      agentId: "agent-1",
      controls,
      reasoning: {
        label: "fake",
        async *reply(request) {
          requests.push(request);
          const deltas = replies[reply++] ?? [];
          for (const [index, delta] of deltas.entries()) {
            if (request.signal.aborted) return;
            yield delta;
            if (holdAfterFirst && reply === 1 && index === 0)
              await new Promise<void>((resolve) =>
                request.signal.addEventListener("abort", () => resolve(), { once: true }),
              );
          }
        },
      },
      synthesizer: new CartesiaSynthesizer({ apiKey: "k", open: fake.open }),
      transcribe: async () => "hello",
      play: (samples) => played.push(samples.length),
      stopPlayback: () => {},
      emit: (event) => events.push(event),
    });
    return { voice, requests, events, played, fake, controls };
  }

  it("streams the agent reply into speech sentence by sentence", async () => {
    const { voice, events, played, fake } = session([["Hi. ", "I am here. ", "More text."]]);
    voice.say("hello");
    await voice.idle;
    expect(
      events.filter((event) => event.type === "sentence").map((event) => event.type === "sentence" && event.text),
    ).toEqual(["Hi.", "I am here.", "More text."]);
    expect(played.length).toBe(3);
    expect(fake.sent.length).toBe(3);
    expect(events.at(-1)).toMatchObject({ type: "turn-complete", unspoken: "" });
  });

  it("keeps context across a barge-in with an interrupt note", async () => {
    const { voice, requests, events } = session(
      [["First sentence. ", "Second sentence. ", "Third sentence."], ["Sure."]],
      true,
    );
    voice.say("tell me");
    await vi.waitFor(() => expect(events.some((event) => event.type === "sentence")).toBe(true));
    voice.say("stop, different question");
    await voice.idle;
    expect(events.some((event) => event.type === "interrupted")).toBe(true);
    expect(requests[1]?.interruptNote).toContain("The user then said: stop, different question");
    expect(requests[1]?.interruptNote).toContain("The user heard: First sentence.");
    expect(requests[1]?.interruptNote).toContain("not finished");
    expect(requests[1]?.verbosity).toContain("cut in");
  });

  it("changes the voice from the next sentence through the controls", async () => {
    const { voice, controls, fake } = session([["One."]]);
    const target = controls.get("agent-1");
    target?.update(applyVoiceSet(voice.settings, { speed: 0.8, mirrorProsody: false }));
    voice.say("hi");
    await voice.idle;
    expect(fake.sent[0]).toMatchObject({ generation_config: { speed: 0.8 } });
    voice.stop();
    expect(controls.get("agent-1")).toBeUndefined();
  });

  it("round-trips PCM16 samples", () => {
    const samples = new Float32Array([0, 0.5, -0.5]);
    expect([...pcm16ToFloat(floatToPcm16(samples))].map((value) => Math.round(value * 100) / 100)).toEqual([
      0, 0.5, -0.5,
    ]);
  });
});

describe("agent reasoning bridge", () => {
  it("sends the voice turn note, waits for the agent's own turn and returns its answer", async () => {
    const notes: string[] = [];
    const interrupted: string[] = [];
    const { AgentReasoningBridge } = await import("./agent-reasoning");
    const bridge = new AgentReasoningBridge({
      label: () => "claude",
      threadId: () => "thread-1",
      noteVoiceTurn: (_agent, _thread, note) => notes.push(note),
      send: async () => "delivery-1",
      turn: () => "turn-1",
      answer: () => "The answer. It has two sentences.",
      interrupt: (_agent, turnId) => interrupted.push(turnId),
      speaks: () => true,
    });
    const layer = bridge.layer("agent-1");
    const controller = new AbortController();
    const parts: string[] = [];
    const run = (async () => {
      for await (const part of layer.reply({
        text: "hi",
        interruptNote: "cut",
        verbosity: "Voice reply: short.",
        mood: "neutral",
        signal: controller.signal,
      }))
        parts.push(part);
    })();
    await new Promise((resolve) => setTimeout(resolve, 0));
    bridge.observe({
      type: "turn-completed",
      agentId: "agent-1",
      threadId: "thread-1",
      turnId: "turn-1",
      status: "completed",
    });
    await run;
    expect(parts).toEqual(["The answer. It has two sentences."]);
    expect(notes[0]).toContain("Voice reply: short.");
    const second = new AbortController();
    const pending = (async () => {
      for await (const _ of layer.reply({
        text: "x",
        interruptNote: null,
        verbosity: "",
        mood: "neutral",
        signal: second.signal,
      }))
        parts.push("never");
    })();
    await new Promise((resolve) => setTimeout(resolve, 0));
    second.abort();
    await pending;
    expect(interrupted).toEqual(["turn-1"]);
  });
});

describe("agent reasoning bridge streaming", () => {
  it("yields reply deltas as the agent writes them and skips commentary", async () => {
    const { AgentReasoningBridge } = await import("./agent-reasoning");
    const bridge = new AgentReasoningBridge({
      label: () => "codex",
      threadId: () => "thread-1",
      noteVoiceTurn: () => {},
      send: async () => "delivery-1",
      turn: () => "turn-1",
      answer: () => "First. Second.",
      interrupt: () => {},
      speaks: (_agent, messageId) => messageId === "answer",
    });
    const parts: string[] = [];
    const run = (async () => {
      for await (const part of bridge.layer("agent-1").reply({
        text: "hi",
        interruptNote: null,
        verbosity: "",
        mood: "neutral",
        signal: new AbortController().signal,
      }))
        parts.push(part);
    })();
    await vi.waitFor(() => expect(bridge.waiting).toBe(1));
    const delta = (messageId: string, text: string, turnId = "turn-1") =>
      bridge.observe({
        type: "conversation-delta",
        agentId: "agent-1",
        threadId: "thread-1",
        turnId,
        messageId,
        delta: text,
        createdAt: "2026-12-01T00:00:00.000Z",
        revision: 1,
      });
    delta("commentary", "Let me look. ");
    delta("answer", "First. ");
    delta("answer", "late", "turn-2");
    await vi.waitFor(() => expect(parts).toEqual(["First. "]));
    delta("answer", "Second.");
    bridge.observe({
      type: "turn-completed",
      agentId: "agent-1",
      threadId: "thread-1",
      turnId: "turn-1",
      status: "completed",
    });
    await run;
    expect(parts).toEqual(["First. ", "Second."]);
  });
});

describe("turn context", () => {
  it("treats the voice turn note as OpenBot context, not chat text", async () => {
    const { isTurnContextBlock, withoutTurnContext } = await import("../developer-instructions");
    const note = voiceTurnNote("Voice reply: short.", null) ?? "";
    expect(isTurnContextBlock(note)).toBe(true);
    expect(withoutTurnContext(`${note}\nhello`)).toBe("hello");
  });
});
