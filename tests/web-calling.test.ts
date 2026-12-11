/**
 * Browser mode (FORWARD_TO=client:owner): a browser caller picks a language on
 * the web page and you answer on the /agent page.
 */
import { AddressInfo } from 'node:net';
import fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  client,
  decodeJwt,
  sleep,
  startMockOpenAI,
  twilioState as state,
  waitFor,
} from './helpers';

vi.mock('@/services/twilio', async (importOriginal) => {
  const orig = await importOriginal<typeof import('@/services/twilio')>();
  const { fakeTwilio } = await import('./helpers');
  return { ...orig, twilioClient: () => fakeTwilio };
});

Object.assign(process.env, {
  FORWARD_TO: 'client:owner',
  AGENT_PASSWORD: 'correct-horse-battery',
  WEB_CALLS_PER_HOUR: '3',
  OPENAI_REALTIME_URL: 'ws://127.0.0.1:5098/v1/realtime',
});

const openai = startMockOpenAI(5098);
const { default: server } = await import('@/server');
const { diContainer } = await import('@fastify/awilix');
let base = '';
const { twilioPost, postJson, openStream } = client(() => base);
const interceptors = () =>
  diContainer.resolve<Map<string, unknown>>('audioInterceptors');
const from = (ip: string) => ({ 'x-forwarded-for': ip });

beforeAll(async () => {
  await server.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(server.server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await server.close();
  openai.close();
});

describe('tokens', () => {
  it('agent token needs the password and can receive calls as "owner"', async () => {
    const wrong = await postJson(
      '/token/agent',
      { password: 'nope-nope-nope' },
      from('10.0.0.10'),
    );
    expect(wrong.status).toBe(401);

    const ok = await postJson(
      '/token/agent',
      { password: 'correct-horse-battery' },
      from('10.0.0.10'),
    );
    expect(ok.status).toBe(200);
    const jwt = decodeJwt(ok.json.token);
    expect(jwt.grants.identity).toBe('owner');
    expect(jwt.grants.voice.incoming.allow).toBe(true);
  });

  it('locks out an IP after 5 wrong passwords, even for the right one', async () => {
    for (let i = 0; i < 5; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const r = await postJson(
        '/token/agent',
        { password: `guess-${i}-xxxx` },
        from('10.0.0.66'),
      );
      expect(r.status).toBe(401);
    }
    const locked = await postJson(
      '/token/agent',
      { password: 'correct-horse-battery' },
      from('10.0.0.66'),
    );
    expect(locked.status).toBe(429);
    const lockedWrong = await postJson(
      '/token/agent',
      { password: 'still-guessing' },
      from('10.0.0.66'),
    );
    expect(lockedWrong.status).toBe(429); // same answer: no oracle
  });

  it('rate-limits caller tokens per IP', async () => {
    for (let i = 0; i < 3; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const r = await postJson('/token/caller', {}, from('10.0.0.7'));
      expect(r.status).toBe(200);
    }
    expect((await postJson('/token/caller', {}, from('10.0.0.7'))).status).toBe(
      429,
    );
    expect((await postJson('/token/caller', {}, from('10.0.0.8'))).status).toBe(
      200,
    );
  });

  it('serves the agent page', async () => {
    const page = await fetch(`${base}/agent`);
    expect(await page.text()).toContain('Go online');
  });
});

describe('browser caller -> browser answer', () => {
  it('a browser call with a bad lang param falls back to the keypad menu', async () => {
    const res = await twilioPost('/incoming-call', {
      CallSid: 'CAweb0',
      From: 'client:web-zzz',
      lang: 'klingon',
    });
    expect(res.text).toContain('<Gather');
  });

  it('full call: browser to browser, both directions translated', async () => {
    openai.conns.length = 0;

    // The web page passed lang=hindi: no menu, straight to connecting.
    const twiml = await twilioPost('/incoming-call', {
      CallSid: 'CAweb1',
      From: 'client:web-abc123',
      lang: 'hindi',
    });
    expect(twiml.text).not.toContain('<Gather');
    expect(twiml.text).toContain('language="hi-IN"');
    expect(twiml.text).toContain('<Stream');

    const caller = await openStream('CAweb1', { direction: 'inbound' });
    await waitFor(() => state.created.length > 0);
    expect(state.created.at(-1)!.to).toBe('client:owner');

    // You clicked Accept: no press-1 screen, straight to the bridge.
    const answer = await twilioPost('/agent-answer?callerCallSid=CAweb1', {});
    expect(answer.text).toContain('Hindi speaking caller from your website');
    expect(answer.text).not.toContain('<Gather');
    expect(answer.text).toContain('name="direction" value="outbound"');

    const agentSid = `CAagent${state.created.length}`;
    const agent = await openStream(agentSid, {
      direction: 'outbound',
      callerCallSid: 'CAweb1',
    });

    // The caller's page is told you've picked up.
    await waitFor(() => state.messages.some((m) => m.sid === 'CAweb1'));
    expect(
      JSON.parse(state.messages.find((m) => m.sid === 'CAweb1')!.content),
    ).toEqual({ event: 'bridged' });

    caller.media('namaste');
    await waitFor(() => agent.received.includes('EN<-namaste'));
    agent.media('click');
    await sleep(1100);
    agent.media('hello');
    await waitFor(() => caller.received.includes('XX<-hello'));

    agent.stop(); // you hang up
    await waitFor(() => caller.closed);
    expect(interceptors().size).toBe(0);
  });
});

describe('config', () => {
  it('treats blank optional values (KEY= from .env.sample) as unset', async () => {
    const saved = { ...process.env };
    Object.assign(process.env, {
      FORWARD_TO: '+15550000002',
      TWILIO_API_KEY_SID: '',
      TWILIO_TWIML_APP_SID: '',
      AGENT_PASSWORD: '',
    });
    const { default: configPlugin, webCallingEnabled } =
      await import('@/config');
    const app = fastify().register(configPlugin);
    await app.ready();
    expect(webCallingEnabled(app.config)).toBe(false);
    process.env = saved;
  });

  it('refuses to start in browser mode without an agent password', async () => {
    const saved = { ...process.env };
    delete process.env.AGENT_PASSWORD;
    const { default: configPlugin } = await import('@/config');
    await expect(fastify().register(configPlugin).ready()).rejects.toThrow(
      /AGENT_PASSWORD/,
    );
    process.env = saved;
  });
});
