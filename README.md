# Signal

A Nifty options chart that runs on your own computer and sends bullish/bearish flips to your phone through [ntfy](https://ntfy.sh). There is no login and nothing is hosted. It only reads market data: it never places, modifies or cancels orders, and a test fails if order code is ever added.

> Personal analysis tool. Not financial advice.

## Start it

You need Node 22 or newer. Double-click `start.cmd`, or run:

```bash
npm install
```

```bash
npm start
```

Then open http://localhost:8080. Keep the window open, and the computer awake, during market hours: alerts are sent from this computer.

A small local program is needed because Kite doesn't allow its API to be called directly from a web page.

## One-time setup

1. **Kite app.** At https://developers.kite.trade, open your Connect app (it needs historical data) and set the redirect URL to `http://localhost:8080/kite/callback`.
2. **Phone.** Install the ntfy app. In Signal, open **Setup**, copy the topic, and subscribe to it in the ntfy app. Press **Send a test alert** to check.

## Every trading day

Open **Setup** and either:

- enter the **API key and API secret**, then log in at Kite, or
- enter the **API key and today's access token**, if you already have one.

Kite needs the second value as well: an API key alone doesn't give access to data. The API key is remembered. The access token is stored unencrypted in `data/live.db` and in the daily copies in `data/backups`, and Kite ends it around 06:00 IST. The secret is never saved.

## When you get an alert

An alert is sent when a signal fires. On each candle close (15 minutes by default):

1. Pick the strikes from the Nifty close: call = nearest 50 at or below, put = nearest 50 at or above, nearest expiry.
2. Sort the call's low and high and the put's low and high from lowest to highest, and label each C or P.
3. **CCPP** and **CPCP** are bullish. **PPCC** and **PCPC** are bearish.
4. If the direction changed since the last bullish or bearish candle, a signal fires.

CPCP and PCPC also carry a signal value: the average of the two middle prices. CPPC and PCCP (one range inside the other) are neutral and never fire. Equal prices sort C before P, then low before high. The rule settings are in `src/server/signal/config.ts`.

Alerts go out about 10 seconds after the candle closes, or a little later if Kite publishes the candle late. Each signal is sent once and retried if ntfy can't be reached. Signals older than one candle are never sent, so starting late or replaying history doesn't flood your phone.

On the public ntfy.sh server, anyone who knows your topic name can read the alerts. Signal starts you with a random one.

## Good to know

- **Demo data:** set `KITE_MODE=mock` in `.env`. Demo signals are kept in `data/demo.db` and are never sent to your phone.
- **Real data** is in `data/live.db`, with a daily copy in `data/backups` (the last 14 are kept). `data/signal.db` is from the old version, is no longer used, and holds only demo data.
- **History:** Kite only serves candles for contracts that are still listed.
- **Local only:** the app listens on `localhost` and refuses requests from other websites. Don't put it on a server; it has no login.

## For development

| Command | What it does |
|---|---|
| `npm run dev` | rebuild and restart on changes |
| `npm run check` | lint, typecheck and tests |
| `npm run backfill -- 2026-11-02 2026-11-13` | replay a date range |
| `npm run db:backup` | back up now |
