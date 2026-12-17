import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FastifyPluginAsyncTypebox,
  Type,
} from '@fastify/type-provider-typebox';
import { FastifyBaseLogger } from 'fastify';
import type { WebSocket } from 'ws';

import { byKey } from '@/languages';
import AudioInterceptor from '@/services/AudioInterceptor';
import RateLimiter, { passwordMatches } from '@/services/RateLimiter';
import StreamSocket, { StartBaseAudioMessage } from '@/services/StreamSocket';

const PUBLIC = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../public',
);
const PAGE = path.join(PUBLIC, 'demo.html');
const LISTEN_PAGE = path.join(PUBLIC, 'listen.html');

/** At most this many demo conversations at once (each holds two OpenAI sessions). */
const MAX_ROOMS = 2;
/** The "you" side has this long to join after the caller side opens. */
const JOIN_TIMEOUT_MS = 30 * 1000;

const ROOM_ID = /^[A-Za-z0-9-]{8,64}$/;

/** A listening link's secret code (the page makes a random 128-bit one). */
const LISTEN_CODE = /^[A-Za-z0-9_-]{20,64}$/;
/** At most this many people listening along at once, across all links. */
const MAX_LISTENERS = 25;
/** A listener is disconnected after this long. */
const MAX_LISTEN_MS = 3 * 60 * 60 * 1000;
/** Skip audio for a listener whose connection has this much backed up. */
const MAX_BUFFERED_BYTES = 512 * 1024;

/**
 * What the "Play a sample" buttons say: a made-up caller in each language,
 * and an English reply. Spoken by OpenAI text-to-speech, fed into the
 * translator like a microphone. Saves the presenter finding a Spanish speaker.
 */
const SAMPLE_LINES: Record<string, string> = {
  spanish:
    'Hola, buenos días. Me llamo María González. Les llamo porque tengo una cita el jueves a las diez de la mañana, ' +
    'pero mi hijo está enfermo y no voy a poder llegar. ¿Sería posible cambiarla para la próxima semana, ' +
    'de preferencia el martes o el miércoles por la tarde? También tengo una pregunta sobre mi última factura: ' +
    'me cobraron dos veces el mismo servicio y quisiera que alguien lo revise. Muchas gracias por su ayuda.',
  hindi:
    'नमस्ते, मेरा नाम प्रिया शर्मा है। गुरुवार सुबह दस बजे मेरी अपॉइंटमेंट है, लेकिन मेरा बेटा बीमार है, ' +
    'इसलिए मैं नहीं आ पाऊंगी। क्या आप इसे अगले हफ्ते मंगलवार या बुधवार दोपहर में कर सकते हैं? ' +
    'और मेरे पिछले बिल में एक ही सेवा के लिए दो बार पैसे लिए गए हैं, कृपया उसे देख लीजिए। धन्यवाद।',
  chinese:
    '您好，我叫王丽。我星期四上午十点有一个预约，但是我儿子生病了，我去不了。' +
    '可以改到下个星期二或者星期三下午吗？另外，我上一张账单上同一项服务被收了两次钱，' +
    '麻烦您帮我查一下。谢谢您的帮助。',
  russian:
    'Здравствуйте, меня зовут Анна Петрова. У меня запись на четверг на десять утра, ' +
    'но мой сын заболел, и я не смогу прийти. Можно перенести на следующую неделю, ' +
    'лучше на вторник или среду после обеда? И ещё вопрос по последнему счёту: ' +
    'с меня дважды взяли деньги за одну и ту же услугу. Пожалуйста, проверьте. Большое спасибо.',
  english:
    "Hi, thanks for calling, and I'm sorry to hear your son is sick. I can move your appointment to next Tuesday " +
    "at two in the afternoon. I'll also ask our billing team to look at the double charge, and someone will " +
    'call you back tomorrow. Is there anything else I can help you with?',
};

type Side = 'caller' | 'agent';
type Listener = {
  socket: WebSocket;
  /** Whose ears: "agent" hears the English, "caller" the caller's language. */
  hear: Side;
  /** Also send the untranslated voice of the other person. */
  original: boolean;
};

/**
 * Browser-only demo: no Twilio, no phone line. The /demo page plays both
 * people. It opens two websockets that speak the Twilio Media Stream
 * protocol (8 kHz µ-law), one for the caller and one for you, so the same
 * AudioInterceptor that bridges real calls does the translating.
 *
 * The page's "start" message carries role, room, lang and password in
 * customParameters. Nothing is trusted until the password matches.
 */
const demo: FastifyPluginAsyncTypebox = async (server) => {
  const password = server.config.DEMO_PASSWORD!;
  // A demo ends by itself after this long, so a forgotten tab stops costing money.
  const limitMinutes = Math.min(
    240,
    Math.max(1, Number(server.config.DEMO_MAX_MINUTES) || 60),
  );
  const maxDemoMs = limitMinutes * 60 * 1000;
  const failLimiter = new RateLimiter(5, 15 * 60 * 1000);
  const rooms = new Map<
    string,
    {
      interceptor: AudioInterceptor;
      tellCaller: (msg: object) => void;
      listenCode?: string;
    }
  >();

  // Listening links: anyone with the link's code hears the demo that the
  // presenter runs with that code, without the password and without being
  // able to talk. The link outlives a single demo, so the presenter can
  // stop and start again and listeners stay connected.
  const listeners = new Map<string, Set<Listener>>();
  const live = new Map<
    string,
    { language: string; tellCaller: (msg: object) => void }
  >();
  let listenerCount = 0;

  const cast = (
    code: string | undefined,
    msg: object,
    wants: (l: Listener) => boolean = () => true,
    isAudio = false,
  ) => {
    const set = code ? listeners.get(code) : undefined;
    if (!set) return;
    const text = JSON.stringify(msg);
    set.forEach((l) => {
      if (l.socket.readyState !== l.socket.OPEN || !wants(l)) return;
      if (isAudio && l.socket.bufferedAmount > MAX_BUFFERED_BYTES) return;
      l.socket.send(text);
    });
  };
  const countFor = (code: string) => listeners.get(code)?.size ?? 0;
  const tellPresenter = (code: string) =>
    live.get(code)?.tellCaller({ event: 'listeners', count: countFor(code) });

  const sendPage = (file: string) => async (_req: unknown, reply: any) =>
    reply
      .type('text/html; charset=utf-8')
      .header('Cache-Control', 'no-cache')
      .header('Referrer-Policy', 'no-referrer')
      .send(await readFile(file));

  // Sample voices, made once per server run and kept in memory.
  const samples = new Map<string, Promise<Buffer>>();
  const speak = async (text: string, voice: string): Promise<Buffer> => {
    const { OPENAI_TTS_MODEL: model } = server.config;
    const res = await fetch(server.config.OPENAI_SPEECH_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${server.config.OPENAI_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        voice,
        input: text,
        response_format: 'pcm', // 24 kHz, 16-bit, mono
        ...(model.startsWith('tts-')
          ? {}
          : {
              instructions: 'Speak naturally, like a person on a phone call.',
            }),
      }),
    });
    if (!res.ok) {
      let detail = '';
      try {
        const body = (await res.json()) as { error?: { message?: string } };
        detail = body?.error?.message ?? '';
      } catch {
        // not JSON
      }
      throw new Error(
        `OpenAI could not make the sample voice (HTTP ${res.status})${detail ? `: ${detail}` : ''}`,
      );
    }
    return Buffer.from(await res.arrayBuffer());
  };

  server.post(
    '/demo/sample',
    {
      schema: {
        body: Type.Object({
          password: Type.String({ maxLength: 200 }),
          lang: Type.String({ maxLength: 20 }),
          who: Type.Union([Type.Literal('caller'), Type.Literal('agent')]),
        }),
      },
    },
    async (req, reply) => {
      const { ip } = req;
      if (failLimiter.blocked(ip)) {
        return reply
          .code(429)
          .send({ error: 'Too many wrong passwords. Wait 15 minutes.' });
      }
      if (!passwordMatches(req.body.password, password)) {
        failLimiter.hit(ip);
        return reply.code(401).send({ error: 'Wrong demo password.' });
      }
      const key = req.body.who === 'agent' ? 'english' : req.body.lang;
      const text = SAMPLE_LINES[key];
      if (!text || !byKey(req.body.lang)) {
        return reply
          .code(400)
          .send({ error: 'Pick one of the caller languages.' });
      }
      if (!samples.has(key)) {
        const made = speak(text, key === 'english' ? 'ash' : 'coral');
        made.catch(() => samples.delete(key));
        samples.set(key, made);
      }
      let audio: Buffer;
      try {
        audio = await samples.get(key)!;
      } catch (err) {
        req.log.error({ err }, 'Demo sample voice failed');
        return reply.code(502).send({ error: (err as Error).message });
      }
      return reply.type('application/octet-stream').send(audio);
    },
  );

  server.get('/demo', sendPage(PAGE));
  server.get('/listen', sendPage(LISTEN_PAGE));

  server.get('/demo/listen', { websocket: true }, (socket, req) => {
    const logger = req.diScope.resolve<FastifyBaseLogger>('logger');
    const tell = (msg: object) => {
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(msg));
    };
    if (listenerCount >= MAX_LISTENERS) {
      tell({ event: 'error', message: 'Too many people are listening.' });
      socket.close();
      return;
    }
    listenerCount += 1;

    let code: string | undefined;
    const me: Listener = { socket, hear: 'agent', original: false };
    const giveUp = setTimeout(() => {
      if (!code) socket.close();
    }, 10 * 1000);
    const timeLimit = setTimeout(() => socket.close(), MAX_LISTEN_MS);

    socket.on('message', (raw) => {
      if (raw.toString().length > 512) return;
      let msg: { listen?: unknown; hear?: unknown; original?: unknown };
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      me.hear = msg.hear === 'caller' ? 'caller' : 'agent';
      me.original = msg.original === true;
      if (code) return;
      if (typeof msg.listen !== 'string' || !LISTEN_CODE.test(msg.listen)) {
        tell({ event: 'error', message: 'This listening link is not valid.' });
        socket.close();
        return;
      }
      code = msg.listen;
      if (!listeners.has(code)) listeners.set(code, new Set());
      listeners.get(code)!.add(me);
      const now = live.get(code);
      tell(now ? { event: 'live', language: now.language } : { event: 'idle' });
      tellPresenter(code);
      logger.info('Listener joined a demo link');
    });

    socket.on('close', () => {
      clearTimeout(giveUp);
      clearTimeout(timeLimit);
      listenerCount -= 1;
      if (!code) return;
      const set = listeners.get(code);
      set?.delete(me);
      if (set && set.size === 0) listeners.delete(code);
      tellPresenter(code);
    });
  });

  server.get('/demo/stream', { websocket: true }, (socket, req) => {
    const logger = req.diScope.resolve<FastifyBaseLogger>('logger');
    const ss = new StreamSocket({ logger, socket });
    const tell = (msg: object) => {
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(msg));
    };
    const reject = (message: string) => {
      tell({ event: 'error', message });
      ss.close();
    };

    const startCaller = (
      room: string,
      langKey: string,
      listenCode: string | undefined,
    ) => {
      const language = byKey(langKey);
      if (!language) return reject('Pick one of the caller languages.');
      if (rooms.has(room)) return reject('That demo is already running.');
      if (rooms.size >= MAX_ROOMS) {
        return reject('Too many demos running right now. Try again shortly.');
      }

      ss.interceptorKey = room;
      const timers: NodeJS.Timeout[] = [];
      const interceptor: AudioInterceptor = new AudioInterceptor({
        logger,
        config: server.config,
        language,
        callerCallSid: `demo-${room}`,
        callerNumber: 'demo',
        agentLeadInMs: 0, // no keypress tone to skip in the browser
        onClose: () => {
          timers.forEach(clearTimeout);
          rooms.delete(room);
          if (listenCode && live.get(listenCode)?.tellCaller === tell) {
            live.delete(listenCode);
            cast(listenCode, { event: 'idle' });
          }
        },
        onTranscript: (side, kind, text, partial) => {
          const msg = {
            event: 'transcript',
            side,
            kind,
            text,
            partial: !!partial,
          };
          tell(msg);
          cast(listenCode, msg);
        },
        onError: (side, message) => tell({ event: 'error', side, message }),
      });
      interceptor.callerSocket = ss;
      rooms.set(room, { interceptor, tellCaller: tell, listenCode });

      if (listenCode) {
        live.set(listenCode, { language: language.name, tellCaller: tell });
        cast(listenCode, { event: 'live', language: language.name });
        tellPresenter(listenCode);
        // What the caller hears (the translation of you) and what the
        // caller says (the original, for listeners who want it).
        ss.onSend((payload) =>
          cast(
            listenCode,
            { event: 'audio', kind: 'translation', payload },
            (l) => l.hear === 'caller',
            true,
          ),
        );
        ss.onMedia((m) =>
          cast(
            listenCode,
            { event: 'audio', kind: 'original', payload: m.media.payload },
            (l) => l.hear === 'agent' && l.original,
            true,
          ),
        );
      }

      timers.push(
        setTimeout(() => {
          if (!interceptor.hasAgentSocket) interceptor.close();
        }, JOIN_TIMEOUT_MS),
        setTimeout(() => {
          tell({ event: 'ended', reason: 'time limit' });
          interceptor.close();
        }, maxDemoMs),
      );

      logger.info('Demo started (%s)', language.name);
      tell({ event: 'waiting' });
      return undefined;
    };

    const startAgent = (room: string) => {
      const entry = rooms.get(room);
      if (
        !entry ||
        entry.interceptor.closed ||
        entry.interceptor.hasAgentSocket
      ) {
        return reject('Demo not found. Press Start again.');
      }
      const { interceptor, tellCaller, listenCode } = entry;
      ss.interceptorKey = room;
      interceptor.agentSocket = ss;
      if (listenCode) {
        ss.onSend((payload) =>
          cast(
            listenCode,
            { event: 'audio', kind: 'translation', payload },
            (l) => l.hear === 'agent',
            true,
          ),
        );
        ss.onMedia((m) =>
          cast(
            listenCode,
            { event: 'audio', kind: 'original', payload: m.media.payload },
            (l) => l.hear === 'caller' && l.original,
            true,
          ),
        );
      }
      interceptor.start();
      const ready = {
        event: 'ready',
        mode: server.config.OPENAI_TRANSLATION_MODE,
        limitMinutes,
      };
      tell(ready);
      // The page listens for transcripts and status on the caller socket.
      tellCaller(ready);
      return undefined;
    };

    ss.onStart((message: StartBaseAudioMessage) => {
      const params = message.start.customParameters ?? {};
      const { ip } = req;

      // Check the lockout before the password, so a locked-out guesser
      // can't tell a right password from a wrong one.
      if (failLimiter.blocked(ip)) {
        reject('Too many wrong passwords. Wait 15 minutes.');
        return;
      }
      if (!passwordMatches(params.password, password)) {
        failLimiter.hit(ip);
        logger.warn('Demo: wrong password from %s', ip);
        reject('Wrong demo password.');
        return;
      }

      const room = String(params.room ?? '');
      if (!ROOM_ID.test(room)) {
        reject('Bad request.');
        return;
      }
      const listen = String(params.listen ?? '');
      if (params.role === 'caller') {
        startCaller(
          room,
          String(params.lang),
          LISTEN_CODE.test(listen) ? listen : undefined,
        );
      } else if (params.role === 'agent') startAgent(room);
      else reject('Bad request.');
    });

    ss.onStop((message) => {
      const entry = message.interceptorKey
        ? rooms.get(message.interceptorKey)
        : undefined;
      if (!entry) return;
      logger.info('Demo ended');
      entry.interceptor.close();
    });
  });
};

export default demo;
