/**
 * Phone mode (FORWARD_TO is a phone number): end-to-end call flow with Twilio
 * REST faked and OpenAI Realtime replaced by a local websocket server.
 */
import { AddressInfo } from 'node:net';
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

const openai = startMockOpenAI(5099);
const { default: server } = await import('@/server');
const { diContainer } = await import('@fastify/awilix');
let base = '';
const { twilioPost, postJson, openStream } = client(() => base);

const interceptors = () =>
  diContainer.resolve<Map<string, unknown>>('audioInterceptors');
const pending = () =>
  diContainer.resolve<import('@/services/PendingCalls').default>(
    'pendingCalls',
  );

beforeAll(async () => {
  await server.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(server.server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await server.close();
  openai.close();
});

describe('IVR', () => {
  it('rejects unsigned webhooks', async () => {
    const res = await twilioPost('/incoming-call', { From: '+1' }, false);
    expect(res.status).toBe(403);
  });

  it('plays the language menu, each line in its own language', async () => {
    const res = await twilioPost('/incoming-call', { From: '+919800000000' });
    expect(res.status).toBe(200);
    expect(res.text).toContain('<Gather');
    expect(res.text).toContain('language="es-US"');
    expect(res.text).toContain('language="hi-IN"');
    expect(res.text).toContain('language="cmn-CN"');
    expect(res.text).toContain('language="ru-RU"');
    expect(res.text).toContain('/language-selected?attempt=1');
  });

  it('hangs up after too many menu attempts', async () => {
    const res = await twilioPost('/incoming-call?attempt=3', {});
    expect(res.text).toContain('<Hangup/>');
  });

  it('re-prompts on an invalid key', async () => {
    const res = await twilioPost('/language-selected?attempt=1', {
      Digits: '9',
      CallSid: 'CAx',
    });
    expect(res.text).toContain('/incoming-call?attempt=2');
    expect(res.text).not.toContain('<Stream');
  });

  it.each([
    ['1', 'es-US', 'Spanish'],
    ['2', 'hi-IN', 'Hindi'],
    ['3', 'cmn-CN', 'Mandarin'],
    ['4', 'ru-RU', 'Russian'],
  ])('pressing %s connects a stream in %s', async (digit, sayLang, name) => {
    const res = await twilioPost('/language-selected?attempt=1', {
      Digits: digit,
      CallSid: `CAivr${digit}`,
      From: '+15551112222',
    });
    expect(res.text).toContain(`language="${sayLang}"`);
    expect(res.text).toContain('wss://example.test/intercept');
    expect(res.text).toContain('name="direction" value="inbound"');
    const call = pending().take(`CAivr${digit}`);
    expect(call?.kind === 'caller' && call.language.name).toBe(name);
  });
});

describe('bridging to a phone', () => {
  it('ignores a caller stream no signed webhook asked for', async () => {
    const before = state.created.length;
    const s = await openStream('CAforged', {
      direction: 'inbound',
      lang: 'hindi',
    });
    await waitFor(() => s.closed);
    expect(state.created.length).toBe(before);
  });

  it('full call: ring, screen, accept, translate both ways, hang up', async () => {
    openai.conns.length = 0;
    openai.auth.length = 0;

    await twilioPost('/language-selected', {
      Digits: '2',
      CallSid: 'CAcaller1',
      From: '+919800000000',
    });
    // Stream parameters are not trusted: the forged "spanish" is ignored.
    const caller = await openStream('CAcaller1', {
      direction: 'inbound',
      lang: 'spanish',
    });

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

    // Two GA-shaped OpenAI sessions, µ-law both ways, Hindi.
    await waitFor(() => openai.conns.filter((c) => c.session).length === 2);
    for (const c of openai.conns) {
      expect(c.session.type).toBe('realtime');
      expect(c.session.audio.input.format.type).toBe('audio/pcmu');
      expect(c.session.audio.output.format.type).toBe('audio/pcmu');
      expect(c.session.instructions).toMatch(/Hindi/);
    }
    expect(openai.auth).toEqual(['Bearer sk-test', 'Bearer sk-test']);

    // Caller audio goes nowhere before you accept.
    caller.media('namaste-early');
    await sleep(100);
    expect(openai.conns.flatMap((c) => c.appended)).toHaveLength(0);

    const answer = await twilioPost(
      '/agent-answer?callerCallSid=CAcaller1',
      {},
    );
    expect(answer.text).toContain('Hindi speaking caller from 9 1 9 8');
    expect(answer.text).toContain('/agent-accepted?callerCallSid=CAcaller1');

    // Your leg can't attach before pressing 1.
    const early = await openStream('CAagent1', {
      direction: 'outbound',
      callerCallSid: 'CAcaller1',
    });
    await waitFor(() => early.closed);

    const accepted = await twilioPost(
      '/agent-accepted?callerCallSid=CAcaller1',
      { Digits: '1' },
    );
    expect(accepted.text).toContain('name="direction" value="outbound"');

    const agent = await openStream('CAagent1', {
      direction: 'outbound',
      callerCallSid: 'CAcaller1',
    });
    await sleep(100);

    caller.media('namaste');
    await waitFor(() => agent.received.includes('EN<-namaste'));

    agent.media('click'); // first second of your audio is skipped
    await sleep(1100);
    agent.media('hello');
    await waitFor(() => caller.received.includes('XX<-hello'));
    expect(caller.received).not.toContain('XX<-click');

    // Phone callers don't get browser messages.
    expect(state.messages).toHaveLength(0);

    const updatesBefore = state.updated.length;
    caller.stop();
    await waitFor(() => agent.closed);
    expect(interceptors().size).toBe(0);

    // A late status callback must not play the goodbye.
    await twilioPost('/agent-status?callerCallSid=CAcaller1', {
      CallStatus: 'completed',
    });
    expect(state.updated.length).toBe(updatesBefore);
  });

  it('each signed call can open only one caller stream', async () => {
    await twilioPost('/language-selected', { Digits: '1', CallSid: 'CArep' });
    const first = await openStream('CArep', { direction: 'inbound' });
    await waitFor(() => interceptors().has('CArep'));
    const replay = await openStream('CArep', { direction: 'inbound' });
    await waitFor(() => replay.closed);
    first.stop();
    await waitFor(() => !interceptors().has('CArep'));
  });

  it('no answer: caller hears the goodbye in Spanish', async () => {
    await twilioPost('/language-selected', {
      Digits: '1',
      CallSid: 'CAcaller2',
    });
    const caller = await openStream('CAcaller2', { direction: 'inbound' });
    await waitFor(() => interceptors().has('CAcaller2'));

    const res = await twilioPost('/agent-status?callerCallSid=CAcaller2', {
      CallStatus: 'no-answer',
    });
    expect(res.status).toBe(204);
    const upd = state.updated.find((u) => u.sid === 'CAcaller2');
    expect(upd?.params.twiml).toContain('Lo sentimos');
    expect(upd?.params.twiml).toContain('<Hangup/>');

    caller.stop();
    await waitFor(() => !interceptors().has('CAcaller2'));
  });

  it('caller hangs up while you are ringing: ringing is cancelled', async () => {
    await twilioPost('/language-selected', {
      Digits: '2',
      CallSid: 'CAcaller3',
    });
    const caller = await openStream('CAcaller3', { direction: 'inbound' });
    await waitFor(() => interceptors().has('CAcaller3'));
    const agentSid = `CAagent${state.created.length}`;

    caller.stop();
    await waitFor(() =>
      state.updated.some(
        (u) => u.sid === agentSid && u.params.status === 'canceled',
      ),
    );
    expect(interceptors().has('CAcaller3')).toBe(false);

    const late = await twilioPost('/agent-answer?callerCallSid=CAcaller3', {});
    expect(late.text).toContain('already hung up');
  });

  it('a second caller during a call hears "unavailable" (MAX_CONCURRENT_CALLS=1)', async () => {
    await twilioPost('/language-selected', { Digits: '1', CallSid: 'CAbusy1' });
    const first = await openStream('CAbusy1', { direction: 'inbound' });
    await waitFor(() => interceptors().has('CAbusy1'));

    const second = await twilioPost('/language-selected', {
      Digits: '2',
      CallSid: 'CAbusy2',
    });
    expect(second.text).toContain('क्षमा करें');
    expect(second.text).toContain('<Hangup/>');
    expect(second.text).not.toContain('<Stream');

    first.stop();
    await waitFor(() => interceptors().size === 0);
  });
});

describe('browser endpoints in phone mode', () => {
  it('serves the caller page and the Voice SDK', async () => {
    const page = await fetch(`${base}/`);
    expect(page.headers.get('content-type')).toContain('text/html');
    expect(await page.text()).toContain('/vendor/twilio.min.js');
    const sdk = await fetch(`${base}/vendor/twilio.min.js`);
    expect(sdk.status).toBe(200);
    expect((await sdk.text()).length).toBeGreaterThan(100_000);
  });

  it('issues outgoing-only caller tokens', async () => {
    const res = await postJson('/token/caller', {});
    expect(res.status).toBe(200);
    const jwt = decodeJwt(res.json.token);
    expect(jwt.grants.identity).toMatch(/^web-[0-9a-f]{12}$/);
    expect(jwt.grants.voice.outgoing.application_sid).toBe(
      'AP00000000000000000000000000000000',
    );
    expect(jwt.grants.voice.incoming?.allow).not.toBe(true);
  });

  it('refuses agent tokens when calls ring a phone', async () => {
    const res = await postJson('/token/agent', { password: 'whatever-123' });
    expect(res.status).toBe(409);
  });
});
