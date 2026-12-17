/**
 * Shared test harness: a fake Twilio REST client, a mock OpenAI Realtime
 * server, and a simulated Twilio Media Stream client.
 */
import Twilio from 'twilio';
import WebSocket, { WebSocketServer } from 'ws';

// ---- fake Twilio REST client (wired in via vi.mock in each test file) ----
export const twilioState = {
  created: [] as Record<string, unknown>[],
  updated: [] as { sid: string; params: Record<string, unknown> }[],
  messages: [] as { sid: string; content: string }[],
};

const calls = Object.assign(
  (sid: string) => ({
    update: async (params: Record<string, unknown>) => {
      twilioState.updated.push({ sid, params });
      return {};
    },
    userDefinedMessages: {
      create: async ({ content }: { content: string }) => {
        twilioState.messages.push({ sid, content });
        return {};
      },
    },
  }),
  {
    create: async (params: Record<string, unknown>) => {
      twilioState.created.push(params);
      return { sid: `CAagent${twilioState.created.length}` };
    },
  },
);
export const fakeTwilio = { calls };

// ---- mock OpenAI Realtime -------------------------------------------------
export type OpenAIConn = {
  session?: any;
  appended: string[];
  closed?: boolean;
};

/** "Translates" by tagging audio: EN<-x for the caller side, XX<-x for yours. */
export const startMockOpenAI = (port: number) => {
  const conns: OpenAIConn[] = [];
  const auth: (string | undefined)[] = [];
  const wss = new WebSocketServer({ port });
  wss.on('connection', (ws, req) => {
    auth.push(req.headers.authorization);
    const conn: OpenAIConn = { appended: [] };
    conns.push(conn);
    ws.on('close', () => {
      conn.closed = true;
    });
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'session.update') conn.session = msg.session;
      if (msg.type === 'input_audio_buffer.append') {
        conn.appended.push(msg.audio);
        const target = /into English/.test(conn.session.instructions)
          ? 'EN'
          : 'XX';
        const heard = Buffer.from(msg.audio, 'base64').toString();
        const text = `${target}<-${heard}`;
        ws.send(JSON.stringify({ type: 'input_audio_buffer.speech_stopped' }));
        ws.send(
          JSON.stringify({
            type: 'conversation.item.input_audio_transcription.completed',
            transcript: heard,
          }),
        );
        ws.send(
          JSON.stringify({
            type: 'response.output_audio_transcript.done',
            transcript: text,
          }),
        );
        ws.send(
          JSON.stringify({
            type: 'response.output_audio.delta',
            delta: Buffer.from(text).toString('base64'),
          }),
        );
      }
    });
  });
  return { conns, auth, close: () => wss.close() };
};

// ---- timing ----------------------------------------------------------------
export const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

export const waitFor = async (cond: () => boolean, ms = 3000) => {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('timed out');
    // eslint-disable-next-line no-await-in-loop
    await sleep(20);
  }
};

// ---- HTTP + Media Stream clients ------------------------------------------
export type FakeStream = {
  received: string[];
  /** Other messages from the server, e.g. 'clear'. */
  events: string[];
  closed: boolean;
  media: (text: string) => void;
  /** A key pressed on the phone. */
  dtmf: (digit: string) => void;
  stop: () => void;
};

export const client = (base: () => string) => {
  /** POST a form like Twilio does, signed unless sign=false. */
  const twilioPost = async (
    path: string,
    body: Record<string, string>,
    sign = true,
  ) => {
    const headers: Record<string, string> = {
      'content-type': 'application/x-www-form-urlencoded',
    };
    if (sign) {
      headers['x-twilio-signature'] = Twilio.getExpectedTwilioSignature(
        'test-auth-token',
        `https://example.test${path}`,
        body,
      );
    }
    const res = await fetch(`${base()}${path}`, {
      method: 'POST',
      headers,
      body: new URLSearchParams(body).toString(),
    });
    return { status: res.status, text: await res.text() };
  };

  const postJson = async (
    path: string,
    body: unknown,
    headers: Record<string, string> = {},
  ) => {
    const res = await fetch(`${base()}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as any };
  };

  /** Opens /intercept the way a Twilio <Connect><Stream> does. */
  const openStream = async (
    callSid: string,
    params: Record<string, string>,
  ): Promise<FakeStream> => {
    const ws = new WebSocket(`${base().replace('http', 'ws')}/intercept`);
    const s: FakeStream = {
      received: [],
      events: [],
      closed: false,
      media: (text) =>
        ws.send(
          JSON.stringify({
            event: 'media',
            media: { payload: Buffer.from(text).toString('base64') },
          }),
        ),
      dtmf: (digit) =>
        ws.send(
          JSON.stringify({
            event: 'dtmf',
            dtmf: { track: 'inbound_track', digit },
          }),
        ),
      stop: () => ws.send(JSON.stringify({ event: 'stop', stop: { callSid } })),
    };
    ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.event === 'media') {
        s.received.push(Buffer.from(m.media.payload, 'base64').toString());
      } else {
        s.events.push(m.event);
      }
    });
    ws.on('close', () => {
      s.closed = true;
    });
    await new Promise((resolve) => {
      ws.on('open', resolve);
    });
    ws.send(JSON.stringify({ event: 'connected', protocol: 'Call' }));
    ws.send(
      JSON.stringify({
        event: 'start',
        start: { streamSid: `MZ${callSid}`, callSid, customParameters: params },
      }),
    );
    return s;
  };

  return { twilioPost, postJson, openStream };
};

/** Payload of a Twilio access token (JWT), without verifying it. */
export const decodeJwt = (token: string) =>
  JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
