// Standing approval rules, an idea from Nod (Apache-2.0); no Nod code is copied here.
//
// The owner writes rules in <userData>/approval-rules.json. A rule lets one kind of write step run
// without a card, still only on a person's own request from someone who may manage the agent.
// Rules never cover destructive, person-only, push or refused steps: those keep their own gates.
//
// {
//   "version": 1,
//   "rules": [
//     { "id": "notes", "tool": "app_action_call", "match": "notes.create" },
//     { "id": "commits", "tool": "workspace_git", "match": "git commit *", "agents": ["agent-id"] }
//   ]
// }
//
// "match" is the action id (app_action_call) or the command line (workspace_shell, workspace_git).
// A match ending in "*" covers every subject that starts with the text before it.

import { readFileSync, statSync } from "node:fs";
import { isDynamicRecord } from "@openbot/contracts/runtime-values";
import { createOpenBotLogger } from "@openbot/logging";

const logger = createOpenBotLogger("approval-rules");

export const APPROVAL_RULES_FILE = "approval-rules.json";

export const RULE_TOOLS = ["app_action_call", "workspace_shell", "workspace_git"] as const;
export type RuleTool = (typeof RULE_TOOLS)[number];

export interface ApprovalRule {
  readonly id: string;
  readonly tool: RuleTool;
  readonly match: string;
  readonly agents?: readonly string[];
}

export interface StandingRequest {
  readonly tool: RuleTool;
  readonly agentId: string;
  /** The action id or the command line. */
  readonly subject: string;
  /** Only "write" can match a rule. */
  readonly risk: string;
}

/** Returns the id of the rule that allows the request, or null when the owner must be asked. */
export type StandingApproval = (request: StandingRequest) => string | null;

const isRuleTool = (value: unknown): value is RuleTool => RULE_TOOLS.some((tool) => tool === value);

export function parseApprovalRules(text: string): ApprovalRule[] {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return [];
  }
  if (!isDynamicRecord(value) || value.version !== 1 || !Array.isArray(value.rules)) return [];
  const rules: ApprovalRule[] = [];
  for (const rule of value.rules) {
    if (!isDynamicRecord(rule)) continue;
    const { id, tool, match, agents } = rule;
    if (typeof id !== "string" || !id || !isRuleTool(tool) || typeof match !== "string") continue;
    const pattern = match.trim();
    // A bare "*" or an empty match would allow every write: refuse it.
    if (pattern.replace(/\*$/u, "").trim() === "") continue;
    if (agents !== undefined && !(Array.isArray(agents) && agents.every((agent) => typeof agent === "string")))
      continue;
    rules.push({ id, tool, match: pattern, ...(agents === undefined ? {} : { agents: agents.map(String) }) });
  }
  return rules;
}

function matches(pattern: string, subject: string): boolean {
  const text = subject.trim().replace(/\s+/gu, " ");
  if (pattern.endsWith("*")) return text.startsWith(pattern.slice(0, -1).replace(/\s+/gu, " "));
  return text === pattern.replace(/\s+/gu, " ");
}

export function standingRule(rules: readonly ApprovalRule[], request: StandingRequest): ApprovalRule | null {
  if (request.risk !== "write") return null;
  return (
    rules.find(
      (rule) =>
        rule.tool === request.tool &&
        (rule.agents === undefined || rule.agents.includes(request.agentId)) &&
        matches(rule.match, request.subject),
    ) ?? null
  );
}

/** Reads the owner's rules file, again whenever it changes. A missing or broken file has no rules. */
export class ApprovalRulesFile {
  readonly #path: string;
  #stamp = "";
  #rules: ApprovalRule[] = [];

  constructor(path: string) {
    this.#path = path;
  }

  rules(): readonly ApprovalRule[] {
    let stamp: string;
    try {
      const stat = statSync(this.#path);
      stamp = `${stat.mtimeMs}:${stat.size}`;
    } catch {
      this.#stamp = "";
      this.#rules = [];
      return this.#rules;
    }
    if (stamp !== this.#stamp) {
      this.#stamp = stamp;
      try {
        this.#rules = parseApprovalRules(readFileSync(this.#path, "utf8"));
      } catch (error) {
        logger.warn("The approval rules file could not be read.", { error: String(error) });
        this.#rules = [];
      }
    }
    return this.#rules;
  }

  readonly standing: StandingApproval = (request) => standingRule(this.rules(), request)?.id ?? null;
}
