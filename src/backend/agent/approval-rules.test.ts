import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ApprovalRulesFile, parseApprovalRules, standingRule } from "./approval-rules";

const folders: string[] = [];
afterEach(async () => {
  await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});

const rulesText = (rules: unknown[]) => JSON.stringify({ version: 1, rules });

describe("approval rules", () => {
  it("keeps only well-formed rules and never a catch-all", () => {
    const rules = parseApprovalRules(
      rulesText([
        { id: "ok", tool: "app_action_call", match: "notes.create" },
        { id: "all", tool: "app_action_call", match: "*" },
        { id: "empty", tool: "workspace_git", match: "  " },
        { id: "tool", tool: "run_with_keys", match: "x" },
        { id: "agents", tool: "workspace_shell", match: "ls", agents: [1] },
        { tool: "workspace_shell", match: "ls" },
      ]),
    );
    expect(rules.map((rule) => rule.id)).toEqual(["ok"]);
    expect(parseApprovalRules("not json")).toEqual([]);
    expect(parseApprovalRules(JSON.stringify({ version: 2, rules: [] }))).toEqual([]);
  });

  it("matches only write steps, for the listed agents, by exact text or prefix", () => {
    const rules = parseApprovalRules(
      rulesText([
        { id: "commit", tool: "workspace_git", match: "git commit *", agents: ["agent-1"] },
        { id: "pins", tool: "app_action_call", match: "agent.setSidebarPins" },
      ]),
    );
    const git = { tool: "workspace_git" as const, agentId: "agent-1", subject: "git commit -m  x", risk: "write" };
    expect(standingRule(rules, git)?.id).toBe("commit");
    expect(standingRule(rules, { ...git, agentId: "agent-2" })).toBeNull();
    expect(standingRule(rules, { ...git, risk: "destructive" })).toBeNull();
    expect(standingRule(rules, { ...git, risk: "person-only" })).toBeNull();
    expect(standingRule(rules, { ...git, tool: "workspace_shell" })).toBeNull();
    const pins = { tool: "app_action_call" as const, agentId: "a", subject: "agent.setSidebarPins", risk: "write" };
    expect(standingRule(rules, pins)?.id).toBe("pins");
    expect(standingRule(rules, { ...pins, subject: "agent.setSidebarPinsAndMore" })).toBeNull();
  });

  it("reads the owner's file again when it changes, and has no rules without it", async () => {
    const folder = await mkdtemp(join(tmpdir(), "rules-"));
    folders.push(folder);
    const path = join(folder, "approval-rules.json");
    const file = new ApprovalRulesFile(path);
    const request = { tool: "app_action_call" as const, agentId: "a", subject: "notes.create", risk: "write" };
    expect(file.standing(request)).toBeNull();
    await writeFile(path, rulesText([{ id: "notes", tool: "app_action_call", match: "notes.create" }]));
    expect(file.standing(request)).toBe("notes");
    await writeFile(path, rulesText([]));
    await utimes(path, new Date(), new Date(Date.now() + 5_000));
    expect(file.standing(request)).toBeNull();
    await rm(path);
    expect(file.standing(request)).toBeNull();
  });
});
