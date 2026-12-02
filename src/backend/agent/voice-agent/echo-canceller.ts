export interface EchoCancellerOptions {
  readonly taps: number;
  readonly stepSize: number;
  readonly bulkDelaySamples: number;
  readonly doubleTalkGain: number;
}

export const DEFAULT_ECHO_CANCELLER: EchoCancellerOptions = {
  taps: 512,
  stepSize: 0.5,
  bulkDelaySamples: 0,
  doubleTalkGain: 1.5,
};

const REGULARIZATION = 1e-6;
const HISTORY_SECONDS = 2;
const PEAK_WINDOW = 2048;

export class EchoCanceller {
  readonly #options: EchoCancellerOptions;
  readonly #weights: Float64Array;
  readonly #reference: Float32Array;
  #written = 0;
  #read = 0;
  #energy = 0;
  readonly #window: Float32Array;
  #windowIndex = 0;

  constructor(sampleRate: number, options: Partial<EchoCancellerOptions> = {}) {
    this.#options = { ...DEFAULT_ECHO_CANCELLER, ...options };
    this.#weights = new Float64Array(this.#options.taps);
    this.#reference = new Float32Array(Math.max(this.#options.taps * 4, sampleRate * HISTORY_SECONDS));
    this.#window = new Float32Array(PEAK_WINDOW);
  }

  get farEndActive(): boolean {
    return this.#written > this.#read && this.#written - this.#read < this.#reference.length;
  }

  playback(samples: Float32Array): void {
    for (const sample of samples) {
      this.#reference[this.#written % this.#reference.length] = sample;
      this.#written += 1;
    }
  }

  reset(): void {
    this.#weights.fill(0);
    this.#reference.fill(0);
    this.#written = 0;
    this.#read = 0;
    this.#energy = 0;
    this.#window.fill(0);
  }

  dropPlayback(): void {
    this.#read = this.#written;
  }

  capture(mic: Float32Array): Float32Array {
    const out = new Float32Array(mic.length);
    const taps = this.#options.taps;
    let peak = this.#peak();
    for (let index = 0; index < mic.length; index++) {
      const position = this.#read - this.#options.bulkDelaySamples;
      const far = this.#referenceAt(position);
      const leaving = this.#referenceAt(position - taps);
      this.#energy = Math.max(0, this.#energy + far * far - leaving * leaving);
      this.#window[this.#windowIndex] = Math.abs(far);
      peak = Math.max(peak, Math.abs(far));
      this.#windowIndex = (this.#windowIndex + 1) % this.#window.length;
      let estimate = 0;
      for (let tap = 0; tap < taps; tap++) estimate += (this.#weights[tap] ?? 0) * this.#referenceAt(position - tap);
      const near = mic[index] ?? 0;
      const error = near - estimate;
      out[index] = error;
      if (!doubleTalk(near, peak, this.#options.doubleTalkGain) && this.#energy > REGULARIZATION) {
        const step = this.#options.stepSize / (this.#energy + REGULARIZATION);
        for (let tap = 0; tap < taps; tap++)
          this.#weights[tap] = (this.#weights[tap] ?? 0) + step * error * this.#referenceAt(position - tap);
      }
      if (this.#read < this.#written) this.#read += 1;
    }
    return out;
  }

  #peak(): number {
    let peak = 0;
    for (const value of this.#window) if (value > peak) peak = value;
    return peak;
  }

  #referenceAt(position: number): number {
    if (position < 0 || position >= this.#written || this.#written - position > this.#reference.length) return 0;
    return this.#reference[position % this.#reference.length] ?? 0;
  }
}

function doubleTalk(near: number, farPeak: number, gain: number): boolean {
  return farPeak > 0 && Math.abs(near) > farPeak * gain;
}
