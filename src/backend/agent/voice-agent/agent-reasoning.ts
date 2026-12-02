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
}

interface Waiting {
  readonly agentId: string;
  readonly deliveryId: string;
  readonly settle: (answer: string | null) => void;
}

export class AgentReasoningBridge {
  readonly #port: AgentTurnPort;
  readonly #waiting = new Set<Waiting>();

  constructor(port: AgentTurnPort) {
    this.#port = port;
  }

  layer(agentId: string): ReasoningLayer {
    const port = this.#port;
    const wait = (deliveryId: string, signal: AbortSignal) => this.#wait(agentId, deliveryId, signal);
    return {
      label: port.label(agentId),
      async *reply(request: ReasoningRequest) {
        const threadId = port.threadId(agentId);
        const note = voiceTurnNote(request.verbosity, request.interruptNote);
        if (threadId && note) port.noteVoiceTurn(agentId, threadId, note);
        const deliveryId = await port.send(agentId, request.text);
        const answer = await wait(deliveryId, request.signal);
        if (answer) yield answer;
      },
    };
  }

  observe(event: AgentEvent): void {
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

  #wait(agentId: string, deliveryId: string, signal: AbortSignal): Promise<string | null> {
    return new Promise((resolve) => {
      const waiting: Waiting = {
        agentId,
        deliveryId,
        settle: (answer) => {
          signal.removeEventListener("abort", aborted);
          resolve(answer);
        },
      };
      const aborted = () => {
        this.#waiting.delete(waiting);
        const turnId = this.#port.turn(deliveryId);
        if (turnId) this.#port.interrupt(agentId, turnId);
        resolve(null);
      };
      if (signal.aborted) {
        resolve(null);
        return;
      }
      signal.addEventListener("abort", aborted, { once: true });
      this.#waiting.add(waiting);
    });
  }
}
