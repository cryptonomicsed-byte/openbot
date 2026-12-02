import { isIOS } from "@/shared/lib/platform";
import { speechRecognition } from "@/shared/lib/speech-recognition";
import type { WakeRecognizer } from "./wake-listener";

const sameLanguage = (left: string, right: string) =>
  left.toLowerCase().replace("_", "-").split("-")[0] === right.toLowerCase().replace("_", "-").split("-")[0];

/**
 * The system recognizer, on-device only. expo-speech-recognition quietly uses the network when
 * on-device recognition is not supported, so this checks first and refuses instead: the wake word
 * never sends idle audio off the phone.
 */
export function systemWakeRecognizer(): WakeRecognizer | null {
  const module = speechRecognition;
  if (!module) return null;
  return {
    async onDevice() {
      try {
        if (!module.supportsOnDeviceRecognition()) return { ok: false, reason: "not-on-device" };
        const permission = await module.requestMicrophonePermissionsAsync();
        if (!permission.granted) return { ok: false, reason: "permission" };
        const lang = Intl.DateTimeFormat().resolvedOptions().locale;
        if (isIOS) return { ok: true, lang };
        const { installedLocales } = await module.getSupportedLocales({});
        const installed =
          installedLocales.find((locale) => locale === lang) ??
          installedLocales.find((locale) => sameLanguage(locale, lang));
        return installed ? { ok: true, lang: installed } : { ok: false, reason: "language-not-installed" };
      } catch {
        return { ok: false, reason: "no-recognizer" };
      }
    },
    start(lang) {
      module.start({
        lang,
        interimResults: true,
        continuous: true,
        requiresOnDeviceRecognition: true,
        addsPunctuation: false,
        maxAlternatives: 1,
        iosTaskHint: "confirmation",
      });
    },
    stop() {
      module.abort();
    },
    subscribe(events) {
      const subscriptions = [
        module.addListener("result", (event) => {
          const transcript = event.results[0]?.transcript;
          if (transcript) events.text(transcript, event.isFinal);
        }),
        module.addListener("end", () => events.end()),
        module.addListener("error", (event) => events.error(event.error)),
      ];
      return () => {
        for (const subscription of subscriptions) subscription.remove();
      };
    },
  };
}
