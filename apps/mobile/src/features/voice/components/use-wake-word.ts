import { wakePhrases } from "@openbot/contracts/wake-phrase";
import { useEffect, useRef, useState } from "react";
import { haptics } from "@/shared/lib/haptics";
import { useAppForeground } from "@/shared/lib/use-app-foreground";
import { useVoiceSettings } from "../model/voice-settings";
import { WakeListener, type WakeListenerState } from "../model/wake-listener";
import { systemWakeRecognizer } from "../model/wake-recognizer";

/**
 * Listens on the phone for the wake phrase while `active` (an open agent chat, no call, no
 * dictation) and the app is in front, when the owner turned the wake word on. Audio stays on the
 * phone until the phrase is heard; then `onWake` starts the voice call.
 */
export function useWakeWord({
  active,
  agentName,
  onWake,
}: {
  active: boolean;
  agentName: string;
  onWake: () => void;
}): WakeListenerState {
  const enabled = useVoiceSettings((state) => state.ready && state.wakeWord);
  const phrase = useVoiceSettings((state) => state.wakePhrase);
  const foreground = useAppForeground();
  const [state, setState] = useState<WakeListenerState>({ kind: "off" });
  const onWakeRef = useRef(onWake);
  useEffect(() => {
    onWakeRef.current = onWake;
  });
  const listening = enabled && active && foreground;
  useEffect(() => {
    if (!listening) {
      setState({ kind: "off" });
      return;
    }
    const recognizer = systemWakeRecognizer();
    if (!recognizer) {
      setState({ kind: "unavailable", reason: "no-recognizer" });
      return;
    }
    const listener = new WakeListener({
      recognizer,
      phrases: wakePhrases(agentName, phrase),
      onState: setState,
      onWake: () => {
        void haptics.impact("medium");
        onWakeRef.current();
      },
    });
    void listener.start();
    return () => listener.stop();
  }, [listening, agentName, phrase]);
  return state;
}
