import { ulawToLinear } from '@/services/audio';

/** Translated audio louder than this (16-bit peak) is speech, not silence. */
const SOUND_PEAK = 1600;

/** A frame counts as voice above this RMS (0-1), like the /demo page's readout. */
const VOICE_RMS = 0.03;
/** Silence this long ends a sentence; voice after it starts a new one. */
const PAUSE_MS = 1200;
/** Translated audio after a gap this long starts a new translated sentence. */
const GAP_MS = 400;
/**
 * No translator starts speaking sooner than this after the speaker, so a
 * sentence begun less than this before some translated speech is not the
 * one being translated.
 */
const MIN_DELAY_MS = 800;
/** Anything slower than this is a mismatch (e.g. a missed sentence), not a delay. */
const GIVE_UP_MS = 10_000;

export type DelayReading = {
  /** From the speaker starting a sentence to its translation starting to play. */
  startMs?: number;
  /** From the speaker stopping to the translation finishing. */
  endMs?: number;
};

const ULAW_SQ = Float64Array.from({ length: 256 }, (_, i) => {
  const v = ulawToLinear(i) / 32768;
  return v * v;
});

/**
 * Measures, for one direction of a call, how far the translation runs behind
 * the speaker. Feed it the speaker's audio (input) and the translated audio
 * as it is sent to the listener (output); it reports a reading per sentence.
 * Times are when this server hands audio to Twilio, so the phone network adds
 * a little on top. Only timings: no audio or text is kept.
 */
export default class DelayMeter {
  #lastVoiceAt = 0;

  /** Sentence starts still waiting for their translation. */
  #pending: number[] = [];

  /** When the last translated speech queued so far finishes playing. */
  #lastSoundEnd = 0;

  #endTimer?: ReturnType<typeof setTimeout>;

  #measuredSegment = false;

  public constructor(private readonly onReading: (r: DelayReading) => void) {}

  /** The speaker's audio: one or more 8 kHz µ-law frames. */
  public input(ulaw: Buffer) {
    if (!ulaw.length) return;
    let sum = 0;
    for (let i = 0; i < ulaw.length; i += 1) sum += ULAW_SQ[ulaw[i]];
    if (Math.sqrt(sum / ulaw.length) < VOICE_RMS) return;

    const now = Date.now();
    if (now - this.#lastVoiceAt > PAUSE_MS) {
      this.#pending.push(now);
      if (this.#pending.length > 5) this.#pending.shift();
    }
    this.#lastVoiceAt = now;
  }

  /**
   * Translated audio sent to the listener (8 kHz µ-law), and when it will
   * start playing. The live translator sends silence between sentences too;
   * only speech counts.
   */
  public output(ulaw: Buffer, playAt: number) {
    let first = -1;
    let last = -1;
    for (let i = 0; i < ulaw.length; i += 1) {
      if (Math.abs(ulawToLinear(ulaw[i])) > SOUND_PEAK) {
        if (first < 0) first = i;
        last = i;
      }
    }
    if (first < 0) return;
    const soundAt = playAt + first / 8; // 8 bytes per millisecond
    const soundEnd = playAt + (last + 1) / 8;

    if (soundAt - this.#lastSoundEnd > GAP_MS) {
      // A new translated sentence: match it to the newest sentence that began
      // long enough before it. Not the oldest: the translator often runs two
      // sentences together without a gap, and the one it never answered
      // separately would push every later reading back by a sentence.
      this.#measuredSegment = false;
      const i = this.#pending.findLastIndex((s) => s <= soundAt - MIN_DELAY_MS);
      if (i >= 0) {
        const startMs = Math.round(soundAt - this.#pending[i]);
        this.#pending.splice(0, i + 1);
        if (startMs < GIVE_UP_MS) {
          this.#measuredSegment = true;
          this.onReading({ startMs });
        }
      }
    }
    this.#lastSoundEnd = soundEnd;

    // Once the translation goes quiet, see how long after the speaker it ended.
    clearTimeout(this.#endTimer);
    this.#endTimer = setTimeout(
      () => this.checkEnd(),
      soundEnd - Date.now() + GAP_MS,
    );
  }

  private checkEnd() {
    // Still talking when the translation ended? Then it isn't the end.
    if (!this.#measuredSegment || this.#lastVoiceAt >= this.#lastSoundEnd) {
      return;
    }
    const endMs = Math.round(this.#lastSoundEnd - this.#lastVoiceAt);
    if (endMs < GIVE_UP_MS) this.onReading({ endMs });
    this.#measuredSegment = false;
  }

  public dispose() {
    clearTimeout(this.#endTimer);
  }
}
