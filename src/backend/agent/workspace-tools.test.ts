import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SavedApiKey } from "../agent-api-keys";
import { OPENBOT_TOOL_DEFINITIONS } from "../openbot-tools";
import type { DynamicToolCallParams } from "../protocol";
import type { AppActionApprovalGate } from "./app-actions";
import { parseApprovalRules, type StandingRequest, standingRule } from "./approval-rules";
import type { ToolApprovalDecision } from "./attention-registry";
import { handleRunWithKeys, maskValues, publicKeyList } from "./key-runner";
import {
  BUILTIN_TOOL_CATALOG,
  discoverTools,
  resolveDeferredTool,
  SEARCHABLE_TOOL_CATALOG,
  toolCatalogNames,
} from "./tool-catalog";
import {
  argsOutsideRoot,
  gitPlan,
  handleWorkspaceTool,
  loadSelfModifyWorkspace,
  SELF_MODIFY_CONFIG_FILE,
  shellRisk,
  type WorkspaceToolAuditEntry,
} from "./workspace-tools";

function call(tool: string, args: unknown): DynamicToolCallParams {
  return { threadId: "thread-1", turnId: "turn-1", callId: "call-1", namespace: "openbot", tool, arguments: args };
}

function resultText(response: unknown): string {
  return JSON.stringify(response);
}

class MemoryAudit {
  readonly entries: WorkspaceToolAuditEntry[] = [];
  append(entry: WorkspaceToolAuditEntry): Promise<void> {
    this.entries.push(entry);
    return Promise.resolve();
  }
}

function gate(decision: ToolApprovalDecision, asked: string[], person = true): AppActionApprovalGate {
  return {
    requestedByPerson: person,
    requestersAllowed: true,
    approve: (reason) =>
      Effect.sync(() => {
        asked.push(reason);
        return decision;
      }),
  };
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.test",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.test",
    },
  }).toString();

let root = "";
let remote = "";

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "self-modify-")));
  remote = await realpath(await mkdtemp(join(tmpdir(), "self-modify-remote-")));
  git(remote, "init", "--bare", "-q");
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.name", "t");
  git(root, "config", "user.email", "t@example.test");
  await writeFile(join(root, "a.txt"), "one\n");
  git(root, "add", "a.txt");
  git(root, "commit", "-q", "-m", "first");
  git(root, "remote", "add", "origin", remote);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(remote, { recursive: true, force: true });
});

describe("risk classes", () => {
  it("classifies commands and refuses shells and shell pushes", () => {
    expect(shellRisk(["rg", "foo"]).risk).toBe("read");
    expect(shellRisk(["git", "status"]).risk).toBe("read");
    expect(shellRisk(["bun", "run", "typecheck:node"]).risk).toBe("write");
    expect(shellRisk(["rm", "-rf", "src"]).risk).toBe("destructive");
    expect(shellRisk(["bun", "run", "restart"]).risk).toBe("destructive");
    expect(shellRisk(["python3", "-c", "print(1)"]).risk).toBe("destructive");
    expect(shellRisk(["git", "reset", "--hard"]).risk).toBe("destructive");
    expect(shellRisk(["bash", "-c", "ls"]).risk).toBe("refused");
    expect(shellRisk(["sudo", "ls"]).risk).toBe("refused");
    expect(shellRisk(["git", "push"]).risk).toBe("refused");
  });

  it("keeps every path inside the clone", () => {
    expect(argsOutsideRoot(root, root, ["cat", "a.txt", "src/x.ts"])).toEqual([]);
    expect(argsOutsideRoot(root, root, ["cat", "/etc/passwd", "../x", "~/.ssh/id_rsa", "--file=/tmp/x"])).toEqual([
      "/etc/passwd",
      "../x",
      "~/.ssh/id_rsa",
      "--file=/tmp/x",
    ]);
  });

  it("pushes only the current agent/* branch and never to main", () => {
    expect(gitPlan({ op: "push" }, "main").risk).toBe("refused");
    expect(gitPlan({ op: "commit", message: "x" }, "main").risk).toBe("refused");
    expect(gitPlan({ op: "create_branch", branch: "feature/x" }, "main").risk).toBe("refused");
    expect(gitPlan({ op: "push" }, "agent/voice")).toEqual({
      argv: ["git", "push", "origin", "HEAD:refs/heads/agent/voice"],
      risk: "destructive",
      reason: "git push origin agent/voice",
    });
  });

  it("loads the tools on demand, outside the default catalog", () => {
    const names = OPENBOT_TOOL_DEFINITIONS.map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining(["workspace_shell", "workspace_git", "run_with_keys", "voice_set"]));
    const onDemand = ["openbot.workspace_shell", "openbot.workspace_git", "openbot.run_with_keys", "openbot.voice_set"];
    const core = BUILTIN_TOOL_CATALOG.map((tool) => tool.name);
    for (const name of onDemand) expect(core).not.toContain(name);
    expect(toolCatalogNames("codex")).not.toContain("workspace_shell");
    const found = discoverTools(
      {
        threadId: "t",
        turnId: "u",
        callId: "c",
        namespace: "openbot",
        tool: "tool_search",
        arguments: { query: "workspace_git" },
      },
      "codex",
    );
    const first = found.tools[0];
    expect(first?.name).toBe("openbot.workspace_git");
    expect(first && "inputSchema" in first).toBe(true);
    const resolved = resolveDeferredTool(
      {
        threadId: "t",
        turnId: "u",
        callId: "c",
        namespace: "openbot",
        tool: "tool_call",
        arguments: { name: "openbot.voice_set", arguments: { speed: 1.1 } },
      },
      "codex",
    );
    expect(resolved).toMatchObject({ namespace: "openbot", tool: "voice_set" });
    expect(SEARCHABLE_TOOL_CATALOG.map((tool) => tool.name)).toEqual(expect.arrayContaining(onDemand));
  });
});

describe("workspace tools", () => {
  it("runs a read at once in the clone and logs it", async () => {
    const audit = new MemoryAudit();
    const asked: string[] = [];
    const result = await Effect.runPromise(
      handleWorkspaceTool(call("workspace_shell", { argv: ["cat", "a.txt"] }), "agent-1", {
        workspace: { root, audit },
        gate: gate("accept", asked),
        redact: (text) => text,
      }),
    );
    expect(resultText(result)).toContain("one");
    expect(asked).toEqual([]);
    expect(audit.entries.map((entry) => [entry.risk, entry.outcome])).toEqual([["read", "ok"]]);
  });

  it("refuses a write outside a person's request and asks the owner inside one", async () => {
    const audit = new MemoryAudit();
    const asked: string[] = [];
    const refused = await Effect.runPromise(
      handleWorkspaceTool(call("workspace_git", { op: "create_branch", branch: "agent/one" }), "agent-1", {
        workspace: { root, audit },
        gate: gate("accept", asked, false),
        redact: (text) => text,
      }),
    );
    expect(resultText(refused)).toContain("Only a person's own message");
    const denied = await Effect.runPromise(
      handleWorkspaceTool(call("workspace_git", { op: "create_branch", branch: "agent/one" }), "agent-1", {
        workspace: { root, audit },
        gate: gate("decline", asked),
        redact: (text) => text,
      }),
    );
    expect(resultText(denied)).toContain("declined");
    expect(git(root, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("main");
  });

  it("commits and pushes an agent branch after the owner approves each step", async () => {
    const audit = new MemoryAudit();
    const asked: string[] = [];
    const options = { workspace: { root, audit }, gate: gate("accept", asked), redact: (text: string) => text };
    const run = (args: unknown) =>
      Effect.runPromise(handleWorkspaceTool(call("workspace_git", args), "agent-1", options));
    await run({ op: "create_branch", branch: "agent/voice" });
    await writeFile(join(root, "a.txt"), "two\n");
    await run({ op: "add", paths: ["a.txt"] });
    await run({ op: "commit", message: "Change a" });
    const pushed = await run({ op: "push" });
    expect(resultText(pushed)).toContain('\\"exitCode\\":0');
    expect(git(remote, "branch", "--list").trim()).toBe("agent/voice");
    expect(asked.length).toBe(4);
    expect(asked[3]).toContain("destructive");
    expect(audit.entries.filter((entry) => entry.outcome === "approval-granted").length).toBe(4);
  });

  it("runs a write under the owner's rule, but still asks before a push", async () => {
    const audit = new MemoryAudit();
    const asked: string[] = [];
    const rules = parseApprovalRules(
      JSON.stringify({
        version: 1,
        rules: [
          { id: "branches", tool: "workspace_git", match: "git switch -c agent/*" },
          { id: "everything", tool: "workspace_git", match: "*" },
        ],
      }),
    );
    const options = {
      workspace: { root, audit },
      gate: {
        ...gate("decline", asked),
        standing: (request: StandingRequest) => standingRule(rules, request)?.id ?? null,
      },
      redact: (text: string) => text,
    };
    const run = (args: unknown) =>
      Effect.runPromise(handleWorkspaceTool(call("workspace_git", args), "agent-1", options));
    await run({ op: "create_branch", branch: "agent/rule" });
    expect(git(root, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("agent/rule");
    expect(asked).toEqual([]);
    expect(audit.entries.map((entry) => entry.outcome)).toEqual(["approval-rule", "ok"]);
    const pushed = await run({ op: "push" });
    expect(resultText(pushed)).toContain("declined");
    expect(asked).toHaveLength(1);
  });

  it("tells the agent how to set up a missing workspace", async () => {
    const result = await Effect.runPromise(
      handleWorkspaceTool(call("workspace_git", { op: "status" }), "agent-1", {
        workspace: null,
        gate: null,
        redact: (text) => text,
      }),
    );
    expect(resultText(result)).toContain(SELF_MODIFY_CONFIG_FILE);
    expect(await loadSelfModifyWorkspace(root)).toBeNull();
    await writeFile(join(root, SELF_MODIFY_CONFIG_FILE), "not json");
    expect(await loadSelfModifyWorkspace(root)).toBeNull();
    await writeFile(join(root, SELF_MODIFY_CONFIG_FILE), JSON.stringify({ root }));
    expect((await loadSelfModifyWorkspace(root))?.root).toBe(root);
  });
});

describe("run_with_keys", () => {
  it("gives the key only to the process and masks it in the output", async () => {
    const keyFile = join(root, "key.txt");
    await writeFile(keyFile, "sk-test-secret-value-1234\n");
    const keys: SavedApiKey[] = [{ name: "DEMO_API_KEY", path: keyFile }];
    const result = await Effect.runPromise(
      handleRunWithKeys(
        call("run_with_keys", { argv: ["printenv", "DEMO_API_KEY"], keys: ["DEMO_API_KEY"] }),
        "agent-1",
        {
          listKeys: () => Effect.succeed(keys),
          workspace: () => root,
        },
      ),
    );
    const text = resultText(result);
    expect(text).not.toContain("sk-test-secret-value-1234");
    expect(text).toContain("[redacted]");
    expect(text).toContain('\\"exitCode\\":0');
  });

  it("does not pass the host environment or unknown keys", async () => {
    process.env.OPENBOT_TEST_HOST_SECRET = "host-only";
    const result = await Effect.runPromise(
      handleRunWithKeys(call("run_with_keys", { argv: ["printenv"], keys: ["MISSING_KEY"] }), "agent-1", {
        listKeys: () => Effect.succeed([]),
        workspace: () => root,
      }),
    );
    expect(resultText(result)).toContain("No saved key named MISSING_KEY");
    const env = await Effect.runPromise(
      handleRunWithKeys(call("run_with_keys", { argv: ["printenv"], keys: ["A_KEY"] }), "agent-1", {
        listKeys: () => Effect.succeed([{ name: "A_KEY", path: join(root, "a.txt") }]),
        workspace: () => root,
      }),
    );
    expect(resultText(env)).not.toContain("host-only");
    delete process.env.OPENBOT_TEST_HOST_SECRET;
  });

  it("lists key names without file paths", () => {
    expect(
      publicKeyList([
        { name: "A", path: "/secret/path" },
        { name: "B", path: "/p", source: "vault" },
      ]),
    ).toEqual([{ name: "A" }, { name: "B", source: "vault" }]);
    expect(maskValues("token abcd1234 here", ["abcd1234"])).toBe("token [redacted] here");
  });
});
