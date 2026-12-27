import '../shared/tokens.css';
import './styles.css';
import { applyStoredTheme, toggleTheme } from '../shared/theme.js';
import { api, type Meta, type Signal, type Status } from './api.js';
import { SignalChart } from './chart.js';
import { addDays, el, fmtDateTime, fmtDay, tfLabel, todayIst } from './format.js';
import { SignalPanel } from './panel.js';
import { renderTable } from './table.js';

applyStoredTheme();

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

interface State {
  meta: Meta | null;
  status: Status | null;
  from: string;
  to: string;
  tf: string;
  expiry: string;
  pattern: string;
  direction: string;
  signals: Signal[];
  /** Changes whenever new candles have been processed. */
  dataKey: string;
}

const url = new URL(location.href);
const state: State = {
  meta: null,
  status: null,
  to: url.searchParams.get('to') ?? todayIst(),
  from: url.searchParams.get('from') ?? addDays(todayIst(), -4),
  tf: url.searchParams.get('tf') ?? '',
  expiry: url.searchParams.get('expiry') ?? '',
  pattern: url.searchParams.get('pattern') ?? '',
  direction: url.searchParams.get('direction') ?? '',
  signals: [],
  dataKey: '',
};

let chart: SignalChart | null = null;
let panel: SignalPanel;

async function boot() {
  panel = new SignalPanel($('panel'));
  panel.onNavigate = (d) => step(d);

  $('theme').addEventListener('click', () => toggleTheme());
  document.querySelectorAll<HTMLAnchorElement>('[data-route]').forEach((a) =>
    a.addEventListener('click', (e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey) return;
      e.preventDefault();
      history.pushState(null, '', a.getAttribute('href'));
      route();
    }),
  );
  window.addEventListener('popstate', route);

  const [meta, status] = await Promise.all([api.meta(), api.status()]);
  state.meta = meta;
  state.status = status;
  state.tf ||= meta.defaultTimeframe;
  state.dataKey = dataKey(status);
  // If there's no data in the default window yet but there is history, jump to it.
  if (!url.searchParams.has('to') && meta.lastDate && meta.lastDate < addDays(state.to, -4)) {
    state.to = meta.lastDate;
    state.from = addDays(meta.lastDate, -4);
  }

  renderStatus();
  initToolbar();
  await initSetup();
  route();
  setInterval(poll, 5_000);
  document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && void poll());
}

function route() {
  const isSetup = location.pathname === '/setup';
  $('view-chart').hidden = isSetup;
  $('view-setup').hidden = !isSetup;
  document.querySelectorAll<HTMLAnchorElement>('[data-route]').forEach((a) => {
    if (a.dataset.route === (isSetup ? '/setup' : '/')) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
  if (isSetup) {
    panel.close();
    renderSetup();
  } else {
    chart ??= new SignalChart($('chart'));
    chart.onSignalClick((s) => openSignal(s));
    void loadChart();
  }
}

// ── Toolbar ────────────────────────────────────────────────────────────────
function initToolbar() {
  const from = $<HTMLInputElement>('from');
  const to = $<HTMLInputElement>('to');
  const tf = $<HTMLSelectElement>('tf');
  const expiry = $<HTMLSelectElement>('expiry');
  const fp = $<HTMLSelectElement>('f-pattern');
  const fd = $<HTMLSelectElement>('f-direction');

  from.value = state.from;
  to.value = state.to;
  to.max = todayIst();
  from.max = todayIst();
  tf.replaceChildren(...(state.meta?.timeframes ?? [state.tf]).map((t) => el('option', { value: t, selected: t === state.tf }, tfLabel(t))));
  expiry.replaceChildren(
    el('option', { value: '' }, 'All'),
    ...(state.meta?.expiries ?? []).map((e) => el('option', { value: e, selected: e === state.expiry }, fmtDay(e))),
  );
  fp.value = state.pattern;
  fd.value = state.direction;

  const changed = () => {
    state.from = from.value || state.from;
    state.to = to.value || state.to;
    if (state.from > state.to) [state.from, state.to] = [state.to, state.from];
    state.tf = tf.value;
    state.expiry = expiry.value;
    state.pattern = fp.value;
    state.direction = fd.value;
    syncUrl();
    void loadChart();
  };
  for (const c of [from, to, tf, expiry, fp, fd]) c.addEventListener('change', changed);

  document.querySelectorAll<HTMLButtonElement>('[data-range]').forEach((b) =>
    b.addEventListener('click', () => {
      const days = Number(b.dataset.range);
      to.value = state.meta?.lastDate && state.meta.lastDate < todayIst() ? state.meta.lastDate : todayIst();
      from.value = addDays(to.value, -(days === 1 ? 0 : days - 1));
      changed();
    }),
  );
}

function syncUrl() {
  const u = new URL(location.href);
  for (const k of ['from', 'to', 'tf', 'expiry', 'pattern', 'direction'] as const) {
    const v = state[k];
    if (v) u.searchParams.set(k, v);
    else u.searchParams.delete(k);
  }
  history.replaceState(null, '', u);
}

// ── Data ───────────────────────────────────────────────────────────────────
let loadSeq = 0;
async function loadChart() {
  const seq = ++loadSeq;
  const range = { from: state.from, to: state.to, tf: state.tf };
  const filters = { ...range, expiry: state.expiry, pattern: state.pattern, direction: state.direction };
  $('chart').setAttribute('aria-busy', 'true');
  try {
    const [candles, evals, all, filtered] = await Promise.all([
      api.candles(range),
      api.evaluations(range),
      api.signals({ ...range, expiry: state.expiry }),
      api.signals(filters),
    ]);
    if (seq !== loadSeq) return;
    chart?.setData(candles, state.expiry ? evals.filter((e) => e.expiry === state.expiry) : evals, all);
    $('chart-empty').hidden = candles.length > 0;
    state.signals = filtered;
    $('count').textContent = filtered.length ? String(filtered.length) : '';
    renderTable($('rows'), filtered, panel.signal?.id ?? null, (s) => openSignal(s, true));
    ($('csv') as HTMLAnchorElement).href = api.csvUrl(filters);
  } catch (e) {
    showBanner(`Couldn't load data: ${e instanceof Error ? e.message : 'unknown error'}`);
  } finally {
    $('chart').removeAttribute('aria-busy');
  }
}

function openSignal(s: Signal, fromTable = false) {
  panel.show(s);
  if (fromTable) chart?.focus(s);
  document.querySelectorAll('#rows tr').forEach((tr) => tr.setAttribute('aria-selected', String((tr as HTMLElement).dataset.id === String(s.id))));
}

function step(dir: 1 | -1) {
  const list = [...state.signals].sort((a, b) => a.ts - b.ts);
  const cur = panel.signal;
  if (!cur || !list.length) return;
  const i = list.findIndex((s) => s.id === cur.id);
  const next = list[Math.min(list.length - 1, Math.max(0, i + dir))];
  if (next && next.id !== cur.id) {
    openSignal(next);
    chart?.focus(next);
  }
}

const dataKey = (s: Status) => `${s.lastEvaluation?.ts ?? 0}/${s.backfill.running ? '' : s.backfill.done}`;

async function poll() {
  try {
    const status = await api.status();
    state.status = status;
    renderStatus();
    if (location.pathname === '/setup') renderSetup();
    const key = dataKey(status);
    if (key !== state.dataKey) {
      state.dataKey = key;
      state.meta = await api.meta();
      if (location.pathname !== '/setup' && state.to >= todayIst()) void loadChart();
    }
  } catch {
    /* transient; next poll will retry */
  }
}

// ── Status / banner ────────────────────────────────────────────────────────
function renderStatus() {
  const s = state.status;
  if (!s) return;
  const k = s.kite;
  const node = $('kite-status');
  const label = k.status === 'connected' ? (k.mode === 'mock' ? 'Demo data' : 'Kite live') : k.status === 'expired' ? 'Kite expired' : 'Kite offline';
  node.replaceChildren(el('i', { class: `led ${k.status}`, 'aria-hidden': 'true' }), el('span', {}, label));
  node.title = s.live.lastResult ?? '';

  if (k.status !== 'connected') {
    showBanner(
      k.status === 'expired' ? 'Today’s Kite key is needed. The chart and alerts are paused.' : 'Enter your Kite key to start the chart and alerts.',
      location.pathname === '/setup' ? undefined : { href: '/setup', text: 'Enter key' },
    );
  } else if (s.live.lastError) {
    showBanner(`Live update failed: ${s.live.lastError}`);
  } else {
    hideBanner();
  }
}

function showBanner(msg: string, action?: { href: string; text: string }) {
  const b = $('banner');
  b.replaceChildren(el('span', {}, msg));
  if (action) b.append(el('a', { href: action.href }, `${action.text} →`));
  b.hidden = false;
}
const hideBanner = () => ($('banner').hidden = true);

// ── Setup view ─────────────────────────────────────────────────────────────
type KiteWay = 'login' | 'token';

function setMsg(id: string, text: string, bad = false) {
  $(id).textContent = text;
  $(id).classList.toggle('bad', bad);
}
const errText = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong.');

async function initSetup() {
  // Kite key form
  let way: KiteWay = 'login';
  const key = $<HTMLInputElement>('k-key');
  const second = $<HTMLInputElement>('k-second');
  const go = $<HTMLButtonElement>('k-go');
  key.value = state.status?.kite.apiKey ?? '';
  $('k-redirect').textContent = `${location.origin}/kite/callback`;
  const buttons = document.querySelectorAll<HTMLButtonElement>('[data-kite]');
  buttons.forEach((b) =>
    b.addEventListener('click', () => {
      way = b.dataset.kite as KiteWay;
      buttons.forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
      $('k-second-label').textContent = way === 'login' ? 'API secret' : 'Access token';
      go.textContent = way === 'login' ? 'Log in with Kite' : 'Connect';
      $('k-hint').hidden = way === 'token';
      second.value = '';
      setMsg('k-msg', '');
      second.focus();
    }),
  );
  $('kite-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    go.disabled = true;
    setMsg('k-msg', way === 'login' ? 'Opening Kite…' : 'Checking with Kite…');
    try {
      if (way === 'login') {
        location.href = (await api.kiteLogin(key.value, second.value)).url;
        return;
      }
      await api.kiteToken(key.value, second.value);
      second.value = '';
      setMsg('k-msg', 'Connected. Loading the last week of candles.');
      await poll();
    } catch (err) {
      setMsg('k-msg', errText(err), true);
    } finally {
      go.disabled = false;
    }
  });

  const result = new URLSearchParams(location.search).get('kite');
  if (result) {
    const msg: Record<string, string> = {
      ok: 'Connected. Loading the last week of candles.',
      stale: 'That login was out of date. Enter the secret and try again.',
      denied: 'Kite login was cancelled.',
      error: 'Kite rejected the login. Check the API key and secret, then try again.',
    };
    setMsg('k-msg', msg[result] ?? '', result !== 'ok');
    history.replaceState(null, '', '/setup');
  }

  // Phone alerts form
  const on = $<HTMLInputElement>('n-on');
  const topic = $<HTMLInputElement>('n-topic');
  const server = $<HTMLInputElement>('n-server');
  const a = await api.alerts();
  on.checked = a.enabled;
  topic.value = a.topic;
  server.value = a.server;
  const save = () => api.saveAlerts({ enabled: on.checked, topic: topic.value, server: server.value });
  $('ntfy-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await save();
      setMsg('n-msg', on.checked ? 'Saved. Alerts are on.' : 'Saved. Alerts are off.');
    } catch (err) {
      setMsg('n-msg', errText(err), true);
    }
  });
  const test = $<HTMLButtonElement>('n-test');
  test.addEventListener('click', async () => {
    test.disabled = true;
    setMsg('n-msg', 'Sending…');
    try {
      await save();
      await api.testAlert();
      setMsg('n-msg', 'Sent. It should be on your phone now.');
    } catch (err) {
      setMsg('n-msg', errText(err), true);
    } finally {
      test.disabled = false;
    }
  });
}

async function renderRecentAlerts() {
  const { recent } = await api.alerts();
  $('n-recent').replaceChildren(
    ...recent.map((r) =>
      el(
        'li',
        {},
        el('span', { class: 'num' }, fmtDateTime(r.updatedAt)),
        el('span', { class: `dir ${r.direction === 'bullish' ? 'bull' : 'bear'}` }, `${r.direction} ${r.pattern}`),
        el('span', { class: 'muted' }, r.status === 'sent' ? 'sent' : `failed: ${r.error ?? ''}`),
      ),
    ),
  );
}

let backfillInit = false;
function renderSetup() {
  const s = state.status;
  if (!s) return;
  const k = s.kite;
  void renderRecentAlerts().catch(() => undefined);

  const row = (a: string, b: Node | string) => [el('dt', {}, a), el('dd', {}, b)];
  $('kite-kv').replaceChildren(
    ...row('Status', el('span', { class: 'status' }, el('i', { class: `led ${k.status}`, 'aria-hidden': 'true' }), k.mode === 'mock' ? 'demo data (KITE_MODE=mock)' : k.status)),
    ...row('Good until', k.expiresAt ? el('span', { class: 'num' }, fmtDateTime(k.expiresAt)) : '—'),
    ...row('Next check', s.live.nextRunAt && k.status === 'connected' ? el('span', { class: 'num' }, fmtDateTime(s.live.nextRunAt)) : '—'),
    ...row('Last check', s.live.lastError ?? s.live.lastResult ?? '—'),
  );

  // Rules
  const d = s.rules.directions;
  const group = (dir: string) => Object.entries(d).filter(([, v]) => v === dir).map(([p]) => p).join(', ');
  $('rules').replaceChildren(
    el('li', {}, `Strikes: ITM CE = highest ${s.rules.strikeStep}-pt strike ≤ spot; ITM PE = lowest strike ≥ spot; nearest weekly expiry.`),
    el('li', {}, 'For each candle, sort CE low, CE high, PE low, PE high ascending and label each C or P. Ties: C before P, then low before high.'),
    el('li', {}, `Signal value (CPCP / PCPC only): if the two middle values differ by ≤ ${s.rules.threshold}, the cross value (${s.rules.crossValueMode}); otherwise their average.`),
    el('li', {}, `Bullish: ${group('bullish')}. Bearish: ${group('bearish')}. Neutral (ignored for triggers): ${group('neutral')}.`),
    el('li', {}, 'A signal fires when the group flips between bullish and bearish, evaluated on each candle close.'),
  );

  // Backfill form
  const bfFrom = $<HTMLInputElement>('bf-from');
  const bfTo = $<HTMLInputElement>('bf-to');
  const bfTf = $<HTMLSelectElement>('bf-tf');
  const go = $<HTMLButtonElement>('bf-go');
  if (!backfillInit) {
    backfillInit = true;
    bfTo.value = todayIst();
    bfFrom.value = addDays(todayIst(), -14);
    bfTo.max = bfFrom.max = todayIst();
    bfTf.replaceChildren(
      ...['5minute', '15minute', '30minute', '60minute'].map((t) => el('option', { value: t, selected: t === s.timeframe }, tfLabel(t))),
    );
    $('backfill').addEventListener('submit', async (e) => {
      e.preventDefault();
      go.disabled = true;
      try {
        await api.backfill(bfFrom.value, bfTo.value, bfTf.value);
        await poll();
      } catch (err) {
        showBanner(`Backfill: ${err instanceof Error ? err.message : 'failed'}`);
      } finally {
        go.disabled = false;
      }
    });
  }
  go.disabled = s.backfill.running || k.status !== 'connected';

  const b = s.backfill;
  const prog = $('bf-progress');
  if (b.total) {
    prog.hidden = false;
    const pct = Math.round((b.done / b.total) * 100);
    (prog.querySelector('.bar i') as HTMLElement).style.width = `${pct}%`;
    $('bf-text').textContent = b.running
      ? `${b.from} → ${b.to} · ${b.done}/${b.total} days · ${b.newSignals} new signal(s)`
      : b.lastError
        ? `Stopped: ${b.lastError}`
        : `Done: ${b.from} → ${b.to} · ${b.total} trading days · ${b.newSignals} new signal(s)`;
  }
}



void boot().catch(() => showBanner('Could not load. Is Signal still running? Refresh to try again.'));
