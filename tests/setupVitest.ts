// Test configuration: fake credentials, signatures ON, OpenAI pointed at a local mock.
Object.assign(process.env, {
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  PUBLIC_HOST: 'example.test',
  TWILIO_ACCOUNT_SID: 'AC00000000000000000000000000000000',
  TWILIO_AUTH_TOKEN: 'test-auth-token',
  TWILIO_NUMBER: '+15550000001',
  FORWARD_TO_NUMBER: '+15550000002', // old name; maps to FORWARD_TO
  TWILIO_VALIDATE_SIGNATURES: 'true',
  OPENAI_API_KEY: 'sk-test',
  OPENAI_REALTIME_URL: 'ws://127.0.0.1:5099/v1/realtime',
  // The phone and browser flow tests use the turn-based engine; live mode
  // has its own tests (tests/live-translation.test.ts).
  OPENAI_TRANSLATION_MODE: 'turns',
});

// Browser calling (TwiML App + API key) and limits.
Object.assign(process.env, {
  TWILIO_API_KEY_SID: 'SK00000000000000000000000000000000',
  TWILIO_API_KEY_SECRET: 'test-api-key-secret',
  TWILIO_TWIML_APP_SID: 'AP00000000000000000000000000000000',
  MAX_CONCURRENT_CALLS: '1',
  WEB_CALLS_PER_HOUR: '100',
});
