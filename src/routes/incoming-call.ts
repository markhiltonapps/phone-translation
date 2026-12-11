import { FastifyPluginAsync } from 'fastify';
import VoiceResponse from 'twilio/lib/twiml/VoiceResponse';

import { MENU_PROMPTS, byDigit } from '@/languages';
import { publicUrl, requireTwilioSignature, sayAttrs } from '@/services/twilio';

type TwilioBody = Record<string, string | undefined>;
type Query = { attempt?: string };

const MAX_MENU_ATTEMPTS = 2;

/**
 * Caller-facing IVR. Point your Twilio number's "A call comes in" webhook
 * (HTTP POST) at https://<PUBLIC_HOST>/incoming-call.
 */
const incomingCall: FastifyPluginAsync = async (server) => {
  const { config } = server;
  const preHandler = requireTwilioSignature(server);

  // Step 1: language menu.
  server.post<{ Body: TwilioBody; Querystring: Query }>(
    '/incoming-call',
    { preHandler },
    async (req, reply) => {
      const attempt = Number(req.query.attempt ?? '1') || 1;
      const r = new VoiceResponse();

      if (attempt > MAX_MENU_ATTEMPTS) {
        r.hangup();
      } else {
        const gather = r.gather({
          numDigits: 1,
          timeout: 6,
          method: 'POST',
          action: publicUrl(config, `/language-selected?attempt=${attempt}`),
        });
        for (const p of MENU_PROMPTS) {
          gather.say(sayAttrs(p.voice, p.language), p.text);
        }
        // No key pressed: replay the menu.
        r.redirect(
          { method: 'POST' },
          publicUrl(config, `/incoming-call?attempt=${attempt + 1}`),
        );
      }

      reply.type('text/xml').send(r.toString());
    },
  );

  // Step 2: language chosen -> hold the caller on a Media Stream.
  // The /intercept websocket then rings your cell.
  server.post<{ Body: TwilioBody; Querystring: Query }>(
    '/language-selected',
    { preHandler },
    async (req, reply) => {
      const attempt = Number(req.query.attempt ?? '1') || 1;
      const lang = byDigit(req.body.Digits);
      const r = new VoiceResponse();

      if (!lang) {
        r.redirect(
          { method: 'POST' },
          publicUrl(config, `/incoming-call?attempt=${attempt + 1}`),
        );
      } else {
        req.log.info('Caller chose %s', lang.name);
        r.say(sayAttrs(lang.sayVoice, lang.sayLanguage), lang.connecting);
        const stream = r.connect().stream({
          name: 'caller',
          url: `wss://${config.PUBLIC_HOST}/intercept`,
        });
        stream.parameter({ name: 'direction', value: 'inbound' });
        stream.parameter({ name: 'lang', value: lang.key });
        stream.parameter({ name: 'from', value: req.body.From ?? '' });
      }

      reply.type('text/xml').send(r.toString());
    },
  );
};

export default incomingCall;
