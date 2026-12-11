import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FastifyPluginAsync, FastifyReply } from 'fastify';
import Twilio from 'twilio';

import { Config, agentIdentity, webCallingEnabled } from '@/config';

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

/** Fixed-window counter per key (IP). In-memory: fine for one instance. */
class RateLimiter {
  #hits = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  /** True while the key has used up its allowance for this window. */
  blocked(key: string) {
    const entry = this.#hits.get(key);
    return !!entry && entry.resetAt >= Date.now() && entry.count >= this.limit;
  }

  /** Counts a hit; returns false once the key is over its limit. */
  hit(key: string) {
    const now = Date.now();
    if (this.#hits.size > 10_000) {
      for (const [k, v] of this.#hits)
        if (v.resetAt < now) this.#hits.delete(k);
    }
    const entry = this.#hits.get(key);
    if (!entry || entry.resetAt < now) {
      this.#hits.set(key, { count: 1, resetAt: now + this.windowMs });
      return true;
    }
    entry.count += 1;
    return entry.count <= this.limit;
  }
}

const sha256 = (s: string) =>
  new Uint8Array(createHash('sha256').update(s).digest());
const passwordMatches = (given: unknown, expected: string) =>
  typeof given === 'string' && timingSafeEqual(sha256(given), sha256(expected));

const voiceToken = (
  config: Config,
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
  const { config } = server;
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
