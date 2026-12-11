import 'dotenv/config';

import Ajv from 'ajv';
import { FastifyPluginAsync } from 'fastify';
import fp from 'fastify-plugin';
import { Static, Type } from '@fastify/type-provider-typebox';

export enum NodeEnv {
  development = 'development',
  test = 'test',
  production = 'production',
}

// Accept the old ngrok-specific name so existing .env files keep working.
if (!process.env.PUBLIC_HOST && process.env.NGROK_DOMAIN) {
  process.env.PUBLIC_HOST = process.env.NGROK_DOMAIN;
}

const E164 = '^\\+[1-9]\\d{6,14}$';

const ConfigSchema = Type.Strict(
  Type.Object({
    NODE_ENV: Type.Enum(NodeEnv),
    LOG_LEVEL: Type.String({ default: 'info' }),
    API_HOST: Type.String({ default: '0.0.0.0' }),
    API_PORT: Type.String({ default: '5050' }),
    // Public hostname Twilio reaches this server on (no scheme), e.g. abc123.ngrok.app
    PUBLIC_HOST: Type.String({ minLength: 1 }),
    TWILIO_ACCOUNT_SID: Type.String({ pattern: '^AC' }),
    TWILIO_AUTH_TOKEN: Type.String({ minLength: 1 }),
    // The Twilio number callers dial. Also used as caller ID when ringing your cell.
    TWILIO_NUMBER: Type.String({ pattern: E164 }),
    // Your personal cell phone, E.164.
    FORWARD_TO_NUMBER: Type.String({ pattern: E164 }),
    // Seconds to ring your cell before telling the caller nobody is available.
    FORWARD_RING_TIMEOUT: Type.String({ default: '25' }),
    // Reject HTTP webhooks that lack a valid X-Twilio-Signature. Only disable for local curl testing.
    TWILIO_VALIDATE_SIGNATURES: Type.String({ default: 'true' }),
    OPENAI_API_KEY: Type.String({ minLength: 1 }),
    OPENAI_REALTIME_URL: Type.String({
      default: 'wss://api.openai.com/v1/realtime',
    }),
    OPENAI_REALTIME_MODEL: Type.String({ default: 'gpt-realtime-2.1' }),
    // Voice OpenAI uses for translated speech (both directions).
    OPENAI_VOICE: Type.String({ default: 'marin' }),
    FORWARD_AUDIO_BEFORE_TRANSLATION: Type.String({ default: 'false' }),
  }),
);

const ajv = new Ajv({
  allErrors: true,
  removeAdditional: true,
  useDefaults: true,
  coerceTypes: true,
  allowUnionTypes: true,
});

export type Config = Static<typeof ConfigSchema>;

const configPlugin: FastifyPluginAsync = async (server) => {
  const validate = ajv.compile(ConfigSchema);
  const valid = validate(process.env);
  if (!valid) {
    throw new Error(
      `.env file validation failed - ${JSON.stringify(
        validate.errors,
        null,
        2,
      )}`,
    );
  }

  server.decorate('config', process.env as Config);
};

declare module 'fastify' {
  interface FastifyInstance {
    config: Config;
  }
}

export default fp(configPlugin);
