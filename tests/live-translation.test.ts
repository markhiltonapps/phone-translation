/**
 * Live mode (gpt-realtime-translate): audio streams to OpenAI's translation
 * endpoint as 24 kHz PCM16 and translated audio comes back while the speaker
 * is still talking. Uses the /demo websockets (no Twilio needed).
 */
import { AddressInfo } from 'node:net';
import WebSocket, { WebSocketServer } from 'ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { linearToUlaw, ulawToLinear } from '@/services/audio';
import { waitFor } from './helpers';

const PASSWORD = 'live-demo-password';
for (const k of [
  'PUBLIC_HOST',
  'TWILIO_ACCOUNT_SID',
  'TWILIO_AUTH_TOKEN',
  'TWILIO_NUMBER',
  'FORWARD_TO_NUMBER',
  'FORWARD_TO',
]) {
  delete process.env[k];
}
Object.assign(process.env, {
  DEMO_PASSWORD: PASSWORD,
  OPENAI_TRANSLATION_MODE: 'live',
  OPENAI_REALTIME_URL: 'ws://127.0.0.1:5095/v1/realtime',
});

// ---- stand-in for OpenAI's /v1/realtime/translations ----------------------
type Conn = { url: string; auth?: string; session?: any; pcmBytes: number };
const conns: Conn[] = [];
const openai = new WebSocketServer({ port: 5095 });
openai.on('connection', (ws, req) => {
  const conn: Conn = {
    url: req.url!,
    auth: req.headers.authorization,
    pcmBytes: 0,
  };
  conns.push(conn);
  let appends = 0;
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.type === 'session.update') {
      conn.session = msg.session;
      ws.send(JSON.stringify({ type: 'session.updated' }));
    }
    if (msg.type === 'session.input_audio_buffer.append') {
      conn.pcmBytes += Buffer.from(msg.audio, 'base64').length;
      appends += 1;
      // "Translate" by echoing the audio straight back, as it arrives.
      ws.send(
        JSON.stringify({
          type: 'session.output_audio.delta',
          delta: msg.audio,
        }),
      );
      if (appends % 10 === 1) {
        ws.send(
          JSON.stringify({
            type: 'session.input_transcript.delta',
            delta: 'hola ',
          }),
        );
        ws.send(
          JSON.stringify({
            type: 'session.output_transcript.delta',
            delta: 'hello ',
          }),
        );
      }
    }
  });
});

const { default: server } = await import('@/server');
let base = '';
beforeAll(async () => {
  await server.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(server.server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await server.close();
  openai.close();
});

const open = async (params: Record<string, string>) => {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/demo/stream`);
  const s = { ws, events: [] as any[], audio: [] as number[], firstAudioAt: 0 };
  ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.event === 'media') {
      s.firstAudioAt ||= Date.now();
      s.audio.push(
        ...Array.from(Buffer.from(m.media.payload, 'base64'), ulawToLinear),
      );
    } else s.events.push(m);
  });
  await new Promise((r) => {
    ws.on('open', r);
  });
  ws.send(
    JSON.stringify({
      event: 'start',
      start: {
        streamSid: params.role,
        callSid: 'demo',
        customParameters: params,
      },
    }),
  );
  return s;
};
const tone = (n: number, offset: number) =>
  Buffer.from(
    Array.from({ length: n }, (_, i) =>
      linearToUlaw(8000 * Math.sin((2 * Math.PI * 440 * (offset + i)) / 8000)),
    ),
  ).toString('base64');
const rms = (xs: number[]) =>
  Math.sqrt(xs.reduce((a, x) => a + x * x, 0) / xs.length);
/** Share of the signal's energy at `freq` (Goertzel), 0..1. */
const toneShare = (xs: number[], freq: number) => {
  const w = (2 * Math.PI * freq) / 8000;
  let s1 = 0;
  let s2 = 0;
  for (const x of xs) {
    const s0 = x + 2 * Math.cos(w) * s1 - s2;
    s2 = s1;
    s1 = s0;
  }
  const power = s1 * s1 + s2 * s2 - 2 * Math.cos(w) * s1 * s2;
  return (2 * power) / xs.length / xs.reduce((a, x) => a + x * x, 0);
};

describe('live translation mode', () => {
  it('streams to the translation endpoint and plays translation while the speaker is still talking', async () => {
    const caller = await open({
      role: 'caller',
      password: PASSWORD,
      lang: 'hindi',
      room: 'live-room-1',
    });
    await waitFor(() => caller.events.some((e) => e.event === 'waiting'));
    const agent = await open({
      role: 'agent',
      password: PASSWORD,
      room: 'live-room-1',
    });
    await waitFor(() => agent.events.some((e) => e.event === 'ready'));
    expect(agent.events.find((e) => e.event === 'ready').mode).toBe('live');

    // Two sessions on the dedicated endpoint, one per direction.
    await waitFor(() => conns.length === 2 && conns.every((c) => c.session));
    for (const c of conns) {
      expect(c.url).toBe(
        '/v1/realtime/translations?model=gpt-realtime-translate',
      );
      expect(c.auth).toBe(`Bearer ${process.env.OPENAI_API_KEY}`);
    }
    const langs = conns.map((c) => c.session.audio.output.language).sort();
    expect(langs).toEqual(['en', 'hi']); // caller -> English, you -> Hindi
    const toEnglish = conns.find(
      (c) => c.session.audio.output.language === 'en',
    )!;

    // The caller talks for 2 s without a pause, in real time (20 ms frames).
    const started = Date.now();
    for (let f = 0; f < 100; f += 1) {
      caller.ws.send(
        JSON.stringify({
          event: 'media',
          media: { payload: tone(160, f * 160) },
        }),
      );
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => {
        setTimeout(r, 20);
      });
    }
    const stoppedTalking = Date.now();

    // Translation reached you while the caller was still talking...
    expect(agent.firstAudioAt).toBeGreaterThan(0);
    expect(agent.firstAudioAt - started).toBeLessThan(500);
    expect(agent.firstAudioAt).toBeLessThan(stoppedTalking);

    // ...as 24 kHz PCM16 upstream (3 samples x 2 bytes per phone sample)...
    await waitFor(() => toEnglish.pcmBytes === 100 * 160 * 6);
    // ...and back as phone audio at the same level.
    await waitFor(() => agent.audio.length >= 15900);
    await new Promise((r) => {
      setTimeout(r, 100);
    });
    expect(agent.audio.length).toBeLessThanOrEqual(16000); // 2 s at 8 kHz
    const body = agent.audio.slice(400, 15800);
    expect(rms(body) / (8000 / Math.SQRT2)).toBeGreaterThan(0.85);
    expect(toneShare(body, 440)).toBeGreaterThan(0.95); // the caller's tone, not noise

    // Live transcript pieces arrive marked partial.
    const pieces = caller.events.filter((e) => e.event === 'transcript');
    expect(pieces).toEqual(
      expect.arrayContaining([
        {
          event: 'transcript',
          side: 'caller',
          kind: 'heard',
          text: 'hola ',
          partial: true,
        },
        {
          event: 'transcript',
          side: 'caller',
          kind: 'said',
          text: 'hello ',
          partial: true,
        },
      ]),
    );

    agent.ws.close();
    await waitFor(() => caller.ws.readyState === WebSocket.CLOSED);
  });
});
