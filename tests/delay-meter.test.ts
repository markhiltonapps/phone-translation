import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import DelayMeter, { DelayReading } from '@/services/DelayMeter';

const LOUD = Buffer.alloc(160, 0x80); // full-scale µ-law: clearly a voice
const QUIET = Buffer.alloc(160, 0xff); // µ-law silence
const FRAME = 20; // ms

describe('DelayMeter', () => {
  let readings: DelayReading[];
  let meter: DelayMeter;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    readings = [];
    meter = new DelayMeter((r) => readings.push(r));
  });
  afterEach(() => {
    meter.dispose();
    vi.useRealTimers();
  });

  /** `ms` of the speaker's audio, one 20 ms frame at a time. */
  const speak = (ms: number, frame = LOUD) => {
    for (let t = 0; t < ms; t += FRAME) {
      meter.input(frame);
      vi.advanceTimersByTime(FRAME);
    }
  };
  /** `ms` of translated audio, sent as it plays. */
  const translate = (ms: number) => {
    for (let t = 0; t < ms; t += FRAME) {
      meter.output(160);
      vi.advanceTimersByTime(FRAME);
    }
  };

  it('times the translation starting and ending behind the speaker', () => {
    vi.advanceTimersByTime(5000); // a quiet line first
    speak(1800); // 1.8 s into a 3-second sentence...
    for (let t = 0; t < 1200; t += FRAME) {
      // ...the translation starts, while the speaker keeps talking
      meter.input(LOUD);
      meter.output(160);
      vi.advanceTimersByTime(FRAME);
    }
    for (let t = 0; t < 2000; t += FRAME) {
      // the speaker has stopped; the translation runs 2 s longer
      meter.input(QUIET);
      meter.output(160);
      vi.advanceTimersByTime(FRAME);
    }
    vi.advanceTimersByTime(1000);

    expect(readings[0].startMs).toBe(1800);
    expect(readings[1].endMs).toBeGreaterThanOrEqual(1980);
    expect(readings[1].endMs).toBeLessThanOrEqual(2020);
  });

  it('counts audio sent in a burst by when it plays, not when it arrives', () => {
    vi.advanceTimersByTime(5000);
    speak(1000);
    speak(600, QUIET);
    meter.output(8 * 2000); // 2 s of audio arrives all at once
    vi.advanceTimersByTime(3000);
    expect(readings[0].startMs).toBe(1600);
    // Ends when the 2 s finishes playing: 2.6 s after the speaker stopped.
    expect(readings[1].endMs).toBeGreaterThanOrEqual(2580);
    expect(readings[1].endMs).toBeLessThanOrEqual(2620);
  });

  it('ignores silence and reports nothing without a sentence', () => {
    vi.advanceTimersByTime(5000);
    speak(2000, QUIET);
    translate(500);
    vi.advanceTimersByTime(1000);
    expect(readings).toEqual([]);
  });

  it('gives no end reading while the speaker is still talking', () => {
    vi.advanceTimersByTime(5000);
    speak(1000);
    meter.output(8 * 300);
    speak(2000); // still talking when that bit of translation ended
    expect(readings).toEqual([{ startMs: 1000 }]);
  });
});
