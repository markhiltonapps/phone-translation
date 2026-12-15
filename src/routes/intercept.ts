import { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { FastifyBaseLogger } from 'fastify';

import { PhoneConfig, callerIdFor } from '@/config';
import AudioInterceptor from '@/services/AudioInterceptor';
import PendingCalls from '@/services/PendingCalls';
import StreamSocket, { StartBaseAudioMessage } from '@/services/StreamSocket';
import { publicUrl, twilioClient, unavailableTwiml } from '@/services/twilio';

/**
 * Media Stream websocket for both legs.
 *  - direction=inbound  (caller): verify the call, open translators, ring FORWARD_TO.
 *  - direction=outbound (you):    attach to the caller's interceptor and start translating.
 */
const interceptWS: FastifyPluginAsyncTypebox = async (server) => {
  // Registered only when phoneEnabled(server.config) (see routes/index.ts).
  const config = server.config as PhoneConfig;

  server.get('/intercept', { websocket: true }, async (socket, req) => {
    const twilio = twilioClient(config);
    const logger = req.diScope.resolve<FastifyBaseLogger>('logger');
    const map =
      req.diScope.resolve<Map<string, AudioInterceptor>>('audioInterceptors');
    const ss = new StreamSocket({ logger, socket });
    let side: 'caller' | 'agent' | undefined;

    const handleCallerStart = async (message: StartBaseAudioMessage) => {
      const { callSid } = message.start;

      // The websocket itself isn't signed. Only accept a CallSid that a
      // Twilio-signed webhook just connected, and take the language and
      // caller ID from that record rather than from stream parameters.
      const pending = req.diScope
        .resolve<PendingCalls>('pendingCalls')
        .take(callSid);
      if (!pending) {
        logger.warn('Rejected unexpected caller stream for call %s', callSid);
        ss.close();
        return;
      }
      const lang = pending.language;

      side = 'caller';
      ss.interceptorKey = callSid;
      const interceptor = new AudioInterceptor({
        logger,
        config,
        language: lang,
        callerCallSid: callSid,
        callerNumber: pending.from,
        onClose: () => map.delete(callSid),
      });
      interceptor.callerSocket = ss;
      map.set(callSid, interceptor);
      logger.info(
        '%s caller on hold (call %s); ringing %s',
        lang.name,
        callSid,
        config.FORWARD_TO,
      );

      try {
        const q = `?callerCallSid=${encodeURIComponent(callSid)}`;
        const outbound = await twilio.calls.create({
          to: config.FORWARD_TO,
          from: callerIdFor(config, lang),
          url: publicUrl(config, `/agent-answer${q}`),
          method: 'POST',
          timeout: Number(config.FORWARD_RING_TIMEOUT) || 25,
          statusCallback: publicUrl(config, `/agent-status${q}`),
          statusCallbackMethod: 'POST',
          statusCallbackEvent: ['completed'],
        });
        interceptor.agentCallSid = outbound.sid;
      } catch (err) {
        logger.error({ err }, 'Failed to place call to FORWARD_TO');
        await twilio
          .calls(callSid)
          .update({ twiml: unavailableTwiml(lang) })
          .catch(() => undefined);
        interceptor.close();
      }
    };

    const handleAgentStart = (message: StartBaseAudioMessage) => {
      const { callSid, customParameters: params } = message.start;
      const key = String(params.callerCallSid ?? '');
      const interceptor = map.get(key);

      // Only the exact outbound call we placed, after you pressed 1, may attach.
      if (
        !interceptor ||
        interceptor.closed ||
        !interceptor.accepted ||
        interceptor.agentCallSid !== callSid
      ) {
        logger.warn('Rejected agent stream for call %s', callSid);
        ss.close();
        return;
      }

      side = 'agent';
      ss.interceptorKey = key;
      interceptor.agentSocket = ss;
      logger.info('Bridged to caller %s; translating', key);
      interceptor.start();

      // Browser callers: tell the page you've picked up (it shows "in call").
      if (interceptor.callerNumber.startsWith('client:')) {
        twilio
          .calls(key)
          .userDefinedMessages.create({
            content: JSON.stringify({ event: 'bridged' }),
          })
          .catch((err) => logger.warn({ err }, 'Could not notify browser'));
      }
    };

    ss.onStart(async (message) => {
      const direction = message.start.customParameters?.direction;
      try {
        if (direction === 'inbound') await handleCallerStart(message);
        else if (direction === 'outbound') handleAgentStart(message);
        else ss.close();
      } catch (err) {
        logger.error({ err }, 'Error handling stream start');
        ss.close();
      }
    });

    ss.onStop((message) => {
      const interceptor = message.interceptorKey
        ? map.get(message.interceptorKey)
        : undefined;
      if (!interceptor) return; // already torn down by the other leg

      // Caller hung up while your cell was still ringing: stop ringing it.
      if (
        side === 'caller' &&
        interceptor.agentCallSid &&
        !interceptor.hasAgentSocket
      ) {
        twilio
          .calls(interceptor.agentCallSid)
          .update({ status: 'canceled' })
          .catch(() =>
            twilio
              .calls(interceptor.agentCallSid!)
              .update({ status: 'completed' })
              .catch(() => undefined),
          );
      }

      logger.info('%s leg ended; closing call', side);
      interceptor.close();
    });
  });
};

export default interceptWS;
