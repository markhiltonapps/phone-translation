import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { FastifyBaseLogger } from 'fastify';

import { byKey } from '@/languages';
import AudioInterceptor from '@/services/AudioInterceptor';
import RateLimiter, { passwordMatches } from '@/services/RateLimiter';
import StreamSocket, { StartBaseAudioMessage } from '@/services/StreamSocket';

const PAGE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../public/demo.html',
);

/** At most this many demo conversations at once (each holds two OpenAI sessions). */
const MAX_ROOMS = 2;
/** A demo ends by itself after this long, so a forgotten tab stops costing money. */
const MAX_DEMO_MS = 15 * 60 * 1000;
/** The "you" side has this long to join after the caller side opens. */
const JOIN_TIMEOUT_MS = 30 * 1000;

const ROOM_ID = /^[A-Za-z0-9-]{8,64}$/;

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
  const failLimiter = new RateLimiter(5, 15 * 60 * 1000);
  const rooms = new Map<
    string,
    { interceptor: AudioInterceptor; tellCaller: (msg: object) => void }
  >();

  server.get('/demo', async (_req, reply) =>
    reply
      .type('text/html; charset=utf-8')
      .header('Cache-Control', 'no-cache')
      .send(await readFile(PAGE)),
  );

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

    const startCaller = (room: string, langKey: string) => {
      const language = byKey(langKey);
      if (!language) return reject('Pick Spanish or Hindi.');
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
        },
        onTranscript: (side, kind, text, partial) =>
          tell({ event: 'transcript', side, kind, text, partial: !!partial }),
        onError: (side, message) => tell({ event: 'error', side, message }),
      });
      interceptor.callerSocket = ss;
      rooms.set(room, { interceptor, tellCaller: tell });

      timers.push(
        setTimeout(() => {
          if (!interceptor.hasAgentSocket) interceptor.close();
        }, JOIN_TIMEOUT_MS),
        setTimeout(() => {
          tell({ event: 'ended', reason: 'time limit' });
          interceptor.close();
        }, MAX_DEMO_MS),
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
      const { interceptor, tellCaller } = entry;
      ss.interceptorKey = room;
      interceptor.agentSocket = ss;
      interceptor.start();
      const ready = {
        event: 'ready',
        mode: server.config.OPENAI_TRANSLATION_MODE,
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
      if (params.role === 'caller') startCaller(room, String(params.lang));
      else if (params.role === 'agent') startAgent(room);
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
