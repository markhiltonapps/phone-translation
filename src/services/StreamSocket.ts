import { FastifyBaseLogger } from 'fastify';
import { WebSocket } from '@fastify/websocket';

type BaseAudioMessage = {
  sequenceNumber: number;
};

export type ConnectedBaseAudioMessage = BaseAudioMessage & {
  event: 'connected';
  protocol: string;
};

// All types here https://www.twilio.com/docs/voice/media-streams/websocket-messages#send-websocket-messages-to-twilio
export type StartBaseAudioMessage = BaseAudioMessage & {
  event: 'start';
  start: {
    streamSid: string;
    accountSid: string;
    callSid: string;
    track: 'inbound' | 'outbound';
    customParameters: Record<string, unknown>;
  };
};

export type MediaBaseAudioMessage = BaseAudioMessage & {
  event: 'media';
  media: {
    chunk: number;
    timestamp: string;
    payload: string;
    streamSid: string;
    track: 'inbound' | 'outbound';
  };
};

export type StopBaseAudioMessage = BaseAudioMessage & {
  event: 'stop';
  stop: {
    accountSid: string;
    callSid: string;
  };
  interceptorKey?: string;
};

export type MarkBaseAudioMessage = BaseAudioMessage & {
  event: 'mark';
  stop: {
    accountSid: string;
    callSid: string;
  };
};

/** A key pressed on the phone (bidirectional streams only). */
export type DtmfBaseAudioMessage = BaseAudioMessage & {
  event: 'dtmf';
  dtmf: { track?: string; digit: string };
};

type AudioMessage =
  | DtmfBaseAudioMessage
  | StartBaseAudioMessage
  | MediaBaseAudioMessage
  | StopBaseAudioMessage
  | ConnectedBaseAudioMessage
  | MarkBaseAudioMessage;

type OnCallback<T> = (message: T) => void;

type StreamSocketOptions = {
  logger: FastifyBaseLogger;
  socket: WebSocket;
};
export default class StreamSocket {
  private readonly logger: FastifyBaseLogger;

  public readonly socket: WebSocket;

  public streamSid: string;

  /** Caller CallSid of the AudioInterceptor this stream belongs to. */
  public interceptorKey?: string;

  private onStartCallback: OnCallback<StartBaseAudioMessage>[] = [];

  private onConnectedCallback: OnCallback<ConnectedBaseAudioMessage>[] = [];

  private onMediaCallback: OnCallback<MediaBaseAudioMessage>[] = [];

  private onStopCallback: OnCallback<StopBaseAudioMessage>[] = [];

  private onSendCallback: OnCallback<string>[] = [];

  private onDtmfCallback: OnCallback<DtmfBaseAudioMessage>[] = [];

  constructor(options: StreamSocketOptions) {
    this.logger = options.logger;
    this.socket = options.socket;

    this.socket.on('message', this.onMessage);
    this.socket.on('close', () => {
      this.logger.info('WebSocket connection closed');
      // A dropped connection (no "stop" message) must still end the call,
      // or its OpenAI sessions stay open.
      this.fireStop({
        event: 'stop',
        sequenceNumber: -1,
        stop: { accountSid: '', callSid: '' },
      });
    });
    this.socket.on('error', (err) => {
      this.logger.error(`WebSocket error: ${err}`);
    });
  }

  public close() {
    this.socket.close();
  }

  /**
   * Adds a callback to the connected event
   * @param callback
   */
  public onConnected = (callback: OnCallback<ConnectedBaseAudioMessage>) => {
    this.onConnectedCallback.push(callback);
  };

  /**
   * Adds a callback to the start event
   * @param callback
   */
  public onStart = (callback: OnCallback<StartBaseAudioMessage>) => {
    this.onStartCallback.push(callback);
  };

  /**
   * Adds a callback to the media event
   * @param callback
   */
  public onMedia = (callback: OnCallback<MediaBaseAudioMessage>) => {
    this.onMediaCallback.push(callback);
  };

  /**
   * Adds a callback to the stop event
   * @param callback
   */
  public onStop = (callback: OnCallback<StopBaseAudioMessage>) => {
    this.onStopCallback.push(callback);
  };

  /**
   * Adds a callback that gets a copy of every audio payload (base64) sent
   * to this stream. The demo uses it to let listeners hear along.
   * @param callback
   */
  public onSend = (callback: OnCallback<string>) => {
    this.onSendCallback.push(callback);
  };

  /**
   * Adds a callback for keys pressed on the phone
   * @param callback
   */
  public onDtmf = (callback: OnCallback<DtmfBaseAudioMessage>) => {
    this.onDtmfCallback.push(callback);
  };

  /** Drops audio Twilio has buffered but not played yet. */
  public clear = () => {
    if (this.socket.readyState !== this.socket.OPEN || !this.streamSid) return;
    this.socket.send(
      JSON.stringify({ event: 'clear', streamSid: this.streamSid }),
    );
  };

  /**
   * Sends a message to the socket
   * @param messages
   * @param isLast
   */
  public send = (messages: string[], isLast = false) => {
    if (this.socket.readyState !== this.socket.OPEN || !this.streamSid) return;
    const payload =
      messages.length === 1
        ? messages[0]
        : Buffer.concat(
            messages.map((msg) => new Uint8Array(Buffer.from(msg, 'base64'))),
          ).toString('base64');

    const mediaMessage = {
      event: 'media',
      streamSid: this.streamSid,
      media: {
        payload,
      },
    };
    this.socket.send(JSON.stringify(mediaMessage));
    this.onSendCallback.forEach((cb) => cb(payload));
    if (isLast) {
      const markMessage = {
        event: 'mark',
        streamSid: this.streamSid,
        mark: {
          name: Date.now(),
        },
      };
      this.socket.send(JSON.stringify(markMessage));
    }
  };

  /** Runs the stop callbacks once, for a "stop" message or a closed socket. */
  private fireStop(message: StopBaseAudioMessage) {
    const callbacks = this.onStopCallback;
    this.onMediaCallback = [];
    this.onStartCallback = [];
    this.onConnectedCallback = [];
    this.onStopCallback = [];
    this.onSendCallback = [];
    this.onDtmfCallback = [];
    callbacks.forEach((cb) =>
      cb({ ...message, interceptorKey: this.interceptorKey }),
    );
  }

  /**
   * Routes the message to the correct callback
   * @param message
   */
  private onMessage = (message: unknown) => {
    const parse = () => {
      if (typeof message === 'string') {
        return JSON.parse(message.toString()) as AudioMessage;
      }
      return JSON.parse(message.toString()) as AudioMessage;
    };

    try {
      const parsed = parse();

      if (parsed.event === 'start') {
        // Set first, so start handlers can already send audio.
        this.streamSid = parsed.start.streamSid;
        this.onStartCallback.map((cb) => cb(parsed));
      } else if (parsed.event === 'media') {
        this.onMediaCallback.map((cb) => cb(parsed));
      } else if (parsed.event === 'stop') {
        this.fireStop(parsed);
      } else if (parsed.event === 'connected') {
        this.onConnectedCallback.map((cb) => cb(parsed));
      } else if (parsed.event === 'dtmf') {
        this.onDtmfCallback.map((cb) => cb(parsed));
      } else if (parsed.event === 'mark') {
        // do something
      } else {
        this.logger.error('Unknown event: %s', JSON.stringify(parsed));
      }
    } catch (error) {
      this.logger.error({ err: error }, 'Error handling Media Stream message');
    }
  };
}
