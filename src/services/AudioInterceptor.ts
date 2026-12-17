import { FastifyBaseLogger } from 'fastify';
import WebSocket from 'ws';

import StreamSocket, { MediaBaseAudioMessage } from '@/services/StreamSocket';
import { Downsampler, Upsampler, ringbackFrames } from '@/services/audio';
import DelayMeter from '@/services/DelayMeter';
import GeminiTranslator from '@/services/GeminiTranslator';
import Playout from '@/services/Playout';
import { Config } from '@/config';
import { CallerLanguage, ENGLISH_LINE } from '@/languages';
import { callerToEnglishPrompt, englishToCallerPrompt } from '@/prompts';

type Side = 'caller' | 'agent';

/** What the rep panel hears about a call. */
export type InterceptorEvent =
  | {
      type: 'transcript';
      side: Side;
      kind: 'heard' | 'said';
      text: string;
      partial?: boolean;
    }
  | { type: 'language'; language?: CallerLanguage }
  | { type: 'bridged' }
  /** How far the translation of `side`'s speech runs behind them. */
  | { type: 'delay'; side: Side; startMs?: number; endMs?: number }
  | { type: 'error'; side: Side; message: string }
  | { type: 'closed' };

type AudioInterceptorOptions = {
  logger: FastifyBaseLogger;
  config: Config;
  /** Translate to and from this language. Leave out to start in plain English (no translator). */
  language?: CallerLanguage;
  /** Language of the "nobody available" message. Default: language, or English. */
  lineLanguage?: CallerLanguage;
  /** The customer's call (inbound caller, or the lead an outbound call rings). */
  callerCallSid: string;
  callerNumber: string;
  /** Key in the audioInterceptors registry. Default: callerCallSid. */
  key?: string;
  /** True for rep-panel calls out to a lead: the rep's leg comes first. */
  outbound?: boolean;
  /**
   * The "translator on" announcement for the customer, as 20 ms base64
   * µ-law frames. Played when translation is switched on mid-call.
   */
  announce?: (language: CallerLanguage) => Promise<string[]>;
  /** Called once when the interceptor shuts down (used to drop it from the registry). */
  onClose?: () => void;
  /**
   * Live transcripts: 'heard' is what a speaker said, 'said' is the
   * translation. side 'caller' = caller -> English, 'agent' = you -> caller.
   */
  onTranscript?: (
    side: 'caller' | 'agent',
    kind: 'heard' | 'said',
    text: string,
    /** True in live mode: text is the next piece, append it to the line. */
    partial?: boolean,
  ) => void;
  /** OpenAI rejected a request or its socket failed (e.g. a bad API key). */
  onError?: (side: 'caller' | 'agent', message: string) => void;
  /** Ignore this much of your audio at first (phone keypress tone). Default 1000. */
  agentLeadInMs?: number;
};

type BufferedMessage = {
  first_audio_buffer_add_time?: number;
  vad_speech_stopped_time: number;
};

type OpenAIServerEvent = {
  type: string;
  delta?: string;
  transcript?: string;
  error?: unknown;
};

/**
 * One instance per call. Holds the customer's ("caller") and your ("agent")
 * Media Streams and, while translating, two one-way OpenAI Realtime sessions:
 *   caller audio -> [callerOpenAISocket: <lang> -> English] -> you
 *   your audio   -> [agentOpenAISocket: English -> <lang>] -> caller
 * With no language, audio passes straight through (a normal English call)
 * and no OpenAI session is open.
 */
export default class AudioInterceptor {
  private readonly logger: FastifyBaseLogger;

  private readonly config: Config;

  #language?: CallerLanguage;

  public readonly lineLanguage: CallerLanguage;

  /** The customer's call. Outbound: set once the lead's call is placed. */
  public callerCallSid: string;

  public readonly callerNumber: string;

  public readonly key: string;

  public readonly outbound: boolean;

  /** SID of the outbound call ringing your cell. */
  public agentCallSid?: string;

  /** True once you've pressed 1 on your cell. */
  public accepted = false;

  #closed = false;

  readonly #onClose?: () => void;

  readonly #onTranscript?: AudioInterceptorOptions['onTranscript'];

  readonly #onError?: AudioInterceptorOptions['onError'];

  readonly #agentLeadInMs: number;

  readonly #announce?: AudioInterceptorOptions['announce'];

  readonly #listeners = new Set<(event: InterceptorEvent) => void>();

  /** Time spent translating, for usage (ended stretches only). */
  #translatedMs = 0;

  #translatingSince?: number;

  #ringback?: ReturnType<typeof setInterval>;

  #started = false;

  #callerSocket?: StreamSocket;

  #agentSocket?: StreamSocket;

  #callerOpenAISocket?: WebSocket;

  #agentOpenAISocket?: WebSocket;

  #agentFirstAudioTime?: number;

  /** TRANSLATION_ENGINE=gemini: Google's translator, one per direction. */
  #callerGemini?: GeminiTranslator;

  #agentGemini?: GeminiTranslator;

  /** Live mode: phone audio (8 kHz µ-law) -> 24 kHz PCM16, per side. */
  #callerUpsampler = new Upsampler();

  #agentUpsampler = new Upsampler();

  #callerMessages: BufferedMessage[] = [];

  #agentMessages: BufferedMessage[] = [];

  /** Translation delay per speaker, while translating. */
  #callerMeter?: DelayMeter;

  #agentMeter?: DelayMeter;

  /** Audio queued at Twilio for the caller / lead, and for you. */
  #callerPlayout = new Playout();

  #agentPlayout = new Playout();

  public constructor(options: AudioInterceptorOptions) {
    this.logger = options.logger;
    this.config = options.config;
    this.#language = options.language;
    this.lineLanguage =
      options.lineLanguage ?? options.language ?? ENGLISH_LINE;
    this.callerCallSid = options.callerCallSid;
    this.callerNumber = options.callerNumber;
    this.key = options.key ?? options.callerCallSid;
    this.outbound = options.outbound ?? false;
    this.#onClose = options.onClose;
    this.#onTranscript = options.onTranscript;
    this.#onError = options.onError;
    this.#agentLeadInMs = options.agentLeadInMs ?? 1000;
    this.#announce = options.announce;
    if (this.#language) {
      this.#translatingSince = Date.now();
      this.setupOpenAISockets();
    }
  }

  get closed() {
    return this.#closed;
  }

  /** The language being translated, or undefined for plain English. */
  get language() {
    return this.#language;
  }

  /** Milliseconds spent translating so far (OpenAI time, for usage). */
  get translatedMs() {
    return (
      this.#translatedMs +
      (this.#translatingSince ? Date.now() - this.#translatingSince : 0)
    );
  }

  /** True once both legs are connected and audio flows. */
  get bridged() {
    return this.#started;
  }

  /**
   * The call this server placed that hasn't been answered yet (your cell for
   * inbound calls, the lead for outbound), so hanging up can cancel it.
   */
  get ringingCallSid() {
    if (this.outbound) {
      return this.#callerSocket ? undefined : this.callerCallSid || undefined;
    }
    return this.#agentSocket ? undefined : this.agentCallSid;
  }

  /** Listen to transcripts, language changes, errors and the end of the call. */
  public subscribe(listener: (event: InterceptorEvent) => void) {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  private emit(event: InterceptorEvent) {
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch (err) {
        this.logger.warn({ err }, 'Interceptor listener failed');
      }
    }
  }

  /**
   * Switches translation on (to `language`), to another language, or off
   * (undefined), mid-call. The old OpenAI sessions are closed and anything
   * they still had queued is dropped, so nobody hears a stale sentence.
   */
  public setLanguage(language?: CallerLanguage) {
    if (this.#closed || language?.key === this.#language?.key) return;

    this.closeOpenAISockets();
    this.stopUsageClock();
    this.#callerUpsampler = new Upsampler();
    this.#agentUpsampler = new Upsampler();
    // The lead-in skips the keypress that accepts a call; mid-call, the rep's
    // first words after switching must not be skipped.
    this.#agentFirstAudioTime = this.#started ? 0 : undefined;
    this.#callerSocket?.clear();
    this.#agentSocket?.clear();
    this.#callerPlayout.reset();
    this.#agentPlayout.reset();

    this.#language = language;
    this.logger.info(
      'Call %s: translation %s',
      this.key,
      language ? `on (${language.name})` : 'off',
    );
    if (language) {
      this.#translatingSince = Date.now();
      this.setupOpenAISockets();
      this.playAnnouncement(language);
    }
    this.emit({ type: 'language', language });
  }

  private playAnnouncement(language: CallerLanguage) {
    if (!this.#announce || !language.translatorOn) return;
    this.#announce(language)
      .then((frames) => {
        // Still the same language, and the customer is on the line?
        if (this.#closed || this.#language !== language) return;
        if (!this.#callerSocket) return;
        frames.forEach((f) => this.#callerSocket?.send([f]));
        this.#callerPlayout.queue(frames.length * 20); // 20 ms frames
      })
      .catch((err) =>
        this.logger.warn({ err }, 'Could not play the translator announcement'),
      );
  }

  /**
   * Outbound calls: the rep hears a ring tone while the lead's phone rings
   * (their <Connect><Stream> is otherwise silent). Stops when the lead answers.
   */
  public startRingback() {
    if (this.#ringback || this.#started || this.#closed) return;
    const frames = ringbackFrames();
    const ring = () => frames.forEach((f) => this.#agentSocket?.send([f]));
    ring();
    this.#ringback = setInterval(ring, 6000);
  }

  private stopRingback() {
    if (!this.#ringback) return;
    clearInterval(this.#ringback);
    this.#ringback = undefined;
    this.#agentSocket?.clear();
    this.#agentPlayout.reset();
  }

  private stopUsageClock() {
    if (this.#translatingSince) {
      this.#translatedMs += Date.now() - this.#translatingSince;
      this.#translatingSince = undefined;
    }
  }

  private closeOpenAISockets() {
    this.#callerMeter?.dispose();
    this.#agentMeter?.dispose();
    this.#callerMeter = undefined;
    this.#agentMeter = undefined;
    this.#callerGemini?.close();
    this.#agentGemini?.close();
    this.#callerGemini = undefined;
    this.#agentGemini = undefined;
    const sockets = [this.#callerOpenAISocket, this.#agentOpenAISocket];
    this.#callerOpenAISocket = undefined;
    this.#agentOpenAISocket = undefined;
    for (const socket of sockets.filter((x): x is WebSocket => !!x)) {
      if (socket.readyState === WebSocket.CONNECTING) {
        // Closing before the handshake ends throws an 'error'; it's expected.
        socket.on('error', () => undefined);
        socket.terminate();
      } else {
        socket.close();
      }
    }
  }

  /** True if this OpenAI socket still belongs to the current language. */
  private isCurrent(socket: WebSocket) {
    return (
      socket === this.#callerOpenAISocket || socket === this.#agentOpenAISocket
    );
  }

  /**
   * Tears everything down. Closing a <Connect><Stream> socket makes Twilio
   * continue to the next TwiML verb; there is none, so that leg hangs up.
   */
  public close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#onClose?.();
    if (this.#ringback) clearInterval(this.#ringback);
    this.stopUsageClock();

    this.#callerSocket?.close();
    this.#callerSocket = undefined;
    this.#agentSocket?.close();
    this.#agentSocket = undefined;
    this.closeOpenAISockets();
    this.emit({ type: 'closed' });
    this.#listeners.clear();

    this.logger.info(
      'Latency (speech stopped -> first translated audio): caller=%sms agent=%sms',
      AudioInterceptor.averageLatency(this.#callerMessages),
      AudioInterceptor.averageLatency(this.#agentMessages),
    );
  }

  /**
   * Starts the audio interception
   */
  public start() {
    if (!this.#agentSocket || !this.#callerSocket) {
      this.logger.error('Both sockets are not set. Cannot start interception');
      return;
    }

    if (this.#started) return;
    this.#started = true;
    this.stopRingback();
    this.logger.info('Both sockets are set. Starting interception');
    this.#callerSocket.onMedia(this.translateAndForwardCallerAudio.bind(this));
    this.#agentSocket.onMedia(this.translateAndForwardAgentAudio.bind(this));
    this.emit({ type: 'bridged' });
  }

  private translateAndForwardAgentAudio(message: MediaBaseAudioMessage) {
    if (!this.#language) {
      this.#callerSocket?.send([message.media.payload]); // plain English call
      return;
    }
    if (this.config.FORWARD_AUDIO_BEFORE_TRANSLATION === 'true') {
      this.#callerSocket?.send([message.media.payload]);
    }
    // Skip the first second of your audio so the keypress tone / line click
    // from accepting the call isn't sent off for translation.
    const now = Date.now();
    this.#agentFirstAudioTime ??= now;
    if (now - this.#agentFirstAudioTime >= this.#agentLeadInMs) {
      this.#agentMeter?.input(Buffer.from(message.media.payload, 'base64'));
      if (this.#agentGemini) {
        this.#agentGemini.append(Buffer.from(message.media.payload, 'base64'));
        return;
      }
      this.appendAudio(
        this.#agentOpenAISocket,
        message.media.payload,
        this.#agentUpsampler,
      );
    }
  }

  private translateAndForwardCallerAudio(message: MediaBaseAudioMessage) {
    if (!this.#language) {
      this.#agentSocket?.send([message.media.payload]); // plain English call
      return;
    }
    if (this.config.FORWARD_AUDIO_BEFORE_TRANSLATION === 'true') {
      this.#agentSocket?.send([message.media.payload]);
    }
    this.#callerMeter?.input(Buffer.from(message.media.payload, 'base64'));
    if (this.#callerGemini) {
      this.#callerGemini.append(Buffer.from(message.media.payload, 'base64'));
      return;
    }
    this.appendAudio(
      this.#callerOpenAISocket,
      message.media.payload,
      this.#callerUpsampler,
    );
  }

  /**
   * Opens the two OpenAI sessions, one per direction (GA interface — no
   * OpenAI-Beta header; that beta shape was shut down in May 2026).
   */
  private setupOpenAISockets() {
    const language = this.#language;
    if (!language) return;
    const meter = (side: Side) =>
      new DelayMeter(({ startMs, endMs }) => {
        // Timings only (no content), so fine to log.
        this.logger.info(
          { side, startMs, endMs },
          'Translation delay (%s): %s',
          side,
          startMs !== undefined
            ? `starts ${startMs} ms after the speaker`
            : `ends ${endMs} ms after the speaker stops`,
        );
        this.emit({ type: 'delay', side, startMs, endMs });
      });
    const callerMeter = meter('caller');
    const agentMeter = meter('agent');
    this.#callerMeter = callerMeter;
    this.#agentMeter = agentMeter;

    // Translated audio of the caller goes to you, and yours to the caller.
    // Silence is dropped while the listener is behind, so they stay live.
    const relay = (
      stream: StreamSocket | undefined,
      playout: Playout,
      delayMeter: DelayMeter,
      delta: string,
    ) => {
      if (!stream) return;
      const ulaw = playout.trim(Buffer.from(delta, 'base64'));
      if (!ulaw.length) return;
      stream.send([ulaw.toString('base64')]);
      delayMeter.output(ulaw, playout.queue(ulaw.length / 8));
    };
    const toAgent = (delta: string) =>
      relay(this.#agentSocket, this.#agentPlayout, callerMeter, delta);
    const toCaller = (delta: string) =>
      relay(this.#callerSocket, this.#callerPlayout, agentMeter, delta);

    if (this.config.TRANSLATION_ENGINE === 'gemini') {
      this.#callerGemini = this.openGeminiTranslator('caller', 'en', toAgent);
      this.#agentGemini = this.openGeminiTranslator(
        'agent',
        language.code,
        toCaller,
      );
      return;
    }

    if (this.config.OPENAI_TRANSLATION_MODE === 'live') {
      this.#callerOpenAISocket = this.openLiveTranslator(
        'caller',
        'en',
        toAgent,
      );
      this.#agentOpenAISocket = this.openLiveTranslator(
        'agent',
        language.code,
        toCaller,
      );
      return;
    }

    const url = `${this.config.OPENAI_REALTIME_URL}?model=${encodeURIComponent(
      this.config.OPENAI_REALTIME_MODEL,
    )}`;
    const { name, examples } = language;
    this.#callerOpenAISocket = this.openTranslator(
      'caller',
      url,
      callerToEnglishPrompt(name, examples),
      this.#callerMessages,
      toAgent,
    );
    this.#agentOpenAISocket = this.openTranslator(
      'agent',
      url,
      englishToCallerPrompt(name, examples),
      this.#agentMessages,
      toCaller,
    );
  }

  /** TRANSLATION_ENGINE=gemini: Google's live translator for one direction. */
  private openGeminiTranslator(
    label: 'caller' | 'agent',
    targetLanguage: string,
    onAudio: (base64Ulaw: string) => void,
  ) {
    const downsampler = new Downsampler(); // 24 kHz PCM -> phone audio
    return new GeminiTranslator({
      config: this.config,
      logger: this.logger,
      label,
      targetLanguage,
      onAudio: (pcm) => {
        const ulaw = downsampler.process(pcm);
        if (ulaw.length) onAudio(ulaw.toString('base64'));
      },
      // Transcripts are call content: never logged above trace.
      onTranscript: (kind, text) => this.transcript(label, kind, text, true),
      onError: (message) => this.reportError(label, message),
    });
  }

  /**
   * Live mode: OpenAI's dedicated interpreter (gpt-realtime-translate). It
   * translates continuously while the person is still talking: no turns,
   * no response.create, no prompt. It takes and returns 24 kHz PCM16.
   */
  private openLiveTranslator(
    label: 'caller' | 'agent',
    targetLanguage: string,
    onAudio: (base64Ulaw: string) => void,
  ) {
    const base = this.config.OPENAI_REALTIME_URL.replace(/\/+$/, '');
    const url = `${base}/translations?model=${encodeURIComponent(
      this.config.OPENAI_TRANSLATE_MODEL,
    )}`;
    const socket = new WebSocket(url, {
      headers: { Authorization: `Bearer ${this.config.OPENAI_API_KEY}` },
    });
    const downsampler = new Downsampler();

    socket.on('open', () => {
      this.logger.info(
        `[${label}] OpenAI live translation socket open (-> ${targetLanguage})`,
      );
      AudioInterceptor.send(socket, {
        type: 'session.update',
        session: {
          audio: {
            input: {
              transcription: { model: 'gpt-realtime-whisper' },
              noise_reduction: { type: 'near_field' },
            },
            output: { language: targetLanguage },
          },
        },
      });
    });

    socket.on('message', (raw) => {
      if (!this.isCurrent(socket)) return; // translation was switched
      let event: OpenAIServerEvent;
      try {
        event = JSON.parse(raw.toString());
      } catch {
        return;
      }
      switch (event.type) {
        case 'session.output_audio.delta': {
          if (!event.delta) break;
          const ulaw = downsampler.process(Buffer.from(event.delta, 'base64'));
          if (ulaw.length) onAudio(ulaw.toString('base64'));
          break;
        }
        // Transcripts are call content: never logged above trace.
        case 'session.input_transcript.delta':
          if (event.delta) this.transcript(label, 'heard', event.delta, true);
          break;
        case 'session.output_transcript.delta':
          if (event.delta) this.transcript(label, 'said', event.delta, true);
          break;
        case 'session.updated':
          this.logger.info(`[${label}] OpenAI live translation configured`);
          break;
        case 'error':
          this.reportOpenAIError(label, event.error);
          break;
        default:
          this.logger.trace(`[${label}] OpenAI event ${event.type}`);
      }
    });

    this.watchConnection(socket, label);
    return socket;
  }

  private openTranslator(
    label: 'caller' | 'agent',
    url: string,
    instructions: string,
    latency: BufferedMessage[],
    onAudio: (base64Ulaw: string) => void,
  ) {
    const socket = new WebSocket(url, {
      headers: { Authorization: `Bearer ${this.config.OPENAI_API_KEY}` },
    });

    const pcmu = { type: 'audio/pcmu' };
    const sessionUpdate = {
      type: 'session.update',
      session: {
        type: 'realtime',
        instructions,
        output_modalities: ['audio'],
        audio: {
          input: {
            format: pcmu,
            transcription: { model: 'whisper-1' },
            turn_detection: { type: 'server_vad' },
          },
          output: {
            format: pcmu,
            voice: this.config.OPENAI_VOICE,
          },
        },
      },
    };

    socket.on('open', () => {
      this.logger.info(`[${label}] OpenAI Realtime socket open`);
      AudioInterceptor.send(socket, sessionUpdate);
    });

    socket.on('message', (raw) => {
      if (!this.isCurrent(socket)) return; // translation was switched
      let event: OpenAIServerEvent;
      try {
        event = JSON.parse(raw.toString());
      } catch {
        return;
      }

      switch (event.type) {
        case 'input_audio_buffer.speech_stopped':
          latency.push({ vad_speech_stopped_time: Date.now() });
          break;
        case 'response.output_audio.delta': {
          const last = latency[latency.length - 1];
          if (last && !last.first_audio_buffer_add_time) {
            last.first_audio_buffer_add_time = Date.now();
          }
          if (event.delta) onAudio(event.delta);
          break;
        }
        // Transcripts are call content: debug level only.
        case 'conversation.item.input_audio_transcription.completed':
          this.logger.debug(`[${label}] heard: ${event.transcript}`);
          if (event.transcript) {
            this.transcript(label, 'heard', event.transcript);
          }
          break;
        case 'response.output_audio_transcript.done':
          this.logger.debug(`[${label}] said: ${event.transcript}`);
          if (event.transcript) {
            this.transcript(label, 'said', event.transcript);
          }
          break;
        case 'session.updated':
          this.logger.info(`[${label}] OpenAI session configured`);
          break;
        case 'error':
          this.reportOpenAIError(label, event.error);
          break;
        default:
          this.logger.trace(`[${label}] OpenAI event ${event.type}`);
      }
    });

    this.watchConnection(socket, label);
    return socket;
  }

  private transcript(
    side: Side,
    kind: 'heard' | 'said',
    text: string,
    partial?: boolean,
  ) {
    this.#onTranscript?.(side, kind, text, partial);
    this.emit({ type: 'transcript', side, kind, text, partial });
  }

  private reportError(side: Side, message: string) {
    this.#onError?.(side, message);
    this.emit({ type: 'error', side, message });
  }

  private reportOpenAIError(label: 'caller' | 'agent', error: unknown) {
    this.logger.error(`[${label}] OpenAI error: ${JSON.stringify(error)}`);
    this.reportError(
      label,
      (error as { message?: string })?.message ?? 'OpenAI error',
    );
  }

  /** Reports refused/failed/closed OpenAI connections (both modes). */
  private watchConnection(socket: WebSocket, label: 'caller' | 'agent') {
    // If OpenAI refuses the connection (bad key, no quota, unknown model),
    // read its explanation instead of ws's bare "Unexpected server response".
    let refused = false;
    socket.on('unexpected-response', (_req, res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        body += chunk;
      });
      res.on('end', () => {
        let detail = body.slice(0, 500);
        try {
          detail = JSON.parse(body)?.error?.message ?? detail;
        } catch {
          // not JSON: keep the raw text
        }
        const message = `OpenAI refused the connection (HTTP ${res.statusCode}): ${detail}`;
        this.logger.error(`[${label}] ${message}`);
        refused = true;
        if (this.isCurrent(socket)) this.reportError(label, message);
        socket.terminate();
      });
    });

    socket.on('error', (error: Error) => {
      if (refused) return; // already reported, with OpenAI's reason
      if (!this.isCurrent(socket)) return; // closed on purpose (switched)
      this.logger.error(`[${label}] OpenAI socket error: ${error}`);
      this.reportError(label, error.message);
    });
    socket.on('close', (code, reason) => {
      this.logger.info(
        `[${label}] OpenAI socket closed (${code} ${reason.toString()})`,
      );
    });
  }

  private appendAudio(
    socket: WebSocket | undefined,
    ulawBase64: string,
    upsampler: Upsampler,
  ) {
    if (!socket) return;
    if (this.config.OPENAI_TRANSLATION_MODE === 'live') {
      const pcm = upsampler.process(Buffer.from(ulawBase64, 'base64'));
      AudioInterceptor.send(socket, {
        type: 'session.input_audio_buffer.append',
        audio: pcm.toString('base64'),
      });
      return;
    }
    AudioInterceptor.send(socket, {
      type: 'input_audio_buffer.append',
      audio: ulawBase64,
    });
  }

  private static send(socket: WebSocket, message: object) {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(message));
    }
  }

  private static averageLatency(messages: BufferedMessage[]) {
    const done = messages.filter((m) => m.first_audio_buffer_add_time);
    if (!done.length) return 'n/a';
    const total = done.reduce(
      (acc, m) =>
        acc + (m.first_audio_buffer_add_time! - m.vad_speech_stopped_time),
      0,
    );
    return Math.round(total / done.length).toString();
  }

  set callerSocket(value: StreamSocket) {
    this.#callerSocket = value;
  }

  get hasCallerSocket() {
    return !!this.#callerSocket;
  }

  get hasAgentSocket() {
    return !!this.#agentSocket;
  }

  set agentSocket(value: StreamSocket) {
    this.#agentSocket = value;
  }
}
