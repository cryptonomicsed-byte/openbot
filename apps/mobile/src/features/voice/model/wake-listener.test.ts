import { matchWakePhrase, wakePhrases } from "@openbot/contracts/wake-phrase";
import { describe, expect, it } from "vitest";
import { WakeListener, type WakeListenerState, type WakeRecognizer } from "./wake-listener";

class FakeRecognizer implements WakeRecognizer {
  started: string[] = [];
  stops = 0;
  check: Awaited<ReturnType<WakeRecognizer["onDevice"]>> = { ok: true, lang: "en-US" };
  events: Parameters<WakeRecognizer["subscribe"]>[0] | null = null;
  onDevice() {
    return Promise.resolve(this.check);
  }
  start(lang: string) {
    this.started.push(lang);
  }
  stop() {
    this.stops += 1;
  }
  subscribe(events: Parameters<WakeRecognizer["subscribe"]>[0]) {
    this.events = events;
    return () => {
      this.events = null;
    };
  }
}

function setup(recognizer = new FakeRecognizer()) {
  const woke: string[] = [];
  const states: WakeListenerState["kind"][] = [];
  const restarts: (() => void)[] = [];
  let clock = 0;
  const listener = new WakeListener({
    recognizer,
    phrases: wakePhrases("Nova"),
    onWake: (remainder) => woke.push(remainder),
    onState: (state) => states.push(state.kind),
    later: (run) => {
      restarts.push(run);
      return () => {
        const index = restarts.indexOf(run);
        if (index >= 0) restarts.splice(index, 1);
      };
    },
    now: () => clock,
  });
  return { listener, recognizer, woke, states, restarts, tick: (ms: number) => (clock += ms) };
}

describe("wake word on the phone", () => {
  it("never starts the recognizer when it cannot stay on the device", async () => {
    const recognizer = new FakeRecognizer();
    recognizer.check = { ok: false, reason: "not-on-device" };
    const { listener, states } = setup(recognizer);
    await listener.start();
    expect(recognizer.started).toEqual([]);
    expect(listener.state).toEqual({ kind: "unavailable", reason: "not-on-device" });
    expect(states).toEqual(["starting", "unavailable"]);
  });

  it("wakes once on the phrase, stops listening, and ignores other speech", async () => {
    const { listener, recognizer, woke } = setup();
    await listener.start();
    expect(recognizer.started).toEqual(["en-US"]);
    recognizer.events?.text("what time is it", false);
    recognizer.events?.text("so anyway I was saying hey nova what's the weather", false);
    expect(woke).toEqual(["what s the weather"]);
    expect(recognizer.stops).toBe(1);
    expect(recognizer.events).toBeNull();
    expect(listener.state.kind).toBe("woke");
  });

  it("restarts after the recognizer ends, and gives up when it keeps failing", async () => {
    const { listener, recognizer, restarts, tick } = setup();
    await listener.start();
    recognizer.events?.end();
    expect(restarts).toHaveLength(1);
    restarts.shift()?.();
    expect(recognizer.started).toHaveLength(2);
    for (let i = 0; i < 25 && listener.state.kind === "listening"; i++) {
      tick(100);
      recognizer.events?.end();
      restarts.shift()?.();
    }
    expect(listener.state).toEqual({ kind: "unavailable", reason: "no-recognizer" });
  });

  it("stops cleanly, also while the on-device check is still running", async () => {
    const { listener, recognizer } = setup();
    const starting = listener.start();
    listener.stop();
    await starting;
    expect(recognizer.started).toEqual([]);
    expect(listener.state.kind).toBe("off");
    await listener.start();
    recognizer.events?.error("not-allowed");
    expect(listener.state).toEqual({ kind: "unavailable", reason: "permission" });
  });

  it("uses the owner's phrase when set", () => {
    expect(wakePhrases("Nova", "  Computer! ")).toEqual(["computer"]);
    expect(matchWakePhrase("ok computer play", wakePhrases("Nova", "computer")).woke).toBe(true);
    expect(matchWakePhrase("hey nova", wakePhrases("Nova", "computer")).woke).toBe(false);
  });
});
