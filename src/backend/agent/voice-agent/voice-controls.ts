import { z } from "zod";
import { CARTESIA_EMOTIONS, type CartesiaEmotion } from "./tone";

export const COLBY_VOICE_ID = "18f8d87b-0da9-4efa-b504-4580e303f7db";
export const COLBY_VOICE_NAME = "Colby - Lively Guy";

export const SPEED_RANGE = { min: 0.6, max: 1.5 } as const;
export const VOLUME_RANGE = { min: 0.5, max: 2 } as const;
export const PITCH_RANGE = { min: -6, max: 6 } as const;

export interface VoiceSettings {
  readonly voiceId: string;
  readonly speed: number;
  readonly volume: number;
  readonly pitchSemitones: number;
  readonly emotion: CartesiaEmotion | "auto";
  readonly mirrorProsody: boolean;
}

export const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
  voiceId: COLBY_VOICE_ID,
  speed: 1,
  volume: 1,
  pitchSemitones: 0,
  emotion: "auto",
  mirrorProsody: true,
};

const clamp = (value: number, range: { readonly min: number; readonly max: number }) =>
  Math.round(Math.min(range.max, Math.max(range.min, value)) * 100) / 100;

export const clampSpeed = (value: number) => clamp(value, SPEED_RANGE);
export const clampVolume = (value: number) => clamp(value, VOLUME_RANGE);
export const clampPitch = (value: number) => clamp(value, PITCH_RANGE);

const VOICE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

export const VOICE_SET_TOOL = "voice_set";

export const voiceSetToolSchema = z.strictObject({
  voiceId: z.string().regex(VOICE_ID).optional().describe("A Cartesia voice id. Colby is the default."),
  speed: z.number().min(SPEED_RANGE.min).max(SPEED_RANGE.max).optional(),
  volume: z.number().min(VOLUME_RANGE.min).max(VOLUME_RANGE.max).optional(),
  pitchSemitones: z.number().min(PITCH_RANGE.min).max(PITCH_RANGE.max).optional(),
  emotion: z.enum(["auto", ...CARTESIA_EMOTIONS]).optional(),
  mirrorProsody: z.boolean().optional(),
  reset: z.boolean().optional().describe("Go back to the defaults first."),
});
export type VoiceSetInput = z.infer<typeof voiceSetToolSchema>;

export const VOICE_SET_DESCRIPTION =
  "Change your speaking voice in the live voice call now, when the user asks: Cartesia voice id, speed 0.6-1.5, volume 0.5-2, pitch -6..6 semitones, emotion or auto, prosody mirroring. Takes effect from the next sentence.";

export function applyVoiceSet(current: VoiceSettings, input: VoiceSetInput): VoiceSettings {
  const base = input.reset ? DEFAULT_VOICE_SETTINGS : current;
  return {
    voiceId: input.voiceId ?? base.voiceId,
    speed: input.speed === undefined ? base.speed : clampSpeed(input.speed),
    volume: input.volume === undefined ? base.volume : clampVolume(input.volume),
    pitchSemitones: input.pitchSemitones === undefined ? base.pitchSemitones : clampPitch(input.pitchSemitones),
    emotion: input.emotion ?? base.emotion,
    mirrorProsody: input.mirrorProsody ?? base.mirrorProsody,
  };
}

export interface VoiceControlTarget {
  settings(): VoiceSettings;
  update(next: VoiceSettings): void;
}

export class VoiceControlRegistry {
  readonly #sessions = new Map<string, VoiceControlTarget>();

  attach(agentId: string, target: VoiceControlTarget): () => void {
    this.#sessions.set(agentId, target);
    return () => {
      if (this.#sessions.get(agentId) === target) this.#sessions.delete(agentId);
    };
  }

  get(agentId: string): VoiceControlTarget | undefined {
    return this.#sessions.get(agentId);
  }
}
