const GRAIN = 1024;
const HOP = GRAIN / 4;

function hann(length: number): Float32Array {
  const window = new Float32Array(length);
  for (let index = 0; index < length; index++) window[index] = 0.5 - 0.5 * Math.cos((2 * Math.PI * index) / length);
  return window;
}

const WINDOW = hann(GRAIN);

function sampleAt(samples: Float32Array, position: number): number {
  const low = Math.floor(position);
  if (low < 0 || low >= samples.length) return 0;
  const high = Math.min(samples.length - 1, low + 1);
  const fraction = position - low;
  return (samples[low] ?? 0) * (1 - fraction) + (samples[high] ?? 0) * fraction;
}

export function semitoneRatio(semitones: number): number {
  return 2 ** (semitones / 12);
}

export function shiftPitch(samples: Float32Array, semitones: number): Float32Array {
  if (semitones === 0 || samples.length === 0) return samples;
  const ratio = semitoneRatio(semitones);
  const out = new Float32Array(samples.length);
  const weight = new Float32Array(samples.length);
  for (let start = -GRAIN + HOP; start < samples.length; start += HOP) {
    const center = start + GRAIN / 2;
    for (let offset = 0; offset < GRAIN; offset++) {
      const target = start + offset;
      if (target < 0 || target >= samples.length) continue;
      const source = center + (offset - GRAIN / 2) * ratio;
      const gain = WINDOW[offset] ?? 0;
      out[target] = (out[target] ?? 0) + sampleAt(samples, source) * gain;
      weight[target] = (weight[target] ?? 0) + gain;
    }
  }
  for (let index = 0; index < out.length; index++) {
    const total = weight[index] ?? 0;
    if (total > 1e-6) out[index] = (out[index] ?? 0) / total;
  }
  return out;
}
