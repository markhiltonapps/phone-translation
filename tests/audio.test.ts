import { describe, expect, it } from 'vitest';

import {
  Downsampler,
  Upsampler,
  linearToUlaw,
  ulawToLinear,
} from '@/services/audio';

const pcm24 = (freq: number, amp: number, seconds: number) => {
  const n = Math.round(24000 * seconds);
  const b = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i += 1) {
    b.writeInt16LE(
      Math.round(amp * Math.sin((2 * Math.PI * freq * i) / 24000)),
      i * 2,
    );
  }
  return b;
};
const ulaw8 = (freq: number, amp: number, seconds: number) =>
  Buffer.from(
    Array.from({ length: Math.round(8000 * seconds) }, (_, i) =>
      linearToUlaw(amp * Math.sin((2 * Math.PI * freq * i) / 8000)),
    ),
  );
const rms = (xs: number[]) =>
  Math.sqrt(xs.reduce((a, x) => a + x * x, 0) / xs.length);
const decode = (u: Buffer) => Array.from(u, ulawToLinear);
/** Feed a buffer in uneven pieces, including odd byte counts. */
const inPieces = <T extends { process(b: Buffer): Buffer }>(
  c: T,
  b: Buffer,
) => {
  const sizes = [1, 7, 160, 333, 2, 961];
  const parts: Buffer[] = [];
  for (let i = 0, k = 0; i < b.length; k += 1) {
    const n = sizes[k % sizes.length];
    parts.push(c.process(b.subarray(i, i + n)));
    i += n;
  }
  return Buffer.concat(parts.map((p) => new Uint8Array(p)));
};

describe('µ-law', () => {
  it('round-trips every code (0x7f and 0xff are both zero)', () => {
    for (let b = 0; b < 256; b += 1) {
      if (b !== 0x7f) expect(linearToUlaw(ulawToLinear(b))).toBe(b);
    }
  });
});

describe('Upsampler (8 kHz µ-law -> 24 kHz PCM16)', () => {
  it('makes 3 samples per input sample and keeps the tone', () => {
    const input = ulaw8(400, 8000, 0.5);
    const out = new Upsampler().process(input);
    expect(out.length).toBe(input.length * 3 * 2);
    const samples = Array.from({ length: out.length / 2 }, (_, i) =>
      out.readInt16LE(i * 2),
    );
    expect(rms(samples.slice(300))).toBeGreaterThan(8000 * 0.65);
    expect(rms(samples.slice(300))).toBeLessThan(8000 * 0.75);
  });

  it('gives the same output however the input is chunked', () => {
    const input = ulaw8(300, 6000, 0.3);
    expect(inPieces(new Upsampler(), input)).toEqual(
      new Upsampler().process(input),
    );
  });
});

describe('Downsampler (24 kHz PCM16 -> 8 kHz µ-law)', () => {
  it('keeps speech-band tones', () => {
    const out = new Downsampler().process(pcm24(300, 10000, 0.5));
    expect(out.length).toBe(4000);
    expect(rms(decode(out).slice(100)) / (10000 / Math.SQRT2)).toBeGreaterThan(
      0.9,
    );
  });

  it('filters out tones above the phone band instead of aliasing them', () => {
    const out = new Downsampler().process(pcm24(10000, 10000, 0.5));
    expect(rms(decode(out).slice(100))).toBeLessThan(300);
  });

  it('gives the same output however the input is chunked (odd byte counts too)', () => {
    const input = pcm24(523, 9000, 0.4);
    expect(inPieces(new Downsampler(), input)).toEqual(
      new Downsampler().process(input),
    );
  });
});

describe('round trip 8 kHz -> 24 kHz -> 8 kHz', () => {
  it('comes back close to the original (6 samples late: 1 upsampler + 5 filter)', () => {
    const input = ulaw8(440, 8000, 0.5);
    const back = decode(
      new Downsampler().process(new Upsampler().process(input)),
    );
    const orig = decode(input);
    const err: number[] = [];
    for (let i = 200; i < orig.length - 10; i += 1)
      err.push(back[i + 6] - orig[i]);
    expect(rms(err) / rms(orig)).toBeLessThan(0.03);
  });
});
