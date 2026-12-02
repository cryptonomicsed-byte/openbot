import { readFile } from "node:fs/promises";
import { registerSecretValue } from "@openbot/logging";
import { Effect, Result } from "effect";
import type { SavedApiKey } from "../../agent-api-keys";
import { CARTESIA_KEY_NAME } from "./cartesia-tts";

export interface VoiceKeySource {
  list(agentId: string): Effect.Effect<readonly SavedApiKey[], unknown>;
}

export type VoiceKeyLookup = { status: "found"; value: string } | { status: "missing" } | { status: "unreadable" };

/**
 * Reads the agent's saved Cartesia key from OpenBot's key store (its own keys and the Vault).
 * The value goes only to the speech client; it is registered for log redaction and never returned to the model.
 */
export async function readVoiceKey(
  keys: VoiceKeySource | null,
  agentId: string,
  read: (path: string) => Promise<string> = (path) => readFile(path, "utf8"),
): Promise<VoiceKeyLookup> {
  if (!keys) return { status: "missing" };
  const listed = await Effect.runPromise(Effect.result(keys.list(agentId)));
  if (Result.isFailure(listed)) return { status: "unreadable" };
  const saved = listed.success.find((key) => key.name === CARTESIA_KEY_NAME);
  if (!saved) return { status: "missing" };
  const value = await read(saved.path).then(
    (text) => text.trim(),
    () => null,
  );
  if (value === null) return { status: "unreadable" };
  if (!value) return { status: "missing" };
  registerSecretValue(value);
  return { status: "found", value };
}
