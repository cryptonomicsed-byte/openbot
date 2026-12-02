// Wake phrase matching shared by the desktop voice agent and the phone app. Pure text: the audio
// and the recognizer stay with each caller, which must keep them on the device.

export interface WakeDetection {
  readonly woke: boolean;
  /** What was said after the wake phrase. */
  readonly remainder: string;
}

export const WAKE_PHRASE_MAX_LENGTH = 60;

export function normalizeWakeText(text: string): string {
  return text
    .toLocaleLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/gu, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function editDistance(left: string, right: string): number {
  const row = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i++) {
    let diagonal = row[0] ?? 0;
    row[0] = i;
    for (let j = 1; j <= right.length; j++) {
      const above = row[j] ?? 0;
      row[j] = Math.min(above + 1, (row[j - 1] ?? 0) + 1, diagonal + (left[i - 1] === right[j - 1] ? 0 : 1));
      diagonal = above;
    }
  }
  return row[right.length] ?? 0;
}

export interface WakeMatchOptions {
  /** How many words may come before the phrase. Default 3; Infinity for a running transcript. */
  readonly within?: number;
}

export function matchWakePhrase(
  transcript: string,
  phrases: readonly string[],
  options: WakeMatchOptions = {},
): WakeDetection {
  const words = normalizeWakeText(transcript).split(" ").filter(Boolean);
  const within = options.within ?? 3;
  for (const phrase of phrases) {
    const target = normalizeWakeText(phrase).split(" ").filter(Boolean);
    if (target.length === 0) continue;
    const limit = Math.max(0, Math.min(words.length - target.length, within));
    const wanted = target.join(" ");
    const tolerance = Math.max(1, Math.ceil(wanted.length / 4));
    for (let start = 0; start <= limit; start++) {
      const heard = words.slice(start, start + target.length).join(" ");
      if (heard.length > 0 && editDistance(heard, wanted) <= tolerance)
        return { woke: true, remainder: words.slice(start + target.length).join(" ") };
    }
  }
  return { woke: false, remainder: "" };
}

/** The phrases that wake an agent: the owner's own phrase when set, else "hey <name>" and friends. */
export function wakePhrases(agentName: string, custom?: string | null): string[] {
  const own = normalizeWakeText(custom ?? "").slice(0, WAKE_PHRASE_MAX_LENGTH);
  if (own) return [own];
  const name = agentName.trim();
  return name ? [`hey ${name}`, `ok ${name}`, name] : ["hey openbot"];
}
