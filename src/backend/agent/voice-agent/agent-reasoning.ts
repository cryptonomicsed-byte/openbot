import type { AgentEvent } from "@openbot/contracts/ipc";
import { voiceTurnNote } from "./speech-ledger";
import type { ReasoningLayer, ReasoningRequest } from "./voice-agent-session";

export interface AgentTurnPort {
  label(agentId: string): string;
  threadId(agentId: string): string | null;
  noteVoiceTurn(agentId: string, threadId: string, note: string): void;
  send(agentId: string, text: string): Promise<string>;
  turn(deliveryId: string): string | null;
  answer(agentId: string, threadId: string, turnId: string): string | null;
  interrupt(agentId: string, turnId: string): void;
  /** Whether a streamed message is reply text worth speaking, not commentary, a plan or a prompt. */
  speaks(agentId: string, messageId: string): boolean;
}

interface Waiting {
  readonly agentId: string;
  readonly deliveryId: string;
  readonly push: (delta: string) => void;
  readonly settle: (answer: string | null) => void;
}

/**
 * Lets a voice session reason with the agent's own connected provider. The reply streams back as the
 * agent writes it, so speech starts with the first sentence; when nothing streamed, the final answer is spoken.
 */
export class AgentReasoningBridge {
  readonly #port: AgentTurnPort;
  readonly #waiting = new Set<Waiting>();

  constructor(port: AgentTurnPort) {
    this.#port = port;
  }

  /** Voice replies still waiting on an agent turn. */
  get waiting(): number {
    return this.#waiting.size;
  }

  layer(agentId: string): ReasoningLayer {
    const port = this.#port;
    const stream = (deliveryId: string, signal: AbortSignal) => this.#stream(agentId, deliveryId, signal);
    return {
      label: port.label(agentId),
      async *reply(request: ReasoningRequest) {
        const threadId = port.threadId(agentId);
        const note = voiceTurnNote(request.verbosity, request.interruptNote);
        if (threadId && note) port.noteVoiceTurn(agentId, threadId, note);
        const deliveryId = await port.send(agentId, request.text);
        yield* stream(deliveryId, request.signal);
      },
    };
  }

  observe(event: AgentEvent): void {
    if (event.type === "conversation-delta") {
      if (!event.delta) return;
      for (const waiting of this.#waiting) {
        if (waiting.agentId !== event.agentId) continue;
        if (this.#port.turn(waiting.deliveryId) !== event.turnId) continue;
        if (!this.#port.speaks(event.agentId, event.messageId)) continue;
        waiting.push(event.delta);
      }
      return;
    }
    if (event.type !== "turn-completed" || event.quiet || event.continues) return;
    for (const waiting of [...this.#waiting]) {
      if (waiting.agentId !== event.agentId) continue;
      if (this.#port.turn(waiting.deliveryId) !== event.turnId) continue;
      this.#waiting.delete(waiting);
      waiting.settle(
        event.status === "completed" ? this.#port.answer(event.agentId, event.threadId, event.turnId) : null,
      );
    }
  }

  async *#stream(agentId: string, deliveryId: string, signal: AbortSignal): AsyncGenerator<string> {
    if (signal.aborted) return;
    const queue: string[] = [];
    let done = false;
    let answer: string | null = null;
    let wake: (() => void) | null = null;
    const notify = () => {
      const resume = wake;
      wake = null;
      resume?.();
    };
    const waiting: Waiting = {
      agentId,
      deliveryId,
      push: (delta) => {
        queue.push(delta);
        notify();
      },
      settle: (final) => {
        answer = final;
        done = true;
        notify();
      },
    };
    const aborted = () => {
      if (!this.#waiting.delete(waiting)) return;
      const turnId = this.#port.turn(deliveryId);
      if (turnId) this.#port.interrupt(agentId, turnId);
      done = true;
      notify();
    };
    signal.addEventListener("abort", aborted, { once: true });
    this.#waiting.add(waiting);
    let streamed = false;
    try {
      for (;;) {
        const delta = queue.shift();
        if (delta !== undefined) {
          streamed = true;
          yield delta;
          continue;
        }
        if (done) break;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
      if (!signal.aborted && !streamed && answer) yield answer;
    } finally {
      signal.removeEventListener("abort", aborted);
      this.#waiting.delete(waiting);
    }
  }
}
