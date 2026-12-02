export const CARTESIA_EMOTIONS = [
  "neutral",
  "happy",
  "excited",
  "enthusiastic",
  "elated",
  "euphoric",
  "triumphant",
  "amazed",
  "surprised",
  "flirtatious",
  "curious",
  "content",
  "peaceful",
  "serene",
  "calm",
  "grateful",
  "affectionate",
  "trust",
  "sympathetic",
  "anticipation",
  "mysterious",
  "angry",
  "mad",
  "outraged",
  "frustrated",
  "agitated",
  "threatened",
  "disgusted",
  "contempt",
  "envious",
  "sarcastic",
  "ironic",
  "sad",
  "dejected",
  "melancholic",
  "disappointed",
  "hurt",
  "guilty",
  "bored",
  "tired",
  "rejected",
  "nostalgic",
  "wistful",
  "apologetic",
  "hesitant",
  "insecure",
  "confused",
  "resigned",
  "anxious",
  "panicked",
  "alarmed",
  "scared",
  "proud",
  "confident",
  "distant",
  "skeptical",
  "contemplative",
  "determined",
] as const;
export type CartesiaEmotion = (typeof CARTESIA_EMOTIONS)[number];

export type UserMood = "upset" | "sad" | "anxious" | "excited" | "happy" | "confused" | "neutral";

const MOOD_WORDS: Readonly<Record<Exclude<UserMood, "neutral">, RegExp>> = {
  upset: /\b(angry|furious|annoyed|frustrat\w*|ridiculous|broken again|wtf|hate|terrible|awful|stupid)\b/iu,
  sad: /\b(sad|upset|lost|miss(ed)?|sorry to say|depress\w*|lonely|unfortunately|bad news)\b/iu,
  anxious: /\b(worried|nervous|anxious|scared|afraid|urgent|asap|panic\w*|deadline)\b/iu,
  excited: /\b(amazing|awesome|incredible|can't wait|so excited|let's go|wow|huge)\b|!{2,}/iu,
  happy: /\b(thanks|thank you|great|nice|love it|perfect|glad|cool)\b/iu,
  confused: /\b(confused|don't understand|what do you mean|lost me|huh|unclear)\b/iu,
};

const MOOD_ORDER: readonly Exclude<UserMood, "neutral">[] = ["upset", "anxious", "sad", "confused", "excited", "happy"];

export function userMood(text: string): UserMood {
  return MOOD_ORDER.find((mood) => MOOD_WORDS[mood].test(text)) ?? "neutral";
}

const REPLY_TONES: readonly { readonly pattern: RegExp; readonly emotion: CartesiaEmotion }[] = [
  { pattern: /\b(sorry|apolog\w*|my mistake|i was wrong)\b/iu, emotion: "apologetic" },
  { pattern: /\b(unfortunately|failed|could not|couldn't|error|refused)\b/iu, emotion: "sympathetic" },
  { pattern: /\b(done|finished|it works|passed|shipped|success\w*)\b/iu, emotion: "content" },
  { pattern: /\b(great news|congrat\w*|amazing|awesome)\b|!$/iu, emotion: "excited" },
  { pattern: /\?$/u, emotion: "curious" },
];

const MOOD_RESPONSE: Readonly<Record<UserMood, CartesiaEmotion>> = {
  upset: "calm",
  sad: "sympathetic",
  anxious: "calm",
  excited: "enthusiastic",
  happy: "happy",
  confused: "calm",
  neutral: "neutral",
};

export function replyEmotion(sentence: string, mood: UserMood): CartesiaEmotion {
  if (mood === "upset" || mood === "anxious") return "calm";
  const tone = REPLY_TONES.find((entry) => entry.pattern.test(sentence.trim()));
  return tone?.emotion ?? MOOD_RESPONSE[mood];
}
