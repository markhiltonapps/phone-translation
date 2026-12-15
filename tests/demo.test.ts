/**
 * Browser-only demo (/demo): no Twilio settings at all, just OPENAI_API_KEY
 * and DEMO_PASSWORD. The page opens two Media Stream style websockets, one
 * for the caller and one for you.
 */
import http from 'node:http';
import { AddressInfo } from 'node:net';
import fastify from 'fastify';
import WebSocket from 'ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { sleep, startMockOpenAI, waitFor } from './helpers';

const PASSWORD = 'demo-password-123';
for (const k of [
  'PUBLIC_HOST',
  'TWILIO_ACCOUNT_SID',
  'TWILIO_AUTH_TOKEN',
  'TWILIO_NUMBER',
  'FORWARD_TO_NUMBER',
  'FORWARD_TO',
  'TWILIO_API_KEY_SID',
  'TWILIO_API_KEY_SECRET',
  'TWILIO_TWIML_APP_SID',
]) {
  delete process.env[k];
}
Object.assign(process.env, {
  DEMO_PASSWORD: PASSWORD,
  OPENAI_REALTIME_URL: 'ws://127.0.0.1:5097/v1/realtime',
  OPENAI_SPEECH_URL: 'http://127.0.0.1:5098/v1/audio/speech',
});

// Stand-in for OpenAI text-to-speech. Hindi fails the first time.
const speechCalls: any[] = [];
const speech = http
  .createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      const b = JSON.parse(body);
      speechCalls.push({ ...b, auth: req.headers.authorization });
      if (
        b.input.includes('नमस्ते') &&
        speechCalls.filter((c) => c.input === b.input).length === 1
      ) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Voice not available' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(Buffer.from(`PCM:${b.voice}`));
    });
  })
  .listen(5098);

const openai = startMockOpenAI(5097);
const { default: server } = await import('@/server');
let base = '';

beforeAll(async () => {
  await server.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(server.server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await server.close();
  openai.close();
  speech.close();
});

type DemoSocket = {
  events: any[];
  audio: string[];
  closed: boolean;
  media: (text: string) => void;
  close: () => void;
  waitFor: (event: string) => Promise<any>;
};

let ipCounter = 0;
const openDemo = async (
  params: Record<string, string>,
  ip = `10.1.0.${(ipCounter += 1)}`,
): Promise<DemoSocket> => {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/demo/stream`, {
    headers: { 'x-forwarded-for': ip },
  });
  const s: DemoSocket = {
    events: [],
    audio: [],
    closed: false,
    media: (text) =>
      ws.send(
        JSON.stringify({
          event: 'media',
          media: { payload: Buffer.from(text).toString('base64') },
        }),
      ),
    close: () => ws.close(),
    waitFor: async (event) => {
      await waitFor(() => s.events.some((e) => e.event === event));
      return s.events.find((e) => e.event === event);
    },
  };
  ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.event === 'media') {
      s.audio.push(Buffer.from(m.media.payload, 'base64').toString());
    } else s.events.push(m);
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
        streamSid: `demo-${params.role}`,
        callSid: 'demo',
        customParameters: params,
      },
    }),
  );
  return s;
};

const startPair = async (lang = 'spanish', room = `room-${Date.now()}`) => {
  const caller = await openDemo({
    role: 'caller',
    password: PASSWORD,
    lang,
    room,
  });
  await caller.waitFor('waiting');
  const agent = await openDemo({ role: 'agent', password: PASSWORD, room });
  await agent.waitFor('ready');
  await caller.waitFor('ready');
  return { caller, agent };
};

describe('demo-only mode (no Twilio settings)', () => {
  it('serves /demo, sends / there, and has no phone routes', async () => {
    const page = await fetch(`${base}/demo`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('Live translation demo');

    const home = await fetch(`${base}/`, { redirect: 'manual' });
    expect(home.status).toBe(302);
    expect(home.headers.get('location')).toBe('/demo');

    const webhook = await fetch(`${base}/incoming-call`, { method: 'POST' });
    expect(webhook.status).toBe(404);
    const token = await fetch(`${base}/token/caller`, { method: 'POST' });
    expect(token.status).toBe(404);
  });
});

describe('demo stream', () => {
  it('translates both ways and sends transcripts to the page', async () => {
    const opened = openai.conns.length;
    const { caller, agent } = await startPair('hindi');
    expect(openai.conns.length - opened).toBe(2);
    // The page learns the time limit, so it can warn before the demo stops.
    expect((await caller.waitFor('ready')).limitMinutes).toBe(60);
    await waitFor(() => openai.conns.slice(opened).every((c) => c.session));

    caller.media('namaste');
    await waitFor(() => agent.audio.includes('EN<-namaste'));
    agent.media('hello');
    await waitFor(() => caller.audio.includes('XX<-hello'));

    // Your speech isn't dropped at the start (no keypress lead-in in the browser).
    expect(caller.audio).toContain('XX<-hello');

    await waitFor(() =>
      caller.events.some(
        (e) =>
          e.event === 'transcript' && e.side === 'agent' && e.kind === 'said',
      ),
    );
    const transcripts = caller.events.filter((e) => e.event === 'transcript');
    expect(transcripts).toEqual(
      expect.arrayContaining([
        {
          event: 'transcript',
          side: 'caller',
          kind: 'heard',
          text: 'namaste',
          partial: false,
        },
        {
          event: 'transcript',
          side: 'caller',
          kind: 'said',
          text: 'EN<-namaste',
          partial: false,
        },
        {
          event: 'transcript',
          side: 'agent',
          kind: 'heard',
          text: 'hello',
          partial: false,
        },
        {
          event: 'transcript',
          side: 'agent',
          kind: 'said',
          text: 'XX<-hello',
          partial: false,
        },
      ]),
    );

    // Hindi prompt went to the caller-side translator.
    const instructions = openai.conns
      .slice(opened)
      .map((c) => c.session?.instructions ?? '');
    expect(instructions.some((i) => /Hindi/.test(i))).toBe(true);

    agent.close();
    await waitFor(() => caller.closed);
  });

  it('rejects a wrong password and locks the IP out after 5 tries', async () => {
    const ip = '10.9.9.9';
    for (let i = 0; i < 5; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const s = await openDemo(
        {
          role: 'caller',
          password: `wrong-${i}-xxxx`,
          lang: 'spanish',
          room: `bad-room-${i}`,
        },
        ip,
      );
      // eslint-disable-next-line no-await-in-loop
      expect((await s.waitFor('error')).message).toMatch(/Wrong demo password/);
      // eslint-disable-next-line no-await-in-loop
      await waitFor(() => s.closed);
    }
    const locked = await openDemo(
      {
        role: 'caller',
        password: PASSWORD,
        lang: 'spanish',
        room: 'locked-room-1',
      },
      ip,
    );
    expect((await locked.waitFor('error')).message).toMatch(/Too many/);
    await waitFor(() => locked.closed);
  });

  it('opens no OpenAI sessions for a wrong password', async () => {
    const before = openai.conns.length;
    const s = await openDemo({
      role: 'caller',
      password: 'nope-nope-nope',
      lang: 'spanish',
      room: 'room-nope-1',
    });
    await waitFor(() => s.closed);
    await sleep(50);
    expect(openai.conns.length).toBe(before);
  });

  it('rejects joining a room that does not exist, and bad input', async () => {
    const agent = await openDemo({
      role: 'agent',
      password: PASSWORD,
      room: 'no-such-room',
    });
    expect((await agent.waitFor('error')).message).toMatch(/not found/);

    const badLang = await openDemo({
      role: 'caller',
      password: PASSWORD,
      lang: 'klingon',
      room: 'room-lang-1',
    });
    expect((await badLang.waitFor('error')).message).toMatch(
      /Spanish or Hindi/,
    );

    const badRoom = await openDemo({
      role: 'caller',
      password: PASSWORD,
      lang: 'spanish',
      room: '../x',
    });
    await badRoom.waitFor('error');
    await waitFor(() => badRoom.closed);
  });

  it('caps how many demos run at once', async () => {
    const a = await startPair('spanish', 'cap-room-a1');
    const b = await startPair('spanish', 'cap-room-b1');
    const c = await openDemo({
      role: 'caller',
      password: PASSWORD,
      lang: 'spanish',
      room: 'cap-room-c1',
    });
    expect((await c.waitFor('error')).message).toMatch(/Too many demos/);

    a.caller.close();
    await waitFor(() => a.agent.closed);
    // A slot is free again.
    const d = await startPair('spanish', 'cap-room-d1');
    d.caller.close();
    b.caller.close();
    await waitFor(() => d.agent.closed && b.agent.closed);
  });
});

describe('listening link', () => {
  type Listener = {
    events: any[];
    audio: { kind: string; text: string }[];
    closed: boolean;
    prefs: (p: object) => void;
    waitFor: (event: string, n?: number) => Promise<any>;
    close: () => void;
  };
  const listen = async (first: object): Promise<Listener> => {
    const ws = new WebSocket(`${base.replace('http', 'ws')}/demo/listen`);
    const l: Listener = {
      events: [],
      audio: [],
      closed: false,
      prefs: (p) => ws.send(JSON.stringify(p)),
      waitFor: async (event, n = 1) => {
        await waitFor(
          () => l.events.filter((e) => e.event === event).length >= n,
        );
        return l.events.filter((e) => e.event === event).at(-1);
      },
      close: () => ws.close(),
    };
    ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.event === 'audio') {
        l.audio.push({
          kind: m.kind,
          text: Buffer.from(m.payload, 'base64').toString(),
        });
      } else l.events.push(m);
    });
    ws.on('close', () => {
      l.closed = true;
    });
    await new Promise((resolve) => {
      ws.on('open', resolve);
    });
    ws.send(JSON.stringify(first));
    return l;
  };

  it('lets someone with the link hear the translation, without the password', async () => {
    const code = 'L1sten-link-code_0123456789';
    const listener = await listen({ listen: code, hear: 'agent' });
    await listener.waitFor('idle');

    const room = `room-listen-${Date.now()}`;
    const caller = await openDemo({
      role: 'caller',
      password: PASSWORD,
      lang: 'spanish',
      room,
      listen: code,
    });
    await caller.waitFor('waiting');
    expect((await listener.waitFor('live')).language).toBe('Spanish');
    expect((await caller.waitFor('listeners')).count).toBe(1);
    const agent = await openDemo({ role: 'agent', password: PASSWORD, room });
    await agent.waitFor('ready');

    // English side: the translation of the caller only.
    caller.media('hola');
    await waitFor(() =>
      listener.audio.some(
        (a) => a.text === 'EN<-hola' && a.kind === 'translation',
      ),
    );
    expect(listener.audio.some((a) => a.kind === 'original')).toBe(false);
    await waitFor(() =>
      listener.events.some(
        (e) =>
          e.event === 'transcript' && e.side === 'caller' && e.kind === 'said',
      ),
    );

    // Switch to the caller's side, with the original voice too.
    listener.prefs({ hear: 'caller', original: true });
    await sleep(50);
    listener.audio = [];
    agent.media('hello');
    await waitFor(() => listener.audio.some((a) => a.text === 'XX<-hello'));
    expect(listener.audio).toContainEqual({ kind: 'original', text: 'hello' });
    caller.media('adios');
    await waitFor(() => agent.audio.includes('EN<-adios'));
    await sleep(50);
    expect(listener.audio.some((a) => a.text.includes('adios'))).toBe(false);

    // A listener can't talk into the demo.
    const before = agent.audio.length;
    listener.prefs({ event: 'media', media: { payload: 'aGk=' } });
    await sleep(100);
    expect(agent.audio.length).toBe(before);

    // When the demo ends, the listener stays connected for the next one.
    agent.close();
    await waitFor(() => caller.closed);
    await listener.waitFor('idle', 2);
    expect(listener.closed).toBe(false);
    listener.close();
  });

  it('hears nothing from demos started with another code, or without one', async () => {
    const listener = await listen({ listen: 'some-other-code-0123456789' });
    await listener.waitFor('idle');
    const { caller, agent } = await startPair();
    caller.media('hola');
    await waitFor(() => agent.audio.includes('EN<-hola'));
    await sleep(50);
    expect(listener.audio).toEqual([]);
    expect(listener.events.some((e) => e.event === 'live')).toBe(false);
    agent.close();
    await waitFor(() => caller.closed);
    listener.close();
  });

  it('rejects a malformed code and serves the listening page', async () => {
    const listener = await listen({ listen: 'short' });
    expect((await listener.waitFor('error')).message).toMatch(/not valid/);
    await waitFor(() => listener.closed);

    const page = await fetch(`${base}/listen`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('Listen to the live translation');
  });
});

describe('sample voices', () => {
  const sample = (body: object, ip = '10.7.0.1') =>
    fetch(`${base}/demo/sample`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
      body: JSON.stringify(body),
    });

  it('needs the password', async () => {
    const res = await sample(
      { password: 'wrong-password', lang: 'spanish', who: 'caller' },
      '10.7.0.9',
    );
    expect(res.status).toBe(401);
    expect(speechCalls).toHaveLength(0);
  });

  it('makes each voice once with OpenAI text-to-speech and reuses it', async () => {
    const caller = await sample({
      password: PASSWORD,
      lang: 'spanish',
      who: 'caller',
    });
    expect(caller.status).toBe(200);
    expect(Buffer.from(await caller.arrayBuffer()).toString()).toBe(
      'PCM:coral',
    );
    const again = await sample({
      password: PASSWORD,
      lang: 'spanish',
      who: 'caller',
    });
    expect(Buffer.from(await again.arrayBuffer()).toString()).toBe('PCM:coral');
    const reply = await sample({
      password: PASSWORD,
      lang: 'spanish',
      who: 'agent',
    });
    expect(Buffer.from(await reply.arrayBuffer()).toString()).toBe('PCM:ash');

    expect(speechCalls).toHaveLength(2);
    expect(speechCalls[0]).toMatchObject({
      model: 'gpt-4o-mini-tts',
      voice: 'coral',
      response_format: 'pcm',
      auth: 'Bearer sk-test',
    });
    expect(speechCalls[0].input).toMatch(/^Hola/);
    expect(speechCalls[1].input).toMatch(/^Hi, thanks for calling/);
  });

  it("passes on OpenAI's error and tries again next time", async () => {
    const failed = await sample({
      password: PASSWORD,
      lang: 'hindi',
      who: 'caller',
    });
    expect(failed.status).toBe(502);
    expect(((await failed.json()) as { error: string }).error).toMatch(
      /HTTP 400.*Voice not available/,
    );
    const retried = await sample({
      password: PASSWORD,
      lang: 'hindi',
      who: 'caller',
    });
    expect(retried.status).toBe(200);

    const bad = await sample({
      password: PASSWORD,
      lang: 'klingon',
      who: 'caller',
    });
    expect(bad.status).toBe(400);
  });
});

describe('config', () => {
  it('starts with just OPENAI_API_KEY and DEMO_PASSWORD (the demo .env)', async () => {
    const saved = { ...process.env };
    delete process.env.NODE_ENV;
    delete process.env.OPENAI_REALTIME_URL;
    const { default: configPlugin, phoneEnabled } = await import('@/config');
    const app = fastify().register(configPlugin);
    await app.ready();
    expect(app.config.NODE_ENV).toBe('development');
    expect(phoneEnabled(app.config)).toBe(false);
    process.env = saved;
  });

  it('explains a password cut short by # in .env', async () => {
    const saved = { ...process.env };
    const dotenv = await import('dotenv');
    process.env.DEMO_PASSWORD = dotenv.parse(
      'DEMO_PASSWORD=abc#defghijk\n',
    ).DEMO_PASSWORD;
    const { default: configPlugin } = await import('@/config');
    await expect(fastify().register(configPlugin).ready()).rejects.toThrow(
      /read as 3.*double quotes/,
    );
    process.env = saved;
  });

  it('refuses to start with nothing to run', async () => {
    const saved = { ...process.env };
    delete process.env.DEMO_PASSWORD;
    const { default: configPlugin } = await import('@/config');
    await expect(fastify().register(configPlugin).ready()).rejects.toThrow(
      /Nothing to run/,
    );
    process.env = saved;
  });

  it('names the missing Twilio settings when only some are set', async () => {
    const saved = { ...process.env };
    Object.assign(process.env, {
      TWILIO_ACCOUNT_SID: 'AC00000000000000000000000000000000',
      TWILIO_AUTH_TOKEN: 'x',
    });
    const { default: configPlugin } = await import('@/config');
    await expect(fastify().register(configPlugin).ready()).rejects.toThrow(
      /missing: .*TWILIO_NUMBER/,
    );
    process.env = saved;
  });
});
