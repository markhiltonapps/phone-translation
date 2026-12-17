import { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { FastifyBaseLogger } from 'fastify';
import VoiceResponse from 'twilio/lib/twiml/VoiceResponse';

import { PhoneConfig, callerIdFor } from '@/config';
import { CallerLanguage, ENGLISH_LINE, byDigit } from '@/languages';
import AudioInterceptor from '@/services/AudioInterceptor';
import PanelHub from '@/services/PanelHub';
import PendingCalls from '@/services/PendingCalls';
import { speakUlawFrames } from '@/services/speech';
import StreamSocket, { StartBaseAudioMessage } from '@/services/StreamSocket';
import { publicUrl, twilioClient, unavailableTwiml } from '@/services/twilio';

const EN = { voice: 'Polly.Joanna', language: 'en-US' } as const;

/**
 * Media Stream websocket for every leg.
 *  - direction=inbound  (customer calling in): verify, open translators, ring FORWARD_TO.
 *  - direction=outbound (you, answering):      attach to the caller's interceptor.
 *  - direction=rep      (rep panel calling out): verify, ring the lead, plain English.
 *  - direction=lead     (the lead answered):   attach to the rep's interceptor.
 * On your / the rep's leg, keypad *1-*4 switches translation on (menu digits),
 * *0 switches it off.
 */
const interceptWS: FastifyPluginAsyncTypebox = async (server) => {
  // Registered only when phoneEnabled(server.config) (see routes/index.ts).
  const config = server.config as PhoneConfig;

  /** "Translator on" for the customer, in their language (cached). */
  const announce = (lang: CallerLanguage) =>
    speakUlawFrames(config, lang.translatorOn, 'coral');

  server.get('/intercept', { websocket: true }, async (socket, req) => {
    const twilio = twilioClient(config);
    const logger = req.diScope.resolve<FastifyBaseLogger>('logger');
    const map =
      req.diScope.resolve<Map<string, AudioInterceptor>>('audioInterceptors');
    const hub = req.diScope.resolve<PanelHub>('panelHub');
    const pendingCalls = req.diScope.resolve<PendingCalls>('pendingCalls');
    const ss = new StreamSocket({ logger, socket });
    let side: 'caller' | 'agent' | undefined;

    /** Keypad on your leg: "*" then a menu digit switches the language. */
    const listenForKeys = (interceptor: AudioInterceptor) => {
      let star = false;
      ss.onDtmf(({ dtmf }) => {
        if (dtmf.digit === '*') {
          star = true;
          return;
        }
        if (!star) return;
        star = false;
        if (dtmf.digit === '0') interceptor.setLanguage(undefined);
        else {
          const lang = byDigit(dtmf.digit);
          if (lang) interceptor.setLanguage(lang);
        }
      });
    };

    const handleCallerStart = async (message: StartBaseAudioMessage) => {
      const { callSid } = message.start;

      // The websocket itself isn't signed. Only accept a CallSid that a
      // Twilio-signed webhook just connected, and take the language and
      // caller ID from that record rather than from stream parameters.
      const pending = pendingCalls.take(callSid);
      if (pending?.kind !== 'caller') {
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
        // An "english" line starts untranslated; the rep panel can switch.
        language: lang === ENGLISH_LINE ? undefined : lang,
        lineLanguage: lang,
        callerCallSid: callSid,
        callerNumber: pending.from,
        announce,
        onClose: () => map.delete(callSid),
      });
      interceptor.callerSocket = ss;
      map.set(callSid, interceptor);
      hub.track(interceptor);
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
        hub.update(interceptor);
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
        interceptor.outbound ||
        !interceptor.accepted ||
        interceptor.hasAgentSocket ||
        interceptor.agentCallSid !== callSid
      ) {
        logger.warn('Rejected agent stream for call %s', callSid);
        ss.close();
        return;
      }

      side = 'agent';
      ss.interceptorKey = key;
      interceptor.agentSocket = ss;
      listenForKeys(interceptor);
      logger.info('Bridged to caller %s', key);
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

    /** A rep on the panel placed a call: ring the lead. */
    const handleRepStart = async (message: StartBaseAudioMessage) => {
      const { callSid } = message.start;
      const pending = pendingCalls.take(callSid);
      if (pending?.kind !== 'rep') {
        logger.warn('Rejected unexpected rep stream for call %s', callSid);
        ss.close();
        return;
      }

      side = 'agent';
      ss.interceptorKey = callSid;
      const interceptor = new AudioInterceptor({
        logger,
        config,
        callerCallSid: '',
        callerNumber: pending.dialTo,
        key: callSid,
        outbound: true,
        agentLeadInMs: 0,
        announce,
        onClose: () => map.delete(callSid),
      });
      interceptor.agentCallSid = callSid;
      interceptor.agentSocket = ss;
      map.set(callSid, interceptor);
      hub.track(interceptor);
      listenForKeys(interceptor);
      interceptor.startRingback();
      logger.info('Rep call %s: ringing the lead', callSid);

      try {
        const q = `?key=${encodeURIComponent(callSid)}`;
        const lead = await twilio.calls.create({
          to: pending.dialTo,
          from: config.PANEL_CALLER_ID ?? config.TWILIO_NUMBER,
          url: publicUrl(config, `/panel/lead-answer${q}`),
          method: 'POST',
          timeout: 30,
          statusCallback: publicUrl(config, `/panel/lead-status${q}`),
          statusCallbackMethod: 'POST',
          statusCallbackEvent: ['completed'],
        });
        interceptor.callerCallSid = lead.sid;
        if (interceptor.closed) {
          // The rep hung up while the call was being placed.
          await twilio
            .calls(lead.sid)
            .update({ status: 'canceled' })
            .catch(() => undefined);
          return;
        }
        hub.update(interceptor);
      } catch (err) {
        logger.error({ err }, 'Failed to call the lead');
        hub.ended(interceptor, 'The call could not be placed.');
        const r = new VoiceResponse();
        r.say(EN, 'That call could not be placed.');
        r.hangup();
        await twilio
          .calls(callSid)
          .update({ twiml: r.toString() })
          .catch(() => undefined);
        interceptor.close();
      }
    };

    /** The lead answered: join the rep's call. */
    const handleLeadStart = (message: StartBaseAudioMessage) => {
      const { callSid, customParameters: params } = message.start;
      const key = String(params.key ?? '');
      const interceptor = map.get(key);

      // Only the exact lead call we placed, once Twilio said it was answered.
      if (
        !interceptor ||
        interceptor.closed ||
        !interceptor.outbound ||
        !interceptor.accepted ||
        interceptor.hasCallerSocket ||
        interceptor.callerCallSid !== callSid
      ) {
        logger.warn('Rejected lead stream for call %s', callSid);
        ss.close();
        return;
      }

      side = 'caller';
      ss.interceptorKey = key;
      interceptor.callerSocket = ss;
      logger.info('Lead answered rep call %s', key);
      interceptor.start();
    };

    ss.onStart(async (message) => {
      const direction = message.start.customParameters?.direction;
      try {
        if (direction === 'inbound') await handleCallerStart(message);
        else if (direction === 'outbound') handleAgentStart(message);
        else if (direction === 'rep') await handleRepStart(message);
        else if (direction === 'lead') handleLeadStart(message);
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

      // The first leg hung up while the call we placed was still ringing
      // (your cell for inbound calls, the lead for outbound): stop ringing it.
      const ringing = interceptor.ringingCallSid;
      const firstLeg = interceptor.outbound ? 'agent' : 'caller';
      if (side === firstLeg && ringing) {
        twilio
          .calls(ringing)
          .update({ status: 'canceled' })
          .catch(() =>
            twilio
              .calls(ringing)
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
