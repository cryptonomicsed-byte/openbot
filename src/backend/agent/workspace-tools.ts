import { execFile } from "node:child_process";
import { appendFile, mkdir, readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createOpenBotLogger, redactText } from "@openbot/logging";
import { Effect, Result } from "effect";
import { z } from "zod";
import type { DynamicToolCallParams } from "../protocol";
import { minimalCommandEnvironment } from "../spawn-environment";
import { type AppActionApprovalGate, summarizeArgs } from "./app-actions";
import { type OpenBotToolResponse, openBotToolFailure, openBotToolResult } from "./routine-tools";

const logger = createOpenBotLogger("workspace-tools");

export const SELF_MODIFY_CONFIG_FILE = "self-modify-workspace.json";
export const WORKSPACE_TOOLS_AUDIT_FILE = "workspace-tools-audit.jsonl";
export const AGENT_BRANCH_PREFIX = "agent/";

export const WORKSPACE_TOOL_NAMES: ReadonlySet<string> = new Set(["workspace_shell", "workspace_git"]);

export type WorkspaceRisk = "read" | "write" | "destructive" | "refused";

export interface CommandOutput {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type RunCommand = (
  argv: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number },
) => Promise<CommandOutput>;

export interface WorkspaceToolAuditEntry {
  at: string;
  tool: "workspace_shell" | "workspace_git";
  agentId: string;
  threadId: string;
  turnId: string;
  callId: string;
  risk: WorkspaceRisk;
  args: string;
  outcome:
    | "ok"
    | "failed"
    | "refused"
    | "invalid"
    | "approval-requested"
    | "approval-granted"
    | "approval-denied"
    | "approval-cancelled"
    | "approval-rule";
  detail?: string;
  durationMs?: number;
}

export interface WorkspaceToolAudit {
  append(entry: WorkspaceToolAuditEntry): Promise<void>;
}

export class JsonlWorkspaceToolAudit implements WorkspaceToolAudit {
  readonly #path: string;
  constructor(path: string) {
    this.#path = path;
  }
  async append(entry: WorkspaceToolAuditEntry): Promise<void> {
    await mkdir(dirname(this.#path), { recursive: true });
    await appendFile(this.#path, `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 });
  }
}

export interface SelfModifyWorkspace {
  readonly root: string;
  readonly audit: WorkspaceToolAudit | null;
  readonly run?: RunCommand;
}

export async function loadSelfModifyWorkspace(userData: string): Promise<SelfModifyWorkspace | null> {
  let text: string;
  try {
    text = await readFile(join(userData, SELF_MODIFY_CONFIG_FILE), "utf8");
  } catch {
    return null;
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    logger.warn("The self-modification workspace file is not JSON.");
    return null;
  }
  const parsed = z.strictObject({ root: z.string().min(1) }).safeParse(json);
  if (!parsed.success || !isAbsolute(parsed.data.root)) return null;
  const root = await realpath(parsed.data.root).catch(() => null);
  if (!root) return null;
  return { root, audit: new JsonlWorkspaceToolAudit(join(userData, WORKSPACE_TOOLS_AUDIT_FILE)) };
}

const OUTPUT_LIMIT = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 600_000;

export const runCommand: RunCommand = (argv, options) =>
  new Promise((resolvePromise) => {
    const [program, ...args] = argv;
    if (!program) {
      resolvePromise({ code: 127, stdout: "", stderr: "No program." });
      return;
    }
    execFile(
      program,
      args,
      {
        cwd: options.cwd,
        env: options.env,
        timeout: options.timeoutMs,
        maxBuffer: OUTPUT_LIMIT * 4,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
        resolvePromise({
          code,
          stdout: String(stdout),
          stderr: String(stderr || (error && !stdout ? error.message : "")),
        });
      },
    );
  });

const READ_PROGRAMS = new Set([
  "ls",
  "cat",
  "head",
  "tail",
  "wc",
  "rg",
  "grep",
  "pwd",
  "stat",
  "file",
  "tree",
  "du",
  "diff",
]);
const SHELLS = new Set([
  "sh",
  "bash",
  "zsh",
  "fish",
  "dash",
  "ksh",
  "csh",
  "tcsh",
  "pwsh",
  "powershell",
  "cmd",
  "su",
  "sudo",
  "doas",
  "env",
  "xargs",
  "nohup",
  "setsid",
]);
const INLINE_CODE: Readonly<Record<string, readonly string[]>> = {
  python: ["-c"],
  python3: ["-c"],
  node: ["-e", "--eval", "-p", "--print"],
  bun: ["-e", "--eval", "-p", "--print"],
  deno: ["eval"],
  perl: ["-e", "-E"],
  ruby: ["-e"],
};
const DESTRUCTIVE_PROGRAMS = new Set([
  "rm",
  "rmdir",
  "kill",
  "pkill",
  "killall",
  "shred",
  "dd",
  "mkfs",
  "shutdown",
  "reboot",
  "systemctl",
  "launchctl",
  "chown",
  "chmod",
  "truncate",
]);
const READ_GIT = new Set([
  "status",
  "diff",
  "log",
  "show",
  "rev-parse",
  "ls-files",
  "blame",
  "describe",
  "shortlog",
  "grep",
]);
const DESTRUCTIVE_GIT = new Set([
  "push",
  "reset",
  "clean",
  "rebase",
  "filter-branch",
  "filter-repo",
  "gc",
  "prune",
  "reflog",
  "update-ref",
  "remote",
  "config",
]);
const RESTART = /restart|reboot|dev:stop|kill/iu;

export function shellRisk(argv: readonly string[]): { risk: WorkspaceRisk; reason: string } {
  const program = (argv[0] ?? "").split(/[\\/]/u).at(-1) ?? "";
  if (!program) return { risk: "refused", reason: "No program." };
  if (SHELLS.has(program))
    return { risk: "refused", reason: `${program} runs other commands; give the program and its arguments directly.` };
  if (program === "git") {
    const sub = argv.slice(1).find((arg) => !arg.startsWith("-")) ?? "";
    if (sub === "push")
      return { risk: "refused", reason: "Push with workspace_git, which pushes only agent/* branches." };
    if (DESTRUCTIVE_GIT.has(sub) || argv.includes("--force") || argv.includes("-f"))
      return { risk: "destructive", reason: `git ${sub}` };
    if (READ_GIT.has(sub) || (sub === "branch" && argv.length <= 3)) return { risk: "read", reason: `git ${sub}` };
    return { risk: "write", reason: `git ${sub}` };
  }
  const inline = INLINE_CODE[program];
  if (inline && argv.slice(1).some((arg) => inline.includes(arg)))
    return { risk: "destructive", reason: `${program} runs inline code.` };
  if (DESTRUCTIVE_PROGRAMS.has(program) || argv.some((arg) => RESTART.test(arg)))
    return { risk: "destructive", reason: program };
  if (program === "find" && argv.some((arg) => ["-delete", "-exec", "-execdir", "-ok", "-fprint"].includes(arg)))
    return { risk: "destructive", reason: "find with an action" };
  if (READ_PROGRAMS.has(program) || program === "find") return { risk: "read", reason: program };
  return { risk: "write", reason: program };
}

export function insideRoot(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel) && !rel.split(sep).includes(".."));
}

function pathLike(arg: string): string | null {
  const value = arg.includes("=") && arg.startsWith("-") ? (arg.split("=").slice(1).join("=") ?? "") : arg;
  if (value.startsWith("~")) return value;
  if (
    isAbsolute(value) ||
    value === ".." ||
    value.startsWith(`..${sep}`) ||
    value.startsWith("../") ||
    value.includes(`${sep}..`) ||
    value.includes("/..")
  )
    return value;
  return null;
}

export function argsOutsideRoot(root: string, cwd: string, argv: readonly string[]): string[] {
  return argv.slice(1).filter((arg) => {
    const path = pathLike(arg);
    if (path === null) return false;
    if (path.startsWith("~")) return true;
    return !insideRoot(root, resolve(cwd, path));
  });
}

export const workspaceShellToolSchema = z.strictObject({
  argv: z
    .array(z.string().max(4000))
    .min(1)
    .max(64)
    .describe("Program and arguments. No shell: no pipes, globs or &&."),
  cwd: z.string().max(500).optional().describe("Folder inside the workspace clone, relative to its root."),
  timeoutMs: z.number().int().min(1000).max(MAX_TIMEOUT_MS).optional(),
});

export const WORKSPACE_GIT_OPS = [
  "status",
  "diff",
  "log",
  "show",
  "branch",
  "add",
  "commit",
  "create_branch",
  "switch",
  "push",
] as const;
export type WorkspaceGitOp = (typeof WORKSPACE_GIT_OPS)[number];

export const workspaceGitToolSchema = z.strictObject({
  op: z.enum(WORKSPACE_GIT_OPS),
  paths: z.array(z.string().min(1).max(500)).max(200).optional().describe("For add, diff."),
  message: z.string().min(1).max(4000).optional().describe("For commit."),
  branch: z.string().min(1).max(200).optional().describe("For create_branch and switch: agent/<name>."),
  ref: z.string().min(1).max(200).optional().describe("For show and log."),
});
export type WorkspaceGitInput = z.infer<typeof workspaceGitToolSchema>;

export const WORKSPACE_SHELL_DESCRIPTION =
  "Run one program in OpenBot's own source clone (self-modification workspace) only, without a shell and without credentials. Read commands run now; a write runs after the owner approves a card; a destructive command needs the owner's card too; shells and pushes are refused. Every call is logged.";
export const WORKSPACE_GIT_DESCRIPTION =
  "Git in OpenBot's own source clone. status, diff, log, show, branch run now. add, commit, create_branch and switch need the owner's card; push is destructive, owner-only, and pushes only the current agent/* branch to origin, never with force. Commit only on an agent/* branch.";

const BRANCH_NAME = /^agent\/[A-Za-z0-9][A-Za-z0-9._/-]{0,150}$/u;

export function gitPlan(
  input: WorkspaceGitInput,
  currentBranch: string,
): { argv: string[]; risk: WorkspaceRisk; reason: string } {
  const paths = input.paths ?? [];
  switch (input.op) {
    case "status":
      return { argv: ["git", "status", "--short", "--branch"], risk: "read", reason: "git status" };
    case "diff":
      return { argv: ["git", "diff", "--stat", "--patch", "--", ...paths], risk: "read", reason: "git diff" };
    case "log":
      return {
        argv: ["git", "log", "--oneline", "-n", "30", ...(input.ref ? [input.ref, "--"] : [])],
        risk: "read",
        reason: "git log",
      };
    case "show":
      return { argv: ["git", "show", "--stat", input.ref ?? "HEAD", "--"], risk: "read", reason: "git show" };
    case "branch":
      return { argv: ["git", "branch", "--list", "--verbose"], risk: "read", reason: "git branch" };
    case "add":
      if (paths.length === 0) return { argv: [], risk: "refused", reason: "Name the paths to add." };
      return { argv: ["git", "add", "--", ...paths], risk: "write", reason: `git add ${paths.join(" ")}` };
    case "commit":
      if (!BRANCH_NAME.test(currentBranch))
        return {
          argv: [],
          risk: "refused",
          reason: `Commit only on an agent/* branch; the clone is on ${currentBranch || "a detached HEAD"}.`,
        };
      if (!input.message) return { argv: [], risk: "refused", reason: "A commit needs a message." };
      return { argv: ["git", "commit", "-m", input.message], risk: "write", reason: `git commit on ${currentBranch}` };
    case "create_branch":
    case "switch":
      if (!input.branch || !BRANCH_NAME.test(input.branch) || input.branch.includes(".."))
        return { argv: [], risk: "refused", reason: "Use a branch named agent/<name>." };
      return {
        argv: input.op === "create_branch" ? ["git", "switch", "-c", input.branch] : ["git", "switch", input.branch],
        risk: "write",
        reason: `git ${input.op === "create_branch" ? "switch -c" : "switch"} ${input.branch}`,
      };
    case "push":
      if (!BRANCH_NAME.test(currentBranch))
        return {
          argv: [],
          risk: "refused",
          reason: `Push only an agent/* branch; the clone is on ${currentBranch || "a detached HEAD"}.`,
        };
      return {
        argv: ["git", "push", "origin", `HEAD:refs/heads/${currentBranch}`],
        risk: "destructive",
        reason: `git push origin ${currentBranch}`,
      };
  }
}

export interface WorkspaceToolOptions {
  workspace: SelfModifyWorkspace | null;
  gate: AppActionApprovalGate | null;
  redact(text: string): string;
  now?: () => Date;
}

function clipOutput(text: string, redact: (text: string) => string): string {
  const safe = redact(redactText(text));
  return safe.length > OUTPUT_LIMIT ? `${safe.slice(0, OUTPUT_LIMIT)}\n… (cut)` : safe;
}

function writeAudit(audit: WorkspaceToolAudit | null, entry: WorkspaceToolAuditEntry): Effect.Effect<void> {
  if (!audit) return Effect.void;
  return Effect.tryPromise({ try: () => audit.append(entry), catch: (error) => error }).pipe(
    Effect.catch((error) =>
      Effect.sync(() => logger.warn("The workspace tool audit write failed.", { error: String(error) })),
    ),
  );
}

export const handleWorkspaceTool = Effect.fn("WorkspaceTool.handle")(function* (
  params: DynamicToolCallParams,
  agentId: string,
  options: WorkspaceToolOptions,
) {
  const now = options.now ?? (() => new Date());
  const tool = params.tool === "workspace_git" ? "workspace_git" : "workspace_shell";
  const base = {
    at: now().toISOString(),
    tool,
    agentId,
    threadId: params.threadId,
    turnId: params.turnId,
    callId: params.callId,
  } as const;
  const workspace = options.workspace;
  if (!workspace)
    return openBotToolFailure(
      `No self-modification workspace is set. The owner sets one in <OpenBot data folder>/${SELF_MODIFY_CONFIG_FILE} as {"root": "<absolute path of an OpenBot clone>"}.`,
    );
  const run = workspace.run ?? runCommand;
  const env = minimalCommandEnvironment(process.env);
  let argv: string[];
  let cwd = workspace.root;
  let risk: WorkspaceRisk;
  let reason: string;
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  if (tool === "workspace_shell") {
    const parsed = workspaceShellToolSchema.safeParse(params.arguments ?? {});
    if (!parsed.success) {
      yield* writeAudit(workspace.audit, {
        ...base,
        risk: "refused",
        args: summarizeArgs(params.arguments),
        outcome: "invalid",
      });
      return openBotToolFailure(z.prettifyError(parsed.error));
    }
    cwd = resolve(workspace.root, parsed.data.cwd ?? ".");
    if (!insideRoot(workspace.root, cwd)) return openBotToolFailure("cwd must be inside the workspace clone.");
    const outside = argsOutsideRoot(workspace.root, cwd, parsed.data.argv);
    argv = parsed.data.argv;
    timeoutMs = parsed.data.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    ({ risk, reason } = shellRisk(argv));
    if (outside.length > 0) {
      risk = "refused";
      reason = `Paths outside the workspace clone: ${outside.join(", ")}`;
    }
  } else {
    const parsed = workspaceGitToolSchema.safeParse(params.arguments ?? {});
    if (!parsed.success) {
      yield* writeAudit(workspace.audit, {
        ...base,
        risk: "refused",
        args: summarizeArgs(params.arguments),
        outcome: "invalid",
      });
      return openBotToolFailure(z.prettifyError(parsed.error));
    }
    const head = yield* Effect.promise(() =>
      run(["git", "rev-parse", "--abbrev-ref", "HEAD"], { cwd, env, timeoutMs }),
    );
    const outside = argsOutsideRoot(workspace.root, cwd, ["git", ...(parsed.data.paths ?? [])]);
    ({ argv, risk, reason } = gitPlan(parsed.data, head.code === 0 ? head.stdout.trim() : ""));
    if (outside.length > 0) {
      risk = "refused";
      reason = `Paths outside the workspace clone: ${outside.join(", ")}`;
    }
  }
  const args = summarizeArgs({ argv, cwd: relative(workspace.root, cwd) || "." });
  const audited = (outcome: WorkspaceToolAuditEntry["outcome"], extra: { detail?: string; durationMs?: number } = {}) =>
    writeAudit(workspace.audit, { ...base, risk, args, outcome, ...extra });
  if (risk === "refused") {
    yield* audited("refused", { detail: reason });
    return openBotToolFailure(`Refused: ${reason} Do not try it another way.`);
  }
  if (risk !== "read") {
    const gate = options.gate;
    if (!gate?.requestedByPerson || !gate.requestersAllowed) {
      yield* audited("refused", { detail: "Needs a person's own request and the owner's approval." });
      return openBotToolFailure(
        `${reason} is a ${risk} step in OpenBot's own source. Only a person's own message in your OpenBot chat can start it, with the owner's approval. Do not retry in this turn.`,
      );
    }
    const rule = gate.standing?.({ tool: base.tool, agentId: base.agentId, subject: argv.join(" "), risk }) ?? null;
    if (rule !== null) yield* audited("approval-rule", { detail: `Owner rule ${rule}` });
    else {
      yield* audited("approval-requested");
      const decision = yield* gate.approve(
        `Run the ${risk} step "${argv.join(" ").slice(0, 300)}" in OpenBot's own source clone ${workspace.root}`,
      );
      if (decision === "cancel") {
        yield* audited("approval-cancelled");
        return openBotToolResult({ status: "cancelled", next: "Nobody answered the card, so the step did not run." });
      }
      if (decision !== "accept") {
        yield* audited("approval-denied");
        return openBotToolResult({ status: "declined", next: "The owner selected Deny. Do not run it another way." });
      }
      yield* audited("approval-granted");
    }
  }
  const started = Date.now();
  const outcome = yield* Effect.result(
    Effect.tryPromise({ try: () => run(argv, { cwd, env, timeoutMs }), catch: (error) => error }),
  );
  const durationMs = Date.now() - started;
  if (Result.isFailure(outcome)) {
    const message = options.redact(String(outcome.failure));
    yield* audited("failed", { detail: message.slice(0, 300), durationMs });
    return openBotToolFailure(message);
  }
  const { code, stdout, stderr } = outcome.success;
  yield* audited(code === 0 ? "ok" : "failed", { detail: `exit ${code}`, durationMs });
  return openBotToolResult({
    risk,
    exitCode: code,
    stdout: clipOutput(stdout, options.redact),
    stderr: clipOutput(stderr, options.redact),
  }) satisfies OpenBotToolResponse;
});
