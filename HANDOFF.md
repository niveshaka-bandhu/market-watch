# Indian Quant Verdict: handoff briefing

Read this first. It is written for a new chat that has none of the history.

## What this is
A client-side PWA for analysing NSE/BSE stocks, hosted on GitHub Pages (account niveshaka-bandhu), edited by the
owner from an Android phone through the GitHub web editor. No build step: plain classic scripts, one global per file.

- Frontend: `index.html`, `css/quant.css`, `js/*.js`, `sw.js` (service worker), `manifest.json`.
- Fundamentals: a Google Apps Script web app (`AppsScript_Screener.gs`) drives a Google Sheet that scrapes screener.in
  with IMPORTHTML; the browser calls it by JSONP. The owner redeploys it by hand (Deploy > Manage deployments > New version).
- Prices: Yahoo Finance through a Cloudflare Worker (optional, `yahoo-cors-worker.js`, URL goes in `YAHOO_PROXY_WORKER`
  in `js/data.js`) or free public CORS proxies (both now dead), with an automatic Google Finance backup served by the same
  Apps Script (`action=history`, `action=quotes`). Google data is ~20 min delayed.
- Optional Firebase (Auth + Firestore) for syncing watchlist, portfolio and mock trading across devices. Config goes in
  `js/firebase-config.js`; until it is filled in nothing Firebase loads and everything works on-device.

## The owner (important)
Terse messages, often dictated. Mobile-first, single LIGHT theme (navy #3a2d7f accent). Wants surgical edits, honest
statements about what was and wasn't tested, and hates long waits. Out of free chat usage, so efficiency matters.
Has repeatedly uploaded files in partial batches or forgotten to redeploy: always tolerate version skew between files
and always say exactly which files to upload and what to redeploy. Never claim "identical to what you have" without
having actually presented the file.

## File map (repo layout; the zip mirrors it)
| File | Role |
|---|---|
| `index.html` | page, Learn tab glossary, My Money markup, a `<style id="me-styles">` block (kept in the HTML so it always deploys with the markup) |
| `js/data.js` | `DataService`: Yahoo chart/quotes/daily bars, hedged race against the Google backup, health flag (Yahoo skipped 5 min after a proven outage) |
| `js/app.js` | analysis UI, verdicts, reports, `loadTicker` (instant load from saved analysis; progressive chart-first display), `App` hooks for My Money |
| `js/indicators.js`, `verdict.js`, `charts.js` | maths, verdict engine, Plotly charts |
| `js/mock-trade.js` | pure trade engine: Buy/Sell/Short/Cover, collateral, exits, AMO/limit planning and replay |
| `js/vault.js` | one storage interface over device (localStorage) or Firebase account, plus device-to-account migration |
| `js/firebase.js`, `firebase-config.js` | sign-in chip, cloud data layer, atomic trades |
| `js/me.js` | "My Money": Watchlist, Portfolio, Mock trading screens and the automation runner |
| `firestore.rules` | security rules. MUST stay in step with `mock-trade.js` (see below) |
| `rules-tests/` | 52 Firestore-emulator tests for the rules (written, never run) |
| `AppsScript_Screener.gs` | equity list, analyse (Screener scrape), history/quotes (Google Finance) |
| `yahoo-cors-worker.js` | hardened optional Cloudflare Worker |
| `tests/` | the tests that survived (see Testing) |
| `FIREBASE_SETUP.md`, `DATA_SOURCES.md` | owner-facing setup guides |

## Behaviour worth knowing
- **Loading**: a saved analysis (last 6 tickers, localStorage) shows instantly with a banner while fresh data loads. On a cold
  load the chart is shown as soon as it arrives while the Screener scrape (up to ~3 min) continues; `state.sheetLoading`
  suppresses the "fundamentals unavailable" warning meanwhile. `loadSeq` stops a stale response overwriting a newer ticker.
  Failed or half-scraped refreshes never overwrite a good saved analysis; stale data never writes verdict history.
- **Prices**: Yahoo and Google are raced with a 2.5 s head start (`hedgeMs`), not tried in sequence. Yahoo is marked down only
  when it FAILED and the backup ANSWERED (a mistyped ticker fails on both and must not switch Yahoo off).
- **Mock trading** is delivery-style only (intraday was removed on request; old `SYMBOL:MIS` positions can still be sold).
  Sides BUY/SELL/SHORT/COVER. Shorts: 100% cash collateral kept in `locked`, nothing credited, loss capped (buy-back price counts
  for at most 2x entry). Positions keyed `SYM` (long) / `SYM:SHORT`. Orders are Market or Limit; while the market is closed
  they become AMO (runs at next open; "practice" tick-box fills now at last price). "Good till" date keeps a limit open.
  Exits (target, stop, trailing %, sell date) are per-position docs `SYM:LONG|SHORT`; they sell the whole position.
- **Automation honesty**: nothing runs while the app is closed. On open (and every 60 s while it is open) `runAutomation`
  replays daily OHLC bars since the order/exit was created: levels fill at the level, a gap through a level fills at the open,
  stop beats target on an ambiguous day, trailing stop follows earlier days' highs, sell date fills at that day's close, and an
  order placed during a session is watched only while the app is open that day. Fills are exactly-once: the trade and the removal
  of the waiting order/exit happen in one transaction that first re-reads it (`already-done` if another device got there).
- **Rules vs client**: `firestore.rules` re-checks all four sides' arithmetic, the collateral field, notes, and shape-validates
  `exits` and `pending` (they move no money themselves; fills go through the validated order path). It cannot know real market
  prices, so leaderboard scores and invented fill prices are honour-system. A STRICT MODE block (commented in `orderOk`) would
  pin fills to server-published quotes.

## State at handoff / what the owner still has to do
1. Upload the changed files from this session: `js/data.js` and `js/app.js` (hedged Yahoo/Google race, chart-first display).
2. If not done yet: redeploy the Apps Script (adds `history`/`quotes`; first use creates a `GF_scratch` tab); paste the new
   `firestore.rules` into Firebase console > Firestore > Rules; optionally deploy the Worker and set `YAHOO_PROXY_WORKER`.
3. Run the 52 emulator tests once on a computer (`FIREBASE_SETUP.md` step 7).
4. The owner's last GitHub commit showed a red X: check whether the Pages build/deploy failed (adding an empty `.nojekyll`
   file at the repo root avoids Jekyll problems).
5. Google Finance fallback was never exercised against the live service (GOOGLEFINANCE output shape, NSE coverage, how
   `tradetime` is zoned). First real use is the test: `<exec URL>?action=quotes&tickers=TCS.NS,INFY.NS` should return JSON.

## Testing (important lesson)
The sandbox resets between sessions and wipes /tmp, so test suites kept there are lost. ALWAYS save tests into the project
(e.g. `tests/`) and ship them in outputs. What existed and was lost, so it can be rebuilt if needed:
- a trade-engine suite with a line-by-line JS transcription of the rules (fuzz of 70k+ trades, ~25 tampering attempts, exit/AMO replay);
- a fake Firebase SDK whose in-memory Firestore enforced a JS transcription of `firestore.rules` on every commit, used with the
  real `firebase.js`/`vault.js` inside jsdom (sign-in flows, atomic fills, forged-write attempts, migration with rollback);
- a jsdom end-to-end suite of My Money against the real `index.html`/`app.js` (fake `fetch` serving Yahoo-shaped JSON, JSONP
  intercepted with a MutationObserver, controllable clock via `Date.now`, real sheet data via the actual Apps Script extractor
  fed `tests/fixtures/voltas.csv`);
- Apps Script tests with fake `SpreadsheetApp`/`LockService`/`CacheService`; Worker tests with Node's built-in Request/Response.
The official Firestore emulator cannot be downloaded in the sandbox (storage.googleapis.com is blocked), so the real rules
engine has never run the rules. Say so to the owner whenever rules change.

## Ideas the owner has heard (none built)
Friends league (private invite-code leagues); position-sizing helper (risk per trade from a stop price); stats and equity curve
(win rate, avg win/loss, drawdown, vs Nifty); trade journal; always-on exits via a scheduled server process; bank/NBFC detection
(Altman Z and Piotroski mislead for financials; Screener labels their P&L "Financing Profit"); short borrow fee / margin calls /
dividends; governance red flags; FCFF DCF.

## Working method
Read before editing; make surgical patches with asserts on exact matches; run `node --check` on every JS file; test behaviour
rather than just syntax; report test failures honestly (several "failures" were test mistakes, a few were real bugs: fix the
code, not the assertion); copy shipped files to `/mnt/user-data/outputs` (flat names for older files, `js/` for newer ones) and
call present_files; give the owner a short list of exactly which files to upload.

## Session 29 Dec 2026
- Added: 💼 button in the mobile top bar; charts resize to their box (hidden-tab Plotly 700px bug); projection table fits phones;
  watchlist scan (first 10, `App.scanStock` + report in Watchlist, stored in `quantScan:v1`, 12 h freshness, only while the app
  is open with the scan started from the Watchlist tab); mock-game card and 🎮 buttons in Portfolio; `sw.js` cache v9.
- To upload: index.html, sw.js, js/app.js, js/me.js, js/charts.js, js/data.js. No Apps Script or rules change.
- Tested: `tests/test_mobile_scan.js` (Chromium at 390 px, fake Yahoo/Screener), test_hedge, test_progressive.
  Not tested: real phone, live services, sign-in/cloud mode, real 10-stock scan timing.
