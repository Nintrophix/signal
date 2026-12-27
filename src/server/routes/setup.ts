/** Daily Kite login and phone-alert settings. */
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import type { Context } from '../context.js';
import { KiteAuthError } from '../kite/types.js';

const field = z.string().trim().min(1).max(256);
const TokenBody = z.object({ apiKey: field, accessToken: field });
const LoginBody = z.object({ apiKey: field, apiSecret: field });
const NtfyBody = z.object({
  enabled: z.boolean(),
  server: z.url({ protocol: /^https?$/ }).transform((s) => s.replace(/\/+$/, '')),
  topic: z.string().trim().regex(/^[-_A-Za-z0-9]{1,64}$/),
});

export const setupRoutes =
  (ctx: Context): FastifyPluginAsync =>
  async (app) => {
    app.post('/api/kite/token', async (req, reply) => {
      const b = TokenBody.safeParse(req.body);
      if (!b.success) return reply.code(400).send({ error: 'Enter both the API key and the access token.' });
      try {
        await ctx.kite.useToken(b.data.apiKey, b.data.accessToken);
      } catch (e) {
        if (e instanceof KiteAuthError) return reply.code(400).send({ error: 'Kite rejected this key and token. Tokens change every day, so check you have today’s.' });
        return reply.code(502).send({ error: e instanceof Error ? e.message : 'Kite could not be reached.' });
      }
      void ctx.catchUp();
      return { ok: true };
    });

    app.post('/api/kite/login', async (req, reply) => {
      const b = LoginBody.safeParse(req.body);
      if (!b.success) return reply.code(400).send({ error: 'Enter both the API key and the API secret.' });
      return { url: ctx.kite.beginLogin(b.data.apiKey, b.data.apiSecret) };
    });

    // Kite sends the browser back here after login (the app's Redirect URL).
    app.get('/kite/callback', async (req, reply) => {
      const q = req.query as { status?: string; request_token?: string; state?: string };
      if (q.status !== 'success' || !q.request_token) return reply.redirect('/setup?kite=denied');
      try {
        if (!(await ctx.kite.finishLogin(q.state ?? '', q.request_token))) return reply.redirect('/setup?kite=stale');
      } catch (e) {
        req.log.warn({ err: e instanceof Error ? e.message : 'unknown' }, 'kite login failed');
        return reply.redirect('/setup?kite=error');
      }
      void ctx.catchUp();
      return reply.redirect('/setup?kite=ok');
    });

    app.get('/api/alerts', async () => ({ ...ctx.alerts.settings(), recent: ctx.alerts.recent() }));

    app.put('/api/alerts', async (req, reply) => {
      const b = NtfyBody.safeParse(req.body);
      if (!b.success) return reply.code(400).send({ error: 'Check the server address, and use only letters, numbers, - and _ in the topic.' });
      ctx.alerts.update(b.data);
      return { ok: true };
    });

    app.post('/api/alerts/test', async (_req, reply) => {
      try {
        await ctx.alerts.test();
        return { ok: true };
      } catch (e) {
        return reply.code(502).send({ error: e instanceof Error ? e.message : 'Sending failed.' });
      }
    });
  };
