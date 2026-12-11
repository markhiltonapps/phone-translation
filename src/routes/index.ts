import type { FastifyInstance } from 'fastify';

import livenessProbe from './live';
import readinessProbe from './ready';
import incomingCall from './incoming-call';
import agentCall from './agent-call';
import interceptWS from './intercept';
import web from './web';

export default async function routes(server: FastifyInstance) {
  server.register(livenessProbe);
  server.register(readinessProbe);
  server.register(incomingCall);
  server.register(agentCall);
  server.register(interceptWS);
  server.register(web);
}
