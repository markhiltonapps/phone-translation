/* eslint-disable no-bitwise, max-classes-per-file -- G.711 codec and its two resamplers */
/**
 * Audio format conversion between phone audio (G.711 µ-law, 8 kHz, what
 * Twilio Media Streams and the /demo page use) and 24 kHz 16-bit PCM (what
 * OpenAI's live translation endpoint takes and returns).
 */

const BIAS = 0x84;
const CLIP = 32635;

/** One µ-law byte -> a 16-bit linear sample. */
export const ulawToLinear = (byte: number): number => {
  const u = ~byte & 0xff;
  const sign = u & 0x80;
  const exponent = (u >> 4) & 0x07;
  const mantissa = u & 0x0f;
  const sample = (((mantissa << 3) + BIAS) << exponent) - BIAS;
  return sign ? -sample : sample;
};

/** A 16-bit linear sample -> one µ-law byte. */
export const linearToUlaw = (input: number): number => {
  let s = Math.max(-32768, Math.min(32767, Math.round(input)));
  const sign = s < 0 ? 0x80 : 0;
  if (sign) s = -s;
  if (s > CLIP) s = CLIP;
  s += BIAS;
  let exponent = 7;
  for (let mask = 0x4000; (s & mask) === 0 && exponent > 0; mask >>= 1) {
    exponent -= 1;
  }
  const mantissa = (s >> (exponent + 3)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
};

const ULAW_TO_LINEAR = Int16Array.from({ length: 256 }, (_, i) =>
  ulawToLinear(i),
);

/**
 * 8 kHz µ-law -> 24 kHz PCM16 (little-endian), by linear interpolation; or
 * 16 kHz with `factor` 2 (Gemini's input rate).
 * Keeps the last sample between chunks so chunk edges don't click.
 */
export class Upsampler {
  #last = 0;

  public constructor(private readonly factor = 3) {}

  public process(ulaw: Buffer): Buffer {
    const { factor } = this;
    const out = Buffer.alloc(ulaw.length * factor * 2);
    let o = 0;
    for (let i = 0; i < ulaw.length; i += 1) {
      const next = ULAW_TO_LINEAR[ulaw[i]];
      const prev = this.#last;
      // Outputs land on whole output-rate positions (prev, 1/3, 2/3), so the
      // stream runs one 8 kHz sample behind and lines up with Downsampler.
      for (let k = 0; k < factor; k += 1) {
        out.writeInt16LE(Math.round(prev + ((next - prev) * k) / factor), o);
        o += 2;
      }
      this.#last = next;
    }
    return out;
  }
}

/**
 * Low-pass filter taps for 24 kHz -> 8 kHz: windowed sinc, cutoff 3.6 kHz,
 * so speech above the phone band doesn't fold back as harsh noise.
 */
const TAPS = (() => {
  const n = 31;
  const cutoff = 3600 / 24000;
  const taps = new Float64Array(n);
  const mid = (n - 1) / 2;
  let sum = 0;
  for (let i = 0; i < n; i += 1) {
    const x = i - mid;
    const sinc =
      x === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * x) / (Math.PI * x);
    const hamming = 0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (n - 1));
    taps[i] = sinc * hamming;
    sum += taps[i];
  }
  return taps.map((t) => t / sum); // unity gain at DC
})();

/**
 * 24 kHz PCM16 (little-endian) -> 8 kHz µ-law: filter, keep every 3rd sample.
 * Chunks can be any length (even an odd number of bytes); leftovers carry over.
 */
export class Downsampler {
  /** Recent 24 kHz samples (filter history plus not-yet-used samples). */
  #history: number[] = new Array(TAPS.length - 1).fill(0);

  /** Index in the 24 kHz stream of the next sample to output, relative to #history[0]. */
  #phase = TAPS.length - 1;

  #oddByte?: number;

  public process(pcm: Buffer): Buffer {
    let bytes = pcm;
    if (this.#oddByte !== undefined) {
      bytes = Buffer.concat([
        new Uint8Array([this.#oddByte]),
        new Uint8Array(bytes),
      ]);
      this.#oddByte = undefined;
    }
    if (bytes.length % 2) {
      this.#oddByte = bytes[bytes.length - 1];
      bytes = bytes.subarray(0, bytes.length - 1);
    }
    for (let i = 0; i < bytes.length; i += 2) {
      this.#history.push(bytes.readInt16LE(i));
    }

    const out: number[] = [];
    while (this.#phase < this.#history.length) {
      let acc = 0;
      const start = this.#phase - (TAPS.length - 1);
      for (let t = 0; t < TAPS.length; t += 1) {
        acc += TAPS[t] * this.#history[start + t];
      }
      out.push(linearToUlaw(acc));
      this.#phase += 3;
    }

    // Drop samples the filter no longer needs.
    const keepFrom = this.#phase - (TAPS.length - 1);
    if (keepFrom > 0) {
      this.#history = this.#history.slice(keepFrom);
      this.#phase -= keepFrom;
    }
    return Buffer.from(out);
  }
}

let ringback: string[] | undefined;

/**
 * A North American ring tone (440 Hz + 480 Hz, 2 seconds) as 20 ms base64
 * µ-law frames, for the rep to hear while a lead's phone rings.
 */
export const ringbackFrames = () => {
  if (!ringback) {
    const rate = 8000;
    const samples = Buffer.alloc(rate * 2);
    for (let i = 0; i < samples.length; i += 1) {
      const t = i / rate;
      const fade = Math.min(1, i / 80, (samples.length - i) / 80);
      const v =
        3000 *
        fade *
        (Math.sin(2 * Math.PI * 440 * t) + Math.sin(2 * Math.PI * 480 * t));
      samples[i] = linearToUlaw(v);
    }
    ringback = [];
    for (let i = 0; i < samples.length; i += 160) {
      ringback.push(samples.subarray(i, i + 160).toString('base64'));
    }
  }
  return ringback;
};

const ULAW_ABS = Int16Array.from({ length: 256 }, (_, i) =>
  Math.abs(ulawToLinear(i)),
);

/** Loudest sample (0-32767) in a stretch of 8 kHz µ-law. */
export const ulawPeak = (ulaw: Buffer, start = 0, end = ulaw.length) => {
  let peak = 0;
  for (let i = start; i < end; i += 1) {
    if (ULAW_ABS[ulaw[i]] > peak) peak = ULAW_ABS[ulaw[i]];
  }
  return peak;
};
