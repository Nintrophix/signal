import fs from 'node:fs';
import path from 'node:path';
import fastifyStatic from '@fastify/static';
import Fastify from 'fastify';
import type { Context } from './context.js';
import { apiRoutes } from './routes/api.js';
import { setupRoutes } from './routes/setup.js';

const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]']);
const isLocal = (url: string) => {
  try {
    return LOCAL.has(new URL(url).hostname);
  } catch {
    return false;
  }
};

export async function buildApp(ctx: Context, clientDir = path.resolve('dist/client/app')) {
  const app = Fastify({
    bodyLimit: 32 * 1024,
    logger:
      ctx.config.NODE_ENV === 'test'
        ? false
        : {
            level: ctx.config.LOG_LEVEL,
            // Query strings can carry Kite request tokens, so leave them out of the log.
            serializers: { req: (req) => ({ method: req.method, url: req.url.split('?')[0] }) },
          },
  });

  // There is no login, so make sure only this computer's own pages can talk to
  // the app: other websites open in the browser could otherwise call localhost.
  app.addHook('onRequest', async (req, reply) => {
    const origin = req.headers.origin;
    if (!isLocal(`http://${req.headers.host}`) || (origin !== undefined && !isLocal(origin))) {
      return reply.code(403).send({ error: 'local use only' });
    }
    reply.header('Cache-Control', 'no-store');
  });

  const index = path.join(clientDir, 'index.html');
  for (const p of ['/', '/setup']) {
    app.get(p, async (_req, reply) => {
      if (!fs.existsSync(index)) return reply.code(503).type('text/plain').send('Client not built. Run npm run build:client.');
      return reply.type('text/html; charset=utf-8').send(fs.readFileSync(index, 'utf8'));
    });
  }
  if (fs.existsSync(path.join(clientDir, 'assets'))) {
    await app.register(fastifyStatic, { root: path.join(clientDir, 'assets'), prefix: '/assets/', index: false });
  }

  await app.register(apiRoutes(ctx));
  await app.register(setupRoutes(ctx));

  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    const status = err.statusCode && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
    if (status >= 500) req.log.error({ err: err.message }, 'request failed');
    reply.code(status).send({ error: err.message });
  });
  return app;
}
