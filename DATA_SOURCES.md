# Where prices come from, and what to do when they stop loading

## What went wrong
The app gets Yahoo Finance prices through free public "CORS proxies". Both have died:
- **corsproxy.io** now answers 403 to everything unless you pay (free only works on localhost).
- **allorigins.win** has been timing out for months.

With no working proxy, no chart or price could load, for every stock.

## What the app does now (three layers)
1. **Your own Cloudflare Worker** (optional): live Yahoo prices. Steps are inside `yahoo-cors-worker.js`.
2. **Google Finance backup** (automatic): when Yahoo can't be reached, charts, watchlist, portfolio and
   mock-trading prices come from Google Finance through your Apps Script. No new account. About 20
   minutes delayed, and the page says so whenever it is in use.
3. **Quick recovery**: once Yahoo fails the app stops waiting on it for 5 minutes, then checks again and
   switches back by itself.

## To switch the backup on (required, about 3 minutes)
1. Open your Google Sheet -> Extensions -> Apps Script.
2. Select all, paste the new `AppsScript_Screener.gs`, Save.
3. Deploy -> Manage deployments -> pencil -> Version: **New version** -> Deploy.
4. Upload `index.html`, `js/data.js`, `js/app.js`, `js/me.js` to GitHub.

The first time the backup is used it adds a tab called **GF_scratch** to your sheet. That is normal; leave it.

## To also get live prices (optional)
Follow the steps at the top of `yahoo-cors-worker.js`, then put the address on the `YAHOO_PROXY_WORKER`
line near the top of `js/data.js`. Edit `ALLOWED_ORIGINS` in the worker if your site address is not
`https://niveshaka-bandhu.github.io`.

## Limits worth knowing
- Google Finance prices are delayed. Intraday charts (5m/15m/30m/60m) need Yahoo and show an error
  while it is down.
- Mock **intraday** orders need a price time. Google often does not provide one, so on the backup
  only delivery orders are allowed (the screen says why).
- Google Finance covers most NSE stocks but not every listing. A stock it doesn't know simply has no price.
