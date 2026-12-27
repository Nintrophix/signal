import { randomBytes } from 'node:crypto';
import type { DB } from '../db/client.js';
import type { MarketDataClient } from '../kite/types.js';
import { nextKiteExpiry, nowS } from '../time.js';
import { getSetting, setSetting } from './settings.js';

export type KiteStatus = 'connected' | 'expired' | 'disconnected';

interface Stored {
  apiKey: string;
  accessToken: string | null;
  connectedAt: number;
  expiresAt: number;
}

const KEY = 'kite';

/**
 * Today's Kite login. The API key is remembered to pre-fill the form; the
 * access token is kept (in the local database) until Kite's 06:00 IST expiry
 * so a restart during the day doesn't need a new login. The API secret is
 * only held in memory while a login is in progress.
 */
export class KiteSession {
  private status: KiteStatus = 'disconnected';
  private stored: Stored | null = null;
  private pending: { state: string; apiKey: string; apiSecret: string } | null = null;

  constructor(
    private readonly db: DB,
    private readonly client: MarketDataClient,
    private readonly clock: () => number = nowS,
  ) {}

  /** Restore today's login on boot. */
  restore(): void {
    if (this.client.mode === 'mock') {
      this.status = 'connected';
      return;
    }
    this.stored = getSetting<Stored>(this.db, KEY);
    if (!this.stored) return;
    if (!this.stored.accessToken || this.stored.expiresAt <= this.clock()) {
      this.status = 'expired';
      return;
    }
    this.client.setCredentials(this.stored.apiKey, this.stored.accessToken);
    this.status = 'connected';
  }

  current() {
    if (this.status === 'connected' && this.stored && this.stored.expiresAt <= this.clock()) this.markExpired();
    const on = this.status === 'connected';
    return {
      status: this.status,
      mode: this.client.mode,
      apiKey: this.stored?.apiKey ?? '',
      connectedAt: on ? (this.stored?.connectedAt ?? null) : null,
      expiresAt: on ? (this.stored?.expiresAt ?? null) : null,
    };
  }

  isConnected(): boolean {
    return this.current().status === 'connected';
  }

  /** Use a ready-made access token. It is checked with Kite before being kept. */
  async useToken(apiKey: string, accessToken: string): Promise<void> {
    this.client.setCredentials(apiKey, accessToken);
    try {
      await this.client.profile();
    } catch (e) {
      // Put back whatever was working before.
      const prev = this.status === 'connected' ? this.stored : null;
      this.client.setCredentials(prev?.apiKey ?? '', prev?.accessToken ?? null);
      throw e;
    }
    this.save(apiKey, accessToken);
  }

  /** Step 1 of the Kite login: remember key + secret, return the login URL. */
  beginLogin(apiKey: string, apiSecret: string): string {
    const state = randomBytes(12).toString('hex');
    this.pending = { state, apiKey, apiSecret };
    return this.client.loginUrl(apiKey, state);
  }

  /** Step 2: Kite sent the browser back. Returns false for a stale login. */
  async finishLogin(state: string, requestToken: string): Promise<boolean> {
    const p = this.pending;
    if (!p || p.state !== state) return false;
    this.pending = null;
    const token = await this.client.createSession(p.apiKey, p.apiSecret, requestToken);
    this.client.setCredentials(p.apiKey, token);
    this.save(p.apiKey, token);
    return true;
  }

  /** Called when Kite rejects the token. */
  markExpired(): void {
    if (this.status !== 'connected') return;
    this.status = 'expired';
    if (this.stored) {
      this.stored = { ...this.stored, accessToken: null };
      setSetting(this.db, KEY, this.stored);
      this.client.setCredentials(this.stored.apiKey, null);
    }
  }

  private save(apiKey: string, accessToken: string): void {
    const now = this.clock();
    this.stored = { apiKey, accessToken, connectedAt: now, expiresAt: nextKiteExpiry(now) };
    setSetting(this.db, KEY, this.stored);
    this.status = 'connected';
  }
}
