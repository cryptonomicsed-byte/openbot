import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { API_KEY_NAME_PATTERN } from "@openbot/contracts/ipc";
import { redactText, registerSecretValue } from "@openbot/logging";
import { Effect, Result } from "effect";
import { z } from "zod";
import type { SavedApiKey } from "../agent-api-keys";
import type { DynamicToolCallParams } from "../protocol";
import { minimalCommandEnvironment } from "../spawn-environment";
import { type CredentialProxy, PROXY_PLACEHOLDER, type ProxyGrant } from "./credential-proxy";
import { openBotToolFailure, openBotToolResult } from "./routine-tools";
import { insideRoot, type RunCommand, runCommand } from "./workspace-tools";

export const RUN_WITH_KEYS_TOOL = "run_with_keys";

export const runWithKeysToolSchema = z.strictObject({
  argv: z.array(z.string().max(8000)).min(1).max(128).describe("Program and arguments. No shell."),
  keys: z
    .array(z.string().regex(API_KEY_NAME_PATTERN))
    .min(1)
    .max(16)
    .describe("Saved key names, set as environment variables."),
  cwd: z.string().max(1000).optional().describe("Folder in your workspace, relative to it."),
  mode: z
    .enum(["proxy", "env"])
    .optional()
    .describe("proxy (default): keys for known API hosts go through OpenBot's local proxy. env: set values."),
  timeoutMs: z.number().int().min(1000).max(600_000).optional(),
});

export const RUN_WITH_KEYS_DESCRIPTION =
  "Run one program with saved API keys (from list_api_keys) set as environment variables of the same names. Keys for known API hosts (OpenAI, Anthropic, Cartesia, Groq, xAI, ElevenLabs, GitHub) go through a local proxy that adds the key to each request; the program gets a placeholder and the base URL variable. Other keys are set as values, only in this process, never in your context, and masked in the output. No shell: give the program and its arguments; for a pipeline, write a script in your workspace and run it.";

export const KEY_RUNNER_GUIDANCE =
  "When a command needs a saved API key, token or password, run it with openbot.run_with_keys and the key names; you never read the value. When a key is missing, call openbot.request_api_key with the variable name that the program reads, such as OPENAI_API_KEY. Never tell the user to connect to the server, edit a file, or set a variable for it. Save a pasted key with openbot.save_api_key, named as the program reads it. Never print, log or copy a key, and never put it into the workspace, a commit, a message, another tool argument, or your memory. Remove a key with openbot.remove_api_key only when the user asks.";

export interface KeyRunnerOptions {
  listKeys(agentId: string): Effect.Effect<readonly SavedApiKey[], unknown>;
  workspace(agentId: string): string | null;
  run?: RunCommand;
  readKey?: (path: string) => Promise<string>;
  /** Injects keys for allow-listed hosts per request, so the program never holds those values. */
  proxy?: CredentialProxy | null;
}

const OUTPUT_LIMIT = 64 * 1024;

export function maskValues(text: string, values: readonly string[]): string {
  let out = text;
  for (const value of values) if (value.length >= 4) out = out.split(value).join("[redacted]");
  return redactText(out);
}

export function publicKeyList(keys: readonly SavedApiKey[]): { name: string; source?: "vault" }[] {
  return keys.map((key) => ({ name: key.name, ...(key.source ? { source: key.source } : {}) }));
}

export const handleRunWithKeys = Effect.fn("KeyRunner.handle")(function* (
  params: DynamicToolCallParams,
  agentId: string,
  options: KeyRunnerOptions,
) {
  const parsed = runWithKeysToolSchema.safeParse(params.arguments ?? {});
  if (!parsed.success) return openBotToolFailure(z.prettifyError(parsed.error));
  const root = options.workspace(agentId);
  if (!root) return openBotToolFailure("Your workspace folder is not known, so OpenBot cannot run the command.");
  const cwd = resolve(root, parsed.data.cwd ?? ".");
  if (!insideRoot(root, cwd)) return openBotToolFailure("cwd must be inside your workspace.");
  const listed = yield* Effect.result(options.listKeys(agentId));
  if (Result.isFailure(listed)) return openBotToolFailure("OpenBot could not read your saved keys.");
  const missing = parsed.data.keys.filter((name) => !listed.success.some((key) => key.name === name));
  if (missing.length > 0)
    return openBotToolFailure(`No saved key named ${missing.join(", ")}. Call request_api_key for it.`);
  const readKey = options.readKey ?? ((path: string) => readFile(path, "utf8"));
  const env: NodeJS.ProcessEnv = minimalCommandEnvironment(process.env);
  const values: string[] = [];
  const grants: ProxyGrant[] = [];
  const proxied: string[] = [];
  const proxy = parsed.data.mode === "env" ? null : (options.proxy ?? null);
  const revoke = () => {
    for (const grant of grants.splice(0)) grant.revoke();
  };
  for (const name of parsed.data.keys) {
    const key = listed.success.find((entry) => entry.name === name);
    if (!key) continue;
    if (proxy?.routeFor(name)) {
      const granted = yield* Effect.result(
        Effect.tryPromise({ try: () => proxy.grant(agentId, name, key.path), catch: (error) => error }),
      );
      if (Result.isSuccess(granted) && granted.success) {
        grants.push(granted.success);
        proxied.push(name);
        env[name] = PROXY_PLACEHOLDER;
        env[granted.success.route.baseUrlEnv] = granted.success.baseUrl;
        continue;
      }
      revoke();
      return openBotToolFailure("OpenBot's key proxy could not start. Try again, or set mode to env.");
    }
    const read = yield* Effect.result(Effect.tryPromise({ try: () => readKey(key.path), catch: (error) => error }));
    if (Result.isFailure(read)) {
      revoke();
      return openBotToolFailure(`OpenBot could not read the saved key ${name}.`);
    }
    const value = read.success.trim();
    registerSecretValue(value);
    values.push(value);
    env[name] = value;
  }
  const run = options.run ?? runCommand;
  const result = yield* Effect.result(
    Effect.tryPromise({
      try: () => run(parsed.data.argv, { cwd, env, timeoutMs: parsed.data.timeoutMs ?? 120_000 }),
      catch: (error) => error,
    }),
  ).pipe(Effect.ensuring(Effect.sync(revoke)));
  if (Result.isFailure(result)) return openBotToolFailure(maskValues(String(result.failure), values));
  const clip = (text: string) => {
    const masked = maskValues(text, values);
    return masked.length > OUTPUT_LIMIT ? `${masked.slice(0, OUTPUT_LIMIT)}\n… (cut)` : masked;
  };
  return openBotToolResult({
    exitCode: result.success.code,
    stdout: clip(result.success.stdout),
    stderr: clip(result.success.stderr),
    ...(proxied.length > 0 ? { proxied } : {}),
  });
});
