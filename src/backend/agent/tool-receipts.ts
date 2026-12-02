// Signed tool receipts. The idea comes from ZeroClaw's tool receipts (Apache-2.0,
// https://github.com/zeroclaw-labs/zeroclaw); no ZeroClaw code is copied here.
//
// OpenBot signs each tool result it returns with an HMAC whose key lives only in this process,
// one key per agent thread. The model never sees a key or a MAC, so it cannot mint a receipt for
// a call that did not run. A result is verified before it is returned to the model, and each
// receipt goes to the tool's audit log, where a claim that something ran can be checked.

import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createOpenBotLogger } from "@openbot/logging";
import { APP_ACTION_AUDIT_FILE } from "./app-actions";
import { WORKSPACE_TOOLS_AUDIT_FILE } from "./workspace-tools";

const logger = createOpenBotLogger("tool-receipts");

export const TOOL_RECEIPTS_FILE = "tool-receipts.jsonl";

export interface ToolCallFacts {
  readonly threadId: string;
  readonly turnId: string;
  readonly callId: string;
  readonly namespace: string | null;
  readonly tool: string;
  readonly arguments: unknown;
}

export interface ToolResultFacts {
  readonly success: boolean;
  readonly contentItems: readonly unknown[];
}

export interface ToolReceipt {
  readonly type: "receipt";
  readonly v: 1;
  readonly id: string;
  readonly at: string;
  readonly agentId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly callId: string;
  readonly tool: string;
  readonly success: boolean;
  /** sha256 of the arguments as sent. */
  readonly args: string;
  /** sha256 of the result as returned to the model. */
  readonly result: string;
  /** HMAC-SHA256 over every other field, with the thread's key. */
  readonly mac: string;
}

export interface ToolReceiptLog {
  append(receipt: ToolReceipt): Promise<void>;
}

const sha256 = (value: unknown) =>
  createHash("sha256")
    .update(JSON.stringify(value ?? null))
    .digest("hex");

function signedText(receipt: Omit<ToolReceipt, "mac">): string {
  const { type, v, id, at, agentId, threadId, turnId, callId, tool, success, args, result } = receipt;
  return JSON.stringify([type, v, id, at, agentId, threadId, turnId, callId, tool, success, args, result]);
}

export class ToolReceipts {
  readonly #keys = new Map<string, Buffer>();
  readonly #log: ToolReceiptLog | null;
  readonly #now: () => Date;

  constructor(log: ToolReceiptLog | null = null, now: () => Date = () => new Date()) {
    this.#log = log;
    this.#now = now;
  }

  #key(threadId: string): Buffer {
    let key = this.#keys.get(threadId);
    if (!key) {
      key = randomBytes(32);
      this.#keys.set(threadId, key);
    }
    return key;
  }

  issue(agentId: string, call: ToolCallFacts, result: ToolResultFacts): ToolReceipt {
    const unsigned = {
      type: "receipt" as const,
      v: 1 as const,
      id: randomUUID(),
      at: this.#now().toISOString(),
      agentId,
      threadId: call.threadId,
      turnId: call.turnId,
      callId: call.callId,
      tool: call.namespace ? `${call.namespace}.${call.tool}` : call.tool,
      success: result.success,
      args: sha256(call.arguments),
      result: sha256(result),
    };
    const mac = createHmac("sha256", this.#key(call.threadId)).update(signedText(unsigned)).digest("hex");
    return { ...unsigned, mac };
  }

  /** True only for a receipt this process issued for exactly this call and this result. */
  verify(receipt: ToolReceipt, call: ToolCallFacts, result: ToolResultFacts): boolean {
    const key = this.#keys.get(receipt.threadId);
    if (!key || receipt.threadId !== call.threadId || receipt.callId !== call.callId) return false;
    if (receipt.args !== sha256(call.arguments) || receipt.result !== sha256(result)) return false;
    if (receipt.success !== result.success) return false;
    const { mac, ...unsigned } = receipt;
    const expected = createHmac("sha256", key).update(signedText(unsigned)).digest();
    const given = Buffer.from(mac, "hex");
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  /** Checks a receipt read back from a log line, without the result: was it issued here, unchanged? */
  authentic(receipt: ToolReceipt): boolean {
    const key = this.#keys.get(receipt.threadId);
    if (!key) return false;
    const { mac, ...unsigned } = receipt;
    const expected = createHmac("sha256", key).update(signedText(unsigned)).digest();
    const given = Buffer.from(mac, "hex");
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  record(receipt: ToolReceipt): void {
    if (!this.#log) return;
    void this.#log
      .append(receipt)
      .catch((error: unknown) => logger.warn("The tool receipt write failed.", { error: String(error) }));
  }

  forget(threadId: string): void {
    this.#keys.delete(threadId);
  }
}

const APP_ACTION_TOOLS: ReadonlySet<string> = new Set(["openbot.app_action_search", "openbot.app_action_call"]);
const WORKSPACE_TOOLS: ReadonlySet<string> = new Set([
  "openbot.workspace_shell",
  "openbot.workspace_git",
  "openbot.run_with_keys",
]);

/** Writes each receipt next to the tool's existing audit entries, and others to tool-receipts.jsonl. */
export class JsonlToolReceiptLog implements ToolReceiptLog {
  readonly #folder: string;
  #ready: Promise<unknown> | null = null;

  constructor(folder: string) {
    this.#folder = folder;
  }

  pathFor(tool: string): string {
    const file = APP_ACTION_TOOLS.has(tool)
      ? APP_ACTION_AUDIT_FILE
      : WORKSPACE_TOOLS.has(tool)
        ? WORKSPACE_TOOLS_AUDIT_FILE
        : TOOL_RECEIPTS_FILE;
    return join(this.#folder, file);
  }

  async append(receipt: ToolReceipt): Promise<void> {
    const path = this.pathFor(receipt.tool);
    this.#ready ??= mkdir(dirname(path), { recursive: true });
    await this.#ready;
    await appendFile(path, `${JSON.stringify(receipt)}\n`, { encoding: "utf8", mode: 0o600 });
  }
}
