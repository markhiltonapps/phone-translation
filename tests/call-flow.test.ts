/**
 * End-to-end test of the call flow with Twilio REST faked and OpenAI Realtime
 * replaced by a local websocket server. Media Streams are simulated by
 * websocket clients speaking Twilio's Media Stream protocol.
 */
import { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import Twilio from 'twilio';
import WebSocket, { WebSocketServer } from 'ws';

const state = vi.hoisted(() => ({
  liveCalls: new Set<string>(),
  created: [] as Record<string, unknown>[],
  updated: [] as { sid: string; params: Record<string, unknown> }[],
}));

vi.mock('@/services/twilio', async (importOriginal) => {
  const orig = await importOriginal<typeof import('@/services/twilio')>();
  const calls = Object.assign(
    (sid: string) => ({
      fetch: async () => ({
        sid,
        to: process.env.TWILIO_NUMBER,
        from: '+919800000000',
        status: state.liveCalls.has(sid) ? 'in-progress' : 'completed',
      }),
      update: async (params: Record<string, unknown>) => {
        state.updated.push({ sid, params });
        return {};
      },
    }),
    {
      create: async (params: Record<string, unknown>) => {
        state.created.push(params);
        return { sid: `CAagent${state.created.length}` };
      },
    },
  );
  return { ...orig, twilioClient: () => ({ calls }) };
});

// ---- mock OpenAI Realtime ------------------------------------------------
type OpenAIConn = { ws: WebSocket; session?: any; appended: string[] };
const openaiConns: OpenAIConn[] = [];
let openaiAuth: (string | undefined)[] = [];
const openai = new WebSocketServer({ port: 5099 });
openai.on('connection', (ws, req) => {
  openaiAuth.push(req.headers.authorization);
  const conn: OpenAIConn = { ws, appended: [] };
  openaiConns.push(conn);
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.type === 'session.update') conn.session = msg.session;
    if (msg.type === 'input_audio_buffer.append') {
      conn.appended.push(msg.audio);
      // "Translate": tag the audio with the target language.
      const target = /into English/.test(conn.session.instructions)
        ? 'EN'
        : 'HI';
      const text = `${target}<-${Buffer.from(msg.audio, 'base64')}`;
      ws.send(JSON.stringify({ type: 'input_audio_buffer.speech_stopped' }));
      ws.send(
        JSON.stringify({
          type: 'response.output_audio.delta',
          delta: Buffer.from(text).toString('base64'),
        }),
      );
    }
  });
});

// ---- helpers ---------------------------------------------------------------
const { default: server } = await import('@/server');
const { diContainer } = await import('@fastify/awilix');
let base = '';

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

const waitFor = async (cond: () => boolean, ms = 3000) => {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('timed out');
    // eslint-disable-next-line no-await-in-loop
    await sleep(20);
  }
};

const post = async (
  path: string,
  body: Record<string, string>,
  sign = true,
) => {
  const url = `https://example.test${path}`;
  const headers: Record<string, string> = {
    'content-type': 'application/x-www-form-urlencoded',
  };
  if (sign) {
    headers['x-twilio-signature'] = Twilio.getExpectedTwilioSignature(
      'test-auth-token',
      url,
      body,
    );
  }
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers,
    body: new URLSearchParams(body).toString(),
  });
  return { status: res.status, text: await res.text() };
};

type FakeStream = {
  ws: WebSocket;
  received: string[];
  closed: boolean;
  media: (text: string) => void;
  stop: () => void;
};
const openStream = async (
  callSid: string,
  params: Record<string, string>,
): Promise<FakeStream> => {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/intercept`);
  const s: FakeStream = {
    ws,
    received: [],
    closed: false,
    media: (text) =>
      ws.send(
        JSON.stringify({
          event: 'media',
          media: { payload: Buffer.from(text).toString('base64') },
        }),
      ),
    stop: () => ws.send(JSON.stringify({ event: 'stop', stop: { callSid } })),
  };
  ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.event === 'media') {
      s.received.push(Buffer.from(m.media.payload, 'base64').toString());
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
      start: {
        streamSid: `MZ${callSid}`,
        callSid,
        customParameters: params,
      },
    }),
  );
  return s;
};

const interceptors = () =>
  diContainer.resolve<Map<string, unknown>>('audioInterceptors');

beforeAll(async () => {
  await server.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(server.server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await server.close();
  openai.close();
});

// ---- tests ---------------------------------------------------------------
describe('IVR', () => {
  it('rejects unsigned webhooks', async () => {
    const res = await post('/incoming-call', { From: '+1' }, false);
    expect(res.status).toBe(403);
  });

  it('plays the Spanish/Hindi menu', async () => {
    const res = await post('/incoming-call', { From: '+919800000000' });
    expect(res.status).toBe(200);
    expect(res.text).toContain('<Gather');
    expect(res.text).toContain('language="es-US"');
    expect(res.text).toContain('language="hi-IN"');
    expect(res.text).toContain('/language-selected?attempt=1');
  });

  it('hangs up after too many menu attempts', async () => {
    const res = await post('/incoming-call?attempt=3', {});
    expect(res.text).toContain('<Hangup/>');
  });

  it('re-prompts on an invalid key', async () => {
    const res = await post('/language-selected?attempt=1', { Digits: '9' });
    expect(res.text).toContain('/incoming-call?attempt=2');
    expect(res.text).not.toContain('<Stream');
  });

  it('pressing 1 connects a Spanish stream', async () => {
    const res = await post('/language-selected?attempt=1', {
      Digits: '1',
      From: '+5215550001',
    });
    expect(res.text).toContain('language="es-US"');
    expect(res.text).toContain('wss://example.test/intercept');
    expect(res.text).toContain('name="lang" value="spanish"');
  });

  it('pressing 2 connects a Hindi stream', async () => {
    const res = await post('/language-selected?attempt=1', {
      Digits: '2',
      From: '+919800000000',
    });
    expect(res.text).toContain('language="hi-IN"');
    expect(res.text).toContain('name="lang" value="hindi"');
  });
});

describe('bridging to the cell', () => {
  it('ignores a forged caller stream for a call that is not live', async () => {
    const before = state.created.length;
    const s = await openStream('CAforged', {
      direction: 'inbound',
      lang: 'hindi',
      from: '+1',
    });
    await waitFor(() => s.closed);
    expect(state.created.length).toBe(before);
  });

  it('full call: ring, screen, accept, translate both ways, hang up', async () => {
    state.liveCalls.add('CAcaller1');
    openaiConns.length = 0;
    openaiAuth = [];

    const caller = await openStream('CAcaller1', {
      direction: 'inbound',
      lang: 'hindi',
      from: '+919800000000',
    });

    // Rings your cell from the Twilio number, with screening + status URLs.
    await waitFor(() => state.created.length > 0);
    const dial = state.created.at(-1)!;
    expect(dial.to).toBe('+15550000002');
    expect(dial.from).toBe('+15550000001');
    expect(dial.url).toBe(
      'https://example.test/agent-answer?callerCallSid=CAcaller1',
    );
    expect(dial.statusCallback).toBe(
      'https://example.test/agent-status?callerCallSid=CAcaller1',
    );

    // Two GA-shaped OpenAI sessions (no beta header, µ-law both ways).
    await waitFor(() => openaiConns.filter((c) => c.session).length === 2);
    for (const c of openaiConns) {
      expect(c.session.type).toBe('realtime');
      expect(c.session.audio.input.format.type).toBe('audio/pcmu');
      expect(c.session.audio.output.format.type).toBe('audio/pcmu');
      expect(c.session.instructions).toMatch(/Hindi/);
    }
    expect(openaiAuth).toEqual(['Bearer sk-test', 'Bearer sk-test']);

    // Caller audio is NOT sent anywhere before you accept.
    caller.media('namaste-early');
    await sleep(100);
    expect(openaiConns.flatMap((c) => c.appended)).toHaveLength(0);

    // Your cell answers: whisper + press-1 screen.
    const answer = await post('/agent-answer?callerCallSid=CAcaller1', {});
    expect(answer.text).toContain('Hindi speaking caller from 9 1 9 8');
    expect(answer.text).toContain('/agent-accepted?callerCallSid=CAcaller1');

    // A stream for the cell leg before pressing 1 is refused.
    const early = await openStream('CAagent1', {
      direction: 'outbound',
      callerCallSid: 'CAcaller1',
    });
    await waitFor(() => early.closed);

    const accepted = await post('/agent-accepted?callerCallSid=CAcaller1', {
      Digits: '1',
    });
    expect(accepted.text).toContain('name="direction" value="outbound"');

    const agent = await openStream('CAagent1', {
      direction: 'outbound',
      callerCallSid: 'CAcaller1',
    });
    await sleep(100);

    // Caller speaks Hindi -> you hear English.
    caller.media('namaste');
    await waitFor(() => agent.received.includes('EN<-namaste'));

    // You speak English -> caller hears Hindi (first second is skipped).
    agent.media('click');
    await sleep(1100);
    agent.media('hello');
    await waitFor(() => caller.received.includes('HI<-hello'));
    expect(caller.received).not.toContain('HI<-click');

    // Status callback after bridging must NOT play the goodbye to the caller.
    const updatesBefore = state.updated.length;

    // Caller hangs up -> your leg's stream is closed too; registry emptied.
    caller.stop();
    await waitFor(() => agent.closed);
    expect(interceptors().size).toBe(0);

    await post('/agent-status?callerCallSid=CAcaller1', {
      CallStatus: 'completed',
    });
    expect(state.updated.length).toBe(updatesBefore);
  });

  it('no answer: caller hears the goodbye in Spanish', async () => {
    state.liveCalls.add('CAcaller2');
    const caller = await openStream('CAcaller2', {
      direction: 'inbound',
      lang: 'spanish',
      from: '+5215550001',
    });
    await waitFor(() => interceptors().has('CAcaller2'));

    const res = await post('/agent-status?callerCallSid=CAcaller2', {
      CallStatus: 'no-answer',
    });
    expect(res.status).toBe(204);
    const upd = state.updated.find((u) => u.sid === 'CAcaller2');
    expect(upd?.params.twiml).toContain('Lo sentimos');
    expect(upd?.params.twiml).toContain('<Hangup/>');

    // Twilio then ends the caller's stream.
    caller.stop();
    await waitFor(() => !interceptors().has('CAcaller2'));
  });

  it('caller hangs up while your cell is ringing: ringing is cancelled', async () => {
    state.liveCalls.add('CAcaller3');
    const caller = await openStream('CAcaller3', {
      direction: 'inbound',
      lang: 'hindi',
      from: '+919800000000',
    });
    await waitFor(() => interceptors().has('CAcaller3'));
    const agentSid = `CAagent${state.created.length}`;

    caller.stop();
    await waitFor(() =>
      state.updated.some(
        (u) => u.sid === agentSid && u.params.status === 'canceled',
      ),
    );
    expect(interceptors().has('CAcaller3')).toBe(false);

    const late = await post('/agent-answer?callerCallSid=CAcaller3', {});
    expect(late.text).toContain('already hung up');
  });
});
