/**
 * Yahoo chart with CORS fallbacks. Fundamentals from Google Sheets.
 */
const DataService = (() => {
  // Optional: paste your own Cloudflare Worker URL here (see
  // yahoo-cors-worker.js) for a dedicated CORS proxy that isn't shared with
  // the public internet's traffic. Leave blank to rely on the public
  // fallbacks only.
  const YAHOO_PROXY_WORKER = 'https://yahoo-chart- proxy.vritramitra.workers.dev/'; // e.g. 'https://yahoo-chart-proxy.you.workers.dev'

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
    proxies.push(
      'https://api.allorigins.win/raw?url=' + encodeURIComponent(direct[0]),
      'https://corsproxy.io/?' + encodeURIComponent(direct[0])
      // api.codetabs.com removed — the service shut down permanently on
      // June 30, 2026, so every request to it was a guaranteed failure
      // burning one of the 5 race slots for nothing.
    );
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
    // Race every direct/proxy URL in parallel instead of trying them one at a
    // time. Sequentially, N failing sources each waiting out a 7s timeout
    // means up to N*7s before giving up. In parallel, worst case is ~7s
    // regardless of how many fallbacks we have, and we return as soon as the
    // first one succeeds.
    return raceSources(urls, (json) => parseChart(json, false));
  }

  // Yahoo enforces practical range limits per intraday interval — these are
  // conservative values that reliably work rather than Yahoo's documented
  // maximums (which sometimes 422 in practice).
  const INTRADAY_RANGE = { '5m': '5d', '15m': '5d', '30m': '1mo', '60m': '3mo' };

  async function fetchIntraday(ticker, interval) {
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
  function raceSources(urls, parse) {
    const attempts = urls.map((url) =>
      fetchJson(url, 8000)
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
        chartOk: true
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
    const urls = chartUrls('^NSEI', '1d', '5y');
    return raceSources(urls, (json) => parseChart(json, false));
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
    return raceSources(chartUrls(ticker, '1d', '5d'), parseQuote);
  }

  // Many symbols at once, a few requests in flight at a time so the public
  // CORS proxies aren't hammered. A symbol that fails maps to null.
  async function fetchQuotes(tickers, concurrency) {
    const out = {};
    const queue = Array.from(new Set(tickers.filter(Boolean)));
    const workers = Array.from({ length: Math.min(concurrency || 4, queue.length) }, async () => {
      while (queue.length) {
        const t = queue.shift();
        try {
          out[t] = await fetchQuote(t);
        } catch (e) {
          out[t] = null;
        }
      }
    });
    await Promise.all(workers);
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

  // The closing price of a given trading day (YYYY-MM-DD, India time). If that
  // date had no session, the latest earlier close is used. Returns null if
  // the date is older than the window fetched.
  async function fetchDailyClose(ticker, dateStr) {
    const rows = await raceSources(chartUrls(ticker, '1d', '3mo'), parseDailyCloses);
    let best = null;
    rows.forEach((r) => {
      if (r.date <= dateStr) best = r;
    });
    return best;
  }

  return {
    normalizeTicker, loadAll, fetchIntraday, fetchBenchmarkHistory,
    fetchQuote, fetchQuotes, fetchDailyClose, parseQuote, parseDailyCloses
  };
})();
