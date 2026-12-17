import type { WebSocket } from 'ws';

import AudioInterceptor, {
  InterceptorEvent,
} from '@/services/AudioInterceptor';

/** A call as the rep panel sees it. */
export type PanelCall = {
  /** Registry key of the call (stable for its whole life). */
  id: string;
  /** The rep's own leg: what the panel's Twilio Voice SDK call is. */
  repCallSid?: string;
  direction: 'inbound' | 'outbound';
  /** The customer's number (or client:... for website callers). */
  number: string;
  /** Language key being translated; null = plain English. */
  language: string | null;
  bridged: boolean;
};

type PanelMessage = Record<string, unknown> & { event: string };

const dayKey = () => new Date().toISOString().slice(0, 10);

/**
 * The logged-in rep panels (/panel/ws) and the calls they can see. Relays each
 * call's state, live captions and the end of the call, and keeps today's
 * translated minutes (what OpenAI bills for) and call count.
 */
export default class PanelHub {
  readonly #panels = new Set<WebSocket>();

  readonly #calls = new Map<string, AudioInterceptor>();

  #day = dayKey();

  #dayTranslatedMs = 0;

  #dayCalls = 0;

  public add(socket: WebSocket) {
    this.#panels.add(socket);
    socket.on('close', () => this.#panels.delete(socket));
    PanelHub.sendTo(socket, {
      event: 'ready',
      calls: [...this.#calls.values()].map(PanelHub.describe),
      usage: this.usage(),
    });
  }

  get size() {
    return this.#panels.size;
  }

  /** Start relaying a new call's events to the panels. */
  public track(interceptor: AudioInterceptor) {
    this.rollDay();
    this.#dayCalls += 1;
    this.#calls.set(interceptor.key, interceptor);
    interceptor.subscribe((event) => this.relay(interceptor, event));
    this.update(interceptor);
  }

  /** Tell the panels a call changed (ringing leg placed, bridged, language). */
  public update(interceptor: AudioInterceptor) {
    if (interceptor.closed) return;
    this.broadcast({ event: 'call', call: PanelHub.describe(interceptor) });
  }

  /** Tell the panels a call is over before its streams close (e.g. no answer). */
  public ended(interceptor: AudioInterceptor, reason: string) {
    this.broadcast({ event: 'ended', id: interceptor.key, reason });
  }

  /** The call a panel means: by its id, or by the panel's own CallSid. */
  public find(sid: unknown) {
    if (typeof sid !== 'string' || !sid) return undefined;
    const direct = this.#calls.get(sid);
    if (direct) return direct;
    return [...this.#calls.values()].find(
      (i) => i.agentCallSid === sid || i.callerCallSid === sid,
    );
  }

  public usage() {
    this.rollDay();
    let ms = this.#dayTranslatedMs;
    for (const i of this.#calls.values()) ms += i.translatedMs;
    return {
      day: this.#day,
      calls: this.#dayCalls,
      translatedMinutes: Math.round((ms / 60000) * 10) / 10,
    };
  }

  public broadcast(message: PanelMessage) {
    for (const socket of this.#panels) PanelHub.sendTo(socket, message);
  }

  private relay(interceptor: AudioInterceptor, event: InterceptorEvent) {
    const id = interceptor.key;
    switch (event.type) {
      case 'transcript':
        // Captions go to logged-in panels only; never to the logs.
        this.broadcast({
          event: 'caption',
          id,
          who: event.side === 'caller' ? 'customer' : 'rep',
          kind: event.kind,
          text: event.text,
          partial: !!event.partial,
        });
        break;
      case 'language':
      case 'bridged':
        this.update(interceptor);
        this.broadcast({ event: 'usage', usage: this.usage() });
        break;
      case 'delay':
        this.broadcast({
          event: 'delay',
          id,
          who: event.side === 'caller' ? 'customer' : 'rep',
          startMs: event.startMs,
          endMs: event.endMs,
        });
        break;
      case 'error':
        this.broadcast({ event: 'error', id, message: event.message });
        break;
      case 'closed':
        this.rollDay();
        this.#dayTranslatedMs += interceptor.translatedMs;
        this.#calls.delete(id);
        this.broadcast({ event: 'ended', id });
        this.broadcast({ event: 'usage', usage: this.usage() });
        break;
      default:
    }
  }

  private rollDay() {
    const today = dayKey();
    if (today !== this.#day) {
      this.#day = today;
      this.#dayTranslatedMs = 0;
      this.#dayCalls = 0;
    }
  }

  private static describe(i: AudioInterceptor): PanelCall {
    return {
      id: i.key,
      repCallSid: i.agentCallSid,
      direction: i.outbound ? 'outbound' : 'inbound',
      number: i.callerNumber,
      language: i.language?.key ?? null,
      bridged: i.bridged,
    };
  }

  private static sendTo(socket: WebSocket, message: PanelMessage) {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
  }
}
