import { exec } from 'node:child_process';
import type { FastifyBaseLogger } from 'fastify';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { createContext } from './context.js';
import { scheduleBackups } from './services/backup.js';

const config = loadConfig();
const logRef: { log?: FastifyBaseLogger } = {};
const ctx = createContext(config, {
  log: { info: (o, m) => logRef.log?.info(o, m), warn: (o, m) => logRef.log?.warn(o, m) },
});
const app = await buildApp(ctx);
logRef.log = app.log;

// 'localhost' only: there is no login, so the app must never listen on the network.
await app.listen({ host: 'localhost', port: config.PORT });
const url = `http://localhost:${config.PORT}`;
console.log(`\n  Signal is running at ${url}  (${config.KITE_MODE === 'mock' ? 'demo data' : 'live Kite data'})\n  Keep this window open. Press Ctrl+C to stop.\n`);
if (process.env.OPEN_BROWSER === '1' && process.platform === 'win32') exec(`start "" ${url}`);

ctx.alerts.start();
if (config.LIVE_ENABLED) ctx.live.start();
if (config.BACKUP_ENABLED && config.KITE_MODE === 'live') {
  scheduleBackups(ctx.db, config.BACKUP_DIR ?? `${config.DATA_DIR}/backups`, config.BACKUP_KEEP, (m) => app.log.info(m));
}
void ctx.catchUp();

const shutdown = async () => {
  ctx.live.stop();
  ctx.alerts.stop();
  await app.close();
  ctx.db.$client.close();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
