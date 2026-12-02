export interface LedgerSentence {
  readonly text: string;
  readonly audioMs: number;
}

export interface SpeechSplit {
  readonly spoken: string;
  readonly cutSentence: string | null;
  readonly unspoken: string;
  readonly replyFinished: boolean;
}

export const VOICE_TURN_START = "<openbot_voice_turn>";
const VOICE_TURN_END = "</openbot_voice_turn>";
const NOTE_TEXT_LIMIT = 1_200;

const clip = (text: string) => (text.length > NOTE_TEXT_LIMIT ? `${text.slice(0, NOTE_TEXT_LIMIT)}…` : text);

export class SpeechLedger {
  readonly #sentences: { text: string; audioMs: number; done: boolean }[] = [];
  #playedMs = 0;
  #reply = "";
  #replyFinished = false;

  queued(text: string): void {
    this.#sentences.push({ text, audioMs: 0, done: false });
  }

  replyText(text: string, finished: boolean): void {
    this.#reply = text;
    this.#replyFinished = finished;
  }

  synthesized(index: number, audioMs: number, done: boolean): void {
    const sentence = this.#sentences[index];
    if (!sentence) return;
    sentence.audioMs += audioMs;
    sentence.done = sentence.done || done;
  }

  played(audioMs: number): void {
    this.#playedMs += audioMs;
  }

  get sentences(): readonly LedgerSentence[] {
    return this.#sentences;
  }

  split(): SpeechSplit {
    let remaining = this.#playedMs;
    const spoken: string[] = [];
    let cutSentence: string | null = null;
    const unspoken: string[] = [];
    for (const sentence of this.#sentences) {
      if (cutSentence === null && sentence.audioMs > 0 && remaining >= sentence.audioMs && sentence.done) {
        spoken.push(sentence.text);
        remaining -= sentence.audioMs;
        continue;
      }
      if (cutSentence === null && remaining > 0) {
        cutSentence = sentence.text;
        remaining = 0;
        continue;
      }
      unspoken.push(sentence.text);
    }
    const queuedText = this.#sentences.map((sentence) => sentence.text).join(" ");
    const tail = this.#reply.startsWith(queuedText) ? this.#reply.slice(queuedText.length).trim() : "";
    if (tail) unspoken.push(tail);
    return {
      spoken: spoken.join(" "),
      cutSentence,
      unspoken: unspoken.join(" "),
      replyFinished: this.#replyFinished,
    };
  }
}

export function voiceInterruptNote(split: SpeechSplit, userWords: string): string | null {
  if (!split.cutSentence && !split.unspoken && split.replyFinished) return null;
  const lines = [
    "In the live voice call the user spoke while your last reply was said aloud, so the voice stopped.",
    split.spoken ? `The user heard: ${clip(split.spoken)}` : "The user heard none of the reply.",
    split.cutSentence ? `The voice stopped inside: ${clip(split.cutSentence)}` : null,
    split.unspoken ? `The user did not hear: ${clip(split.unspoken)}` : null,
    split.replyFinished ? null : "Your reply was not finished: the rest was never made or said.",
    userWords ? `The user then said: ${clip(userWords)}` : null,
    "Answer the user's new words first. Do not repeat what the user heard. Say an unheard part again only when it still matters.",
  ];
  return lines.filter((line): line is string => line !== null).join("\n");
}

export function voiceTurnNote(guidance: string, interruptNote: string | null): string | null {
  if (!guidance && !interruptNote) return null;
  return [
    VOICE_TURN_START,
    "OpenBot note, not a message from the user. This message came from the live voice call, and a voice says your reply aloud.",
    guidance || null,
    interruptNote,
    VOICE_TURN_END,
  ]
    .filter((line): line is string => line !== null)
    .join("\n");
}
