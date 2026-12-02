export type ReplySurface = "voice" | "text";

export interface VerbosityInput {
  readonly surface: ReplySurface;
  readonly userText: string;
  readonly interrupted: boolean;
  readonly userAskedForDetail: boolean;
}

export interface VerbosityPolicy {
  readonly maxSpokenSentences: number;
  readonly maxSpokenWords: number;
  readonly guidance: string;
}

const DETAIL = /\b(explain|in detail|step by step|walk me through|tell me everything|all the details|why)\b/iu;
const QUICK = /\b(quick(ly)?|briefly|short|tl;?dr|yes or no|just tell me)\b/iu;

export function asksForDetail(text: string): boolean {
  return DETAIL.test(text) && !QUICK.test(text);
}

export function verbosityPolicy(input: VerbosityInput): VerbosityPolicy {
  if (input.surface === "text")
    return {
      maxSpokenSentences: Number.POSITIVE_INFINITY,
      maxSpokenWords: Number.POSITIVE_INFINITY,
      guidance: "",
    };
  if (input.interrupted)
    return {
      maxSpokenSentences: 2,
      maxSpokenWords: 40,
      guidance:
        "Voice reply after the user cut in: answer the new words in one or two short sentences. Put long details in the chat, not in speech.",
    };
  if (input.userAskedForDetail || asksForDetail(input.userText))
    return {
      maxSpokenSentences: 8,
      maxSpokenWords: 150,
      guidance:
        "Voice reply: the user asked for detail. Speak plain sentences, no lists, links, code or tables, at most about 150 words. Put the rest in the chat.",
    };
  if (QUICK.test(input.userText))
    return {
      maxSpokenSentences: 1,
      maxSpokenWords: 25,
      guidance: "Voice reply: the user wants it short. One sentence.",
    };
  return {
    maxSpokenSentences: 3,
    maxSpokenWords: 60,
    guidance:
      "Voice reply: lead with the answer in plain spoken sentences, at most three. No lists, links, code or tables; say that details are in the chat.",
  };
}

export class SpokenBudget {
  #sentences = 0;
  #words = 0;
  readonly #policy: VerbosityPolicy;

  constructor(policy: VerbosityPolicy) {
    this.#policy = policy;
  }

  admit(sentence: string): boolean {
    const words = sentence.split(/\s+/u).filter(Boolean).length;
    if (this.#sentences >= this.#policy.maxSpokenSentences) return false;
    if (this.#sentences > 0 && this.#words + words > this.#policy.maxSpokenWords) return false;
    this.#sentences += 1;
    this.#words += words;
    return true;
  }
}
