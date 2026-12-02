// @vitest-environment node

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { IPC_ENDPOINTS } from "@openbot/contracts/ipc";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { renderSignatures } from "../../../scripts/app-action-signatures";
import { OPENBOT_TOOL_DEFINITIONS } from "../openbot-tools";
import type { DynamicToolCallParams } from "../protocol";
import {
  APP_ACTIONS,
  type AppActionAuditEntry,
  type AppActionInvoker,
  findAppAction,
  handleAppActionTool,
  JsonlAppActionAudit,
  PERSON_ONLY_GROUPS,
  READ_ACTIONS,
  summarizeArgs,
} from "./app-actions";
import { BUILTIN_TOOL_CATALOG } from "./tool-catalog";

const repositoryRoot = resolve(import.meta.dirname, "../../..");

function requestIds(): string[] {
  return Object.entries(IPC_ENDPOINTS).flatMap(([group, endpoints]) =>
    Object.entries(endpoints)
      .filter(([, endpoint]) => endpoint.kind === "request")
      .map(([key]) => `${group}.${key}`),
  );
}

function call(tool: string, args: unknown): DynamicToolCallParams {
  return { threadId: "thread-1", turnId: "turn-1", callId: "call-1", namespace: "openbot", tool, arguments: args };
}

class MemoryAudit {
  readonly entries: AppActionAuditEntry[] = [];
  append(entry: AppActionAuditEntry): Promise<void> {
    this.entries.push(entry);
    return Promise.resolve();
  }
}

class FakeInvoker implements AppActionInvoker {
  readonly calls: Array<{ channel: string; payload: unknown }> = [];
  readonly #results: ReadonlyMap<string, string>;
  constructor(results: ReadonlyMap<string, string>) {
    this.#results = results;
  }
  callable(channel: string): boolean {
    return this.#results.has(channel);
  }
  invoke(channel: string, payload: unknown): Promise<string> {
    this.calls.push({ channel, payload });
    const result = this.#results.get(channel);
    return result === undefined ? Promise.reject(new Error("no handler")) : Promise.resolve(result);
  }
}

function run(params: DynamicToolCallParams, invoker: AppActionInvoker | null, audit: MemoryAudit) {
  return Effect.runPromise(
    handleAppActionTool(params, "agent-1", { invoker, audit, redact: (text) => text, now: () => new Date(0) }),
  );
}

function text(response: { contentItems: Array<{ type: "inputText"; text: string }> }): string {
  return response.contentItems.map((item) => item.text).join("");
}

describe("app action registry", () => {
  it("catalogs every request endpoint of IPC_ENDPOINTS once", () => {
    const ids = requestIds();
    expect(ids).toHaveLength(886);
    expect(APP_ACTIONS.map((action) => action.id)).toEqual(ids);
    expect(new Set(APP_ACTIONS.map((action) => action.channel)).size).toBe(ids.length);
  });

  it("lists only real endpoints as read", () => {
    const ids = new Set(requestIds());
    expect([...READ_ACTIONS].filter((id) => !ids.has(id))).toEqual([]);
    expect(APP_ACTIONS.filter((action) => action.risk === "read").map((action) => action.id)).toEqual(
      requestIds().filter((id) => READ_ACTIONS.has(id)),
    );
  });

  it("never reads secrets, sign-in, payments or native windows", () => {
    const sensitive = APP_ACTIONS.filter(
      (action) =>
        action.risk === "read" &&
        (PERSON_ONLY_GROUPS[action.group] !== undefined ||
          /ApiKey|Secret|Token|Password|reveal|copy|McpServer|Environment/u.test(action.key)),
    );
    expect(sensitive.map((action) => action.id)).toEqual([]);
    expect(findAppAction("vault.reveal")?.risk).toBe("person-only");
    expect(findAppAction("providers.setProviderApiKey")?.risk).toBe("person-only");
    expect(findAppAction("agent.deleteAgent")?.risk).toBe("destructive");
    expect(findAppAction("agent.createAgent")?.risk).toBe("write");
    expect(findAppAction("agent:list")?.id).toBe("agent.listAgents");
  });

  it("keeps the generated signatures in step with the IPC manifest", async () => {
    const manifest = await readFile(join(repositoryRoot, "packages/contracts/src/ipc-endpoints.ts"), "utf8");
    const generated = await readFile(join(import.meta.dirname, "app-action-signatures.generated.ts"), "utf8");
    expect(generated).toBe(renderSignatures(manifest));
    expect(APP_ACTIONS.filter((action) => action.payloadType === "unknown")).toEqual([]);
  });

  it("is in the agent's openbot tools and the tool catalog", () => {
    const names = OPENBOT_TOOL_DEFINITIONS.map((definition) => definition.name);
    expect(names).toContain("app_action_search");
    expect(names).toContain("app_action_call");
    const catalog = BUILTIN_TOOL_CATALOG.map((tool) => tool.name);
    expect(catalog).toContain("openbot.app_action_search");
    expect(catalog).toContain("openbot.app_action_call");
  });
});

describe("app_action_call", () => {
  it("refuses a non-read action, does not run it, and logs the refusal", async () => {
    const audit = new MemoryAudit();
    const invoker = new FakeInvoker(new Map([["agent:delete", "null"]]));
    const response = await run(
      call("app_action_call", { action: "agent.deleteAgent", payload: "agent-2" }),
      invoker,
      audit,
    );
    expect(response.success).toBe(false);
    expect(text(response)).toContain("destructive");
    expect(invoker.calls).toEqual([]);
    expect(audit.entries).toEqual([
      expect.objectContaining({
        tool: "app_action_call",
        agentId: "agent-1",
        actionId: "agent.deleteAgent",
        risk: "destructive",
        outcome: "refused",
        at: "1970-01-01T00:00:00.000Z",
      }),
    ]);
  });

  it("refuses write and person-only actions too", async () => {
    const audit = new MemoryAudit();
    const invoker = new FakeInvoker(new Map());
    for (const action of ["agent.createAgent", "vault.reveal", "app.openExternal"]) {
      const response = await run(call("app_action_call", { action }), invoker, audit);
      expect(response.success).toBe(false);
    }
    expect(audit.entries.map((entry) => [entry.actionId, entry.outcome])).toEqual([
      ["agent.createAgent", "refused"],
      ["vault.reveal", "refused"],
      ["app.openExternal", "refused"],
    ]);
    expect(invoker.calls).toEqual([]);
  });

  it("runs a read action and wraps a scoped payload for the Local server", async () => {
    const audit = new MemoryAudit();
    const listAgents = findAppAction("agent.listAgents");
    if (!listAgents) throw new Error("agent.listAgents is missing.");
    const invoker = new FakeInvoker(new Map([[listAgents.channel, '[{"id":"a1","name":"Resume-Card Job Agent"}]']]));
    const response = await run(call("app_action_call", { action: "agent.listAgents" }), invoker, audit);
    expect(response.success).toBe(true);
    expect(JSON.parse(text(response))).toEqual({
      action: "agent.listAgents",
      resultType: listAgents.resultType,
      result: [{ id: "a1", name: "Resume-Card Job Agent" }],
    });
    expect(invoker.calls).toEqual([{ channel: listAgents.channel, payload: { serverId: "local", payload: null } }]);
    expect(audit.entries).toEqual([
      expect.objectContaining({ actionId: "agent.listAgents", risk: "read", outcome: "ok" }),
    ]);
  });

  it("reports a read action that has no in-process handler as not callable", async () => {
    const audit = new MemoryAudit();
    const response = await run(
      call("app_action_call", { action: "app.getAppInfo" }),
      new FakeInvoker(new Map()),
      audit,
    );
    expect(response.success).toBe(false);
    expect(audit.entries.map((entry) => entry.outcome)).toEqual(["not-callable"]);
  });

  it("logs unknown actions and handler errors", async () => {
    const audit = new MemoryAudit();
    const invoker = new FakeInvoker(new Map());
    await run(call("app_action_call", { action: "nope.nothing" }), invoker, audit);
    const failing: AppActionInvoker = {
      callable: () => true,
      invoke: () => Promise.reject(new Error("boom")),
    };
    const response = await run(call("app_action_call", { action: "app.getAppInfo" }), failing, audit);
    expect(text(response)).toContain("boom");
    expect(audit.entries.map((entry) => entry.outcome)).toEqual(["not-found", "error"]);
  });
});

describe("app_action_search", () => {
  it("finds actions by words and risk, and logs the search", async () => {
    const audit = new MemoryAudit();
    const invoker = new FakeInvoker(new Map([[findAppAction("agent.listAgents")?.channel ?? "", "[]"]]));
    const response = await run(call("app_action_search", { query: "list agents", risk: "read" }), invoker, audit);
    const body = JSON.parse(text(response));
    expect(body.total).toBe(886);
    expect(body.actions).toContainEqual(
      expect.objectContaining({ id: "agent.listAgents", risk: "read", callable: true, scoped: true }),
    );
    expect(audit.entries).toEqual([expect.objectContaining({ tool: "app_action_search", outcome: "ok" })]);
  });

  it("lists all actions with limit 1000", async () => {
    const response = await run(call("app_action_search", { limit: 1000 }), null, new MemoryAudit());
    const body = JSON.parse(text(response));
    expect(body.actions).toHaveLength(886);
    expect(body.actions.every((action: { callable: boolean }) => action.callable === false)).toBe(true);
  });
});

describe("audit log", () => {
  let folder: string | null = null;
  afterEach(async () => {
    if (folder) await rm(folder, { recursive: true, force: true });
    folder = null;
  });

  it("redacts secret-looking argument keys", () => {
    expect(summarizeArgs({ agentId: "a1", apiKey: "sk-live-1234567890", nested: { password: "x" } })).toBe(
      '{"agentId":"a1","apiKey":"[redacted]","nested":{"password":"[redacted]"}}',
    );
  });

  it("appends JSON lines to the audit file", async () => {
    folder = await mkdtemp(join(tmpdir(), "app-actions-audit-"));
    const path = join(folder, "logs", "app-actions-audit.jsonl");
    const audit = new JsonlAppActionAudit(path);
    await Effect.runPromise(
      handleAppActionTool(call("app_action_call", { action: "agent.deleteAgent" }), "agent-1", {
        invoker: null,
        audit,
        redact: (value) => value,
      }),
    );
    await Effect.runPromise(
      handleAppActionTool(call("app_action_search", { query: "memory" }), "agent-1", {
        invoker: null,
        audit,
        redact: (value) => value,
      }),
    );
    const lines = (await readFile(path, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(lines.map((line) => [line.tool, line.outcome])).toEqual([
      ["app_action_call", "refused"],
      ["app_action_search", "ok"],
    ]);
  });
});
