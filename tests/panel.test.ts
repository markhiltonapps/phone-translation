/**
 * Rep panel (/panel): a rep calls a lead (or takes a call) in plain English
 * and switches live translation on, between languages, and off mid-call.
 */
import { createServer } from 'node:http';
import { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';

import {
  client,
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
  MAX_CONCURRENT_CALLS: '3',
  NUMBER_LANGUAGES: '+15550000010=english,+15550000011=spanish',
  OPENAI_REALTIME_URL: 'ws://127.0.0.1:5091/v1/realtime',
  OPENAI_SPEECH_URL: 'http://127.0.0.1:5092/v1/audio/speech',
});

// Mock text-to-speech: 0.1 s of silence (24 kHz PCM16) for any text.
const spoken: string[] = [];
const speech = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => {
    body += c;
  });
  req.on('end', () => {
    spoken.push(JSON.parse(body).input);
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    res.end(Buffer.alloc(4800));
  });
}).listen(5092);

const openai = startMockOpenAI(5091);
const { default: server } = await import('@/server');
const { diContainer } = await import('@fastify/awilix');
let base = '';
const { twilioPost, openStream } = client(() => base);
const interceptors = () =>
  diContainer.resolve<Map<string, unknown>>('audioInterceptors');

beforeAll(async () => {
  await server.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(server.server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await server.close();
  openai.close();
  speech.close();
});

type PanelMsg = Record<string, any>;
const openPanel = async (password = 'correct-horse-battery') => {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/panel/ws`);
  const got: PanelMsg[] = [];
  let closed = false;
  ws.on('message', (raw) => got.push(JSON.parse(raw.toString())));
  ws.on('close', () => {
    closed = true;
  });
  await new Promise((resolve) => {
    ws.on('open', resolve);
  });
  ws.send(JSON.stringify({ auth: password }));
  return {
    got,
    isClosed: () => closed,
    send: (m: object) => ws.send(JSON.stringify(m)),
    last: (event: string) => [...got].reverse().find((m) => m.event === event),
    close: () => ws.close(),
  };
};

/** The rep clicks Call on the panel: Twilio posts the TwiML App webhook. */
const repDials = (callSid: string, dialTo: string, from = 'client:owner') =>
  twilioPost('/incoming-call', { CallSid: callSid, From: from, dialTo });

describe('rep panel: calling a lead', () => {
  it('rings the lead, bridges in plain English, then translates on a tap', async () => {
    const panel = await openPanel();
    await waitFor(() => !!panel.last('ready'));

    const twiml = await repDials('CArep1', '(555) 222-3333');
    expect(twiml.text).toContain('name="direction" value="rep"');

    const before = state.created.length;
    const conns = openai.conns.length;
    const rep = await openStream('CArep1', { direction: 'rep' });
    await waitFor(() => state.created.length === before + 1);
    const leadCall = state.created[before];
    expect(leadCall.to).toBe('+15552223333');
    expect(leadCall.from).toBe('+15550000001');
    expect(String(leadCall.url)).toBe(
      'https://example.test/panel/lead-answer?key=CArep1',
    );
    const leadSid = `CAagent${before + 1}`;

    // The rep hears a ring tone while the lead's phone rings.
    await waitFor(() => rep.received.length > 0);
    await waitFor(() => panel.last('call')?.call.repCallSid === 'CArep1');
    expect(panel.last('call')?.call.bridged).toBe(false);

    // Lead answers.
    const answer = await twilioPost('/panel/lead-answer?key=CArep1', {
      CallSid: leadSid,
    });
    expect(answer.text).toContain('name="direction" value="lead"');
    const lead = await openStream(leadSid, {
      direction: 'lead',
      key: 'CArep1',
    });
    await waitFor(() => panel.last('call')?.call.bridged === true);
    expect(panel.last('call')?.call.language).toBeNull();

    // Plain English: audio passes straight through, no OpenAI session.
    rep.received.length = 0;
    rep.media('hello');
    lead.media('hi there');
    await waitFor(() => lead.received.includes('hello'));
    await waitFor(() => rep.received.includes('hi there'));
    expect(openai.conns.length).toBe(conns);

    // The rep taps Español.
    panel.send({ translate: { callSid: 'CArep1', lang: 'spanish' } });
    await waitFor(() => panel.last('call')?.call.language === 'spanish');
    await waitFor(() => openai.conns.length === conns + 2);
    await waitFor(() => lead.events.includes('clear'));
    // The lead hears "your translator is on", in Spanish.
    await waitFor(() =>
      spoken.includes(
        'Su traductor está activado. Ya puede hablar en español.',
      ),
    );
    await sleep(200); // OpenAI sessions open and configure

    lead.media('hola');
    await waitFor(() => rep.received.includes('EN<-hola'));
    rep.media('thanks');
    await waitFor(() => lead.received.includes('XX<-thanks'));
    await waitFor(() =>
      panel.got.some(
        (m) =>
          m.event === 'caption' &&
          m.who === 'customer' &&
          m.kind === 'said' &&
          m.text === 'EN<-hola',
      ),
    );

    // Back to English: the translators close, audio passes through again.
    panel.send({ translate: { callSid: 'CArep1', lang: null } });
    await waitFor(() => panel.last('call')?.call.language === null);
    await waitFor(() =>
      openai.conns.slice(conns, conns + 2).every((c) => c.closed),
    );
    lead.media('back to english');
    await waitFor(() => rep.received.includes('back to english'));

    // From the phone keypad: *4 = Russian.
    rep.dtmf('*');
    rep.dtmf('4');
    await waitFor(() => panel.last('call')?.call.language === 'russian');
    rep.dtmf('*');
    rep.dtmf('0');
    await waitFor(() => panel.last('call')?.call.language === null);

    // The lead hangs up: the rep's leg ends too; usage is counted.
    lead.stop();
    await waitFor(() => rep.closed);
    await waitFor(() => panel.last('ended')?.id === 'CArep1');
    expect(panel.last('usage')?.usage.calls).toBeGreaterThanOrEqual(1);
    expect(panel.last('usage')?.usage.translatedMinutes).toBeGreaterThanOrEqual(
      0,
    );
    expect(interceptors().has('CArep1')).toBe(false);
    panel.close();
  });

  it('cancels the lead call if the rep hangs up while it rings', async () => {
    await repDials('CArep2', '+15552224444');
    const before = state.created.length;
    const rep = await openStream('CArep2', { direction: 'rep' });
    await waitFor(() => state.created.length === before + 1);
    const leadSid = `CAagent${before + 1}`;
    await waitFor(
      () => (interceptors().get('CArep2') as any)?.callerCallSid === leadSid,
    );

    rep.stop();
    await waitFor(() =>
      state.updated.some(
        (u) => u.sid === leadSid && u.params.status === 'canceled',
      ),
    );
    expect(interceptors().has('CArep2')).toBe(false);
  });

  it('tells the rep "No answer" when the lead never picks up', async () => {
    const panel = await openPanel();
    await repDials('CArep3', '+15552225555');
    const before = state.created.length;
    const rep = await openStream('CArep3', { direction: 'rep' });
    await waitFor(() => state.created.length === before + 1);
    await waitFor(() => !!(interceptors().get('CArep3') as any)?.callerCallSid);

    const res = await twilioPost('/panel/lead-status?key=CArep3', {
      CallSid: `CAagent${before + 1}`,
      CallStatus: 'no-answer',
    });
    expect(res.status).toBe(204);
    const told = state.updated.find((u) => u.sid === 'CArep3');
    expect(String(told?.params.twiml)).toContain('No answer.');
    await waitFor(() =>
      panel.got.some(
        (m) =>
          m.event === 'ended' && m.id === 'CArep3' && m.reason === 'No answer.',
      ),
    );
    rep.stop();
    await waitFor(() => !interceptors().has('CArep3'));
    panel.close();
  });
});

describe('rep panel: calls coming in', () => {
  it('an "english" line rings the panel untranslated; the rep can switch', async () => {
    const panel = await openPanel();
    await waitFor(() => !!panel.last('ready'));

    const res = await twilioPost('/incoming-call', {
      CallSid: 'CAin1',
      From: '+15553334444',
      To: '+15550000010',
    });
    expect(res.text).toContain('Connecting you now.');
    expect(res.text).not.toContain('<Gather');

    const before = state.created.length;
    const conns = openai.conns.length;
    const caller = await openStream('CAin1', { direction: 'inbound' });
    await waitFor(() => state.created.length === before + 1);
    expect(state.created[before].to).toBe('client:owner');
    const agentSid = `CAagent${before + 1}`;
    // The panel learns the incoming call before the rep answers.
    await waitFor(() => panel.last('call')?.call.repCallSid === agentSid);
    expect(panel.last('call')?.call.language).toBeNull();
    expect(openai.conns.length).toBe(conns);

    const answer = await twilioPost('/agent-answer?callerCallSid=CAin1', {
      CallSid: agentSid,
    });
    expect(answer.text).toContain('English speaking caller');
    const you = await openStream(agentSid, {
      direction: 'outbound',
      callerCallSid: 'CAin1',
    });
    caller.media('good morning');
    await waitFor(() => you.received.includes('good morning'));

    // The panel addresses the call by its own CallSid.
    panel.send({ translate: { callSid: agentSid, lang: 'chinese' } });
    await waitFor(() => panel.last('call')?.call.language === 'chinese');
    await waitFor(() => spoken.includes('翻译已开启。您现在可以说普通话了。'));
    await sleep(200);
    caller.media('ni hao');
    await waitFor(() => you.received.includes('EN<-ni hao'));

    caller.stop();
    await waitFor(() => you.closed);
    panel.close();
  });

  it('a language line still starts translated', async () => {
    await twilioPost('/incoming-call', {
      CallSid: 'CAin2',
      From: '+15553335555',
      To: '+15550000011',
    });
    const conns = openai.conns.length;
    const caller = await openStream('CAin2', { direction: 'inbound' });
    await waitFor(() => openai.conns.length === conns + 2);
    caller.stop();
    await waitFor(() => !interceptors().has('CAin2'));
  });
});

describe('rep panel: security', () => {
  it('only the panel identity can call out', async () => {
    const res = await repDials('CAbad1', '+15552226666', 'client:web-123abc');
    expect(res.text).toContain('Calling out is not allowed');
    expect(res.text).not.toContain('<Stream');
    const s = await openStream('CAbad1', { direction: 'rep' });
    await waitFor(() => s.closed);
  });

  it('refuses numbers outside PANEL_DIAL_PREFIXES and junk', async () => {
    for (const n of ['+447700900123', '+19005550000x', '12', '']) {
      // eslint-disable-next-line no-await-in-loop
      const res = await repDials(`CAbad-${n}`, n);
      expect(res.text).toContain('cannot be called from the panel');
    }
  });

  it('rejects unsigned webhooks', async () => {
    const res = await twilioPost(
      '/incoming-call',
      { CallSid: 'CAbad2', From: 'client:owner', dialTo: '+15552227777' },
      false,
    );
    expect(res.status).toBe(403);
    const lead = await twilioPost(
      '/panel/lead-answer?key=CAbad2',
      { CallSid: 'CAx' },
      false,
    );
    expect(lead.status).toBe(403);
  });

  it('rejects a lead stream that is not the call we placed', async () => {
    await repDials('CArep9', '+15552228888');
    const before = state.created.length;
    const rep = await openStream('CArep9', { direction: 'rep' });
    await waitFor(() => state.created.length === before + 1);
    await waitFor(() => !!(interceptors().get('CArep9') as any)?.callerCallSid);

    // Not answered yet (no signed lead-answer): refused.
    const early = await openStream(`CAagent${before + 1}`, {
      direction: 'lead',
      key: 'CArep9',
    });
    await waitFor(() => early.closed);
    // Answered, but a different CallSid: refused.
    await twilioPost('/panel/lead-answer?key=CArep9', {
      CallSid: `CAagent${before + 1}`,
    });
    const forged = await openStream('CAforged', {
      direction: 'lead',
      key: 'CArep9',
    });
    await waitFor(() => forged.closed);
    rep.stop();
    await waitFor(() => !interceptors().has('CArep9'));
  });

  it('the panel websocket needs the password', async () => {
    const panel = await openPanel('wrong-password-here');
    await waitFor(() => panel.isClosed());
    expect(panel.last('denied')?.message).toBe('Wrong password.');
    expect(panel.last('ready')).toBeUndefined();
  });

  it('serves the panel page', async () => {
    const res = await fetch(`${base}/panel`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('Translate this call');
  });
});
