import type { Config } from './config.js';
import { openDb, type DB } from './db/client.js';
import { MockKiteClient } from './kite/mock.js';
import { RealKiteClient } from './kite/real.js';
import type { MarketDataClient } from './kite/types.js';
import { AlertService } from './services/alerts.js';
import { BackfillJob } from './services/backfill.js';
import { KiteSession } from './services/kiteSession.js';
import { LiveRunner } from './services/live.js';
import { Processor } from './services/processor.js';
import { addDays, istDate, nowS } from './time.js';

type Log = { info: (o: object, m?: string) => void; warn: (o: object, m?: string) => void };
const silent: Log = { info: () => {}, warn: () => {} };

export type Context = ReturnType<typeof createContext>;

export function createContext(config: Config, opts: { db?: DB; client?: MarketDataClient; log?: Log; clock?: () => number } = {}) {
  const clock = opts.clock ?? nowS;
  const db = opts.db ?? openDb(config.databasePath);
  const client = opts.client ?? (config.KITE_MODE === 'live' ? new RealKiteClient() : new MockKiteClient(clock));
  const kite = new KiteSession(db, client, clock);
  const processor = new Processor(db, client, clock, () => kite.markExpired());
  const live = new LiveRunner(processor, kite, config.TIMEFRAME, opts.log ?? silent, clock);
  const backfill = new BackfillJob(processor, kite);
  const alerts = new AlertService(db, config.TIMEFRAME, client.mode, clock);
  kite.restore();

  /** Today first (so alerts aren't delayed), then replay the last week for the chart. */
  const catchUp = async () => {
    if (!kite.isConnected()) return;
    await live.runOnce();
    const today = istDate(clock());
    await backfill.start(addDays(today, -7), today, config.TIMEFRAME);
  };

  return { config, db, client, kite, processor, live, backfill, alerts, catchUp };
}
