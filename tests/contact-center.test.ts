/**
 * Contact center mode (e.g. RingCX): the contact center's own menu sends each
 * language to its own Twilio number, and FORWARD_TO is a queue number that
 * answers at once. No menu of ours, no "press 1".
 */
import { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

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
  NUMBER_LANGUAGES: '+15550000011=spanish,+15550000012=hindi',
  FORWARD_TO_CONTACT_CENTER: 'true',
  FORWARD_TO: '+15550000099', // the contact center queue's number
  OPENAI_REALTIME_URL: 'ws://127.0.0.1:5093/v1/realtime',
});

const openai = startMockOpenAI(5093);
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
});

describe('contact center (RingCX)', () => {
  it('rejects a language it does not know', async () => {
    const { numberLanguages } = await import('@/config');
    expect(() =>
      numberLanguages({ NUMBER_LANGUAGES: '+15550000013=french' } as never),
    ).toThrow(/unknown language "french"/);
  });

  it('a call to a language number skips our menu', async () => {
    const res = await twilioPost('/incoming-call', {
      To: '+15550000012',
      From: '+15553334444',
      CallSid: 'CAline-hi',
    });
    expect(res.text).not.toContain('<Gather');
    expect(res.text).toContain('language="hi-IN"');
    expect(res.text).toContain('name="direction" value="inbound"');
    // Clear the pending call so it doesn't count against MAX_CONCURRENT_CALLS.
    diContainer
      .resolve<import('@/services/PendingCalls').default>('pendingCalls')
      .take('CAline-hi');
  });

  it('a call to the main number still gets the menu', async () => {
    const res = await twilioPost('/incoming-call', {
      To: '+15550000001',
      From: '+15553334444',
    });
    expect(res.text).toContain('<Gather');
  });

  it('connects as soon as the queue answers, and shows the language line', async () => {
    await twilioPost('/incoming-call', {
      To: '+15550000011',
      From: '+15553334444',
      CallSid: 'CAcc1',
    });
    const caller = await openStream('CAcc1', { direction: 'inbound' });

    await waitFor(() => state.created.length > 0);
    const dial = state.created.at(-1)!;
    expect(dial.to).toBe('+15550000099');
    expect(dial.from).toBe('+15550000011'); // the Spanish line, not TWILIO_NUMBER

    const answer = await twilioPost('/agent-answer?callerCallSid=CAcc1', {});
    expect(answer.text).not.toContain('<Gather');
    expect(answer.text).not.toContain('Press 1');
    expect(answer.text).not.toContain('<Say');
    expect(answer.text).toContain('name="direction" value="outbound"');

    const agent = await openStream('CAagent1', {
      direction: 'outbound',
      callerCallSid: 'CAcc1',
    });
    await sleep(100);
    caller.media('hola');
    await waitFor(() => agent.received.includes('EN<-hola'));

    caller.stop();
    await waitFor(() => agent.closed);
    expect(interceptors().size).toBe(0);
  });

  it('tells the caller nobody is available if the queue never answers', async () => {
    await twilioPost('/incoming-call', {
      To: '+15550000011',
      From: '+15553334444',
      CallSid: 'CAcc2',
    });
    const caller = await openStream('CAcc2', { direction: 'inbound' });
    await waitFor(() => interceptors().has('CAcc2'));
    const before = state.updated.length;
    await twilioPost('/agent-status?callerCallSid=CAcc2', {
      CallStatus: 'busy',
    });
    await waitFor(() => state.updated.length > before);
    expect(String(state.updated.at(-1)!.params.twiml)).toContain('es-US');
    caller.stop();
    await waitFor(() => !interceptors().has('CAcc2'));
  });
});
