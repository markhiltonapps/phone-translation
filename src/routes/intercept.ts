import { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { FastifyBaseLogger } from 'fastify';

import { byKey } from '@/languages';
import AudioInterceptor from '@/services/AudioInterceptor';
import StreamSocket, { StartBaseAudioMessage } from '@/services/StreamSocket';
import { publicUrl, twilioClient, unavailableTwiml } from '@/services/twilio';

/**
 * Media Stream websocket for both legs.
 *  - direction=inbound  (caller): verify the call, open translators, ring your cell.
 *  - direction=outbound (you):    attach to the caller's interceptor and start translating.
 */
const interceptWS: FastifyPluginAsyncTypebox = async (server) => {
  const { config } = server;

  server.get('/intercept', { websocket: true }, async (socket, req) => {
    const twilio = twilioClient(config);
    const logger = req.diScope.resolve<FastifyBaseLogger>('logger');
    const map =
      req.diScope.resolve<Map<string, AudioInterceptor>>('audioInterceptors');
    const ss = new StreamSocket({ logger, socket });
    let side: 'caller' | 'agent' | undefined;

    const handleCallerStart = async (message: StartBaseAudioMessage) => {
      const { callSid, customParameters: params } = message.start;
      const lang = byKey(String(params.lang ?? ''));

      // The websocket itself isn't signed, so confirm this is a live inbound
      // call to our number before ringing your phone.
      const call = await twilio.calls(callSid).fetch();
      if (
        !lang ||
        call.to !== config.TWILIO_NUMBER ||
        call.status !== 'in-progress'
      ) {
        logger.warn('Rejected caller stream for call %s', callSid);
        ss.close();
        return;
      }

      side = 'caller';
      ss.interceptorKey = callSid;
      const interceptor = new AudioInterceptor({
        logger,
        config,
        language: lang,
        callerCallSid: callSid,
        callerNumber: String(params.from ?? call.from ?? ''),
        onClose: () => map.delete(callSid),
      });
      interceptor.callerSocket = ss;
      map.set(callSid, interceptor);
      logger.info(
        '%s caller on hold (call %s); ringing cell',
        lang.name,
        callSid,
      );

      try {
        const q = `?callerCallSid=${encodeURIComponent(callSid)}`;
        const outbound = await twilio.calls.create({
          to: config.FORWARD_TO_NUMBER,
          from: config.TWILIO_NUMBER,
          url: publicUrl(config, `/agent-answer${q}`),
          method: 'POST',
          timeout: Number(config.FORWARD_RING_TIMEOUT) || 25,
          statusCallback: publicUrl(config, `/agent-status${q}`),
          statusCallbackMethod: 'POST',
          statusCallbackEvent: ['completed'],
        });
        interceptor.agentCallSid = outbound.sid;
      } catch (err) {
        logger.error({ err }, 'Failed to ring cell');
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
      logger.info('Cell bridged to caller %s; translating', key);
      interceptor.start();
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
