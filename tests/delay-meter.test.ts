import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import DelayMeter, { DelayReading } from '@/services/DelayMeter';
import Playout from '@/services/Playout';

const LOUD = Buffer.alloc(160, 0x80); // full-scale µ-law: clearly a voice
const QUIET = Buffer.alloc(160, 0xff); // µ-law silence
const FRAME = 20; // ms

describe('DelayMeter', () => {
  let readings: DelayReading[];
  let meter: DelayMeter;
  let playout: Playout;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    readings = [];
    meter = new DelayMeter((r) => readings.push(r));
    playout = new Playout();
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
  /** Translated audio sent to the listener now, as the bridge does it. */
  const send = (ulaw: Buffer) => {
    const kept = playout.trim(ulaw);
    if (kept.length) meter.output(kept, playout.queue(kept.length / 8));
    return kept.length;
  };
  /** `ms` of translated audio, sent as it plays. */
  const translate = (ms: number, frame = LOUD) => {
    for (let t = 0; t < ms; t += FRAME) {
      send(frame);
      vi.advanceTimersByTime(FRAME);
    }
  };
  const loud = (ms: number) => Buffer.alloc(ms * 8, 0x80);

  it('times the translation starting and ending behind the speaker', () => {
    vi.advanceTimersByTime(5000); // a quiet line first
    speak(1800); // 1.8 s into a 3-second sentence...
    for (let t = 0; t < 1200; t += FRAME) {
      // ...the translation starts, while the speaker keeps talking
      meter.input(LOUD);
      send(LOUD);
      vi.advanceTimersByTime(FRAME);
    }
    for (let t = 0; t < 2000; t += FRAME) {
      // the speaker has stopped; the translation runs 2 s longer
      meter.input(QUIET);
      send(LOUD);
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
    send(loud(2000)); // 2 s of audio arrives all at once
    vi.advanceTimersByTime(3000);
    expect(readings[0].startMs).toBe(1600);
    // Ends when the 2 s finishes playing: 2.6 s after the speaker stopped.
    expect(readings[1].endMs).toBeGreaterThanOrEqual(2580);
    expect(readings[1].endMs).toBeLessThanOrEqual(2620);
  });

  it('ignores silence and reports nothing without a sentence', () => {
    vi.advanceTimersByTime(5000);
    speak(2000, QUIET);
    translate(500, QUIET);
    vi.advanceTimersByTime(1000);
    expect(readings).toEqual([]);
  });

  it('gives no end reading while the speaker is still talking', () => {
    vi.advanceTimersByTime(5000);
    speak(1000);
    send(loud(300));
    speak(2000); // still talking when that bit of translation ended
    expect(readings).toEqual([{ startMs: 1000 }]);
  });

  it('times sentences even though the translator also sends silence', () => {
    vi.advanceTimersByTime(5000);
    for (let t = 0; t < 1500; t += FRAME) {
      meter.input(LOUD); // talking...
      send(QUIET); // ...while the translator sends silence, nonstop
      vi.advanceTimersByTime(FRAME);
    }
    translate(1000);
    expect(readings[0]).toEqual({ startMs: 1500 });
  });

  const starts = () =>
    readings.filter((r) => r.startMs !== undefined).map((r) => r.startMs);

  it('stays on time after the translator runs two sentences together', () => {
    vi.advanceTimersByTime(5000);
    speak(1000); // sentence 1
    speak(1000, QUIET);
    for (let t = 0; t < 300; t += FRAME) {
      // its translation starts 2 s after it did...
      meter.input(QUIET);
      send(LOUD);
      vi.advanceTimersByTime(FRAME);
    }
    for (let t = 0; t < 1000; t += FRAME) {
      // ...and runs straight on into sentence 2, with no gap between them
      meter.input(LOUD);
      send(LOUD);
      vi.advanceTimersByTime(FRAME);
    }
    translate(1700);
    vi.advanceTimersByTime(2000);

    speak(1000); // sentence 3, translated 2 s later
    speak(1000, QUIET);
    translate(1000);

    // Matching the oldest waiting sentence would give 2000, then 6700.
    expect(starts()).toEqual([2000, 2000]);
  });

  it('does not credit a sentence begun just before the translation', () => {
    vi.advanceTimersByTime(5000);
    speak(400); // a short sentence...
    speak(1300, QUIET);
    speak(300); // ...and the next, begun 0.3 s before the first's translation
    for (let t = 0; t < 300; t += FRAME) {
      meter.input(LOUD);
      send(LOUD);
      vi.advanceTimersByTime(FRAME);
    }
    expect(starts()).toEqual([2000]);
  });
});

describe('Playout', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });
  afterEach(() => vi.useRealTimers());

  it('drops silence while behind, so the listener catches up to live', () => {
    const playout = new Playout();
    playout.queue(4000); // e.g. the 4 s "translator on" announcement
    let sent = 0;
    for (let t = 0; t < 2000; t += FRAME) {
      // the translator keeps sending silence in real time
      sent += playout.trim(QUIET).length;
      vi.advanceTimersByTime(FRAME);
    }
    expect(sent).toBe(0);
    // Speech is never dropped, and once caught up, silence plays again.
    expect(playout.trim(LOUD)).toHaveLength(160);
    vi.advanceTimersByTime(2000);
    expect(playout.backlogMs).toBe(0);
    expect(playout.trim(QUIET)).toHaveLength(160);
  });

  it('keeps the silence between words when not behind', () => {
    const playout = new Playout();
    const words = Buffer.from(
      [LOUD, QUIET, QUIET, LOUD].flatMap((f) => [...f]),
    );
    expect(playout.trim(words)).toEqual(words);
    playout.queue(80);
    // A burst queued 80 ms: still under the 100 ms allowed, nothing dropped.
    expect(playout.trim(words)).toEqual(words);
  });
});
