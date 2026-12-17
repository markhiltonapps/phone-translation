/**
 * TRANSLATION_ENGINE=gemini: Google's gemini-4-live-translate on the Gemini
 * Live API. Phone audio goes up as 16 kHz PCM16 in 100 ms chunks, translated
 * 24 kHz audio comes back while the speaker is still talking. Uses the /demo
 * websockets (no Twilio needed).
 */
import { AddressInfo } from 'node:net';
import WebSocket, { WebSocketServer } from 'ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { linearToUlaw, ulawToLinear } from '@/services/audio';
import { waitFor } from './helpers';

const PASSWORD = 'gemini-demo-password';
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
  TRANSLATION_ENGINE: 'gemini',
  GEMINI_API_KEY: 'test-gemini-key',
  GEMINI_LIVE_URL: 'ws://127.0.0.1:5088/ws/gemini',
  GEMINI_VOICE: 'Kore',
});

// ---- stand-in for the Gemini Live API --------------------------------------
type Conn = {
  ws: WebSocket;
  url: string;
  key?: string;
  setup?: any;
  chunks: number[];
  audioBeforeSetupComplete: boolean;
  streamEnded: boolean;
};
const conns: Conn[] = [];
/** 24 kHz PCM16 tone, `samples` long, continuing from `offset`. */
const tone24k = (samples: number, offset: number) => {
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 1) {
    pcm.writeInt16LE(
      Math.round(8000 * Math.sin((2 * Math.PI * 440 * (offset + i)) / 24000)),
      i * 2,
    );
  }
  return pcm;
};
const gemini = new WebSocketServer({ port: 5088 });
gemini.on('connection', (ws, req) => {
  const conn: Conn = {
    ws,
    url: req.url!,
    key: req.headers['x-goog-api-key'] as string | undefined,
    chunks: [],
    audioBeforeSetupComplete: false,
    streamEnded: false,
  };
  conns.push(conn);
  let setupDone = false;
  let out = 0;
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.setup) {
      conn.setup = msg.setup;
      // Setup takes a moment; audio sent meanwhile must wait.
      setTimeout(() => {
        setupDone = true;
        ws.send(JSON.stringify({ setupComplete: {} }));
      }, 150);
    }
    if (msg.realtimeInput?.audioStreamEnd) conn.streamEnded = true;
    const audio = msg.realtimeInput?.audio;
    if (audio) {
      if (!setupDone) conn.audioBeforeSetupComplete = true;
      expect(audio.mimeType).toBe('audio/pcm;rate=16000');
      const bytes = Buffer.from(audio.data, 'base64').length;
      conn.chunks.push(bytes);
      // "Translate": the same length of a 440 Hz tone, at 24 kHz.
      const samples = (bytes / 2) * 1.5;
      ws.send(
        JSON.stringify({
          serverContent: {
            modelTurn: {
              parts: [
                {
                  inlineData: {
                    mimeType: 'audio/pcm;rate=24000',
                    data: tone24k(samples, out).toString('base64'),
                  },
                },
              ],
            },
          },
        }),
      );
      out += samples;
      if (conn.chunks.length === 1) {
        ws.send(
          JSON.stringify({
            serverContent: { inputTranscription: { text: 'hola ' } },
          }),
        );
        ws.send(
          JSON.stringify({
            serverContent: { outputTranscription: { text: 'hello ' } },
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
  gemini.close();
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
const sleep = (ms: number) =>
  new Promise((r) => {
    setTimeout(r, ms);
  });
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

describe('Gemini translation engine', () => {
  it('streams 16 kHz audio in 100 ms chunks and plays the translation while the speaker talks', async () => {
    const caller = await open({
      role: 'caller',
      password: PASSWORD,
      lang: 'chinese',
      room: 'gemini-room-1',
    });
    await waitFor(() => caller.events.some((e) => e.event === 'waiting'));
    const agent = await open({
      role: 'agent',
      password: PASSWORD,
      room: 'gemini-room-1',
    });
    await waitFor(() => agent.events.some((e) => e.event === 'ready'));
    expect(agent.events.find((e) => e.event === 'ready').mode).toBe('live');

    // One session per direction, with the key in a header (not the URL).
    await waitFor(() => conns.length === 2 && conns.every((c) => c.setup));
    for (const c of conns) {
      expect(c.url).toBe('/ws/gemini');
      expect(c.key).toBe('test-gemini-key');
      expect(c.setup.model).toBe('models/gemini-4-live-translate');
      expect(c.setup.generationConfig.responseModalities).toEqual(['AUDIO']);
      expect(c.setup.generationConfig.speechConfig).toEqual({
        voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Kore' } },
      });
      expect(c.setup.inputAudioTranscription).toEqual({});
      expect(c.setup.outputAudioTranscription).toEqual({});
    }
    const target = (c: Conn) =>
      c.setup.generationConfig.translationConfig.targetLanguageCode;
    // caller -> English, you -> Mandarin (Gemini's code for it)
    expect(conns.map(target).sort()).toEqual(['en', 'zh-Hans']);
    const toEnglish = conns.find((c) => target(c) === 'en')!;
    expect(
      toEnglish.setup.generationConfig.translationConfig.echoTargetLanguage,
    ).toBe(false);

    // The caller talks for 2 s without a pause, starting before setup is done.
    const started = Date.now();
    for (let f = 0; f < 100; f += 1) {
      caller.ws.send(
        JSON.stringify({
          event: 'media',
          media: { payload: tone(160, f * 160) },
        }),
      );
      // eslint-disable-next-line no-await-in-loop
      await sleep(20);
    }
    const stoppedTalking = Date.now();

    // Nothing was sent before the session was ready, and nothing was lost:
    // 2 s of 16 kHz PCM16 in 100 ms (3,200-byte) chunks.
    await waitFor(() => toEnglish.chunks.length === 20);
    expect(toEnglish.audioBeforeSetupComplete).toBe(false);
    expect(toEnglish.chunks.every((n) => n === 3200)).toBe(true);

    // The translation reached you while the caller was still talking...
    expect(agent.firstAudioAt).toBeGreaterThan(0);
    expect(agent.firstAudioAt - started).toBeLessThan(800);
    expect(agent.firstAudioAt).toBeLessThan(stoppedTalking);
    // ...as phone audio: 2 s at 8 kHz, the clean tone Gemini sent.
    await waitFor(() => agent.audio.length >= 15900);
    expect(toneShare(agent.audio.slice(400, 15800), 440)).toBeGreaterThan(0.95);

    // Captions arrive as pieces to append.
    expect(caller.events.filter((e) => e.event === 'transcript')).toEqual(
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

    // Near the 60-minute limit Google sends GoAway: a new session opens,
    // takes over once ready, and the old one gets the end of the stream.
    toEnglish.ws.send(JSON.stringify({ goAway: { timeLeft: '50s' } }));
    await waitFor(() => conns.length === 3 && !!conns[2].setup);
    const replacement = conns[2];
    expect(target(replacement)).toBe('en');
    for (let f = 100; f < 150; f += 1) {
      caller.ws.send(
        JSON.stringify({
          event: 'media',
          media: { payload: tone(160, f * 160) },
        }),
      );
      // eslint-disable-next-line no-await-in-loop
      await sleep(20);
    }
    await waitFor(() => toEnglish.streamEnded);
    await waitFor(() => replacement.chunks.length >= 3);
    expect(replacement.audioBeforeSetupComplete).toBe(false);
    // No audio went missing in the handover.
    await waitFor(
      () =>
        [...toEnglish.chunks, ...replacement.chunks].reduce((a, n) => a + n) >=
        150 * 640 - 3200,
    );

    agent.ws.close();
    await waitFor(() => caller.ws.readyState === WebSocket.CLOSED);
    // Hanging up closes the Gemini sessions too.
    await waitFor(() =>
      conns.every((c) => c.ws.readyState === WebSocket.CLOSED),
    );
  });
});
