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
  type AppActionApprovalGate,
  type AppActionAuditEntry,
  type AppActionInvoker,
  findAppAction,
  handleAppActionTool,
  JsonlAppActionAudit,
  PERSON_ONLY_ACTIONS,
  PERSON_ONLY_GROUPS,
  READ_ACTIONS,
  summarizeArgs,
} from "./app-actions";
import { parseApprovalRules, type StandingApproval, standingRule } from "./approval-rules";
import type { ToolApprovalDecision } from "./attention-registry";
import { BUILTIN_TOOL_CATALOG, ON_DEMAND_TOOL_CATALOG } from "./tool-catalog";

const repositoryRoot = resolve(import.meta.dirname, "../../..");

function requestIds(): string[] {
  return Object.entries(IPC_ENDPOINTS).flatMap(([group, endpoints]) =>
    Object.entries(endpoints)
      .filter(([, endpoint]) => endpoint.kind === "request")
      .map(([key]) => `${group}.${key}`),
  );
}

function channelOf(id: string): string {
  const action = findAppAction(id);
  if (!action) throw new Error(`${id} is missing.`);
  return action.channel;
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
    expect(ids).toHaveLength(890);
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
    expect(catalog).not.toContain("openbot.app_action_search");
    expect(ON_DEMAND_TOOL_CATALOG.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(["openbot.app_action_search", "openbot.app_action_call"]),
    );
  });
});

describe("app_action_call", () => {
  it("refuses a non-read action, does not run it, and logs the refusal", async () => {
    const audit = new MemoryAudit();
    const invoker = new FakeInvoker(new Map([[channelOf("agent.deleteAgent"), "null"]]));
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

  it("refuses write and person-only actions without an owner gate", async () => {
    const audit = new MemoryAudit();
    const invoker = new FakeInvoker(
      new Map(["agent.createAgent", "vault.reveal", "app.openExternal"].map((id) => [channelOf(id), "null"])),
    );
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
    expect(body.total).toBe(890);
    expect(body.actions).toContainEqual(
      expect.objectContaining({ id: "agent.listAgents", risk: "read", run: "now", scoped: true }),
    );
    expect(audit.entries).toEqual([expect.objectContaining({ tool: "app_action_search", outcome: "ok" })]);
  });

  it("lists all actions with limit 1000", async () => {
    const response = await run(call("app_action_search", { limit: 1000 }), null, new MemoryAudit());
    const body = JSON.parse(text(response));
    expect(body.actions).toHaveLength(890);
    expect(body.actions.every((action: { run: string }) => action.run === "no")).toBe(true);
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
      handleAppActionTool(call("app_action_call", { action: "vault.reveal" }), "agent-1", {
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

class FakeGate implements AppActionApprovalGate {
  readonly reasons: string[] = [];
  readonly requestedByPerson: boolean;
  readonly requestersAllowed: boolean;
  readonly #decision: ToolApprovalDecision;
  constructor(decision: ToolApprovalDecision, requestedByPerson = true, requestersAllowed = true) {
    this.#decision = decision;
    this.requestedByPerson = requestedByPerson;
    this.requestersAllowed = requestersAllowed;
  }
  standing: StandingApproval | undefined;
  approve(reason: string) {
    this.reasons.push(reason);
    return Effect.succeed(this.#decision);
  }
}

function runGated(params: DynamicToolCallParams, invoker: AppActionInvoker, audit: MemoryAudit, gate: FakeGate) {
  return Effect.runPromise(handleAppActionTool(params, "agent-1", { invoker, audit, gate, redact: (value) => value }));
}

describe("owner approval for write and destructive actions", () => {
  const write = () =>
    call("app_action_call", { action: "agent.setSidebarPins", payload: { pins: ["a1"], apiKey: "sk-secret-123" } });

  it("lists only real endpoints as person-only actions", () => {
    for (const id of Object.keys(PERSON_ONLY_ACTIONS)) expect(findAppAction(id)?.risk).toBe("person-only");
    expect(findAppAction("agent.respondToApproval")?.risk).toBe("person-only");
    expect(findAppAction("servers.join")?.risk).toBe("person-only");
    expect(findAppAction("agent.setSidebarPins")?.risk).toBe("write");
  });

  it("runs a write after the owner accepts, and logs each step", async () => {
    const audit = new MemoryAudit();
    const invoker = new FakeInvoker(new Map([[channelOf("agent.setSidebarPins"), '{"ok":true}']]));
    const gate = new FakeGate("accept");
    const response = await runGated(write(), invoker, audit, gate);
    expect(response.success).toBe(true);
    expect(invoker.calls).toHaveLength(1);
    expect(gate.reasons).toHaveLength(1);
    expect(gate.reasons[0]).toContain("agent.setSidebarPins");
    expect(gate.reasons[0]).toContain('"apiKey":"[redacted]"');
    expect(gate.reasons[0]).not.toContain("sk-secret-123");
    expect(audit.entries.map((entry) => entry.outcome)).toEqual(["approval-requested", "approval-granted", "ok"]);
  });

  it("does not run when the owner denies", async () => {
    const audit = new MemoryAudit();
    const invoker = new FakeInvoker(new Map([[channelOf("agent.setSidebarPins"), "null"]]));
    const response = await runGated(write(), invoker, audit, new FakeGate("decline"));
    expect(text(response)).toContain("declined");
    expect(invoker.calls).toEqual([]);
    expect(audit.entries.map((entry) => entry.outcome)).toEqual(["approval-requested", "approval-denied"]);
  });

  it("does not run when nobody answers the card", async () => {
    const audit = new MemoryAudit();
    const invoker = new FakeInvoker(new Map([[channelOf("agent.setSidebarPins"), "null"]]));
    const response = await runGated(write(), invoker, audit, new FakeGate("cancel"));
    expect(text(response)).toContain("cancelled");
    expect(invoker.calls).toEqual([]);
    expect(audit.entries.map((entry) => entry.outcome)).toEqual(["approval-requested", "approval-cancelled"]);
  });

  it("refuses an automated, routine or channel turn without a card", async () => {
    const audit = new MemoryAudit();
    const invoker = new FakeInvoker(new Map([[channelOf("agent.deleteAgent"), "null"]]));
    const gate = new FakeGate("accept", false);
    const response = await runGated(
      call("app_action_call", { action: "agent.deleteAgent", payload: "a2" }),
      invoker,
      audit,
      gate,
    );
    expect(response.success).toBe(false);
    expect(gate.reasons).toEqual([]);
    expect(invoker.calls).toEqual([]);
    expect(audit.entries.map((entry) => entry.outcome)).toEqual(["refused"]);
  });

  it("refuses a requester without manage access", async () => {
    const audit = new MemoryAudit();
    const invoker = new FakeInvoker(new Map([[channelOf("agent.setSidebarPins"), "null"]]));
    const gate = new FakeGate("accept", true, false);
    const response = await runGated(write(), invoker, audit, gate);
    expect(response.success).toBe(false);
    expect(gate.reasons).toEqual([]);
    expect(audit.entries.map((entry) => entry.outcome)).toEqual(["refused"]);
  });

  it("never asks for a person-only action", async () => {
    const audit = new MemoryAudit();
    const invoker = new FakeInvoker(new Map([[channelOf("agent.respondToApproval"), "null"]]));
    const gate = new FakeGate("accept");
    const response = await runGated(
      call("app_action_call", { action: "agent.respondToApproval" }),
      invoker,
      audit,
      gate,
    );
    expect(response.success).toBe(false);
    expect(gate.reasons).toEqual([]);
    expect(invoker.calls).toEqual([]);
    expect(audit.entries.map((entry) => [entry.risk, entry.outcome])).toEqual([["person-only", "refused"]]);
  });

  it("tells the agent which actions need approval", async () => {
    const response = await runGated(
      call("app_action_search", { query: "sidebar pins" }),
      new FakeInvoker(new Map([[channelOf("agent.setSidebarPins"), "null"]])),
      new MemoryAudit(),
      new FakeGate("accept"),
    );
    expect(JSON.parse(text(response)).actions).toContainEqual(
      expect.objectContaining({ id: "agent.setSidebarPins", run: "owner-approval" }),
    );
  });
});

describe("standing approval rules", () => {
  const rules = parseApprovalRules(
    JSON.stringify({
      version: 1,
      rules: [
        { id: "pins", tool: "app_action_call", match: "agent.setSidebarPins" },
        { id: "agents", tool: "app_action_call", match: "agent.*" },
      ],
    }),
  );
  const withRules = (gate: FakeGate) => {
    gate.standing = (request) => standingRule(rules, request)?.id ?? null;
    return gate;
  };
  const pins = () => call("app_action_call", { action: "agent.setSidebarPins", payload: { pins: ["a1"] } });

  it("runs a matching write without a card and logs the rule", async () => {
    const audit = new MemoryAudit();
    const invoker = new FakeInvoker(new Map([[channelOf("agent.setSidebarPins"), '{"ok":true}']]));
    const gate = withRules(new FakeGate("decline"));
    const response = await runGated(pins(), invoker, audit, gate);
    expect(response.success).toBe(true);
    expect(gate.reasons).toEqual([]);
    expect(invoker.calls).toHaveLength(1);
    expect(audit.entries.map((entry) => [entry.outcome, entry.detail])).toEqual([
      ["approval-rule", "Owner rule pins"],
      ["ok", undefined],
    ]);
  });

  it("still asks for destructive actions and still needs a person's own request", async () => {
    const audit = new MemoryAudit();
    const invoker = new FakeInvoker(
      new Map([
        [channelOf("agent.deleteAgent"), "null"],
        [channelOf("agent.setSidebarPins"), "null"],
      ]),
    );
    const gate = withRules(new FakeGate("decline"));
    await runGated(
      call("app_action_call", { action: "agent.deleteAgent", payload: { agentId: "a" } }),
      invoker,
      audit,
      gate,
    );
    expect(gate.reasons).toHaveLength(1);
    expect(invoker.calls).toEqual([]);

    const routine = withRules(new FakeGate("accept", false));
    const refused = await runGated(pins(), invoker, audit, routine);
    expect(text(refused)).toContain("Only a person's own message");
    expect(invoker.calls).toEqual([]);
  });
});
