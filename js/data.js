/**
 * Yahoo chart with CORS fallbacks. Fundamentals from Google Sheets.
 */
const DataService = (() => {
  // Optional: your own Cloudflare Worker (see yahoo-cors-worker.js) gives live
  // Yahoo prices through a relay that is yours alone. Leave it blank and the
  // app uses the Google Finance backup (about 20 minutes delayed, served by
  // your Apps Script) whenever Yahoo can't be reached.
  const YAHOO_PROXY_WORKER = 'https://yahoo-chart- proxy.vritramitra.workers.dev/'; // e.g. 'https://yahoo-chart-proxy.you.workers.dev'

  // ---- Google Finance backup (installed by app.js via setBackup) ----
  // Yahoo is only reachable through CORS proxies, and the free public ones
  // have been dying. The Apps Script backend is reachable without any proxy,
  // so it serves history and quotes from Google Finance whenever Yahoo can't
  // be reached. Once every Yahoo route has failed, Yahoo is skipped for a few
  // minutes so each request doesn't first wait out a string of timeouts.
  let backup = null;
  const YAHOO_RETRY_MS = 5 * 60 * 1000;
  let yahooDownUntil = 0;
  let quoteSource = 'yahoo';
  const yahooDown = () => Date.now() < yahooDownUntil;
  const markYahooDown = () => {
    yahooDownUntil = Date.now() + YAHOO_RETRY_MS;
  };
  // How long Yahoo gets before the Google backup is started alongside it. Waiting for
  // Yahoo's own 8-second timeout first meant a dead proxy added 8 seconds to every
  // first chart; now the backup starts after this short head start (or at once if
  // Yahoo fails sooner) and whichever answers first wins.
  let hedgeMs = 2500;
  function setBackup(b, opts) {
    backup = b;
    if (opts && typeof opts.hedgeMs === 'number') hedgeMs = opts.hedgeMs;
  }

  function normalizeTicker(raw) {
    let t = (raw || '').toUpperCase().trim();
    if (!t) return null;
    if (t.startsWith('^') || t.includes('.')) return t;
    return t + '.NS';
  }

  function withTimeout(p, ms) {
    return Promise.race([
      p,
      new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))
    ]);
  }

  async function fetchText(url, ms) {
    const res = await withTimeout(
      fetch(url, { cache: 'no-store', mode: 'cors' }),
      ms || 8000
    );
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return res.text();
  }

  async function fetchJson(url, ms) {
    const text = await fetchText(url, ms);
    return JSON.parse(text);
  }

  function chartUrls(ticker, interval, range) {
    const path =
      '/v8/finance/chart/' + encodeURIComponent(ticker) + '?interval=' + interval + '&range=' + range;
    const direct = [
      'https://query1.finance.yahoo.com' + path,
      'https://query2.finance.yahoo.com' + path
    ];
    const proxies = [];
    if (YAHOO_PROXY_WORKER) {
      proxies.push(YAHOO_PROXY_WORKER + '?url=' + encodeURIComponent(direct[0]));
    }
    // Free public proxies, best effort only. Removed because they can never
    // work: api.codetabs.com (shut down June 30, 2026) and corsproxy.io (since
    // Nov 2026 it refuses every request without a paid API key, answering 403).
    // api.allorigins.win is kept but has been timing out for months; the
    // dependable routes are your own Worker (YAHOO_PROXY_WORKER) and the
    // Google Finance backup below.
    proxies.push('https://api.allorigins.win/raw?url=' + encodeURIComponent(direct[0]));
    return direct.concat(proxies);
  }

  function parseChart(json, keepTime) {
    const result = json && json.chart && json.chart.result && json.chart.result[0];
    if (!result || !result.timestamp) throw new Error('Empty chart');
    const meta = result.meta || {};
    const ts = result.timestamp;
    const q = result.indicators && result.indicators.quote && result.indicators.quote[0];
    if (!q) throw new Error('No OHLCV');
    const rows = [];
    for (let i = 0; i < ts.length; i++) {
      if (q.close[i] == null || isNaN(q.close[i])) continue;
      const iso = new Date(ts[i] * 1000).toISOString();
      rows.push({
        date: keepTime ? iso.slice(0, 16) : iso.slice(0, 10),
        open: Number(q.open[i]) || Number(q.close[i]),
        high: Number(q.high[i]) || Number(q.close[i]),
        low: Number(q.low[i]) || Number(q.close[i]),
        close: Number(q.close[i]),
        volume: Number(q.volume[i]) || 0
      });
    }
    if (rows.length < 20) throw new Error('Insufficient history');
    return { history: rows, meta };
  }

  async function fetchYahooChart(ticker) {
    const urls = chartUrls(ticker, '1d', '5y');
    const hasBackup = !!(backup && backup.history);
    if (hasBackup && yahooDown()) return chartFromBackup(ticker);
    const yahoo = () => raceSources(urls, (json) => parseChart(json, false));
    if (!hasBackup) {
      const r = await yahoo();
      yahooDownUntil = 0;
      return r;
    }
    // Race Yahoo against the Google backup instead of trying one after the other.
    return new Promise((resolve, reject) => {
      let done = false;
      let started = false;
      let yahooFailed = false;
      let backupOk = false;
      let backupErr = null;
      let timer = null;
      const finish = (fn, v) => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          fn(v);
        }
      };
      // Yahoo counts as down only when it FAILED and the backup answered: a slow
      // Yahoo is not an outage, and a mistyped ticker fails on both.
      const mark = () => {
        if (yahooFailed && backupOk) markYahooDown();
      };
      const startBackup = () => {
        if (started) return;
        started = true;
        chartFromBackup(ticker).then(
          (r) => {
            backupOk = true;
            finish(resolve, r);
            mark();
          },
          (e) => {
            backupErr = e;
            if (yahooFailed) finish(reject, e);
          }
        );
      };
      timer = setTimeout(startBackup, hedgeMs);
      yahoo().then(
        (r) => {
          yahooDownUntil = 0;
          finish(resolve, r);
        },
        (e) => {
          yahooFailed = true;
          console.warn('Yahoo Finance unreachable, using Google Finance instead:', (e && e.message) || e);
          startBackup();
          if (backupErr) finish(reject, backupErr);
          mark();
        }
      );
    });
  }

  async function chartFromBackup(ticker) {
    const d = await backup.history(ticker);
    const rows = ((d && d.rows) || [])
      .map((r) => ({ date: String(r[0]), open: Number(r[1]), high: Number(r[2]), low: Number(r[3]), close: Number(r[4]), volume: Number(r[5]) || 0 }))
      .filter((r) => r.close > 0)
      .map((r) => ({ date: r.date, open: r.open || r.close, high: r.high || r.close, low: r.low || r.close, close: r.close, volume: r.volume }));
    if (rows.length < 20) throw new Error('Google Finance returned too little history for ' + ticker);
    const last = rows[rows.length - 1];
    const prev = rows[rows.length - 2];
    const year = rows.slice(-252);
    return {
      history: rows,
      meta: {
        shortName: (d && d.name) || ticker.replace('.NS', ''),
        regularMarketPrice: last.close,
        chartPreviousClose: prev.close,
        fiftyTwoWeekHigh: Math.max.apply(null, year.map((r) => r.high)),
        fiftyTwoWeekLow: Math.min.apply(null, year.map((r) => r.low)),
        source: 'google'
      }
    };
  }

  // Yahoo enforces practical range limits per intraday interval — these are
  // conservative values that reliably work rather than Yahoo's documented
  // maximums (which sometimes 422 in practice).
  const INTRADAY_RANGE = { '5m': '5d', '15m': '5d', '30m': '1mo', '60m': '3mo' };

  async function fetchIntraday(ticker, interval) {
    if (yahooDown()) {
      throw new Error('Intraday charts need Yahoo Finance, which cannot be reached right now.');
    }
    const range = INTRADAY_RANGE[interval] || '5d';
    const urls = chartUrls(ticker, interval, range);
    return raceSources(urls, (json) => parseChart(json, true));
  }

  function firstSuccess(promises) {
    return new Promise((resolve, reject) => {
      let remaining = promises.length;
      const errors = [];
      if (remaining === 0) {
        reject(new Error('No data sources configured'));
        return;
      }
      promises.forEach((p) => {
        p.then(resolve).catch((e) => {
          errors.push(e);
          remaining -= 1;
          if (remaining === 0) {
            reject(errors[errors.length - 1] || new Error('All sources failed'));
          }
        });
      });
    });
  }

  // Races every direct/proxy URL for a chart request, logging each source's
  // own failure as it happens (host + reason) instead of only surfacing the
  // last one to fail once all of them are exhausted. Previously "Chart
  // failed... Error: timeout" told you nothing about which of the 5 sources
  // (2 direct, 3 proxies) actually failed or why — this makes that visible
  // per-source in the console without changing the race/fallback behavior.
  function raceSources(urls, parse, ms) {
    const attempts = urls.map((url) =>
      fetchJson(url, ms || 8000)
        .then(parse)
        .catch((e) => {
          let host;
          try {
            host = new URL(url).host;
          } catch (_) {
            host = url;
          }
          console.warn('[chart source failed]', host, '-', (e && e.message) || e);
          throw e;
        })
    );
    return firstSuccess(attempts);
  }

  async function loadAll(ticker) {
    try {
      const chart = await fetchYahooChart(ticker);
      const info = {
        symbol: ticker,
        shortName: (chart.meta && chart.meta.shortName) || ticker.replace('.NS', ''),
        longName: chart.meta && chart.meta.longName,
        currentPrice: chart.meta && chart.meta.regularMarketPrice,
        previousClose: chart.meta && chart.meta.chartPreviousClose,
        fiftyTwoWeekHigh: chart.meta && chart.meta.fiftyTwoWeekHigh,
        fiftyTwoWeekLow: chart.meta && chart.meta.fiftyTwoWeekLow,
        fundamentalsLive: false,
        chartOk: true,
        dataSource: (chart.meta && chart.meta.source) || 'yahoo'
      };
      return { history: chart.history, info, meta: chart.meta };
    } catch (e) {
      console.warn('Chart failed, continuing without price series:', e);
      return {
        history: null,
        info: {
          symbol: ticker,
          shortName: ticker.replace('.NS', ''),
          chartOk: false,
          fundamentalsLive: false
        },
        meta: null,
        chartError: String(e.message || e)
      };
    }
  }

  async function fetchBenchmarkHistory() {
    return fetchYahooChart('^NSEI');
  }

  // ---------- light-weight quotes (watchlist, portfolio, mock trading) ----------
  // parseChart() insists on 20+ daily bars, which is right for analysis but
  // useless for "what is it trading at right now", so quotes have their own
  // small request (5 days of daily bars) and parser.

  // Exchange timestamps are UTC seconds; Indian dates are UTC+5:30 with no DST.
  function istDate(sec) {
    return new Date((sec + 19800) * 1000).toISOString().slice(0, 10);
  }

  function parseQuote(json) {
    const result = json && json.chart && json.chart.result && json.chart.result[0];
    if (!result || !result.meta) throw new Error('Empty quote');
    const meta = result.meta;
    const price = Number(meta.regularMarketPrice);
    if (!(price > 0)) throw new Error('No price');
    const ts = result.timestamp || [];
    const q = result.indicators && result.indicators.quote && result.indicators.quote[0];
    const closes = (q && q.close) || [];
    const quoteSec = Number(meta.regularMarketTime) || ts[ts.length - 1] || 0;
    const quoteDay = quoteSec ? istDate(quoteSec) : null;
    // Yesterday's close = the latest daily bar from an EARLIER date than the
    // quote. (meta.chartPreviousClose is the close before the whole range
    // starts, i.e. five sessions ago, so it can't be used for a day change.)
    let prev = null;
    for (let i = ts.length - 1; i >= 0 && quoteDay; i--) {
      if (closes[i] != null && !isNaN(closes[i]) && istDate(ts[i]) < quoteDay) {
        prev = Number(closes[i]);
        break;
      }
    }
    return {
      symbol: meta.symbol,
      name: meta.shortName || meta.longName || meta.symbol,
      price,
      prevClose: prev,
      change: prev ? price - prev : null,
      changePct: prev ? (price / prev - 1) * 100 : null,
      time: quoteSec * 1000
    };
  }

  function fetchQuote(ticker) {
    return raceSources(chartUrls(ticker, '1d', '5d'), parseQuote, 4000);
  }

  async function quotesFromBackup(list) {
    const rows = await backup.quotes(list);
    const out = {};
    list.forEach((t) => {
      out[t] = null;
    });
    (rows || []).forEach((r) => {
      const price = Number(r.price);
      if (!(price > 0) || !(r.symbol in out)) return;
      const prev = Number(r.prevClose) > 0 ? Number(r.prevClose) : null;
      out[r.symbol] = {
        symbol: r.symbol,
        name: r.name || r.symbol,
        price,
        prevClose: prev,
        change: prev ? price - prev : null,
        changePct: prev ? (price / prev - 1) * 100 : null,
        time: Number(r.time) || 0
      };
    });
    quoteSource = 'google';
    return out;
  }

  // Many symbols at once, a few requests in flight at a time so the public
  // CORS proxies aren't hammered. A symbol that fails maps to null. If the
  // first few attempts ALL fail, Yahoo is treated as down: the rest are not
  // attempted one by one (that would take minutes of timeouts) and the whole
  // list is fetched in a single request from the Google Finance backup.
  async function fetchQuotes(tickers, concurrency) {
    const list = Array.from(new Set(tickers.filter(Boolean)));
    const hasBackup = !!(backup && backup.quotes);
    if (hasBackup && yahooDown() && list.length) {
      try {
        return await quotesFromBackup(list);
      } catch (e) {
        console.warn('Google Finance quotes failed:', (e && e.message) || e);
        return Object.fromEntries(list.map((t) => [t, null]));
      }
    }
    const out = {};
    const queue = list.slice();
    let ok = 0;
    let streak = 0;
    let giveUp = false;
    const workers = Array.from({ length: Math.min(concurrency || 4, queue.length) }, async () => {
      while (queue.length && !giveUp) {
        const t = queue.shift();
        try {
          out[t] = await fetchQuote(t);
          ok++;
          streak = 0;
        } catch (e) {
          out[t] = null;
          streak++;
          if (hasBackup && ok === 0 && streak >= 3) giveUp = true;
        }
      }
    });
    await Promise.all(workers);
    if (ok > 0) {
      yahooDownUntil = 0;
      quoteSource = 'yahoo';
      return out;
    }
    if (hasBackup && list.length) {
      try {
        const viaGoogle = await quotesFromBackup(list);
        // Same rule as charts: only an actual answer from Google proves an outage.
        if (Object.values(viaGoogle).some(Boolean)) markYahooDown();
        return viaGoogle;
      } catch (e) {
        console.warn('Google Finance quotes failed:', (e && e.message) || e);
      }
    }
    list.forEach((t) => {
      if (!(t in out)) out[t] = null;
    });
    return out;
  }

  function parseDailyCloses(json) {
    const result = json && json.chart && json.chart.result && json.chart.result[0];
    if (!result || !result.timestamp) throw new Error('Empty chart');
    const q = result.indicators && result.indicators.quote && result.indicators.quote[0];
    if (!q) throw new Error('No closes');
    const rows = [];
    result.timestamp.forEach((t, i) => {
      if (q.close[i] != null && !isNaN(q.close[i])) rows.push({ date: istDate(t), close: Number(q.close[i]) });
    });
    if (!rows.length) throw new Error('No closes');
    return rows;
  }

  // Daily open/high/low/close bars (India dates), used to replay what happened to
  // waiting orders and automatic exits while the app was closed.
  function parseDailyBars(json) {
    const result = json && json.chart && json.chart.result && json.chart.result[0];
    if (!result || !result.timestamp) throw new Error('Empty chart');
    const q = result.indicators && result.indicators.quote && result.indicators.quote[0];
    if (!q) throw new Error('No bars');
    const rows = [];
    result.timestamp.forEach((t, i) => {
      const o = q.open && q.open[i], h = q.high && q.high[i], l = q.low && q.low[i], c = q.close && q.close[i];
      if ([o, h, l, c].every((v) => v != null && !isNaN(v))) rows.push({ date: istDate(t), open: Number(o), high: Number(h), low: Number(l), close: Number(c) });
    });
    if (!rows.length) throw new Error('No bars');
    return rows;
  }

  async function fetchDailyBars(ticker, range) {
    const hasBackup = !!(backup && backup.history);
    let rows = null;
    if (!(hasBackup && yahooDown())) {
      try {
        rows = await raceSources(chartUrls(ticker, '1d', range || '6mo'), parseDailyBars);
        yahooDownUntil = 0;
      } catch (e) {
        if (!hasBackup) throw e;
      }
    }
    if (!rows) {
      const d = await backup.history(ticker);
      rows = ((d && d.rows) || [])
        .map((r) => ({ date: String(r[0]), open: Number(r[1]), high: Number(r[2]), low: Number(r[3]), close: Number(r[4]) }))
        .filter((r) => r.close > 0 && r.open > 0 && r.high > 0 && r.low > 0);
      if (rows.length) markYahooDown();
    }
    return rows;
  }

  // The closing price of a given trading day (YYYY-MM-DD, India time). If that
  // date had no session, the latest earlier close is used. Returns null if
  // the date is older than the window fetched.
  async function fetchDailyClose(ticker, dateStr) {
    const hasBackup = !!(backup && backup.history);
    let rows = null;
    if (!(hasBackup && yahooDown())) {
      try {
        rows = await raceSources(chartUrls(ticker, '1d', '3mo'), parseDailyCloses);
        yahooDownUntil = 0;
      } catch (e) {
        if (!hasBackup) throw e;
      }
    }
    if (!rows) {
      const d = await backup.history(ticker);
      rows = ((d && d.rows) || []).map((r) => ({ date: String(r[0]), close: Number(r[4]) })).filter((r) => r.close > 0);
      if (rows.length) markYahooDown();
    }
    let best = null;
    rows.forEach((r) => {
      if (r.date <= dateStr) best = r;
    });
    return best;
  }

  return {
    normalizeTicker, loadAll, fetchIntraday, fetchBenchmarkHistory,
    fetchQuote, fetchQuotes, fetchDailyClose, fetchDailyBars, parseQuote, parseDailyCloses, parseDailyBars,
    setBackup, lastQuoteSource: () => quoteSource, yahooIsDown: yahooDown
  };
})();
