import { ulawPeak } from '@/services/audio';

/** A 20 ms frame with no sample above this (16-bit) counts as silence. */
const SILENT_PEAK = 500;
/** Queued audio allowed before silence is dropped. */
const TARGET_MS = 100;
/** 20 ms of 8 kHz µ-law. */
const FRAME = 160;

/**
 * Tracks the audio queued at Twilio for one outgoing stream. Twilio plays
 * everything it is sent, in order, so audio that arrives early (the
 * "translator on" announcement, a burst from OpenAI) pushes everything after
 * it later. The live translator sends audio nonstop, silence included, so
 * that delay would never go away. `trim` drops silent frames while the
 * listener is behind, so they catch up to live in the next pause.
 */
export default class Playout {
  #playhead = 0;

  /** Audio sent to Twilio that has not played yet, in ms. */
  public get backlogMs() {
    return Math.max(0, this.#playhead - Date.now());
  }

  /** Note `ms` of audio just sent; returns when it will start playing. */
  public queue(ms: number) {
    const start = Math.max(Date.now(), this.#playhead);
    this.#playhead = start + ms;
    return start;
  }

  /** After a Twilio `clear`: nothing is queued. */
  public reset() {
    this.#playhead = 0;
  }

  /** Drops silent 20 ms frames while more than TARGET_MS is queued. */
  public trim(ulaw: Buffer): Buffer {
    let excess = this.backlogMs - TARGET_MS;
    if (excess <= 0) return ulaw;
    const kept = Buffer.alloc(ulaw.length);
    let length = 0;
    for (let i = 0; i < ulaw.length; i += FRAME) {
      const end = Math.min(i + FRAME, ulaw.length);
      const ms = (end - i) / 8;
      if (excess >= ms && ulawPeak(ulaw, i, end) < SILENT_PEAK) {
        excess -= ms;
      } else {
        for (let j = i; j < end; j += 1) {
          kept[length] = ulaw[j];
          length += 1;
        }
      }
    }
    return length === ulaw.length ? ulaw : kept.subarray(0, length);
  }
}
