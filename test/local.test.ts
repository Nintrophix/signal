/**
 * End-to-end on localhost: the real Kite SDK adapter against a fake Kite
 * server, and real HTTP alerts against a fake ntfy server.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app.js';
import { loadConfig, type Timeframe } from '../src/server/config.js';
import { createContext, type Context } from '../src/server/context.js';
import { openDb, type DB } from '../src/server/db/client.js';
import { alerts, evaluations, signals } from '../src/server/db/schema.js';
import { MockKiteClient } from '../src/server/kite/mock.js';
import { RealKiteClient } from '../src/server/kite/real.js';
import { istToTs, kiteDateTime } from '../src/server/time.js';

const DAY = '2026-11-11';
const at = (h: number, m: number, s = 0) => istToTs(DAY, h * 60 + m) + s;

let now: number;
let db: DB;
let ctx: Context;
let servers: http.Server[];
let validToken: string;
/** Candles starting at or after this are "not published yet". */
let publishedUntil: number;
let ntfy: Array<Record<string, unknown>>;
let ntfyStatus: number;

const listen = (h: http.RequestListener) =>
  new Promise<string>((res) => {
    const s = http.createServer(h).listen(0, '127.0.0.1', () => res(`http://127.0.0.1:${(s.address() as AddressInfo).port}`));
    servers.push(s);
  });
const body = async (req: http.IncomingMessage) => {
  let b = '';
  for await (const c of req) b += String(c);
  return b;
};

async function fakeKite(): Promise<string> {
  const market = new MockKiteClient(() => now);
  const json = (res: http.ServerResponse, code: number, data: unknown) =>
    res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(data));
  return listen(async (req, res) => {
    const url = new URL(req.url!, 'http://x');
    if (url.pathname === '/session/token') {
      const p = new URLSearchParams(await body(req));
      if (p.get('request_token') !== 'req-1') return json(res, 403, { status: 'error', message: 'bad', error_type: 'TokenException' });
      return json(res, 200, { status: 'success', data: { user_id: 'AB1234', access_token: validToken } });
    }
    if (req.headers.authorization !== `token key1:${validToken}`) {
      return json(res, 403, { status: 'error', message: 'Incorrect `api_key` or `access_token`.', error_type: 'TokenException' });
    }
    if (url.pathname === '/user/profile') return json(res, 200, { status: 'success', data: { user_id: 'AB1234' } });
    if (url.pathname === '/instruments/NFO') {
      const rows = (await market.niftyOptions()).map((i) => `${i.token},1,${i.tradingsymbol},NIFTY,0,${i.expiry},${i.strike},0.05,75,${i.type},NFO-OPT,NFO`);
      const head = 'instrument_token,exchange_token,tradingsymbol,name,last_price,expiry,strike,tick_size,lot_size,instrument_type,segment,exchange';
      return res.writeHead(200, { 'content-type': 'text/csv' }).end([head, ...rows].join('\n'));
    }
    const m = /^\/instruments\/historical\/(\d+)\/(\w+)$/.exec(url.pathname);
    if (m) {
      const ts = (k: string) => Date.parse(`${url.searchParams.get(k)!.replace(' ', 'T')}+05:30`) / 1000;
      const cs = await market.historical(Number(m[1]), m[2] as Timeframe, ts('from'), ts('to'));
      const candles = cs
        .filter((c) => c.ts < publishedUntil)
        .map((c) => [`${kiteDateTime(c.ts).replace(' ', 'T')}+0530`, c.o, c.h, c.l, c.c, c.v]);
      return json(res, 200, { status: 'success', data: { candles } });
    }
    json(res, 404, {});
  });
}

const row = (ts: number, direction: 'bullish' | 'bearish', prev = 'PPCC') => ({
  ts, timeframe: '15minute', expiry: '2026-11-17', spot: 22515, ceStrike: 22500, peStrike: 22550,
  ceLow: 102, ceHigh: 202, peLow: 85, peHigh: 165, pattern: direction === 'bullish' ? 'CPCP' : 'PCPC', prevPattern: prev,
  direction, signalValue: 133.5, rule: 'average', diff: 63, formula: '', sorted: '[]',
});

beforeEach(async () => {
  servers = [];
  ntfy = [];
  ntfyStatus = 200;
  validToken = 'tok-today';
  publishedUntil = Infinity;
  now = at(16, 0);
  db = openDb(':memory:');
  const config = loadConfig({ NODE_ENV: 'test' });
  ctx = createContext(config, { db, client: new RealKiteClient(await fakeKite(), 1000), clock: () => now });
  const server = await listen(async (req, res) => {
    ntfy.push(JSON.parse(await body(req)) as Record<string, unknown>);
    res.writeHead(ntfyStatus).end('{}');
  });
  ctx.alerts.update({ enabled: true, server, topic: 'test-topic' });
});
afterEach(async () => {
  while (ctx.backfill.state.running || ctx.live.state.running) await new Promise((r) => setTimeout(r, 20));
  servers.forEach((s) => s.close());
  db.$client.close();
});

describe('daily Kite key', () => {
  it('is live by default and starts disconnected', () => {
    expect(ctx.config.KITE_MODE).toBe('live');
    expect(ctx.kite.current().status).toBe('disconnected');
  });

  it('accepts a good token, loads candles through the real SDK, and survives a restart', async () => {
    now = at(10, 20);
    await ctx.kite.useToken('key1', 'tok-today');
    await ctx.live.runOnce();
    expect(ctx.live.state.lastError).toBeNull();
    expect(db.select().from(evaluations).all()).toHaveLength(4);
    const again = createContext(ctx.config, { db, client: new RealKiteClient(), clock: () => now });
    expect(again.kite.current().status).toBe('connected');
  });

  it('rejects a bad token and keeps the working one', async () => {
    await ctx.kite.useToken('key1', 'tok-today');
    await expect(ctx.kite.useToken('key1', 'wrong')).rejects.toThrow();
    await expect(ctx.client.profile()).resolves.toEqual({ kiteUserId: 'AB1234' });
  });

  it('asks for a new key after 06:00 IST, or as soon as Kite rejects the token', async () => {
    await ctx.kite.useToken('key1', 'tok-today');
    now = at(24 + 6, 1);
    expect(ctx.kite.current()).toMatchObject({ status: 'expired', apiKey: 'key1' });
    now = at(12, 0);
    await ctx.kite.useToken('key1', 'tok-today');
    validToken = 'tok-other';
    await ctx.live.runOnce();
    expect(ctx.kite.current().status).toBe('expired');
  });
});

describe('local server', () => {
  it('needs no login, but refuses other websites and hosts', async () => {
    const app = await buildApp(ctx, 'does-not-exist');
    const local = { host: 'localhost:8080' };
    expect((await app.inject({ url: '/api/status', headers: local })).statusCode).toBe(200);
    expect((await app.inject({ url: '/api/status', headers: { host: 'evil.example' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/alerts/test', headers: { ...local, origin: 'https://evil.example' } })).statusCode).toBe(403);
    expect(ntfy).toHaveLength(0);
    await app.close();
  });

  it('logs in with key + secret through the Kite callback, once', async () => {
    const app = await buildApp(ctx, 'does-not-exist');
    const headers = { host: 'localhost:8080' };
    const r = await app.inject({ method: 'POST', url: '/api/kite/login', headers, payload: { apiKey: 'key1', apiSecret: 's' } });
    const login = new URL(r.json<{ url: string }>().url);
    expect(login.origin).toBe('https://kite.zerodha.com');
    const cb = `/kite/callback?status=success&request_token=req-1&${login.searchParams.get('redirect_params')}`;
    expect((await app.inject({ url: cb, headers })).headers.location).toBe('/setup?kite=ok');
    expect(ctx.kite.current().status).toBe('connected');
    expect((await app.inject({ url: cb, headers })).headers.location).toBe('/setup?kite=stale');
    await app.close();
  });
});

describe('phone alerts', () => {
  it('sends each fresh flip once, with the details', async () => {
    db.insert(signals).values(row(at(14, 0), 'bullish')).run();
    now = at(14, 15, 9);
    expect(await ctx.alerts.dispatch()).toBe(1);
    expect(await ctx.alerts.dispatch()).toBe(0);
    expect(ntfy).toEqual([
      {
        topic: 'test-topic',
        title: 'Nifty BULLISH · CPCP',
        message: 'Signal value 133.50\nNifty 22,515.00 · 22500 CE / 22550 PE\nPPCC → CPCP · candle 14:00–14:15 IST',
        tags: ['chart_with_upwards_trend'],
        priority: 4,
      },
    ]);
  });

  it('never sends old signals from a backfill or late start', async () => {
    db.insert(signals).values(row(at(10, 0), 'bullish')).run();
    now = at(14, 15, 9);
    expect(await ctx.alerts.dispatch()).toBe(0);
  });

  it('retries after a failure', async () => {
    db.insert(signals).values(row(at(14, 0), 'bearish', 'CCPP')).run();
    now = at(14, 15, 9);
    ntfyStatus = 500;
    expect(await ctx.alerts.dispatch()).toBe(0);
    expect(db.select().from(alerts).get()).toMatchObject({ status: 'failed', attempts: 1 });
    ntfyStatus = 200;
    now += 31;
    expect(await ctx.alerts.dispatch()).toBe(1);
    expect(db.select().from(alerts).get()).toMatchObject({ status: 'sent', attempts: 2 });
  });

  it('sends nothing when switched off', async () => {
    ctx.alerts.update({ ...ctx.alerts.settings(), enabled: false });
    db.insert(signals).values(row(at(14, 0), 'bullish')).run();
    now = at(14, 15, 9);
    expect(await ctx.alerts.dispatch()).toBe(0);
  });

  it('a whole trading day: every flip reaches the phone right after its candle', async () => {
    now = at(9, 20);
    await ctx.kite.useToken('key1', 'tok-today');
    for (let t = at(9, 30, 8); t <= at(15, 30, 8); t += 900) {
      now = t;
      await ctx.live.runOnce();
      await ctx.alerts.dispatch();
    }
    const stored = db.select().from(signals).all();
    expect(stored.length).toBeGreaterThan(0);
    expect(ntfy.map((n) => n.title)).toEqual(stored.map((s) => `Nifty ${s.direction.toUpperCase()} · ${s.pattern}`));
  }, 60_000);

  it('notices when Kite has not published the latest candle yet', async () => {
    now = at(10, 15, 8);
    publishedUntil = at(10, 0);
    await ctx.kite.useToken('key1', 'tok-today');
    expect((await ctx.processor.processDay(DAY, '15minute')).upToDate).toBe(false);
    publishedUntil = Infinity;
    expect((await ctx.processor.processDay(DAY, '15minute')).upToDate).toBe(true);
  });
});
