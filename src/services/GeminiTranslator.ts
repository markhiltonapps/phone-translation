import { FastifyBaseLogger } from 'fastify';
import WebSocket from 'ws';

import { Config } from '@/config';
import { Upsampler } from '@/services/audio';

/** 100 ms of 16 kHz PCM16: the chunk size Google recommends. */
const CHUNK_BYTES = 3200;
/** Audio kept while a session is still being set up: 3 s, then the oldest goes. */
const MAX_WAITING_BYTES = CHUNK_BYTES * 30;
/** After switching sessions, the old one may still be finishing a sentence. */
const OLD_SESSION_GRACE_MS = 5000;

/** Our language codes -> Gemini's (BCP-47), where they differ. */
const GEMINI_CODES: Record<string, string> = { zh: 'zh-Hans' };

type GeminiMessage = {
  setupComplete?: object;
  goAway?: { timeLeft?: string };
  serverContent?: {
    inputTranscription?: { text?: string };
    outputTranscription?: { text?: string };
    modelTurn?: { parts?: { inlineData?: { data?: string } }[] };
  };
  error?: { message?: string };
};

export type GeminiTranslatorOptions = {
  config: Config;
  logger: FastifyBaseLogger;
  /** Whose speech this translates (for logs and errors). */
  label: 'caller' | 'agent';
  /** Our language code to translate into (see src/languages.ts). */
  targetLanguage: string;
  /** Translated speech: 24 kHz PCM16, little-endian. */
  onAudio: (pcm24k: Buffer) => void;
  /** 'heard' = the speaker's words, 'said' = the translation; pieces to append. */
  onTranscript: (kind: 'heard' | 'said', text: string) => void;
  onError: (message: string) => void;
};

/**
 * One direction of a call through Google's live translator
 * (gemini-4-live-translate on the Gemini Live API). Like OpenAI's live mode,
 * it translates continuously while the speaker talks.
 *
 * Takes 8 kHz µ-law phone audio, sends 16 kHz PCM16 in 100 ms chunks.
 * A session lasts at most 60 minutes: when Google warns (GoAway), a new
 * session is opened and takes over once it is ready.
 */
export default class GeminiTranslator {
  readonly #options: GeminiTranslatorOptions;

  /** The session audio goes to. */
  #active?: WebSocket;

  #activeReady = false;

  /** A replacement session being set up after a GoAway. */
  #next?: WebSocket;

  /** Old sessions finishing their last sentence after a switch. */
  #retiring = new Set<WebSocket>();

  #upsampler = new Upsampler(2);

  /** 16 kHz audio not sent yet (under 100 ms, or waiting for setup). */
  #waiting = Buffer.alloc(0);

  #closed = false;

  public constructor(options: GeminiTranslatorOptions) {
    this.#options = options;
    this.#active = this.connect();
  }

  /** The speaker's audio: 8 kHz µ-law. */
  public append(ulaw: Buffer) {
    if (this.#closed || !ulaw.length) return;
    const pcm = this.#upsampler.process(ulaw);
    this.#waiting = Buffer.concat([
      new Uint8Array(this.#waiting),
      new Uint8Array(pcm),
    ]);
    if (!this.#activeReady) {
      if (this.#waiting.length > MAX_WAITING_BYTES) {
        this.#waiting = this.#waiting.subarray(
          this.#waiting.length - MAX_WAITING_BYTES,
        );
      }
      return;
    }
    this.flush(false);
  }

  public close() {
    if (this.#closed) return;
    this.#closed = true;
    for (const socket of [this.#active, this.#next, ...this.#retiring]) {
      if (socket) GeminiTranslator.shut(socket);
    }
    this.#active = undefined;
    this.#next = undefined;
  }

  /** Sends whole 100 ms chunks (or everything, with `all`). */
  private flush(all: boolean) {
    const socket = this.#active;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    let sent = 0;
    while (
      this.#waiting.length - sent >= CHUNK_BYTES ||
      (all && sent < this.#waiting.length)
    ) {
      const end = Math.min(sent + CHUNK_BYTES, this.#waiting.length);
      socket.send(
        JSON.stringify({
          realtimeInput: {
            audio: {
              data: this.#waiting.subarray(sent, end).toString('base64'),
              mimeType: 'audio/pcm;rate=16000',
            },
          },
        }),
      );
      sent = end;
    }
    this.#waiting = this.#waiting.subarray(sent);
  }

  private connect() {
    const { config, label, targetLanguage } = this.#options;
    const language = GEMINI_CODES[targetLanguage] ?? targetLanguage;
    // The key goes in a header, not the URL, so it can't end up in a log.
    const socket = new WebSocket(config.GEMINI_LIVE_URL, {
      headers: { 'x-goog-api-key': config.GEMINI_API_KEY ?? '' },
    });

    socket.on('open', () => {
      socket.send(
        JSON.stringify({
          setup: {
            model: `models/${config.GEMINI_TRANSLATE_MODEL}`,
            inputAudioTranscription: {},
            outputAudioTranscription: {},
            generationConfig: {
              responseModalities: ['AUDIO'],
              translationConfig: {
                targetLanguageCode: language,
                // Speech already in the target language: stay silent, like
                // OpenAI's live mode.
                echoTargetLanguage: false,
              },
              ...(config.GEMINI_VOICE && {
                speechConfig: {
                  voiceConfig: {
                    prebuiltVoiceConfig: { voiceName: config.GEMINI_VOICE },
                  },
                },
              }),
            },
          },
        }),
      );
    });

    socket.on('message', (raw) => {
      if (this.#closed) return;
      let message: GeminiMessage;
      try {
        message = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (message.setupComplete) this.ready(socket, language);
      if (message.goAway && socket === this.#active && !this.#next) {
        this.#options.logger.info(
          `[${label}] Gemini session ending soon (${message.goAway.timeLeft ?? '?'} left); opening a new one`,
        );
        this.#next = this.connect();
      }
      const content = message.serverContent;
      for (const part of content?.modelTurn?.parts ?? []) {
        if (part.inlineData?.data) {
          this.#options.onAudio(Buffer.from(part.inlineData.data, 'base64'));
        }
      }
      // Transcripts are call content: the caller logs them at trace at most.
      if (content?.inputTranscription?.text) {
        this.#options.onTranscript('heard', content.inputTranscription.text);
      }
      if (content?.outputTranscription?.text) {
        this.#options.onTranscript('said', content.outputTranscription.text);
      }
      if (message.error) {
        this.fail(
          socket,
          `Gemini error: ${message.error.message ?? 'unknown'}`,
        );
      }
    });

    this.watch(socket);
    return socket;
  }

  private ready(socket: WebSocket, language: string) {
    const { logger, label } = this.#options;
    if (socket === this.#active) {
      logger.info(`[${label}] Gemini live translation ready (-> ${language})`);
      this.#activeReady = true;
      this.flush(false);
      return;
    }
    if (socket !== this.#next) return;
    // The replacement is ready: send audio there. The old session gets the
    // end of the stream so it can finish the sentence it is on.
    logger.info(`[${label}] Switched to a new Gemini session`);
    const old = this.#active;
    this.flush(true);
    this.#active = socket;
    this.#next = undefined;
    if (old && old.readyState === WebSocket.OPEN) {
      old.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
      this.#retiring.add(old);
      setTimeout(() => {
        this.#retiring.delete(old);
        GeminiTranslator.shut(old);
      }, OLD_SESSION_GRACE_MS);
    }
  }

  /** Errors and unexpected closes of the session in use. */
  private watch(socket: WebSocket) {
    const { label, logger } = this.#options;
    let reported = false;
    const report = (message: string) => {
      if (reported) return;
      reported = true;
      this.fail(socket, message);
    };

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
        report(
          `Gemini refused the connection (HTTP ${res.statusCode}): ${detail}`,
        );
        socket.terminate();
      });
    });
    socket.on('error', (error: Error) =>
      report(`Gemini socket error: ${error.message}`),
    );
    socket.on('close', (code, reason) => {
      logger.info(
        `[${label}] Gemini socket closed (${code} ${reason.toString()})`,
      );
      // Google explains refusals (bad key, no billing) in the close reason.
      if (code !== 1000 && code !== 1005) {
        report(
          `Gemini closed the connection (${code}): ${reason.toString() || 'no reason given'}`,
        );
      }
    });
  }

  private fail(socket: WebSocket, message: string) {
    if (this.#closed) return;
    if (socket !== this.#active && socket !== this.#next) return; // retired on purpose
    this.#options.logger.error(`[${this.#options.label}] ${message}`);
    if (socket === this.#next) {
      // The replacement failed; the current session runs until Google ends it.
      this.#next = undefined;
      return;
    }
    this.#options.onError(message);
  }

  private static shut(socket: WebSocket) {
    if (socket.readyState === WebSocket.CONNECTING) {
      // Closing before the handshake ends throws an 'error'; it's expected.
      socket.on('error', () => undefined);
      socket.terminate();
    } else {
      socket.close(1000);
    }
  }
}
