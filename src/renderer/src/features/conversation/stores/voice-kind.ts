import type { SpeechSettings } from "@openbot/contracts/ipc";
import type { VoiceConversationKind } from "./voice-session-store";

/**
 * Which voice conversation the voice button opens. Agent voice (the agent's own model, spoken by
 * Cartesia) runs only for agents on this computer; Codex live voice can also run on a server.
 */
export function chosenVoiceKind(
  settings: Pick<SpeechSettings, "codexLive" | "agentVoice">,
  where: { codex: boolean; local: boolean },
): VoiceConversationKind {
  if (settings.agentVoice === true && where.local) return "agent-voice";
  if (settings.codexLive && where.codex) return "codex-live";
  return "transcribed";
}
