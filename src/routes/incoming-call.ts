import { FastifyPluginAsync } from 'fastify';
import VoiceResponse from 'twilio/lib/twiml/VoiceResponse';

import {
  PhoneConfig,
  agentIdentity,
  dialPrefixes,
  numberLanguages,
  panelEnabled,
} from '@/config';
import { CallerLanguage, MENU_PROMPTS, byDigit, byKey } from '@/languages';
import AudioInterceptor from '@/services/AudioInterceptor';
import PendingCalls from '@/services/PendingCalls';
import {
  publicUrl,
  requireTwilioSignature,
  sayAttrs,
  unavailableTwiml,
} from '@/services/twilio';

type TwilioBody = Record<string, string | undefined>;
type Query = { attempt?: string };

const MAX_MENU_ATTEMPTS = 2;
const EN = { voice: 'Polly.Joanna', language: 'en-US' } as const;

/**
 * A typed number -> E.164. "(555) 123-4567" and "1 555 123 4567" become
 * "+15551234567" (North American numbers may leave out +1). Undefined if it
 * isn't a phone number.
 */
export const normalizeNumber = (typed: string) => {
  let n = typed.replace(/[\s().-]/g, '');
  if (/^\d{10}$/.test(n)) n = `+1${n}`;
  else if (/^1\d{10}$/.test(n)) n = `+${n}`;
  const e164 = n;
  return /^\+[1-9]\d{6,14}$/.test(e164) ? e164 : undefined;
};

/**
 * Caller-facing entry point, for both:
 *  - phone callers: your Twilio number's "A call comes in" webhook, and
 *  - browser callers: your TwiML App's Voice URL. The web page sends the
 *    chosen language as a `lang` parameter, so the keypad menu is skipped.
 */
const incomingCall: FastifyPluginAsync = async (server) => {
  // Registered only when phoneEnabled(server.config) (see routes/index.ts).
  const config = server.config as PhoneConfig;
  const preHandler = requireTwilioSignature(server);
  const maxCalls = Number(config.MAX_CONCURRENT_CALLS) || 1;
  const languageLines = numberLanguages(config);
  const repClient = panelEnabled(config)
    ? `client:${agentIdentity(config)}`
    : undefined;
  const prefixes = dialPrefixes(config);

  const activeCalls = () =>
    server.diContainer.resolve<Map<string, AudioInterceptor>>(
      'audioInterceptors',
    ).size + server.diContainer.resolve<PendingCalls>('pendingCalls').size;

  const sayAndHangUp = (text: string) => {
    const r = new VoiceResponse();
    r.say(EN, text);
    r.hangup();
    return r.toString();
  };

  /**
   * The rep panel calling a lead: the rep's leg joins /intercept in plain
   * English, and /intercept rings the lead. Only the panel's own identity may
   * call out, and only to numbers that start with PANEL_DIAL_PREFIXES.
   */
  const connectRep = (body: TwilioBody) => {
    if (!repClient || body.From !== repClient) {
      server.log.warn('Refused an outbound call from %s', body.From);
      return sayAndHangUp('Calling out is not allowed from here.');
    }
    const to = normalizeNumber(body.dialTo ?? '');
    if (!to || !prefixes.some((p) => to.startsWith(p))) {
      return sayAndHangUp(
        'That number cannot be called from the panel. Check the number and try again.',
      );
    }
    if (!body.CallSid || activeCalls() >= maxCalls) {
      return sayAndHangUp(
        'Too many calls are in progress. Try again in a minute.',
      );
    }
    server.diContainer
      .resolve<PendingCalls>('pendingCalls')
      .addRep(body.CallSid, to, body.From);
    const r = new VoiceResponse();
    r.connect()
      .stream({ name: 'rep', url: `wss://${config.PUBLIC_HOST}/intercept` })
      .parameter({ name: 'direction', value: 'rep' });
    return r.toString();
  };

  /** TwiML that holds the caller on a Media Stream; /intercept rings you. */
  const connectCaller = (
    lang: CallerLanguage,
    callSid: string | undefined,
    from: string,
  ) => {
    const pending = server.diContainer.resolve<PendingCalls>('pendingCalls');
    const active = activeCalls();

    if (!callSid || active >= maxCalls) {
      server.log.info(
        'Busy or invalid (%d active); turning caller away',
        active,
      );
      return unavailableTwiml(lang);
    }

    pending.add(callSid, lang, from);
    const r = new VoiceResponse();
    r.say(sayAttrs(lang.sayVoice, lang.sayLanguage), lang.connecting);
    r.connect()
      .stream({
        name: 'caller',
        url: `wss://${config.PUBLIC_HOST}/intercept`,
      })
      .parameter({ name: 'direction', value: 'inbound' });
    return r.toString();
  };

  // Phone: language menu. Browser: straight to connecting.
  server.post<{ Body: TwilioBody; Querystring: Query }>(
    '/incoming-call',
    { preHandler },
    async (req, reply) => {
      reply.type('text/xml');

      // The rep panel (/panel) placing a call to a lead.
      if (req.body.dialTo !== undefined) {
        return reply.send(connectRep(req.body));
      }

      const webLang = byKey(req.body.lang);
      if (webLang) {
        req.log.info('Browser caller chose %s', webLang.name);
        return reply.send(
          connectCaller(webLang, req.body.CallSid, req.body.From ?? ''),
        );
      }

      // A contact center's menu already asked: each language has its own number.
      const lineLang = languageLines.get(req.body.To ?? '');
      if (lineLang) {
        req.log.info('Call to the %s line', lineLang.name);
        return reply.send(
          connectCaller(lineLang, req.body.CallSid, req.body.From ?? ''),
        );
      }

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
      return reply.send(r.toString());
    },
  );

  // Phone: menu key pressed.
  server.post<{ Body: TwilioBody; Querystring: Query }>(
    '/language-selected',
    { preHandler },
    async (req, reply) => {
      reply.type('text/xml');
      const lang = byDigit(req.body.Digits);

      if (!lang) {
        const attempt = Number(req.query.attempt ?? '1') || 1;
        const r = new VoiceResponse();
        r.redirect(
          { method: 'POST' },
          publicUrl(config, `/incoming-call?attempt=${attempt + 1}`),
        );
        return reply.send(r.toString());
      }

      req.log.info('Phone caller chose %s', lang.name);
      return reply.send(
        connectCaller(lang, req.body.CallSid, req.body.From ?? ''),
      );
    },
  );
};

export default incomingCall;
