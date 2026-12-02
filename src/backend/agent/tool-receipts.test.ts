import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { JsonlToolReceiptLog, type ToolReceipt, type ToolReceiptLog, ToolReceipts } from "./tool-receipts";

const call = {
  threadId: "thread-1",
  turnId: "turn-1",
  callId: "call-1",
  namespace: "openbot",
  tool: "workspace_shell",
  arguments: { command: "ls" },
};
const result = { success: true, contentItems: [{ type: "inputText" as const, text: '{"stdout":"a.txt"}' }] };

class MemoryLog implements ToolReceiptLog {
  readonly lines: ToolReceipt[] = [];
  async append(receipt: ToolReceipt): Promise<void> {
    this.lines.push(receipt);
  }
}

const folders: string[] = [];
afterEach(async () => {
  await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});

describe("tool receipts", () => {
  it("verifies a receipt only for the call and result it was issued for", () => {
    const receipts = new ToolReceipts();
    const receipt = receipts.issue("agent-1", call, result);
    expect(receipt.tool).toBe("openbot.workspace_shell");
    expect(receipts.verify(receipt, call, result)).toBe(true);
    expect(receipts.authentic(receipt)).toBe(true);

    const changed = { ...result, contentItems: [{ type: "inputText" as const, text: '{"stdout":"pwned"}' }] };
    expect(receipts.verify(receipt, call, changed)).toBe(false);
    expect(receipts.verify(receipt, { ...call, arguments: { command: "rm" } }, result)).toBe(false);
    expect(receipts.verify(receipt, { ...call, callId: "call-2" }, result)).toBe(false);
    expect(receipts.verify({ ...receipt, success: false }, call, { ...result, success: false })).toBe(false);
  });

  it("rejects forged receipts and receipts from another process or thread", () => {
    const receipts = new ToolReceipts();
    const receipt = receipts.issue("agent-1", call, result);
    expect(receipts.verify({ ...receipt, mac: "00".repeat(32) }, call, result)).toBe(false);
    expect(receipts.verify({ ...receipt, mac: "abc" }, call, result)).toBe(false);
    expect(receipts.authentic({ ...receipt, tool: "openbot.workspace_git" })).toBe(false);

    const other = new ToolReceipts();
    expect(other.verify(receipt, call, result)).toBe(false);
    other.issue("agent-1", { ...call, threadId: "thread-2" }, result);
    expect(receipts.authentic({ ...receipt, threadId: "thread-2" })).toBe(false);

    receipts.forget("thread-1");
    expect(receipts.verify(receipt, call, result)).toBe(false);
  });

  it("keeps the key out of the receipt and records it in the log", async () => {
    const log = new MemoryLog();
    const receipts = new ToolReceipts(log, () => new Date("2026-12-02T05:00:00.000Z"));
    const receipt = receipts.issue("agent-1", call, result);
    receipts.record(receipt);
    await expect.poll(() => log.lines.length).toBe(1);
    expect(Object.keys(receipt).sort()).toEqual(
      [
        "type",
        "v",
        "id",
        "at",
        "agentId",
        "threadId",
        "turnId",
        "callId",
        "tool",
        "success",
        "args",
        "result",
        "mac",
      ].sort(),
    );
    expect(JSON.stringify(receipt)).not.toContain("a.txt");
    expect(log.lines[0]?.at).toBe("2026-12-02T05:00:00.000Z");
  });

  it("writes each receipt next to that tool's audit entries", async () => {
    const folder = await mkdtemp(join(tmpdir(), "receipts-"));
    folders.push(folder);
    const log = new JsonlToolReceiptLog(folder);
    expect(log.pathFor("openbot.app_action_call")).toBe(join(folder, "app-actions-audit.jsonl"));
    expect(log.pathFor("openbot.run_with_keys")).toBe(join(folder, "workspace-tools-audit.jsonl"));
    expect(log.pathFor("openbot.web_search")).toBe(join(folder, "tool-receipts.jsonl"));
    const receipts = new ToolReceipts(log);
    const receipt = receipts.issue("agent-1", call, result);
    await log.append(receipt);
    const line = JSON.parse((await readFile(join(folder, "workspace-tools-audit.jsonl"), "utf8")).trim());
    expect(line).toEqual(receipt);
    expect(receipts.authentic(line)).toBe(true);
  });
});
