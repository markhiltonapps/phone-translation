import { CallerLanguage } from '@/languages';

export type PendingCall = {
  language: CallerLanguage;
  from: string;
  at: number;
};

const TTL_MS = 60_000;

/**
 * Calls that a Twilio-signed webhook has just sent to <Connect><Stream>.
 * The /intercept websocket is not signed, so a caller stream is only accepted
 * if its CallSid is waiting here; the language and caller ID come from here
 * too, never from the (forgeable) stream parameters.
 */
export default class PendingCalls {
  #calls = new Map<string, PendingCall>();

  add(callSid: string, language: CallerLanguage, from: string) {
    this.prune();
    this.#calls.set(callSid, { language, from, at: Date.now() });
  }

  /** Returns and removes the entry: each call may open one caller stream. */
  take(callSid: string): PendingCall | undefined {
    this.prune();
    const call = this.#calls.get(callSid);
    this.#calls.delete(callSid);
    return call;
  }

  get size() {
    this.prune();
    return this.#calls.size;
  }

  private prune() {
    const cutoff = Date.now() - TTL_MS;
    for (const [sid, call] of this.#calls) {
      if (call.at < cutoff) this.#calls.delete(sid);
    }
  }
}
