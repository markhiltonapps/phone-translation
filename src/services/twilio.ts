import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import Twilio from 'twilio';
import VoiceResponse from 'twilio/lib/twiml/VoiceResponse';

import { PhoneConfig } from '@/config';
import { CallerLanguage } from '@/languages';

let client: ReturnType<typeof Twilio> | undefined;

export const twilioClient = (config: PhoneConfig) => {
  client ??= Twilio(config.TWILIO_ACCOUNT_SID, config.TWILIO_AUTH_TOKEN);
  return client;
};

/** Absolute https URL on this server, as Twilio will request (and sign) it. */
export const publicUrl = (config: PhoneConfig, path: string) =>
  `https://${config.PUBLIC_HOST}${path}`;

/**
 * preHandler that rejects requests without a valid X-Twilio-Signature.
 * Without it, anyone who finds these URLs could make the server ring your cell.
 */
export const requireTwilioSignature =
  (server: FastifyInstance) =>
  async (req: FastifyRequest, reply: FastifyReply) => {
    const config = server.config as PhoneConfig;
    if (config.TWILIO_VALIDATE_SIGNATURES !== 'true') return;
    const signature = req.headers['x-twilio-signature'];
    const valid =
      typeof signature === 'string' &&
      Twilio.validateRequest(
        config.TWILIO_AUTH_TOKEN,
        signature,
        publicUrl(config, req.url),
        (req.body as Record<string, string>) ?? {},
      );
    if (!valid) {
      req.log.warn('Rejected request with missing/invalid Twilio signature');
      reply.code(403).send('Forbidden');
    }
  };

/** Twilio <Say> typings only list known voices; ours come from languages.ts. */
type SayAttrs = Parameters<VoiceResponse['say']>[0];
export const sayAttrs = (voice: string, language: string) =>
  ({ voice, language }) as unknown as SayAttrs;

/** TwiML for telling the caller nobody is available, in their language. */
export const unavailableTwiml = (lang: CallerLanguage) => {
  const r = new VoiceResponse();
  r.say(sayAttrs(lang.sayVoice, lang.sayLanguage), lang.unavailable);
  r.hangup();
  return r.toString();
};
