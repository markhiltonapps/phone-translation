/**
 * When OpenAI refuses the websocket (bad key, no quota, no model access),
 * its reason must reach the page, not just "Unexpected server response".
 */
import http from 'node:http';
import { AddressInfo } from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';

import AudioInterceptor from '@/services/AudioInterceptor';
import { byKey } from '@/languages';
import { waitFor } from './helpers';

const refusal = http.createServer();
refusal.on('upgrade', (_req, socket) => {
  const body = JSON.stringify({
    error: {
      message: 'You exceeded your current quota, please check your plan.',
      type: 'insufficient_quota',
    },
  });
  socket.end(
    'HTTP/1.1 429 Too Many Requests\r\n' +
      'Content-Type: application/json\r\n' +
      `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
  );
});
await new Promise<void>((resolve) => {
  refusal.listen(0, '127.0.0.1', resolve);
});
afterAll(() => {
  refusal.close();
});

const logger: any = {};
['info', 'warn', 'error', 'debug', 'trace'].forEach((l) => {
  logger[l] = () => undefined;
});

describe('OpenAI refuses the connection', () => {
  it("passes OpenAI's reason and status to onError, once per side", async () => {
    const errors: [string, string][] = [];
    const { port } = refusal.address() as AddressInfo;
    const interceptor = new AudioInterceptor({
      logger,
      config: {
        OPENAI_API_KEY: 'sk-test',
        OPENAI_REALTIME_URL: `ws://127.0.0.1:${port}/v1/realtime`,
        OPENAI_REALTIME_MODEL: 'gpt-realtime-2.1',
        OPENAI_VOICE: 'marin',
      } as any,
      language: byKey('spanish')!,
      callerCallSid: 'demo-x',
      callerNumber: 'demo',
      onError: (side, message) => errors.push([side, message]),
    });

    await waitFor(() => errors.length >= 2);
    await new Promise((r) => {
      setTimeout(r, 100);
    });
    expect(errors).toHaveLength(2);
    expect(errors.map(([side]) => side).sort()).toEqual(['agent', 'caller']);
    for (const [, message] of errors) {
      expect(message).toBe(
        'OpenAI refused the connection (HTTP 429): You exceeded your current quota, please check your plan.',
      );
    }
    interceptor.close();
  });
});
