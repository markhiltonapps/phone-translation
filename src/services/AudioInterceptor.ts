import { FastifyBaseLogger } from 'fastify';
import WebSocket from 'ws';

import StreamSocket, { MediaBaseAudioMessage } from '@/services/StreamSocket';
import { Downsampler, Upsampler } from '@/services/audio';
import { Config } from '@/config';
import { CallerLanguage } from '@/languages';
import { callerToEnglishPrompt, englishToCallerPrompt } from '@/prompts';

type AudioInterceptorOptions = {
  logger: FastifyBaseLogger;
  config: Config;
  language: CallerLanguage;
  callerCallSid: string;
  callerNumber: string;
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
 * One instance per inbound call. Holds the caller's and your Media Streams and
 * two one-way OpenAI Realtime sessions:
 *   caller audio -> [callerOpenAISocket: <lang> -> English] -> your cell
 *   your audio   -> [agentOpenAISocket: English -> <lang>] -> caller
 */
export default class AudioInterceptor {
  private readonly logger: FastifyBaseLogger;

  private readonly config: Config;

  public readonly language: CallerLanguage;

  public readonly callerCallSid: string;

  public readonly callerNumber: string;

  /** SID of the outbound call ringing your cell. */
  public agentCallSid?: string;

  /** True once you've pressed 1 on your cell. */
  public accepted = false;

  #closed = false;

  readonly #onClose?: () => void;

  readonly #onTranscript?: AudioInterceptorOptions['onTranscript'];

  readonly #onError?: AudioInterceptorOptions['onError'];

  readonly #agentLeadInMs: number;

  #callerSocket?: StreamSocket;

  #agentSocket?: StreamSocket;

  #callerOpenAISocket?: WebSocket;

  #agentOpenAISocket?: WebSocket;

  #agentFirstAudioTime?: number;

  /** Live mode: phone audio (8 kHz µ-law) -> 24 kHz PCM16, per side. */
  readonly #callerUpsampler = new Upsampler();

  readonly #agentUpsampler = new Upsampler();

  #callerMessages: BufferedMessage[] = [];

  #agentMessages: BufferedMessage[] = [];

  public constructor(options: AudioInterceptorOptions) {
    this.logger = options.logger;
    this.config = options.config;
    this.language = options.language;
    this.callerCallSid = options.callerCallSid;
    this.callerNumber = options.callerNumber;
    this.#onClose = options.onClose;
    this.#onTranscript = options.onTranscript;
    this.#onError = options.onError;
    this.#agentLeadInMs = options.agentLeadInMs ?? 1000;
    this.setupOpenAISockets();
  }

  get closed() {
    return this.#closed;
  }

  /**
   * Tears everything down. Closing a <Connect><Stream> socket makes Twilio
   * continue to the next TwiML verb; there is none, so that leg hangs up.
   */
  public close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#onClose?.();

    this.#callerSocket?.close();
    this.#callerSocket = undefined;
    this.#agentSocket?.close();
    this.#agentSocket = undefined;
    this.#callerOpenAISocket?.close();
    this.#agentOpenAISocket?.close();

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

    this.logger.info('Both sockets are set. Starting interception');
    this.#callerSocket.onMedia(this.translateAndForwardCallerAudio.bind(this));
    this.#agentSocket.onMedia(this.translateAndForwardAgentAudio.bind(this));
  }

  private translateAndForwardAgentAudio(message: MediaBaseAudioMessage) {
    if (this.config.FORWARD_AUDIO_BEFORE_TRANSLATION === 'true') {
      this.#callerSocket?.send([message.media.payload]);
    }
    // Skip the first second of your audio so the keypress tone / line click
    // from accepting the call isn't sent off for translation.
    const now = Date.now();
    this.#agentFirstAudioTime ??= now;
    if (now - this.#agentFirstAudioTime >= this.#agentLeadInMs) {
      this.appendAudio(
        this.#agentOpenAISocket,
        message.media.payload,
        this.#agentUpsampler,
      );
    }
  }

  private translateAndForwardCallerAudio(message: MediaBaseAudioMessage) {
    if (this.config.FORWARD_AUDIO_BEFORE_TRANSLATION === 'true') {
      this.#agentSocket?.send([message.media.payload]);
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
    const toAgent = (delta: string) => this.#agentSocket?.send([delta]);
    const toCaller = (delta: string) => this.#callerSocket?.send([delta]);

    if (this.config.OPENAI_TRANSLATION_MODE === 'live') {
      this.#callerOpenAISocket = this.openLiveTranslator(
        'caller',
        'en',
        toAgent,
      );
      this.#agentOpenAISocket = this.openLiveTranslator(
        'agent',
        this.language.code,
        toCaller,
      );
      return;
    }

    const url = `${this.config.OPENAI_REALTIME_URL}?model=${encodeURIComponent(
      this.config.OPENAI_REALTIME_MODEL,
    )}`;
    const { name, examples } = this.language;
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
          if (event.delta)
            this.#onTranscript?.(label, 'heard', event.delta, true);
          break;
        case 'session.output_transcript.delta':
          if (event.delta)
            this.#onTranscript?.(label, 'said', event.delta, true);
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
            this.#onTranscript?.(label, 'heard', event.transcript);
          }
          break;
        case 'response.output_audio_transcript.done':
          this.logger.debug(`[${label}] said: ${event.transcript}`);
          if (event.transcript) {
            this.#onTranscript?.(label, 'said', event.transcript);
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

  private reportOpenAIError(label: 'caller' | 'agent', error: unknown) {
    this.logger.error(`[${label}] OpenAI error: ${JSON.stringify(error)}`);
    this.#onError?.(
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
        this.#onError?.(label, message);
        socket.terminate();
      });
    });

    socket.on('error', (error: Error) => {
      if (refused) return; // already reported, with OpenAI's reason
      this.logger.error(`[${label}] OpenAI socket error: ${error}`);
      this.#onError?.(label, error.message);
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

  get hasAgentSocket() {
    return !!this.#agentSocket;
  }

  set agentSocket(value: StreamSocket) {
    this.#agentSocket = value;
  }
}
