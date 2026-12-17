import { FastifyPluginAsync } from 'fastify';
import VoiceResponse from 'twilio/lib/twiml/VoiceResponse';

import { PhoneConfig } from '@/config';
import AudioInterceptor from '@/services/AudioInterceptor';
import {
  publicUrl,
  requireTwilioSignature,
  twilioClient,
  unavailableTwiml,
} from '@/services/twilio';

type TwilioBody = Record<string, string | undefined>;
type Query = { callerCallSid?: string };

const EN = { voice: 'Polly.Joanna', language: 'en-US' } as const;

/** "+15551234567" -> "1 5 5 5 1 2 3 4 5 6 7" so TTS reads digits. */
const describeCaller = (from: string) => {
  if (from.startsWith('client:')) return 'your website';
  return /^\+\d{7,15}$/.test(from)
    ? from.slice(1).split('').join(' ')
    : 'an unknown number';
};

/**
 * The leg that rings YOUR cell. These URLs are set per call by the
 * /intercept websocket via the REST API; nothing to configure in Console.
 */
const agentCall: FastifyPluginAsync = async (server) => {
  // Registered only when phoneEnabled(server.config) (see routes/index.ts).
  const config = server.config as PhoneConfig;
  const preHandler = requireTwilioSignature(server);
  const interceptorFor = (sid?: string) => {
    const map =
      server.diContainer.resolve<Map<string, AudioInterceptor>>(
        'audioInterceptors',
      );
    const i = sid ? map.get(sid) : undefined;
    return i && !i.closed ? i : undefined;
  };

  /** Accept and bridge: TwiML that streams your leg into /intercept. */
  const bridge = (r: VoiceResponse, i: AudioInterceptor, intro?: string) => {
    i.accepted = true;
    if (intro) r.say(EN, intro);
    const stream = r.connect().stream({
      name: 'agent',
      url: `wss://${config.PUBLIC_HOST}/intercept`,
    });
    stream.parameter({ name: 'direction', value: 'outbound' });
    stream.parameter({ name: 'callerCallSid', value: i.key });
  };
  const answeringInBrowser = config.FORWARD_TO.startsWith('client:');
  const contactCenter = config.FORWARD_TO_CONTACT_CENTER === 'true';

  // You answered: announce the caller and ask for a keypress. Requiring a
  // keypress stops your voicemail from "accepting" the call.
  server.post<{ Body: TwilioBody; Querystring: Query }>(
    '/agent-answer',
    { preHandler },
    async (req, reply) => {
      const { callerCallSid } = req.query;
      const interceptor = interceptorFor(callerCallSid);
      const r = new VoiceResponse();

      if (!interceptor) {
        r.say(EN, 'The caller has already hung up.');
        r.hangup();
      } else if (contactCenter) {
        // A contact center answers at once and queues the call; its queue
        // picks the agent (and can whisper "translated call" to them).
        // Connect now, so the caller hears the queue, translated.
        bridge(r, interceptor);
      } else if (answeringInBrowser) {
        // Clicking Accept on the /agent page was the screen; no voicemail here.
        bridge(
          r,
          interceptor,
          `${(interceptor.language ?? interceptor.lineLanguage).name} speaking caller from ${describeCaller(
            interceptor.callerNumber,
          )}. Connected.`,
        );
      } else {
        const gather = r.gather({
          numDigits: 1,
          timeout: 8,
          method: 'POST',
          action: publicUrl(
            config,
            `/agent-accepted?callerCallSid=${encodeURIComponent(callerCallSid!)}`,
          ),
        });
        const prompt = `${(interceptor.language ?? interceptor.lineLanguage).name} speaking caller from ${describeCaller(
          interceptor.callerNumber,
        )}. Press 1 to accept with live translation.`;
        gather.say(EN, prompt);
        gather.pause({ length: 1 });
        gather.say(EN, prompt);
        r.say(EN, 'Not accepted. Goodbye.');
        r.hangup();
      }

      reply.type('text/xml').send(r.toString());
    },
  );

  // You pressed a key: bridge if it was 1.
  server.post<{ Body: TwilioBody; Querystring: Query }>(
    '/agent-accepted',
    { preHandler },
    async (req, reply) => {
      const { callerCallSid } = req.query;
      const interceptor = interceptorFor(callerCallSid);
      const r = new VoiceResponse();

      if (!interceptor) {
        r.say(EN, 'The caller has already hung up.');
        r.hangup();
      } else if (req.body.Digits !== '1') {
        r.hangup();
      } else {
        bridge(
          r,
          interceptor,
          'Connected. Speak English, and pause after each sentence.',
        );
      }

      reply.type('text/xml').send(r.toString());
    },
  );

  // Your leg ended. If it never got bridged (no answer, busy, declined,
  // voicemail), tell the caller in their language and hang up.
  server.post<{ Body: TwilioBody; Querystring: Query }>(
    '/agent-status',
    { preHandler },
    async (req, reply) => {
      const { callerCallSid } = req.query;
      const interceptor = interceptorFor(callerCallSid);
      req.log.info(
        'Cell leg ended with status %s (bridged=%s)',
        req.body.CallStatus,
        interceptor?.hasAgentSocket ?? 'n/a',
      );

      if (interceptor && !interceptor.hasAgentSocket) {
        try {
          // Replacing the caller's TwiML ends their <Stream>, which closes
          // the interceptor via the websocket's stop event.
          await twilioClient(config)
            .calls(interceptor.callerCallSid)
            .update({ twiml: unavailableTwiml(interceptor.lineLanguage) });
        } catch (err) {
          req.log.error({ err }, 'Could not redirect caller to goodbye');
          interceptor.close();
        }
      }

      reply.code(204).send();
    },
  );
};

export default agentCall;
