// Test configuration: fake credentials, signatures ON, OpenAI pointed at a local mock.
Object.assign(process.env, {
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  PUBLIC_HOST: 'example.test',
  TWILIO_ACCOUNT_SID: 'AC00000000000000000000000000000000',
  TWILIO_AUTH_TOKEN: 'test-auth-token',
  TWILIO_NUMBER: '+15550000001',
  FORWARD_TO_NUMBER: '+15550000002',
  TWILIO_VALIDATE_SIGNATURES: 'true',
  OPENAI_API_KEY: 'sk-test',
  OPENAI_REALTIME_URL: 'ws://127.0.0.1:5099/v1/realtime',
});
