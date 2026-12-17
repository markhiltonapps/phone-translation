import Ajv from 'ajv';
import { FastifyPluginAsync } from 'fastify';
import fp from 'fastify-plugin';
import { Static, Type } from '@fastify/type-provider-typebox';

import { CallerLanguage, ENGLISH_LINE, byKey } from './languages';
import loadEnvFile from './loadEnv';

export enum NodeEnv {
  development = 'development',
  test = 'test',
  production = 'production',
}

// Tests set their own environment; don't let a developer's .env leak in.
if (process.env.NODE_ENV !== 'test') {
  const replaced = loadEnvFile();
  if (replaced.length) {
    // eslint-disable-next-line no-console
    console.warn(
      `Using ${replaced.join(', ')} from .env instead of the value already ` +
        'set in your system environment variables.',
    );
  }
}

// Accept the old ngrok-specific name so existing .env files keep working.
if (!process.env.PUBLIC_HOST && process.env.NGROK_DOMAIN) {
  process.env.PUBLIC_HOST = process.env.NGROK_DOMAIN;
}
// Hosts like Railway and Render say which port to listen on in PORT.
if (!process.env.API_PORT && process.env.PORT) {
  process.env.API_PORT = process.env.PORT;
}
// FORWARD_TO_NUMBER was the original name of FORWARD_TO.
if (!process.env.FORWARD_TO && process.env.FORWARD_TO_NUMBER) {
  process.env.FORWARD_TO = process.env.FORWARD_TO_NUMBER;
}

const E164 = '^\\+[1-9]\\d{6,14}$';
const CLIENT = '^client:[A-Za-z0-9_-]{1,64}$';

const ConfigSchema = Type.Strict(
  Type.Object({
    NODE_ENV: Type.Enum(NodeEnv, { default: NodeEnv.development }),
    LOG_LEVEL: Type.String({ default: 'info' }),
    API_HOST: Type.String({ default: '0.0.0.0' }),
    API_PORT: Type.String({ default: '5050' }),
    // --- Phone calling: all five of these, or none (demo only) ---
    // Public hostname Twilio reaches this server on (no scheme), e.g. abc123.ngrok.app
    PUBLIC_HOST: Type.Optional(Type.String({ minLength: 1 })),
    TWILIO_ACCOUNT_SID: Type.Optional(Type.String({ pattern: '^AC' })),
    TWILIO_AUTH_TOKEN: Type.Optional(Type.String({ minLength: 1 })),
    // The Twilio number callers dial. Also used as caller ID when ringing your cell.
    TWILIO_NUMBER: Type.Optional(Type.String({ pattern: E164 })),
    // Where calls ring: your cell (E.164, e.g. +15551234567) or your browser
    // (client:<name>, answered on the /agent page).
    FORWARD_TO: Type.Optional(Type.String({ pattern: `${E164}|${CLIENT}` })),
    // Contact centers (e.g. RingCX): their own phone menu asks the language and
    // transfers each language to its own Twilio number, so ours is skipped.
    // "+15551110001=spanish,+15551110002=hindi". Calls to FORWARD_TO also show
    // the language's number, so agents can tell which line it is.
    NUMBER_LANGUAGES: Type.Optional(
      Type.String({
        pattern: '^\\+[1-9]\\d{6,14}=[a-z]+(,\\+[1-9]\\d{6,14}=[a-z]+)*$',
      }),
    ),
    // true when FORWARD_TO is a contact center queue (e.g. a RingCX number):
    // it answers at once and queues the call, so connect right away, with no
    // "press 1" (the queue picks the agent and handles nobody-available).
    FORWARD_TO_CONTACT_CENTER: Type.Union(
      [Type.Literal('true'), Type.Literal('false')],
      { default: 'false' },
    ),
    // Seconds to ring before telling the caller nobody is available.
    FORWARD_RING_TIMEOUT: Type.String({ default: '25' }),
    // Calls bridged (or being set up) at once. Extra callers hear "unavailable".
    MAX_CONCURRENT_CALLS: Type.String({ default: '1' }),
    // --- Browser calling (optional; enables / and /agent pages) ---
    // Console > Account > API keys & tokens (SK...) and its secret.
    TWILIO_API_KEY_SID: Type.Optional(Type.String({ pattern: '^SK' })),
    TWILIO_API_KEY_SECRET: Type.Optional(Type.String({ minLength: 1 })),
    // TwiML App (AP...) whose Voice URL is https://<PUBLIC_HOST>/incoming-call
    TWILIO_TWIML_APP_SID: Type.Optional(Type.String({ pattern: '^AP' })),
    // Password for the /agent and /panel pages. Required when FORWARD_TO is client:...
    AGENT_PASSWORD: Type.Optional(Type.String({ minLength: 8 })),
    // Rep panel (/panel) outbound calls: the number leads see. Defaults to TWILIO_NUMBER.
    PANEL_CALLER_ID: Type.Optional(Type.String({ pattern: E164 })),
    // Rep panel outbound calls may only go to numbers starting with one of
    // these (comma-separated), so a stolen password can't run up a phone bill
    // calling premium or overseas numbers. "+1" = US and Canada.
    PANEL_DIAL_PREFIXES: Type.String({
      default: '+1',
      pattern: '^\\+\\d{1,6}(,\\+\\d{1,6})*$',
    }),
    // Browser call tokens one IP address may get per hour.
    WEB_CALLS_PER_HOUR: Type.String({ default: '10' }),
    // Behind ngrok/Railway/etc. the client IP is in X-Forwarded-For.
    TRUST_PROXY: Type.String({ default: 'true' }),
    // Reject HTTP webhooks that lack a valid X-Twilio-Signature. Only disable for local curl testing.
    TWILIO_VALIDATE_SIGNATURES: Type.String({ default: 'true' }),
    // Password for the browser-only demo at /demo (no Twilio needed). Unset = demo off.
    DEMO_PASSWORD: Type.Optional(Type.String({ minLength: 8 })),
    // A demo stops by itself after this many minutes (1-240), so a forgotten tab stops costing money.
    DEMO_MAX_MINUTES: Type.String({ default: '60', pattern: '^[0-9]{1,3}$' }),
    // Which service translates: openai (default) or gemini (Google's
    // gemini-4-live-translate). OpenAI is still used for the "translator on"
    // announcement and the demo's sample voices either way.
    TRANSLATION_ENGINE: Type.Union(
      [Type.Literal('openai'), Type.Literal('gemini')],
      { default: 'openai' },
    ),
    // Google AI Studio API key, with billing on (the free tier lets Google
    // use the audio to improve its products). Required for TRANSLATION_ENGINE=gemini.
    GEMINI_API_KEY: Type.Optional(Type.String({ minLength: 1 })),
    GEMINI_LIVE_URL: Type.String({
      default:
        'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent',
    }),
    GEMINI_TRANSLATE_MODEL: Type.String({ default: 'gemini-4-live-translate' }),
    // A preset voice (e.g. Kore) for all translated speech. Unset: the
    // translation copies each speaker's own tone, pace and pitch.
    GEMINI_VOICE: Type.Optional(
      Type.String({ pattern: '^[A-Za-z0-9_-]{1,64}$' }),
    ),
    OPENAI_API_KEY: Type.String({ minLength: 1 }),
    OPENAI_REALTIME_URL: Type.String({
      default: 'wss://api.openai.com/v1/realtime',
    }),
    // live:  gpt-realtime-translate interprets while the speaker is still
    //        talking (a few words behind), with no turn-taking.
    // turns: gpt-realtime-2.1 waits for each pause, then translates the turn.
    OPENAI_TRANSLATION_MODE: Type.Union(
      [Type.Literal('live'), Type.Literal('turns')],
      { default: 'live' },
    ),
    OPENAI_TRANSLATE_MODEL: Type.String({ default: 'gpt-realtime-translate' }),
    // Used in turns mode only.
    OPENAI_REALTIME_MODEL: Type.String({ default: 'gpt-realtime-2.1' }),
    // Voice for translated speech in turns mode (both directions).
    OPENAI_VOICE: Type.String({ default: 'marin' }),
    FORWARD_AUDIO_BEFORE_TRANSLATION: Type.String({ default: 'false' }),
    // Demo only: the voice of the "Play a sample" buttons on /demo.
    OPENAI_TTS_MODEL: Type.String({ default: 'gpt-4o-mini-tts' }),
    OPENAI_SPEECH_URL: Type.String({
      default: 'https://api.openai.com/v1/audio/speech',
    }),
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

const PHONE_KEYS = [
  'PUBLIC_HOST',
  'TWILIO_ACCOUNT_SID',
  'TWILIO_AUTH_TOKEN',
  'TWILIO_NUMBER',
  'FORWARD_TO',
] as const;

/** Config once phone calling is known to be set up (all PHONE_KEYS present). */
export type PhoneConfig = Config &
  Required<Pick<Config, (typeof PHONE_KEYS)[number]>>;

/** True when the Twilio settings are present, so phone/browser calling runs. */
export const phoneEnabled = (c: Config): c is PhoneConfig =>
  PHONE_KEYS.every((k) => !!c[k]);

/** NUMBER_LANGUAGES as a map: Twilio number -> language. */
export const numberLanguages = (c: Config) => {
  const map = new Map<string, CallerLanguage>();
  for (const pair of c.NUMBER_LANGUAGES?.split(',') ?? []) {
    const [number, key] = pair.split('=');
    const lang = key === ENGLISH_LINE.key ? ENGLISH_LINE : byKey(key);
    if (!lang) {
      throw new Error(
        `NUMBER_LANGUAGES: unknown language "${key}" for ${number}. ` +
          'Use a key from src/languages.ts (spanish, hindi, chinese or ' +
          'russian), or english for a line that starts untranslated.',
      );
    }
    map.set(number, lang);
  }
  return map;
};

/** The number to show when calling FORWARD_TO about a caller in `lang`. */
export const callerIdFor = (c: PhoneConfig, lang: CallerLanguage) => {
  for (const [number, l] of numberLanguages(c)) {
    if (l.key === lang.key) return number;
  }
  return c.TWILIO_NUMBER;
};

const configPlugin: FastifyPluginAsync = async (server) => {
  // Blank lines copied from .env.sample (KEY=) mean "not set".
  for (const key of Object.keys(ConfigSchema.properties)) {
    if (process.env[key] === '') delete process.env[key];
  }

  // In .env, an unquoted # starts a comment, so "abc#defghijk" is read as
  // "abc". Say so, rather than only "fewer than 8 characters".
  for (const key of ['DEMO_PASSWORD', 'AGENT_PASSWORD'] as const) {
    const value = process.env[key];
    if (value !== undefined && value.length < 8) {
      throw new Error(
        `${key} must be at least 8 characters, but it was read as ` +
          `${value.length}. If it contains #, everything from the # on is ` +
          `ignored unless you put the password in double quotes, ` +
          `like ${key}="abc#defghijk".`,
      );
    }
  }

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

  const config = process.env as Config;
  if (config.TRANSLATION_ENGINE === 'gemini' && !config.GEMINI_API_KEY) {
    throw new Error(
      'TRANSLATION_ENGINE=gemini needs GEMINI_API_KEY (a Google AI Studio ' +
        'API key, with billing on).',
    );
  }
  const missingPhone = PHONE_KEYS.filter((k) => !config[k]);
  if (missingPhone.length === PHONE_KEYS.length) {
    if (!config.DEMO_PASSWORD) {
      throw new Error(
        `Nothing to run: set the Twilio settings (${PHONE_KEYS.join(', ')}) ` +
          'for calls, or DEMO_PASSWORD for the browser-only demo.',
      );
    }
  } else if (missingPhone.length) {
    throw new Error(
      `Phone calling needs all Twilio settings; missing: ${missingPhone.join(', ')}`,
    );
  }

  if (config.FORWARD_TO?.startsWith('client:')) {
    const missing = [
      'TWILIO_API_KEY_SID',
      'TWILIO_API_KEY_SECRET',
      'TWILIO_TWIML_APP_SID',
      'AGENT_PASSWORD',
    ].filter((k) => !config[k as keyof Config]);
    if (missing.length) {
      throw new Error(
        `FORWARD_TO is ${config.FORWARD_TO}, which needs: ${missing.join(', ')}`,
      );
    }
  }

  numberLanguages(config); // throws on an unknown language name
  if (
    config.FORWARD_TO_CONTACT_CENTER === 'true' &&
    config.FORWARD_TO?.startsWith('client:')
  ) {
    throw new Error(
      'FORWARD_TO_CONTACT_CENTER=true needs FORWARD_TO to be a phone number ' +
        '(the contact center queue), not client:...',
    );
  }

  server.decorate('config', config);
};

/** True when browser calling has everything it needs. */
export const webCallingEnabled = (c: Config) =>
  !!(c.TWILIO_API_KEY_SID && c.TWILIO_API_KEY_SECRET && c.TWILIO_TWIML_APP_SID);

/** "client:owner" -> "owner"; undefined when calls ring a phone. */
export const agentIdentity = (c: PhoneConfig) =>
  c.FORWARD_TO.startsWith('client:') ? c.FORWARD_TO.slice(7) : undefined;

/** True when the rep panel (/panel) can run: answering in the browser is set up. */
export const panelEnabled = (c: PhoneConfig) =>
  webCallingEnabled(c) && !!agentIdentity(c) && !!c.AGENT_PASSWORD;

/** Prefixes outbound panel calls may dial, e.g. ['+1']. */
export const dialPrefixes = (c: Config) =>
  c.PANEL_DIAL_PREFIXES.split(',').filter(Boolean);

declare module 'fastify' {
  interface FastifyInstance {
    config: Config;
  }
}

export default fp(configPlugin);
