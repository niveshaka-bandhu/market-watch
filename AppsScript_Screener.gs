/**
 * PASTE THIS ENTIRE FILE into Google Apps Script
 * Extensions → Apps Script → delete old code → paste → Save
 * Deploy → Manage deployments → Edit → New version → Deploy
 * Access: Anyone
 *
 * CHANGES FROM ORIGINAL:
 * 1. LockService serializes all "analyse" requests so two overlapping
 *    requests can never stomp on each other's ticker in cell A1 — this was
 *    the main cause of wrong/missing data under any concurrent use.
 * 2. The fixed 12s blind sleep is replaced with a poll-until-ready loop:
 *    we first watch the "Current Price" and "about" cells for a value that
 *    differs from whatever was there before we changed the ticker, then —
 *    once one of those flips — require the ENTIRE sheet's displayed values
 *    to render identically across two consecutive polls before trusting it,
 *    since the other IMPORTXML/IMPORTHTML tables (quarterly results,
 *    balance sheet, shareholding, etc.) resolve independently and often
 *    later than the price/about cells. Without this, extractAll_ could read
 *    the sheet mid-scrape and return a partial mix of old- and new-ticker
 *    data. Polls every 1.5s, capped at MAX_WAIT_MS. Fast tickers now return
 *    in a few seconds instead of always waiting the full 12s; slow ones get
 *    more time than before.
 * 3. A CacheService layer stores the last result per ticker. Repeat lookups
 *    (very common — re-clicking Analyse, multiple users checking the same
 *    stock) skip the scrape entirely and return near-instantly, which also
 *    cuts how often we hit screener.in. Results confirmed stable (see #5)
 *    get the full CACHE_TTL_SEC; a best-effort read taken while some tables
 *    may still be scraping gets only 20s, so a retry shortly after actually
 *    re-scrapes instead of replaying the same partial data.
 * 4. If the sheet already has the requested ticker loaded, we skip the
 *    write+poll entirely and read straight away — re-analysing the same
 *    ticker used to burn the full poll window waiting for a price change
 *    that would never happen. For genuine ticker changes, readiness is now
 *    checked against BOTH the price cell and the company description cell,
 *    so a coincidentally-matching price won't cause a full timeout wait
 *    either.
 * 5. MAX_WAIT_MS is 170s to cover sheets with several slow IMPORTHTML
 *    scrapes (observed up to 2-3 minutes). Every result now carries a
 *    `stable` boolean: true only if the whole sheet rendered identically
 *    across two consecutive polls before we read it. If MAX_WAIT_MS is ever
 *    hit without stabilising, `stable` is false and the caller (the
 *    frontend) knows to treat the data as best-effort and can retry later.
 */
var EQUITY_SHEET   = 'Equity';
var PERF_SHEET     = 'Screener';
var TICKER_CELL    = 'A1';
var PRICE_CELL     = 'D4';   // "Current Price ₹ ..." cell used as one ready-check signal
var ABOUT_CELL      = 'B3';   // company description cell — used as a second ready-check signal
var POLL_MS        = 1500;
var MAX_WAIT_MS     = 170000;  // ~2m50s — IMPORTHTML-heavy sheets can take up to 2-3 minutes
var CACHE_TTL_SEC   = 900;   // 15 minutes
var CACHE_VERSION   = 'v3';  // bump this whenever extraction logic changes — invalidates all old cached results immediately instead of waiting out CACHE_TTL_SEC
var LOCK_WAIT_MS    = 175000; // must exceed MAX_WAIT_MS, or a second request gives up on the lock while the first is still legitimately working

function doGet(e) {
  e = e || { parameter: {} };
  var action = String(e.parameter.action || '').toLowerCase();
  var callback = e.parameter.callback;
  var out;
  try {
    if (action === 'equity') {
      out = { ok: true, data: getEquityListCached_() };
    } else if (action === 'analyse') {
      var ticker = String(e.parameter.ticker || '').toUpperCase().trim();
      if (!ticker) throw new Error('Missing ticker');
      out = { ok: true, data: analyseTickerCached_(ticker) };
    } else if (action === 'history') {
      var hTicker = String(e.parameter.ticker || '').toUpperCase().trim();
      if (!hTicker) throw new Error('Missing ticker');
      out = { ok: true, data: gfHistoryCached_(hTicker) };
    } else if (action === 'quotes') {
      var qList = String(e.parameter.tickers || '')
        .toUpperCase()
        .split(',')
        .map(function (t) { return t.trim(); })
        .filter(function (t) { return t; })
        .slice(0, GF_MAX_QUOTES);
      if (!qList.length) throw new Error('Missing tickers');
      out = { ok: true, data: gfQuotesCached_(qList) };
    } else {
      out = { ok: false, error: 'Use action=equity, action=analyse&ticker=IOC, action=history&ticker=TCS or action=quotes&tickers=TCS,INFY' };
    }
  } catch (err) {
    out = { ok: false, error: String(err.message || err) };
  }
  var body = JSON.stringify(out);
  if (callback) {
    return ContentService.createTextOutput(callback + '(' + body + ')')
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return ContentService.createTextOutput(body)
    .setMimeType(ContentService.MimeType.JSON);
}

// ---------- Google Finance fallback for prices ----------
// The app reaches Yahoo Finance only through CORS proxies, and the free public
// ones keep dying (corsproxy.io now needs a paid key; allorigins.win times
// out). This backend is reachable from the browser without any proxy, so it
// can serve price history and quotes straight from Google Finance. The app
// uses it only when Yahoo can't be reached. Google's data is delayed about
// 15-20 minutes. Works in a scratch tab named GF_scratch (created on demand,
// separate from the Screener sheet) and has its own lock, so a slow Screener
// scrape never holds up a chart.
var GF_SHEET_NAME       = 'GF_scratch';
var GF_WAIT_MS          = 25000;
var GF_POLL_MS          = 700;
var GF_HISTORY_TTL_SEC  = 600;   // 10 minutes
var GF_QUOTE_TTL_SEC    = 60;
var GF_MAX_QUOTES       = 40;
var GF_YEARS            = 5;

// Yahoo-style ticker -> Google Finance symbol. The pattern check also means a
// ticker can never smuggle anything into the formula text.
function gfSymbol_(ticker) {
  var t = String(ticker || '').toUpperCase().trim();
  if (t === '^NSEI')  return 'INDEXNSE:NIFTY_50';
  if (t === '^BSESN') return 'INDEXBOM:SENSEX';
  if (!/^[A-Z0-9&\-]{1,20}(\.(NS|BO))?$/.test(t)) throw new Error('Unsupported symbol: ' + ticker);
  if (/\.BO$/.test(t)) return 'BOM:' + t.slice(0, -3);
  return 'NSE:' + t.replace(/\.NS$/, '');
}

function gfSheet_() {
  var ss = SpreadsheetApp.getActive();
  return ss.getSheetByName(GF_SHEET_NAME) || ss.insertSheet(GF_SHEET_NAME);
}

// A trade time is only passed on if it is a real date within the last few days.
// How GOOGLEFINANCE time-stamps "tradetime" relative to the sheet's time zone
// can't be checked from here, so an implausible value becomes null and the app
// treats the price as "time unknown" instead of wrongly calling it fresh.
function gfPlausibleTime_(v) {
  if (!(v instanceof Date)) return null;
  var t = v.getTime();
  var now = Date.now();
  return (t > now - 3 * 86400000 && t < now + 10 * 60000) ? t : null;
}

function gfIsError_(v) { return typeof v === 'string' && v.charAt(0) === '#'; }
function gfRound_(n, d) { var f = Math.pow(10, d); return Math.round(Number(n) * f) / f; }
// GOOGLEFINANCE writes history dates (sometimes with a market-close time of
// day) as wall-clock values in the SPREADSHEET's time zone, so they are read
// back in that same zone. Converting to another zone could land on the wrong
// calendar day.
function gfDate_(v) {
  if (v instanceof Date) {
    return Utilities.formatDate(v, SpreadsheetApp.getActive().getSpreadsheetTimeZone(), 'yyyy-MM-dd');
  }
  return String(v).slice(0, 10);
}

// Recalculates the scratch sheet until `isReady(values)` says the formulas have
// settled, or gives up after GF_WAIT_MS. GOOGLEFINANCE shows "Loading..." (or
// nothing yet) while it works, so a single read right after writing the
// formula would often catch it half-done.
function gfWait_(sheet, isReady) {
  var start = Date.now();
  for (;;) {
    SpreadsheetApp.flush();
    var vals = sheet.getDataRange().getValues();
    if (isReady(vals)) return vals;
    if (Date.now() - start > GF_WAIT_MS) throw new Error('Google Finance did not answer in time');
    Utilities.sleep(GF_POLL_MS);
  }
}

function gfAnyLoading_(vals) {
  for (var r = 0; r < vals.length; r++) {
    for (var c = 0; c < vals[r].length; c++) {
      if (vals[r][c] === 'Loading...') return true;
    }
  }
  return false;
}

// Pure: the values GOOGLEFINANCE(...,"all",...) leaves in the sheet -> rows of
// [YYYY-MM-DD, open, high, low, close, volume]. The header row, blanks and
// error cells are skipped.
function gfParseHistory_(vals) {
  var rows = [];
  for (var i = 0; i < vals.length; i++) {
    var r = vals[i];
    var isDate = (r[0] instanceof Date) || /^\d{4}-\d{2}-\d{2}/.test(String(r[0]));
    if (!isDate) continue;
    var close = Number(r[4]);
    if (!(close > 0)) continue;
    rows.push([gfDate_(r[0]), gfRound_(r[1] || close, 2), gfRound_(r[2] || close, 2), gfRound_(r[3] || close, 2), gfRound_(close, 2), Number(r[5]) || 0]);
  }
  return rows;
}

function gfHistory_(ticker) {
  var symbol = gfSymbol_(ticker);
  var lock = LockService.getDocumentLock();
  lock.waitLock(30000);
  try {
    var sh = gfSheet_();
    sh.clear();
    var days = Math.round(GF_YEARS * 366);
    sh.getRange('A1').setFormula('=GOOGLEFINANCE("' + symbol + '","all",TODAY()-' + days + ',TODAY(),"DAILY")');
    var vals = gfWait_(sh, function (v) {
      if (gfAnyLoading_(v)) return false;
      return !(v.length === 1 && v[0].length && v[0][0] === '');   // still empty = not computed yet
    });
    sh.clear();
    if (gfIsError_(vals[0][0])) throw new Error('Google Finance has no data for ' + symbol);
    var rows = gfParseHistory_(vals);
    if (!rows.length) throw new Error('Google Finance returned no price history for ' + symbol);
    return { symbol: ticker, source: 'google', rows: rows };
  } finally {
    lock.releaseLock();
  }
}

function gfHistoryCached_(ticker) {
  var cache = CacheService.getScriptCache();
  var key = 'gfh_v1:' + String(ticker).toUpperCase();
  var hit = cache.get(key);
  if (hit) return JSON.parse(hit);
  var data = gfHistory_(ticker);
  try { cache.put(key, JSON.stringify(data), GF_HISTORY_TTL_SEC); } catch (e) { /* too big for the cache: serve uncached */ }
  return data;
}

// Pure: sheet rows of [price, previous close, trade time, name] -> quotes.
// `tickers` is the list that was written, in the same order. Rows whose price
// is an error (unknown symbol) are left out.
function gfParseQuotes_(vals, tickers) {
  var out = [];
  for (var i = 0; i < tickers.length; i++) {
    var r = vals[i] || [];
    var price = Number(r[0]);
    if (gfIsError_(r[0]) || !(price > 0)) continue;
    var prev = Number(r[1]);
    out.push({
      symbol: tickers[i],
      name: (typeof r[3] === 'string' && !gfIsError_(r[3]) && r[3]) ? r[3] : tickers[i],
      price: gfRound_(price, 2),
      prevClose: (!gfIsError_(r[1]) && prev > 0) ? gfRound_(prev, 2) : null,
      time: gfPlausibleTime_(r[2])
    });
  }
  return out;
}

function gfQuotes_(tickers) {
  var valid = [];
  var formulas = [];
  tickers.forEach(function (t) {
    try {
      var sym = gfSymbol_(t);
      valid.push(t);
      formulas.push([
        '=GOOGLEFINANCE("' + sym + '","price")',
        '=GOOGLEFINANCE("' + sym + '","closeyest")',
        '=GOOGLEFINANCE("' + sym + '","tradetime")',
        '=GOOGLEFINANCE("' + sym + '","name")'
      ]);
    } catch (e) { /* an unsupported symbol is skipped, not fatal */ }
  });
  if (!valid.length) return [];
  var lock = LockService.getDocumentLock();
  lock.waitLock(30000);
  try {
    var sh = gfSheet_();
    sh.clear();
    sh.getRange(1, 1, valid.length, 4).setFormulas(formulas);
    var vals = gfWait_(sh, function (v) {
      if (gfAnyLoading_(v)) return false;
      for (var i = 0; i < valid.length; i++) {
        if (!v[i] || v[i][0] === '') return false;   // price not computed yet
      }
      return true;
    });
    sh.clear();
    return gfParseQuotes_(vals, valid);
  } finally {
    lock.releaseLock();
  }
}

function gfQuotesCached_(tickers) {
  var cache = CacheService.getScriptCache();
  var key = 'gfq_v1:' + tickers.slice().sort().join(',');
  var hit = cache.get(key);
  if (hit) return JSON.parse(hit);
  var data = gfQuotes_(tickers);
  try { cache.put(key, JSON.stringify(data), GF_QUOTE_TTL_SEC); } catch (e) { /* ignore */ }
  return data;
}

// ---------- Caching wrappers ----------

function getEquityListCached_() {
  var cache = CacheService.getScriptCache();
  var key = 'equity_list_v1';
  var hit = cache.get(key);
  if (hit) return JSON.parse(hit);
  var data = getEquityList_();
  try {
    // Equity list can be large; CacheService caps values at ~100KB.
    // If it doesn't fit, just skip caching rather than failing the request.
    cache.put(key, JSON.stringify(data), 6 * 60 * 60);
  } catch (e) {
    // too big for cache — fine, just serve uncached each time
  }
  return data;
}

function analyseTickerCached_(ticker) {
  var cache = CacheService.getScriptCache();
  var key = 'analyse_' + CACHE_VERSION + '_' + ticker;
  var hit = cache.get(key);
  if (hit) return JSON.parse(hit);

  var lock = LockService.getScriptLock();
  var gotLock = lock.tryLock(LOCK_WAIT_MS);
  if (!gotLock) {
    throw new Error('Server busy, please try again in a few seconds');
  }
  try {
    // Re-check cache: another request may have populated it while we waited on the lock.
    hit = cache.get(key);
    if (hit) return JSON.parse(hit);

    var result = analyseTicker_(ticker);
    try {
      // A best-effort read taken while some IMPORTXML/IMPORTHTML tables may
      // still be resolving gets a short cache window instead of the full 15
      // minutes — otherwise a client retrying a few seconds later would just
      // replay the same partial data instead of getting a fresh scrape.
      var ttl = result.stable ? CACHE_TTL_SEC : 20;
      cache.put(key, JSON.stringify(result), ttl);
    } catch (e) {
      // result too large for cache (~100KB limit) — still return it, just don't cache
    }
    return result;
  } finally {
    lock.releaseLock();
  }
}

// ---------- Original data pulls ----------

function getEquityList_() {
  var sh = SpreadsheetApp.getActive().getSheetByName(EQUITY_SHEET);
  if (!sh) throw new Error('Sheet not found: ' + EQUITY_SHEET);
  var values = sh.getDataRange().getDisplayValues();
  var data = [];
  for (var i = 1; i < values.length; i++) {
    var symbol = String(values[i][0] || '').trim();
    var name = String(values[i][1] || '').trim();
    if (symbol) data.push({ symbol: symbol, name: name });
  }
  return data;
}

function analyseTicker_(ticker) {
  var sh = SpreadsheetApp.getActive().getSheetByName(PERF_SHEET);
  if (!sh) throw new Error('Sheet not found: ' + PERF_SHEET);

  var tickerCell = sh.getRange(TICKER_CELL);
  var currentTicker = String(tickerCell.getDisplayValue() || '').toUpperCase().trim();

  if (currentTicker === ticker) {
    // Sheet already shows this ticker, but we can't assume every table has
    // actually finished resolving from whatever earlier write triggered it —
    // take one quick two-snapshot check (a single extra POLL_MS) instead of
    // assuming stability.
    var quickSnap1 = JSON.stringify(sh.getDataRange().getDisplayValues());
    Utilities.sleep(POLL_MS);
    SpreadsheetApp.flush();
    var quickSnap2 = JSON.stringify(sh.getDataRange().getDisplayValues());
    var fastResult = extractAll_(sh, ticker);
    fastResult.stable = (quickSnap1 === quickSnap2);
    return fastResult;
  }

  var priceRange = sh.getRange(PRICE_CELL);
  var aboutRange = sh.getRange(ABOUT_CELL);
  var beforePrice = String(priceRange.getDisplayValue() || '');
  var beforeAbout = String(aboutRange.getDisplayValue() || '');

  tickerCell.setValue(ticker);
  SpreadsheetApp.flush();

  // Poll until either signal cell changes from its pre-write snapshot.
  // Watching two independent cells (price + the long company description)
  // means a coincidentally-matching price on the new ticker won't cause a
  // full timeout wait — the description text is effectively always different
  // between two different companies.
  var waited = 0;
  var prevSnapshot = null;
  var stableHits = 0;
  var reachedStable = false;
  while (waited < MAX_WAIT_MS) {
    Utilities.sleep(POLL_MS);
    waited += POLL_MS;
    SpreadsheetApp.flush();
    var nowPrice = String(priceRange.getDisplayValue() || '');
    var nowAbout = String(aboutRange.getDisplayValue() || '');
    var priceReady = nowPrice && nowPrice !== beforePrice && nowPrice.indexOf('#') !== 0;
    var aboutReady = nowAbout && nowAbout !== beforeAbout;
    if (!(priceReady || aboutReady)) continue; // ticker hasn't even switched over yet

    // Price/about have moved to the new ticker, but the other IMPORTXML/
    // IMPORTHTML-driven tables (quarterly results, balance sheet,
    // shareholding, etc.) often resolve later and independently of those
    // two cells. Require the ENTIRE sheet to render identically across two
    // consecutive polls before trusting it — a table still mid-scrape will
    // keep changing and fail this check, keeping us in the loop instead of
    // extractAll_ reading it half-loaded.
    var snapshot = JSON.stringify(sh.getDataRange().getDisplayValues());
    if (snapshot === prevSnapshot) {
      stableHits++;
      if (stableHits >= 2) { reachedStable = true; break; }
    } else {
      stableHits = 0;
    }
    prevSnapshot = snapshot;
  }
  // Whether or not we detected full stability within MAX_WAIT_MS, read
  // whatever is there now — this mirrors the original behaviour on timeout
  // (never hang forever) but returns sooner on the common case where
  // everything resolves quickly and stays stable. `stable` tells the caller
  // (and ultimately the frontend) whether this can be trusted as complete,
  // or is a best-effort read taken while some tables may still be scraping.

  var mainResult = extractAll_(sh, ticker);
  mainResult.stable = reachedStable;
  return mainResult;
}

function S_(v) {
  return String(v == null ? '' : v).trim();
}

function N_(v) {
  if (v === '' || v == null) return null;
  if (typeof v === 'number' && !isNaN(v)) return v;
  var s = String(v)
    .replace(/[,%₹]/g, '')
    .replace(/Rs\.?/gi, '')
    .replace(/Cr\.?/gi, '')
    .replace(/\s/g, '')
    .replace(/,/g, '');
  if (s.indexOf('/') >= 0) return null;
  if (s === '' || s === '-' || s === '--') return null;
  var n = parseFloat(s);
  return isNaN(n) ? null : n;
}

function findRow_(data, text) {
  var t = text.toLowerCase();
  for (var r = 0; r < data.length; r++) {
    for (var c = 0; c < Math.min(8, data[r].length); c++) {
      if (S_(data[r][c]).toLowerCase().indexOf(t) !== -1) return r;
    }
  }
  return -1;
}

function scanPairs_(data) {
  var map = {};
  for (var r = 0; r < Math.min(40, data.length); r++) {
    for (var c = 0; c < data[r].length; c++) {
      var cell = S_(data[r][c]);
      if (!cell) continue;
      var m = cell.match(/^(Market Cap|Current Price|High\s*\/\s*Low|Stock P\/E|Book Value|Dividend Yield|ROCE|ROE|Face Value)\s*(.*)$/i);
      if (m) {
        var key = m[1].toLowerCase().replace(/\s+/g, ' ');
        map[key] = S_(m[2]) || S_(data[r][c + 1]);
      }
      var lab = cell.toLowerCase();
      if (
        lab === 'market cap' || lab === 'current price' || lab === 'stock p/e' ||
        lab === 'book value' || lab === 'dividend yield' || lab === 'roce' ||
        lab === 'roe' || lab === 'face value'
      ) {
        map[lab] = S_(data[r][c + 1]);
      }
    }
  }
  return map;
}

function extractTable_(data, startHint, maxRows) {
  maxRows = maxRows || 35;
  var start = findRow_(data, startHint);
  if (start < 0) return null;

  var headerR = -1;
  for (var r = start; r < Math.min(start + 8, data.length); r++) {
    var joined = data[r].join(' ').toUpperCase();
    if (/(MAR|JUN|SEP|DEC)\s*20\d{2}|TTM|\b20\d{2}\b/.test(joined)) {
      headerR = r;
      break;
    }
  }
  if (headerR < 0) {
    for (var r = start; r < Math.min(start + 6, data.length); r++) {
      if (/consolidated figures/i.test(data[r].join(' '))) {
        headerR = r + 1;
        break;
      }
    }
  }
  if (headerR < 0 || headerR >= data.length) return null;

  var headers = [];
  var maxC = 0;
  for (var c = 0; c < data[headerR].length; c++) {
    headers.push(S_(data[headerR][c]));
    if (S_(data[headerR][c])) maxC = c;
  }
  if (maxC < 2) return null;

  var stopWords = [
    'profit & loss', 'balance sheet', 'cash flow', 'ratios',
    'shareholding', 'compounded sales', 'quarterly results', 'pros', 'cons'
  ];

  var rows = [];
  for (var r = headerR + 1; r < Math.min(headerR + maxRows, data.length); r++) {
    var label = S_(data[r][1]) || S_(data[r][0]);
    if (!label) {
      if (rows.length > 3) break;
      continue;
    }
    var low = label.toLowerCase();
    if (low === 'raw pdf') continue; // link-only row, no data — always skip
    var stop = false;
    for (var i = 0; i < stopWords.length; i++) {
      // indexOf === 0 (match at the START of the label), not >= 0 anywhere
      // within it: a genuine section title like "Cash Flow" starts with
      // that phrase, but so does a perfectly normal DATA row within that
      // same table — "Net Cash Flow" contains "cash flow" as a substring
      // starting at index 4, which used to falsely trigger this exact stop
      // condition and silently cut off Net Cash Flow, Free Cash Flow, and
      // everything after them. Matching only at position 0 still catches
      // a real next-section header while no longer matching labels that
      // merely mention the phrase partway through.
      if (low.indexOf(stopWords[i]) === 0 && rows.length > 2) {
        stop = true;
        break;
      }
    }
    if (stop) break;

    // Strip the trailing "+" expand-indicator — it's a live-page-only UI
    // affordance that does nothing on a static scraped sheet.
    label = label.replace(/\s*\+\s*$/, '');

    var cells = [];
    for (var c = 0; c <= maxC; c++) cells.push(S_(data[r][c]));
    rows.push({ label: label, cells: cells });
  }
  return { headers: headers.slice(0, maxC + 1), rows: rows };
}

function lastNumFromTable_(table, labelPart) {
  if (!table || !table.rows) return null;
  var lp = labelPart.toLowerCase();
  for (var i = 0; i < table.rows.length; i++) {
    var lab = (table.rows[i].label || '').toLowerCase();
    if (lab.indexOf(lp) >= 0) {
      var cells = table.rows[i].cells || [];
      for (var c = cells.length - 1; c >= 0; c--) {
        var n = N_(cells[c]);
        if (n != null) return n;
      }
    }
  }
  return null;
}

function extractAll_(sh, ticker) {
  var data = sh.getDataRange().getDisplayValues();
  // Company display name — user's sheet now puts this in A2 (row 2), plain
  // text like "Voltas Ltd", separate from the long description paragraph
  // found by the scan below.
  var companyName = data.length > 1 ? S_(data[1][0]) : '';
  var about = '';
  var pros = [];
  var cons = [];

  for (var r = 0; r < Math.min(25, data.length); r++) {
    for (var c = 0; c < Math.min(4, data[r].length); c++) {
      var t = S_(data[r][c]);
      if (t.length > 60) { about = t; break; }
    }
    if (about) break;
  }

  var pairs = scanPairs_(data);
  function pickPair() {
    for (var i = 0; i < arguments.length; i++) {
      var k = arguments[i].toLowerCase();
      if (pairs[k] != null && pairs[k] !== '') return pairs[k];
    }
    return null;
  }

  var marketCapStr = pickPair('market cap');
  var priceStr = pickPair('current price');
  var peStr = pickPair('stock p/e');
  var bvStr = pickPair('book value');
  var divStr = pickPair('dividend yield');
  var roceStr = pickPair('roce');
  var roeStr = pickPair('roe');
  var fvStr = pickPair('face value');
  var highLowStr = pickPair('high / low', 'high/low');

  var marketCapCr = N_(marketCapStr);
  var currentPrice = N_(priceStr);
  var stockPE = N_(peStr);
  var bookValueSnap = N_(bvStr);
  var dividendYield = N_(divStr);
  var roceSnap = N_(roceStr);
  var roeSnap = N_(roeStr);
  var faceValue = N_(fvStr) || 10;

  function looksLikeTableCell_(s) {
    // Reject strings that are clearly quarterly-table cell content rather
    // than Pros/Cons prose: bare numbers ("6,208"), percentages ("18.8%"),
    // or "Mon YYYY" column headers ("Jun 2024").
    if (/^[\d,]+(\.\d+)?%?$/.test(s)) return true;
    if (/^[A-Za-z]{3}\s+\d{4}$/.test(s)) return true;
    return false;
  }

  var prosR = findRow_(data, 'PROS');
  if (prosR >= 0) {
    // Hard boundary: never read past the row where the Quarterly Results
    // table actually starts, regardless of what the per-row break keywords
    // catch. This is what stopped rows 3-4 bleeding in from that table.
    var quarterlyStart = findRow_(data, 'Quarterly results');
    var hardStop = quarterlyStart > prosR ? quarterlyStart : prosR + 15;
    var loopEnd = Math.min(prosR + 15, hardStop, data.length);
    for (var r = prosR + 1; r < loopEnd; r++) {
      var p = S_(data[r][1]);
      var c = S_(data[r][7]) || S_(data[r][6]);
      var low = p.toLowerCase();
      if (low.indexOf('quarterly') >= 0 || low.indexOf('consolidated figures') >= 0) break;
      if (p && p.toUpperCase() !== 'PROS' && !looksLikeTableCell_(p)) pros.push(p);
      if (c && c.toLowerCase() !== 'no cons' && c.toUpperCase() !== 'CONS' && !looksLikeTableCell_(c)) cons.push(c);
    }
  }

  var quarterly = extractTable_(data, 'Quarterly results', 25);
  var profitLoss = extractTable_(data, 'Profit & Loss', 30);
  var balanceSheet = extractTable_(data, 'Balance Sheet', 30);
  var cashFlow = extractTable_(data, 'Cash Flow', 20);
  var ratios = extractTable_(data, 'Ratios', 20);
  var shareholding = extractTable_(data, 'Shareholding Pattern', 15);

  var growth = { sales: {}, profit: {}, price: {}, roe: {} };
  for (var r = 0; r < data.length; r++) {
    // Verified against raw CSV export (HTML-rendered view had misled the
    // earlier column guess by one). Labels: D/G/J/M (3/6/9/12).
    // Values:  E/H/K/N (4/7/10/13).
    var a = S_(data[r][3]);
    var b = S_(data[r][6]);
    var c = S_(data[r][9]);
    var d2 = S_(data[r][12]);
    if (a.indexOf('10 Years') >= 0) growth.sales.y10 = N_(data[r][4]);
    if (a.indexOf('5 Years') >= 0) growth.sales.y5 = N_(data[r][4]);
    if (a.indexOf('3 Years') >= 0) growth.sales.y3 = N_(data[r][4]);
    if (a.indexOf('TTM') >= 0) growth.sales.ttm = N_(data[r][4]);
    if (b.indexOf('10 Years') >= 0) growth.profit.y10 = N_(data[r][7]);
    if (b.indexOf('5 Years') >= 0) growth.profit.y5 = N_(data[r][7]);
    if (b.indexOf('3 Years') >= 0) growth.profit.y3 = N_(data[r][7]);
    if (b.indexOf('TTM') >= 0) growth.profit.ttm = N_(data[r][7]);
    if (c.indexOf('10 Years') >= 0) growth.price.y10 = N_(data[r][10]);
    if (c.indexOf('5 Years') >= 0) growth.price.y5 = N_(data[r][10]);
    if (c.indexOf('3 Years') >= 0) growth.price.y3 = N_(data[r][10]);
    if (c.indexOf('1 Year') >= 0) growth.price.y1 = N_(data[r][10]);
    if (d2.indexOf('10 Years') >= 0) growth.roe.y10 = N_(data[r][13]);
    if (d2.indexOf('5 Years') >= 0) growth.roe.y5 = N_(data[r][13]);
    if (d2.indexOf('3 Years') >= 0) growth.roe.y3 = N_(data[r][13]);
    if (d2.indexOf('Last Year') >= 0) growth.roe.last = N_(data[r][13]);
  }
  if (growth.roe.last == null && roeSnap != null) growth.roe.last = roeSnap;

  var ttmEps = lastNumFromTable_(profitLoss, 'eps');
  var ttmSales = lastNumFromTable_(profitLoss, 'sales');
  var ttmPat = lastNumFromTable_(profitLoss, 'net profit');
  var ttmOpm = lastNumFromTable_(profitLoss, 'opm');
  var fcf = lastNumFromTable_(cashFlow, 'free cash flow');
  var cfo = lastNumFromTable_(cashFlow, 'cash from operating');
  var equityCapital = lastNumFromTable_(balanceSheet, 'equity capital');
  var reserves = lastNumFromTable_(balanceSheet, 'reserves');
  var borrowings = lastNumFromTable_(balanceSheet, 'borrowings');
  var totalAssets = lastNumFromTable_(balanceSheet, 'total assets');
  var roce = lastNumFromTable_(ratios, 'roce');
  if (roce == null) roce = roceSnap;

  var promoters = lastNumFromTable_(shareholding, 'promoter');
  var fiis = lastNumFromTable_(shareholding, 'fii');
  var diis = lastNumFromTable_(shareholding, 'dii');
  var government = lastNumFromTable_(shareholding, 'government');
  var publicPct = lastNumFromTable_(shareholding, 'public');
  var shareholders = lastNumFromTable_(shareholding, 'shareholder');

  var sharesCr = null;
  var bookValue = bookValueSnap;
  if (equityCapital != null && faceValue > 0) {
    sharesCr = equityCapital / faceValue;
  }
  if (bookValue == null && equityCapital != null && reserves != null && sharesCr && sharesCr > 0) {
    bookValue = (equityCapital + reserves) / sharesCr;
  }

  var rawPreview = [];
  if (!profitLoss || !profitLoss.rows || profitLoss.rows.length < 2) {
    for (var r = 0; r < Math.min(80, data.length); r++) {
      var line = [];
      for (var c = 0; c < Math.min(14, data[r].length); c++) {
        if (S_(data[r][c])) line.push(S_(data[r][c]));
      }
      if (line.length) rawPreview.push(line.join(' | '));
    }
  }

  return {
    ticker: ticker,
    companyName: companyName,
    about: about,
    pros: pros,
    cons: cons,
    snapshot: {
      marketCapCr: marketCapCr,
      currentPrice: currentPrice,
      highLow: highLowStr,
      stockPE: stockPE,
      bookValue: bookValueSnap,
      dividendYield: dividendYield,
      roce: roceSnap,
      roe: roeSnap,
      faceValue: faceValue
    },
    tables: {
      quarterly: quarterly,
      profitLoss: profitLoss,
      balanceSheet: balanceSheet,
      cashFlow: cashFlow,
      ratios: ratios,
      shareholding: shareholding
    },
    growth: growth,
    trailingEps: ttmEps,
    bookValue: bookValue,
    freeCashflowCr: fcf,
    sharesOutstandingCr: sharesCr,
    salesTtmCr: ttmSales,
    patTtmCr: ttmPat,
    opmTtm: ttmOpm,
    equityCapitalCr: equityCapital,
    reservesCr: reserves,
    borrowingsCr: borrowings,
    totalAssetsCr: totalAssets,
    cfoCr: cfo,
    roce: roce,
    salesGrowth: growth.sales,
    profitGrowth: growth.profit,
    priceCagr: growth.price,
    roe: growth.roe,
    promoters: promoters,
    fiis: fiis,
    diis: diis,
    government: government,
    publicPct: publicPct,
    shareholders: shareholders,
    rawPreview: rawPreview
  };
}
