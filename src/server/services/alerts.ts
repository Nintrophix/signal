/**
 * Phone alerts through ntfy. The condition is the app's existing signal rule:
 * one alert per stored signal, i.e. per bullish/bearish flip on a candle close.
 */
import { randomBytes } from 'node:crypto';
import { and, asc, desc, eq, gte, isNull, lte, ne, or, sql } from 'drizzle-orm';
import { TF_SECONDS, type Timeframe } from '../config.js';
import type { DB } from '../db/client.js';
import { alerts, signals, type SignalRow } from '../db/schema.js';
import { IST_OFFSET_S, nowS } from '../time.js';
import { getSetting, setSetting } from './settings.js';

export interface NtfySettings {
  enabled: boolean;
  server: string;
  topic: string;
}

export interface NtfyMessage {
  title: string;
  message: string;
  tags: string[];
  priority: number;
}

const KEY = 'ntfy';
const CHECK_MS = 5_000;
const RETRY_S = 30;

const hhmm = (ts: number) => new Date((ts + IST_OFFSET_S) * 1000).toISOString().slice(11, 16);
const price = (n: number) => n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function formatSignal(s: SignalRow): NtfyMessage {
  const bull = s.direction === 'bullish';
  const close = s.ts + TF_SECONDS[s.timeframe as Timeframe];
  const lines = [
    ...(s.signalValue === null ? [] : [`Signal value ${price(s.signalValue)}`]),
    `Nifty ${price(s.spot)} · ${s.ceStrike} CE / ${s.peStrike} PE`,
    `${s.prevPattern} → ${s.pattern} · candle ${hhmm(s.ts)}–${hhmm(close)} IST`,
  ];
  return {
    title: `Nifty ${bull ? 'BULLISH' : 'BEARISH'} · ${s.pattern}`,
    message: lines.join('\n'),
    tags: [bull ? 'chart_with_upwards_trend' : 'chart_with_downwards_trend'],
    priority: 4,
  };
}

export async function sendNtfy(cfg: NtfySettings, msg: NtfyMessage): Promise<void> {
  let res: Response;
  try {
    // JSON publishing: POST to the server root with the topic in the body.
    res = await fetch(cfg.server, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ topic: cfg.topic, ...msg }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (e) {
    throw new Error(`Could not reach ${cfg.server}`, { cause: e });
  }
  if (!res.ok) throw new Error(`ntfy answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
}

export class AlertService {
  private timer: NodeJS.Timeout | null = null;
  private busy = false;

  constructor(
    private readonly db: DB,
    private readonly tf: Timeframe,
    private readonly mode: 'live' | 'mock',
    private readonly clock: () => number = nowS,
  ) {}

  settings(): NtfySettings {
    const saved = getSetting<NtfySettings>(this.db, KEY);
    if (saved) return saved;
    // On ntfy.sh anyone who knows a topic can read it, so start with an unguessable one.
    const fresh = { enabled: true, server: 'https://ntfy.sh', topic: `nifty-${randomBytes(8).toString('hex')}` };
    setSetting(this.db, KEY, fresh);
    return fresh;
  }

  update(s: NtfySettings): void {
    setSetting(this.db, KEY, s);
  }

  recent() {
    return this.db
      .select({ signalId: alerts.signalId, status: alerts.status, error: alerts.error, updatedAt: alerts.updatedAt, pattern: signals.pattern, direction: signals.direction })
      .from(alerts)
      .innerJoin(signals, eq(signals.id, alerts.signalId))
      .orderBy(desc(alerts.updatedAt), desc(alerts.signalId))
      .limit(5)
      .all();
  }

  test(): Promise<void> {
    return sendNtfy(this.settings(), {
      title: 'Signal test alert',
      message: 'Phone alerts are working.',
      tags: ['white_check_mark'],
      priority: 4,
    });
  }

  start(): void {
    this.timer = setInterval(() => void this.dispatch(), CHECK_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /**
   * Push every fresh signal that hasn't been delivered yet. "Fresh" means its
   * candle closed within the last candle length, so backfills and late starts
   * never flood the phone with old signals. Failures retry while still fresh.
   */
  async dispatch(): Promise<number> {
    if (this.busy || this.mode === 'mock') return 0;
    const cfg = this.settings();
    if (!cfg.enabled) return 0;
    this.busy = true;
    let sent = 0;
    try {
      const now = this.clock();
      const tfs = TF_SECONDS[this.tf];
      const maxAge = Math.max(tfs, 300);
      const due = this.db
        .select({ signal: signals })
        .from(signals)
        .leftJoin(alerts, eq(alerts.signalId, signals.id))
        .where(
          and(
            eq(signals.timeframe, this.tf),
            gte(signals.ts, now - tfs - maxAge),
            or(isNull(alerts.signalId), and(ne(alerts.status, 'sent'), lte(alerts.updatedAt, now - RETRY_S))),
          ),
        )
        .orderBy(asc(signals.ts))
        .all();
      for (const { signal } of due) {
        let error: string | null = null;
        try {
          await sendNtfy(cfg, formatSignal(signal));
          sent++;
        } catch (e) {
          error = e instanceof Error ? e.message : String(e);
        }
        const status = error ? ('failed' as const) : ('sent' as const);
        this.db
          .insert(alerts)
          .values({ signalId: signal.id, status, error, updatedAt: now })
          .onConflictDoUpdate({ target: alerts.signalId, set: { status, error, updatedAt: now, attempts: sql`${alerts.attempts} + 1` } })
          .run();
      }
    } finally {
      this.busy = false;
    }
    return sent;
  }
}
