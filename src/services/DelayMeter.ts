import { ulawToLinear } from '@/services/audio';

/** A frame counts as voice above this RMS (0-1), like the /demo page's readout. */
const VOICE_RMS = 0.03;
/** Silence this long ends a sentence; voice after it starts a new one. */
const PAUSE_MS = 1200;
/** Translated audio after a gap this long starts a new translated sentence. */
const GAP_MS = 400;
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

  /** When the translated audio queued so far will have finished playing. */
  #playhead = 0;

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

  /** Translated audio sent to the listener: this many 8 kHz µ-law bytes. */
  public output(bytes: number) {
    if (bytes <= 0) return;
    const now = Date.now();
    const playStart = Math.max(now, this.#playhead);

    if (playStart - this.#playhead > GAP_MS) {
      // A new translated sentence: match it to the oldest sentence waiting.
      this.#measuredSegment = false;
      const i = this.#pending.findIndex((s) => s <= playStart);
      if (i >= 0) {
        const startMs = playStart - this.#pending[i];
        this.#pending.splice(0, i + 1);
        if (startMs < GIVE_UP_MS) {
          this.#measuredSegment = true;
          this.onReading({ startMs });
        }
      }
    }
    this.#playhead = playStart + bytes / 8; // 8 bytes per millisecond

    // Once the translation stops, see how long after the speaker it ended.
    clearTimeout(this.#endTimer);
    this.#endTimer = setTimeout(
      () => this.checkEnd(),
      this.#playhead - now + GAP_MS,
    );
  }

  private checkEnd() {
    // Still talking when the translation ended? Then it isn't the end.
    if (!this.#measuredSegment || this.#lastVoiceAt >= this.#playhead) return;
    const endMs = this.#playhead - this.#lastVoiceAt;
    if (endMs < GIVE_UP_MS) this.onReading({ endMs });
    this.#measuredSegment = false;
  }

  public dispose() {
    clearTimeout(this.#endTimer);
  }
}
