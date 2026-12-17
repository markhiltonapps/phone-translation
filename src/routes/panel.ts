import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FastifyPluginAsync } from 'fastify';
import VoiceResponse from 'twilio/lib/twiml/VoiceResponse';

import { PhoneConfig } from '@/config';
import { byKey } from '@/languages';
import AudioInterceptor from '@/services/AudioInterceptor';
import PanelHub from '@/services/PanelHub';
import RateLimiter, { passwordMatches } from '@/services/RateLimiter';
import {
  publicUrl,
  requireTwilioSignature,
  twilioClient,
} from '@/services/twilio';

type TwilioBody = Record<string, string | undefined>;
type Query = { key?: string };

const PAGE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../public/panel.html',
);
const EN = { voice: 'Polly.Joanna', language: 'en-US' } as const;

/** Why a lead's phone never connected, for the rep. */
const NOT_ANSWERED: Record<string, string> = {
  busy: 'The line is busy.',
  'no-answer': 'No answer.',
  failed: 'That call could not be completed.',
  canceled: 'The call was cancelled.',
};

/**
 * The rep panel: one screen to call leads (and take calls), in plain English
 * until the rep taps a language, then live-translated both ways.
 *   GET  /panel                    the page (password, then Twilio Voice SDK)
 *   GET  /panel/ws                 live call state, captions, language switch
 *   POST /panel/lead-answer|status the lead's leg (signed Twilio webhooks)
 * Registered only when panelEnabled(config) (see routes/index.ts).
 */
const panel: FastifyPluginAsync = async (server) => {
  const config = server.config as PhoneConfig;
  const preHandler = requireTwilioSignature(server);
  const failLimiter = new RateLimiter(5, 15 * 60 * 1000);
  const hub = () => server.diContainer.resolve<PanelHub>('panelHub');
  const interceptorFor = (key?: string) => {
    const i = key
      ? server.diContainer
          .resolve<Map<string, AudioInterceptor>>('audioInterceptors')
          .get(key)
      : undefined;
    return i && !i.closed && i.outbound ? i : undefined;
  };

  server.get('/panel', async (req, reply) =>
    reply
      .type('text/html; charset=utf-8')
      .header('Cache-Control', 'no-cache')
      .send(await readFile(PAGE)),
  );

  server.get('/panel/ws', { websocket: true }, (socket, req) => {
    let authed = false;
    const tell = (m: object) => {
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(m));
    };
    // Must log in within 10 seconds.
    const loginTimer = setTimeout(() => {
      if (!authed) socket.close();
    }, 10_000);
    socket.on('close', () => clearTimeout(loginTimer));

    socket.on('message', (raw) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }

      if (!authed) {
        if (failLimiter.blocked(req.ip)) {
          tell({
            event: 'denied',
            message: 'Too many attempts. Wait 15 minutes.',
          });
          socket.close();
          return;
        }
        if (!passwordMatches(msg.auth, config.AGENT_PASSWORD!)) {
          failLimiter.hit(req.ip);
          tell({ event: 'denied', message: 'Wrong password.' });
          socket.close();
          return;
        }
        authed = true;
        clearTimeout(loginTimer);
        hub().add(socket);
        return;
      }

      // { translate: { callSid, lang } }: lang is a language key, or null for English.
      const t = msg.translate as { callSid?: unknown; lang?: unknown };
      if (t && typeof t === 'object') {
        const interceptor = hub().find(t.callSid);
        if (!interceptor || interceptor.closed) {
          tell({ event: 'error', message: 'That call has ended.' });
          return;
        }
        if (t.lang === null || t.lang === 'english') {
          interceptor.setLanguage(undefined);
          return;
        }
        const lang = byKey(typeof t.lang === 'string' ? t.lang : undefined);
        if (!lang) {
          tell({ event: 'error', message: 'Unknown language.' });
          return;
        }
        interceptor.setLanguage(lang);
      }
    });
  });

  // The lead picked up: put them on a Media Stream into the rep's call.
  server.post<{ Body: TwilioBody; Querystring: Query }>(
    '/panel/lead-answer',
    { preHandler },
    async (req, reply) => {
      const interceptor = interceptorFor(req.query.key);
      const r = new VoiceResponse();
      if (!interceptor || interceptor.callerCallSid !== req.body.CallSid) {
        r.hangup();
      } else {
        interceptor.accepted = true;
        const stream = r.connect().stream({
          name: 'lead',
          url: `wss://${config.PUBLIC_HOST}/intercept`,
        });
        stream.parameter({ name: 'direction', value: 'lead' });
        stream.parameter({ name: 'key', value: interceptor.key });
      }
      reply.type('text/xml').send(r.toString());
    },
  );

  // The lead's leg ended. If it never connected (busy, no answer), tell the
  // rep and end their call.
  server.post<{ Body: TwilioBody; Querystring: Query }>(
    '/panel/lead-status',
    { preHandler },
    async (req, reply) => {
      const interceptor = interceptorFor(req.query.key);
      if (interceptor && !interceptor.hasCallerSocket) {
        const reason =
          NOT_ANSWERED[req.body.CallStatus ?? ''] ?? 'The call ended.';
        req.log.info('Lead not reached: %s', req.body.CallStatus);
        hub().ended(interceptor, reason);
        const r = new VoiceResponse();
        r.say(EN, reason);
        r.hangup();
        try {
          // Ends the rep's <Stream>, which closes the interceptor.
          await twilioClient(config)
            .calls(interceptor.key)
            .update({ twiml: r.toString() });
        } catch (err) {
          req.log.error({ err }, 'Could not tell the rep');
          interceptor.close();
        }
      }
      reply.code(204).send();
    },
  );

  server.log.info(
    'Rep panel on at %s',
    publicUrl(config, '/panel').replace('https://', ''),
  );
};

export default panel;
