import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

export const TIMEFRAMES = ['minute', '3minute', '5minute', '10minute', '15minute', '30minute', '60minute'] as const;
export type Timeframe = (typeof TIMEFRAMES)[number];

export const TF_SECONDS: Record<Timeframe, number> = {
  minute: 60,
  '3minute': 180,
  '5minute': 300,
  '10minute': 600,
  '15minute': 900,
  '30minute': 1800,
  '60minute': 3600,
};

const bool = (def: boolean) =>
  z
    .enum(['true', 'false', '1', '0'])
    .optional()
    .transform((v) => (v === undefined ? def : v === 'true' || v === '1'));

const schema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().positive().default(8080),
  DATA_DIR: z.string().default('./data'),
  DATABASE_PATH: z.string().optional(),
  /** live = real Kite data. mock = made-up demo market (its signals never reach the phone). */
  KITE_MODE: z.enum(['live', 'mock']).default('live'),
  TIMEFRAME: z.enum(TIMEFRAMES).default('15minute'),
  LIVE_ENABLED: bool(true),
  BACKUP_DIR: z.string().optional(),
  BACKUP_KEEP: z.coerce.number().int().min(1).default(14),
  BACKUP_ENABLED: bool(true),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
});

export type Config = z.infer<typeof schema> & { databasePath: string };

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // Load ./.env if present. Everything has a default, so the file is optional.
  if (env === process.env && fs.existsSync('.env')) process.loadEnvFile('.env');
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid configuration: ${msg}`);
  }
  const c = parsed.data;
  // Demo and real data live in separate files so mock signals never mix with real ones.
  return { ...c, databasePath: c.DATABASE_PATH ?? path.join(c.DATA_DIR, c.KITE_MODE === 'mock' ? 'demo.db' : 'live.db') };
}
