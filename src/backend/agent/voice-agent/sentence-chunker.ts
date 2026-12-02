const OPEN_TAGS = ["<think>", "<thinking>", "<reasoning>"] as const;
const CLOSE_TAGS = ["</think>", "</thinking>", "</reasoning>"] as const;
const SENTENCE_ENDS = new Set([".", "!", "?", "…", "。", "？", "！"]);
const CLOSERS = "\"'”’)]";
const SOFT_CUT_MIN = 40;

function pendingTagLength(text: string, tags: readonly string[]): number {
  for (let take = Math.min(text.length, 12); take > 0; take--) {
    const tail = text.slice(text.length - take);
    if (tags.some((tag) => tag.length > tail.length && tag.startsWith(tail))) return take;
  }
  return 0;
}

function firstTag(text: string, tags: readonly string[]): { index: number; tag: string } | null {
  let best: { index: number; tag: string } | null = null;
  for (const tag of tags) {
    const index = text.indexOf(tag);
    if (index !== -1 && (best === null || index < best.index)) best = { index, tag };
  }
  return best;
}

function decimalOrInitial(text: string, index: number): boolean {
  const previous = text[index - 1];
  const next = text[index + 1];
  if (previous && /\d/u.test(previous) && next && /\d/u.test(next)) return true;
  if (!previous || !/[A-Z]/u.test(previous) || (next && next !== " ")) return false;
  const before = text[index - 2];
  return !before || /[\s(]/u.test(before);
}

export function sentenceBoundary(text: string, maxChars: number): number {
  for (let index = 0; index < text.length; index++) {
    const character = text[index] ?? "";
    if (character === "\n") {
      if (text.slice(0, index).trim()) return index + 1;
      continue;
    }
    if (!SENTENCE_ENDS.has(character)) continue;
    if (character === "." && decimalOrInitial(text, index)) continue;
    let end = index + 1;
    while (end < text.length && CLOSERS.includes(text[end] ?? "")) end++;
    if (end >= text.length) return -1;
    if (!/\s/u.test(text[end] ?? "")) continue;
    while (end < text.length && /\s/u.test(text[end] ?? "")) end++;
    if (text.slice(0, end).trim()) return end;
  }
  if (text.length <= maxChars) return -1;
  const window = text.slice(0, maxChars);
  const soft = Math.max(window.lastIndexOf(", "), window.lastIndexOf("; "), window.lastIndexOf(" "));
  return soft > SOFT_CUT_MIN ? soft + 1 : -1;
}

export class SentenceChunker {
  #raw = "";
  #speech = "";
  #thinking = false;
  readonly #maxChars: number;

  constructor(maxChars = 220) {
    this.#maxChars = maxChars;
  }

  push(delta: string): string[] {
    if (!delta) return [];
    this.#raw += delta;
    for (;;) {
      const tags = this.#thinking ? CLOSE_TAGS : OPEN_TAGS;
      const found = firstTag(this.#raw, tags);
      if (found) {
        if (!this.#thinking) this.#speech += this.#raw.slice(0, found.index);
        this.#raw = this.#raw.slice(found.index + found.tag.length);
        this.#thinking = !this.#thinking;
        continue;
      }
      const hold = pendingTagLength(this.#raw, tags);
      if (!this.#thinking) this.#speech += this.#raw.slice(0, this.#raw.length - hold);
      this.#raw = this.#raw.slice(this.#raw.length - hold);
      break;
    }
    return this.#drain();
  }

  flush(): string[] {
    if (!this.#thinking) this.#speech += this.#raw;
    this.#raw = "";
    this.#thinking = false;
    const rest = this.#speech.trim();
    this.#speech = "";
    return rest ? [rest] : [];
  }

  #drain(): string[] {
    const out: string[] = [];
    for (;;) {
      const cut = sentenceBoundary(this.#speech, this.#maxChars);
      if (cut === -1) return out;
      const sentence = this.#speech.slice(0, cut).trim();
      this.#speech = this.#speech.slice(cut);
      if (sentence) out.push(sentence);
    }
  }
}
