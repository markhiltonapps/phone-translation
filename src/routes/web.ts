import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FastifyPluginAsync, FastifyReply } from 'fastify';
import Twilio from 'twilio';

import { PhoneConfig, agentIdentity, webCallingEnabled } from '@/config';
import RateLimiter, { passwordMatches } from '@/services/RateLimiter';

const { AccessToken } = Twilio.jwt;
const { VoiceGrant } = AccessToken;

const PUBLIC_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../public',
);
// Twilio's browser SDK, served from node_modules so its version is pinned by package-lock.
const SDK_PATH = path.join(
  path.dirname(
    createRequire(import.meta.url).resolve('@twilio/voice-sdk'), // .../es5/twilio.js
  ),
  '../dist/twilio.min.js',
);

const voiceToken = (
  config: PhoneConfig,
  identity: string,
  ttl: number,
  incomingAllow: boolean,
) => {
  const token = new AccessToken(
    config.TWILIO_ACCOUNT_SID,
    config.TWILIO_API_KEY_SID!,
    config.TWILIO_API_KEY_SECRET!,
    { identity, ttl },
  );
  token.addGrant(
    new VoiceGrant({
      outgoingApplicationSid: config.TWILIO_TWIML_APP_SID!,
      incomingAllow,
    }),
  );
  return token.toJwt();
};

/**
 * Browser calling:
 *   GET  /            caller page (pick Español / हिंदी, call from the browser)
 *   GET  /agent       your page for answering in the browser (FORWARD_TO=client:...)
 *   POST /token/caller, /token/agent   short-lived Twilio Voice access tokens
 */
const web: FastifyPluginAsync = async (server) => {
  // Registered only when phoneEnabled(server.config) (see routes/index.ts).
  const config = server.config as PhoneConfig;
  const callerLimiter = new RateLimiter(
    Number(config.WEB_CALLS_PER_HOUR) || 10,
    60 * 60 * 1000,
  );
  const agentFailLimiter = new RateLimiter(5, 15 * 60 * 1000);

  const sendPage = async (reply: FastifyReply, file: string) =>
    reply
      .type('text/html; charset=utf-8')
      .header('Cache-Control', 'no-cache')
      .send(await readFile(path.join(PUBLIC_DIR, file)));

  server.get('/', async (req, reply) => sendPage(reply, 'index.html'));
  server.get('/agent', async (req, reply) => sendPage(reply, 'agent.html'));
  server.get('/vendor/twilio.min.js', async (req, reply) =>
    reply
      .type('application/javascript')
      .header('Cache-Control', 'public, max-age=86400')
      .send(await readFile(SDK_PATH)),
  );

  server.post('/token/caller', async (req, reply) => {
    if (!webCallingEnabled(config)) {
      return reply.code(503).send({ error: 'Browser calling is not set up.' });
    }
    if (!callerLimiter.hit(req.ip)) {
      return reply.code(429).send({ error: 'Too many calls. Try later.' });
    }
    // Callers can only call out (to the TwiML App), never receive calls.
    const identity = `web-${randomBytes(6).toString('hex')}`;
    return { token: voiceToken(config, identity, 3600, false) };
  });

  server.post<{ Body: { password?: string } }>(
    '/token/agent',
    async (req, reply) => {
      const identity = agentIdentity(config);
      if (!webCallingEnabled(config) || !identity || !config.AGENT_PASSWORD) {
        return reply.code(409).send({
          error:
            'Browser answering is off: calls ring FORWARD_TO, which is a phone number.',
        });
      }
      // Lockout is checked before the password so a locked-out guesser
      // can't tell a right password from a wrong one.
      if (agentFailLimiter.blocked(req.ip)) {
        return reply
          .code(429)
          .send({ error: 'Too many attempts. Wait 15 minutes.' });
      }
      if (!passwordMatches(req.body?.password, config.AGENT_PASSWORD)) {
        agentFailLimiter.hit(req.ip);
        return reply.code(401).send({ error: 'Wrong password.' });
      }
      return { token: voiceToken(config, identity, 3600, true), identity };
    },
  );
};

export default web;
