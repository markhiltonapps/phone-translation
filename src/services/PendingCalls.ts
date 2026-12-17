import { CallerLanguage } from '@/languages';

export type PendingCall =
  | {
      /** A customer calling in, on hold while we ring you. */
      kind: 'caller';
      language: CallerLanguage;
      from: string;
      at: number;
    }
  | {
      /** A rep on the panel calling a lead (dialTo). */
      kind: 'rep';
      dialTo: string;
      from: string;
      at: number;
    };

const TTL_MS = 60_000;

/**
 * Calls that a Twilio-signed webhook has just sent to <Connect><Stream>.
 * The /intercept websocket is not signed, so a stream is only accepted if its
 * CallSid is waiting here; the language, caller ID and number to dial come
 * from here too, never from the (forgeable) stream parameters.
 */
export default class PendingCalls {
  #calls = new Map<string, PendingCall>();

  add(callSid: string, language: CallerLanguage, from: string) {
    this.prune();
    this.#calls.set(callSid, {
      kind: 'caller',
      language,
      from,
      at: Date.now(),
    });
  }

  addRep(callSid: string, dialTo: string, from: string) {
    this.prune();
    this.#calls.set(callSid, { kind: 'rep', dialTo, from, at: Date.now() });
  }

  /** Returns and removes the entry: each call may open one stream. */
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
