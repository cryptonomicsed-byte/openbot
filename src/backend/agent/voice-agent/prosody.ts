import { clampSpeed, clampVolume } from "./voice-controls";

export interface UtteranceProsody {
  readonly words: number;
  readonly speechMs: number;
  readonly energy: number;
}

export interface ProsodyMirror {
  readonly speed: number;
  readonly volume: number;
}

const BASE_WORDS_PER_SECOND = 2.5;
const BASE_ENERGY = 0.05;
const SMOOTHING = 0.4;
const MIRROR_STRENGTH = 0.5;

export function countWords(text: string): number {
  return text.split(/\s+/u).filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
}

export class ProsodyTracker {
  #pace = BASE_WORDS_PER_SECOND;
  #energy = BASE_ENERGY;
  #samples = 0;

  observe(utterance: UtteranceProsody): void {
    if (utterance.speechMs <= 0 || utterance.words === 0) return;
    const pace = utterance.words / (utterance.speechMs / 1000);
    const weight = this.#samples === 0 ? 1 : SMOOTHING;
    this.#pace += (pace - this.#pace) * weight;
    this.#energy += (utterance.energy - this.#energy) * weight;
    this.#samples += 1;
  }

  mirror(): ProsodyMirror {
    if (this.#samples === 0) return { speed: 1, volume: 1 };
    const paceRatio = this.#pace / BASE_WORDS_PER_SECOND;
    const energyRatio = this.#energy / BASE_ENERGY;
    return {
      speed: clampSpeed(1 + (paceRatio - 1) * MIRROR_STRENGTH),
      volume: clampVolume(1 + (Math.sqrt(energyRatio) - 1) * MIRROR_STRENGTH),
    };
  }
}
