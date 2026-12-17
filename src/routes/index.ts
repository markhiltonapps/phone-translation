import type { FastifyInstance } from 'fastify';

import { panelEnabled, phoneEnabled } from '@/config';
import livenessProbe from './live';
import readinessProbe from './ready';
import incomingCall from './incoming-call';
import agentCall from './agent-call';
import interceptWS from './intercept';
import web from './web';
import demo from './demo';
import panel from './panel';

export default async function routes(server: FastifyInstance) {
  server.register(livenessProbe);
  server.register(readinessProbe);

  // Real calls (phone and browser) need the Twilio settings.
  if (phoneEnabled(server.config)) {
    server.register(incomingCall);
    server.register(agentCall);
    server.register(interceptWS);
    server.register(web);
    // Rep panel: calls out and in, English until the rep taps a language.
    if (panelEnabled(server.config)) server.register(panel);
  } else {
    // Demo only: send the home page to the demo.
    server.get('/', async (_req, reply) => reply.redirect('/demo'));
  }

  // Browser-only demo: no phone line, just an OpenAI key.
  if (server.config.DEMO_PASSWORD) server.register(demo);
}
