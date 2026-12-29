/**
 * "My Money": watchlist, portfolio tracker and mock trading window.
 *
 * Storage goes through Vault (device or account), prices through
 * DataService.fetchQuotes, trade rules through MockTrade. Everything the user
 * or the database can put on screen is escaped before it becomes HTML.
 */
const Me = (() => {
  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
  const esc = (s) =>
    String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (n, d) => Number(n).toLocaleString('en-IN', { minimumFractionDigits: d == null ? 2 : d, maximumFractionDigits: d == null ? 2 : d });
  const inr = (n, d) => '₹' + fmt(n, d);
  const sgn = (n, d) => (n > 0 ? '+' : n < 0 ? '−' : '') + fmt(Math.abs(n), d);
  const tone = (n) => (n > 0 ? 'me-up' : n < 0 ? 'me-down' : 'me-flat');
  const tk = (sym) => DataService.normalizeTicker(sym);
  const when = (ms) =>
    ms ? new Date(ms).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: true }) : '';
  const clock = (ms) =>
    new Date(ms).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: true });
  const msg = (kind, text) => '<div class="me-msg ' + kind + '">' + esc(text) + '</div>';

  let tab = 'watch';
  let started = false;
  let tickTimer = null;
  const token = { watch: 0, portfolio: 0, trade: 0 };

  // ---------------------------------- quotes ----------------------------------
  const QUOTE_TTL = 45000;
  const qcache = new Map(); // SYMBOL -> { q, at }
  async function getQuotes(symbols, force) {
    const need = symbols.filter((s) => force || !qcache.has(s) || Date.now() - qcache.get(s).at > QUOTE_TTL);
    if (need.length) {
      const res = await DataService.fetchQuotes(need.map(tk));
      need.forEach((s) => {
        const q = res[tk(s)];
        if (q) qcache.set(s, { q, at: Date.now() });
      });
    }
    const out = {};
    symbols.forEach((s) => {
      const c = qcache.get(s);
      if (c) out[s] = c.q;
    });
    return out;
  }
  // A price fetched right now, or null. Unlike getQuotes() this NEVER falls back
  // to an older cached quote: showing the last known price on a watchlist is
  // friendly, but an order (or a square-off) must not be filled at a stale
  // price just because a refresh failed.
  async function freshQuote(sym) {
    const res = await DataService.fetchQuotes([tk(sym)]);
    const q = res[tk(sym)];
    if (q) qcache.set(sym, { q, at: Date.now() });
    return q || null;
  }
  const cachedQuotes = (symbols) => {
    const out = {};
    symbols.forEach((s) => {
      const c = qcache.get(s);
      if (c) out[s] = c.q;
    });
    return out;
  };

  // ----------------------- pure calculations (unit-tested) -----------------------
  function portfolioStats(holdings, quotes) {
    const rows = holdings.map((h) => {
      const q = quotes[h.symbol];
      const priced = !!(q && q.price > 0);
      const price = priced ? q.price : null;
      const invested = h.qty * h.avgCost;
      const value = (priced ? price : h.avgCost) * h.qty;
      const hasPrev = priced && q.prevClose > 0;
      return {
        symbol: h.symbol, qty: h.qty, avgCost: h.avgCost, price, priced, invested, value,
        pnl: value - invested,
        pnlPct: invested > 0 ? ((value - invested) / invested) * 100 : 0,
        day: hasPrev ? h.qty * (price - q.prevClose) : 0,
        dayBase: hasPrev ? h.qty * q.prevClose : 0
      };
    });
    const sum = (k) => rows.reduce((a, r) => a + r[k], 0);
    const invested = sum('invested');
    const value = sum('value');
    const dayBase = sum('dayBase');
    rows.forEach((r) => (r.weight = value > 0 ? (r.value / value) * 100 : 0));
    rows.sort((a, b) => b.value - a.value);
    return {
      rows,
      invested,
      value,
      pnl: value - invested,
      pnlPct: invested > 0 ? ((value - invested) / invested) * 100 : 0,
      day: sum('day'),
      dayPct: dayBase > 0 ? (sum('day') / dayBase) * 100 : 0,
      unpriced: rows.filter((r) => !r.priced).length
    };
  }

  function concentrationNote(stats) {
    if (!stats.rows.length) return '';
    const top = stats.rows[0];
    if (stats.rows.length === 1) return 'Your whole portfolio is one stock (' + top.symbol + '). A bad quarter there is a bad quarter for all of it.';
    if (top.weight >= 40) return top.symbol + ' is ' + fmt(top.weight, 0) + '% of your portfolio. That is a very concentrated bet.';
    if (top.weight >= 25) return top.symbol + ' is ' + fmt(top.weight, 0) + '% of your portfolio. Check you are comfortable with that much riding on one company.';
    return '';
  }

  // Everything the order ticket needs to know before the button is enabled.
  // The trade engine itself is the validator, so the screen can never accept
  // an order the engine (and the database rules) would refuse.
  // Everything the order ticket needs to know before the button is enabled. The trade
  // engine itself is the validator (applyOrder), so the screen can never accept an order
  // the engine (and the database rules) would refuse.
  function checkTicket(t, account, quote, nowMs) {
    const out = { ok: false, text: '', value: 0, fees: 0, cashAfter: null, lockedAfter: 0, max: 0, plan: null, decision: null, ref: null, margin: 0, label: 'Place order' };
    const fail = (text) => Object.assign(out, { text });
    if (!account) return fail('Start a game first.');
    if (!t.symbol) return fail('Enter a symbol.');
    if (!quote) return fail('Tap "Get price" to load a live price.');
    const today = MockTrade.ist(nowMs).date;
    const held = (key) => (account.positions[key] ? account.positions[key].qty : 0);
    const free = MockTrade.availableCash(account);
    out.max = t.side === 'BUY' || t.side === 'SHORT'
      ? MockTrade.maxBuyQty(free, quote.price)
      : t.side === 'SELL' ? held(t.legacy ? t.symbol + ':MIS' : t.symbol) : held(t.symbol + ':SHORT');
    const qty = Number(t.qty);
    if (!t.qty || !Number.isInteger(qty) || qty < 1) return fail('Enter a whole number of shares.');
    if (t.type === 'LIMIT') {
      const e = MockTrade.validateLimit(t.side, t.limit, quote.price);
      if (e) return fail(e);
    }
    if (t.gtt) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(t.till || '')) return fail('Pick the date the order stays open till.');
      if (t.till < today) return fail('That date has already passed.');
      if (t.till > MockTrade.addDays(today, 365)) return fail('An order can stay open for at most a year.');
    }
    const decision = MockTrade.planOrder({ side: t.side, type: t.type, limit: t.limit, practice: t.practice || t.legacy }, quote, nowMs);
    const price = decision.mode === 'now' ? decision.price : t.type === 'LIMIT' ? Number(t.limit) : quote.price;
    let plan = null;
    if (t.plan && (t.side === 'BUY' || t.side === 'SHORT')) {
      plan = {};
      if (t.stop !== '' && t.stop != null) plan.stop = Number(t.stop);
      if (t.target !== '' && t.target != null) plan.target = Number(t.target);
      if (t.trail !== '' && t.trail != null) plan.trailPct = Number(t.trail);
      if (t.sellOn) plan.sellOn = String(t.sellOn);
      const err = MockTrade.validateExit(t.side === 'SHORT' ? 'SHORT' : 'LONG', price, plan, today);
      if (err) return fail(err);
    }
    try {
      const r = MockTrade.applyOrder(account, { symbol: t.symbol, side: t.side, qty, price, product: t.legacy ? 'MIS' : 'CNC' });
      Object.assign(out, { value: r.value, fees: r.fees, cashAfter: r.cash, lockedAfter: r.locked, margin: t.side === 'BUY' || t.side === 'SHORT' ? r.value : 0 });
    } catch (e) {
      return fail(e.message);
    }
    const word = { BUY: 'Buy', SELL: 'Sell', SHORT: 'Short', COVER: 'Cover' }[t.side];
    out.label = decision.mode === 'now' ? word + ' ' + qty + ' ' + t.symbol : decision.amo ? 'Place AMO ' + word.toLowerCase() + ' order' : 'Place limit ' + word.toLowerCase() + ' order';
    return Object.assign(out, { ok: true, decision, plan, ref: price });
  }

  // ------------------------------- shared pieces -------------------------------
  // When Yahoo can't be reached the prices come from Google Finance, which is
  // delayed and may not say when a price was last traded. Say so on screen.
  const viaGoogle = () => typeof DataService !== 'undefined' && DataService.lastQuoteSource && DataService.lastQuoteSource() === 'google';
  const viaNote = () => (viaGoogle() ? ' Prices are from Google Finance (about 20 minutes delayed) because Yahoo Finance could not be reached.' : '');

  function priceCell(q) {
    if (!q) return '<div class="me-price me-flat">—</div><div class="me-chg me-flat">no price</div>';
    const chg = q.changePct == null ? '' : '<div class="me-chg ' + tone(q.changePct) + '">' + sgn(q.changePct) + '%</div>';
    return '<div class="me-price">' + inr(q.price) + '</div>' + chg;
  }

  async function renderBanner() {
    const el = $('#me-banner');
    if (!el) return;
    if (Vault.mode() === 'cloud') {
      if (Vault.hasLocalData()) {
        const s = Vault.localSummary();
        const parts = [];
        if (s.watchlist) parts.push(s.watchlist + ' watchlist stock' + (s.watchlist > 1 ? 's' : ''));
        if (s.holdings) parts.push(s.holdings + ' holding' + (s.holdings > 1 ? 's' : ''));
        if (s.game) parts.push('a mock game');
        el.innerHTML =
          '<div class="me-msg warn">This device still has ' + esc(parts.join(', ')) + ' saved only here. ' +
          'Move it into your account to use it everywhere. (If your account already has a mock game, that one is kept and the one on this device is dropped.) ' +
          '<button class="me-btn" data-act="migrate">Move to my account</button><span id="me-migrate-status"></span></div>';
      } else {
        el.innerHTML = Vault.isGuest()
          ? '<div class="me-note-line">Playing as a guest: saved to this guest account. Sign in with Google (box at the bottom of the page) to keep it for good.</div>'
          : '<div class="me-note-line">Saved to your account.</div>';
      }
      return;
    }
    el.innerHTML = Vault.canSync()
      ? '<div class="me-note-line">Saved on this device only. Sign in (box at the bottom of the page) to keep it in your account and use it on other devices.</div>'
      : '<div class="me-note-line">Saved on this device only.</div>';
  }

  function errorCard(e, retryTab) {
    return '<div class="me-card">' + msg('err', (e && e.message) || 'Something went wrong.') +
      '<button class="me-btn" data-act="retry" data-tab="' + esc(retryTab) + '">Try again</button></div>';
  }

  // ---------------------------------- watchlist ----------------------------------
  let wSort = 'added';
  let wItems = [];
  function currentTicker() {
    try {
      return typeof App !== 'undefined' && App.currentTicker ? Vault.normSymbol(App.currentTicker()) : '';
    } catch (e) {
      return '';
    }
  }

  function paintWatch() {
    const pane = $('#me-pane-watch');
    const quotes = cachedQuotes(wItems.map((i) => i.symbol));
    const items = wItems.slice();
    if (wSort === 'chg') items.sort((a, b) => ((quotes[b.symbol] || {}).changePct || -1e9) - ((quotes[a.symbol] || {}).changePct || -1e9));
    else if (wSort === 'az') items.sort((a, b) => a.symbol.localeCompare(b.symbol));
    const cur = currentTicker();
    const canAddCur = cur && !wItems.some((i) => i.symbol === cur);
    const newest = Math.max(0, ...Object.keys(quotes).map((s) => quotes[s].time || 0));

    const rows = items
      .map((i) => {
        const q = quotes[i.symbol];
        return '<div class="me-row" data-sym="' + esc(i.symbol) + '">' +
          '<div class="me-row-main"><div class="me-sym">' + esc(i.symbol) + '</div>' +
          (q && q.name ? '<div class="me-name">' + esc(q.name) + '</div>' : '') +
          '<button class="me-link" data-act="note">' + (i.note ? esc(i.note) : '+ add a note') + '</button></div>' +
          '<div class="me-px">' + priceCell(q) + '</div>' +
          '<div class="me-actions">' +
          '<button class="me-btn" data-act="analyse">Analyse</button>' +
          '<button class="me-btn" data-act="trade">Trade</button>' +
          '<button class="me-btn ghost" data-act="remove" aria-label="Remove ' + esc(i.symbol) + '">✕</button></div></div>';
      })
      .join('');

    pane.innerHTML =
      '<div class="me-card"><h3>Watchlist <span class="me-count">' + wItems.length + '</span></h3>' +
      '<div class="me-form"><input id="me-w-sym" placeholder="Add an NSE symbol, e.g. TCS" autocomplete="off" autocapitalize="characters" />' +
      '<button class="me-btn primary" data-act="watch-add">Add</button></div>' +
      (canAddCur ? '<button class="me-link" data-act="watch-add-current">+ Add ' + esc(cur) + ' (the stock you are analysing)</button>' : '') +
      '<div id="me-w-msg"></div></div>' +
      '<div class="me-card">' +
      (wItems.length
        ? '<div class="me-toolbar"><span class="me-note-line">' + (newest ? 'Prices as of ' + esc(clock(newest)) + '. May be delayed.' : Object.keys(quotes).length ? 'Prices loaded.' : 'Loading prices…') + esc(viaNote()) + '</span>' +
          '<span><select id="me-w-sort" aria-label="Sort"><option value="added"' + (wSort === 'added' ? ' selected' : '') + '>Order added</option>' +
          '<option value="chg"' + (wSort === 'chg' ? ' selected' : '') + '>Biggest mover</option><option value="az"' + (wSort === 'az' ? ' selected' : '') + '>A to Z</option></select> ' +
          '<button class="me-btn" data-act="watch-refresh">Refresh</button></span></div>' + rows
        : '<div class="me-empty">Nothing here yet. Add a symbol above, or tap <b>☆ Watch</b> on any stock you analyse.</div>') +
      '</div>' + scanCard();
  }

  async function renderWatch() {
    const t = ++token.watch;
    const pane = $('#me-pane-watch');
    try {
      wItems = await Vault.watchlist.list();
      if (t !== token.watch) return;
      paintWatch();
      if (scanAuto) runScan(false).catch((e) => console.warn(e));
      await refreshWatchQuotes(false, t);
    } catch (e) {
      if (t === token.watch) pane.innerHTML = errorCard(e, 'watch');
    }
  }
  async function refreshWatchQuotes(force, t) {
    const mine = t || token.watch;
    if (!wItems.length) return;
    await getQuotes(wItems.map((i) => i.symbol), force);
    if (mine === token.watch && tab === 'watch') {
      const keep = $('#me-w-sym') ? $('#me-w-sym').value : '';
      paintWatch();
      if ($('#me-w-sym')) $('#me-w-sym').value = keep;
    }
  }
  async function watchAdd(raw) {
    const out = $('#me-w-msg');
    try {
      const sym = Vault.normSymbol(raw);
      if (wItems.some((i) => i.symbol === sym)) throw new Error(sym + ' is already on your watchlist.');
      await Vault.watchlist.add(sym, '');
      syncTitleButtons();
      await renderWatch();
    } catch (e) {
      if (out) out.innerHTML = msg('err', e.message);
    }
  }

  // ------------------------------- watchlist scan -------------------------------
  // Fundamentals + chart for up to 10 watchlist stocks, one at a time (the Screener
  // sheet can only read one company at once). Results are saved as they arrive, so
  // closing the app loses nothing; anything older than 12 hours is scanned again.
  const SCAN_KEY = 'quantScan:v1';
  const SCAN_MAX = 10;
  const SCAN_TTL = 12 * 3600000;
  let scan = { running: false, stop: false, now: '', done: 0, total: 0 };
  let scanAuto = true; // switched off for this visit once the user presses Stop
  function scanResults() {
    try { return JSON.parse(localStorage.getItem(SCAN_KEY)) || {}; } catch (e) { return {}; }
  }
  const scanDue = (r) => !r || Date.now() - r.at > (r.complete ? SCAN_TTL : 30 * 60000); // failures retry after 30 min

  function repaintWatch() {
    if (tab !== 'watch' || !$('#me-w-sym')) return;
    const input = $('#me-w-sym');
    const keep = input.value;
    const typing = document.activeElement === input;
    paintWatch();
    $('#me-w-sym').value = keep;
    if (typing) $('#me-w-sym').focus();
  }

  async function runScan(force) {
    if (scan.running || typeof App === 'undefined' || !App.scanStock) return;
    const saved = scanResults();
    const todo = wItems.slice(0, SCAN_MAX).map((i) => i.symbol).filter((s) => force || scanDue(saved[s]));
    if (!todo.length) return;
    scan = { running: true, stop: false, now: '', done: 0, total: todo.length };
    let lock = null;
    try { lock = await navigator.wakeLock.request('screen'); } catch (e) { /* not supported */ }
    for (const sym of todo) {
      if (scan.stop) break;
      scan.now = sym;
      repaintWatch();
      let r;
      try { r = await App.scanStock(sym); }
      catch (e) { r = { error: e.message || 'Could not scan' }; }
      const all = scanResults();
      // A failed retry must not wipe an earlier good result.
      if (!r.error || !all[sym] || all[sym].error) all[sym] = Object.assign(r, { at: Date.now() });
      try { localStorage.setItem(SCAN_KEY, JSON.stringify(all)); } catch (e) { console.warn(e); }
      scan.done++;
      if (!scan.stop && scan.done < scan.total) await new Promise((ok) => setTimeout(ok, 3000));
    }
    scan.running = false;
    if (lock) lock.release().catch(() => {});
    repaintWatch();
  }

  function scanLines() {
    const res = scanResults();
    return wItems.slice(0, SCAN_MAX).filter((i) => res[i.symbol]).map((i) => ({ sym: i.symbol, r: res[i.symbol] }));
  }
  function scanCard() {
    if (!wItems.length) return '';
    const lines = scanLines();
    return '<div class="me-card"><div class="me-toolbar"><h3>Scan report</h3><span>' +
      (scan.running ? '<button class="me-btn" data-act="scan-stop">Stop</button>'
        : '<button class="me-btn primary" data-act="scan-run">Scan all now</button>') +
      (lines.length ? ' <button class="me-btn" data-act="scan-share">Share</button>' : '') + '</span></div>' +
      '<div class="me-note-line" id="me-scan-status">' +
      (scan.running ? 'Scanning ' + esc(scan.now) + ' (' + (scan.done + 1) + ' of ' + scan.total + '). Each can take a few minutes. Keep the app open.'
        : 'Fundamentals and chart for up to ' + SCAN_MAX + ' stocks. Runs by itself here when a result is over 12 hours old.') +
      (wItems.length > SCAN_MAX ? ' Only the first ' + SCAN_MAX + ' added are scanned.' : '') + '</div>' +
      lines.map(({ sym, r }) => '<div class="me-scan" data-sym="' + esc(sym) + '"><b>' + esc(sym) + '</b>' +
        (r.price ? ' ' + inr(r.price) : '') + ' <span class="me-name">' + esc(when(r.at)) + '</span>' +
        (r.error ? '<div class="me-down">' + esc(r.error) + '</div>'
          : (r.action ? '<div><b>' + esc(r.action) + '</b></div>' : '') +
            '<div>Fundamentals: ' + esc(r.fund || 'not available') + '<br>Chart: ' + esc(r.chart || 'not available') +
            '<br>Valuation: ' + esc(r.value || 'n/a') + ', risk: ' + esc(r.risk || 'n/a') + '</div>' +
            (r.complete ? '' : '<div class="me-name">Partial data, will be retried.</div>')) +
        ' <button class="me-link" data-act="analyse">Open full analysis</button></div>').join('') +
      '</div>';
  }
  async function shareScan() {
    const text = 'Watchlist scan\n\n' + scanLines().map(({ sym, r }) => sym + ': ' +
      (r.error || [r.action, 'Fundamentals ' + (r.fund || 'n/a'), 'Chart ' + (r.chart || 'n/a')].filter(Boolean).join(' | '))).join('\n');
    try {
      if (navigator.share) await navigator.share({ text });
      else { await navigator.clipboard.writeText(text); window.alert('Report copied.'); }
    } catch (e) { /* share sheet closed */ }
  }

  // ---------------------------------- portfolio ----------------------------------
  const PALETTE = ['#3a2d7f', '#e66f25', '#16a34a', '#0ea5e9', '#e91f2b', '#efb41d', '#8b5cf6', '#14b8a6', '#9ca3af'];
  let pItems = [];

  function paintPortfolio(editSym) {
    const pane = $('#me-pane-portfolio');
    const quotes = cachedQuotes(pItems.map((h) => h.symbol));
    const st = portfolioStats(pItems, quotes);
    const keep = { sym: ($('#me-h-sym') || {}).value || '', qty: ($('#me-h-qty') || {}).value || '', cost: ($('#me-h-cost') || {}).value || '' };
    const edit = editSym ? pItems.find((h) => h.symbol === editSym) : null;
    if (edit) Object.assign(keep, { sym: edit.symbol, qty: edit.qty, cost: edit.avgCost });

    const legend = st.rows.slice(0, 8).map((r, i) => ({ label: r.symbol, w: r.weight, c: PALETTE[i] }));
    const rest = st.rows.slice(8).reduce((a, r) => a + r.weight, 0);
    if (rest > 0) legend.push({ label: 'Others', w: rest, c: PALETTE[8] });
    const note = concentrationNote(st);

    pane.innerHTML =
      '<div class="me-card"><h3>Portfolio</h3>' +
      (st.rows.length
        ? '<div class="me-stats">' +
          '<div class="me-stat"><div class="k">Invested</div><div class="v">' + inr(st.invested, 0) + '</div></div>' +
          '<div class="me-stat"><div class="k">Current value</div><div class="v">' + inr(st.value, 0) + '</div></div>' +
          '<div class="me-stat"><div class="k">Total P&amp;L</div><div class="v ' + tone(st.pnl) + '">' + sgn(st.pnl, 0) + '<small> (' + sgn(st.pnlPct) + '%)</small></div></div>' +
          '<div class="me-stat"><div class="k">Today</div><div class="v ' + tone(st.day) + '">' + sgn(st.day, 0) + '<small> (' + sgn(st.dayPct) + '%)</small></div></div></div>' +
          (st.unpriced ? msg('warn', st.unpriced + ' holding' + (st.unpriced > 1 ? 's have' : ' has') + ' no live price, so it is valued at your average cost.') : '')
        : '<div class="me-empty">No holdings yet. Add what you own below to see its value, profit and mix.</div>') +
      '</div>' +
      '<div class="me-card"><h3>' + (edit ? 'Edit ' + esc(edit.symbol) : 'Add or update a holding') + '</h3>' +
      '<div class="me-form"><input id="me-h-sym" placeholder="Symbol" autocomplete="off" autocapitalize="characters" value="' + esc(keep.sym) + '" />' +
      '<input id="me-h-qty" placeholder="Quantity" inputmode="decimal" value="' + esc(keep.qty) + '" />' +
      '<input id="me-h-cost" placeholder="Average cost ₹" inputmode="decimal" value="' + esc(keep.cost) + '" />' +
      '<button class="me-btn primary" data-act="hold-save">Save</button></div>' +
      '<div class="me-note-line">Entered by hand. This is not connected to your broker. Saving a symbol you already hold replaces it.</div>' +
      '<div id="me-h-msg"></div></div>' +
      (st.rows.length
        ? '<div class="me-card"><h3>Allocation</h3>' +
          '<div class="me-alloc">' + legend.map((l) => '<span style="width:' + l.w.toFixed(2) + '%;background:' + l.c + '" title="' + esc(l.label) + ' ' + fmt(l.w, 1) + '%"></span>').join('') + '</div>' +
          '<div class="me-legend">' + legend.map((l) => '<span><i style="background:' + l.c + '"></i>' + esc(l.label) + ' ' + fmt(l.w, 1) + '%</span>').join('') + '</div>' +
          (note ? msg('warn', note) : '') + '</div>' +
          '<div class="me-card"><div class="me-toolbar"><h3>Holdings</h3><button class="me-btn" data-act="hold-refresh">Refresh prices</button></div>' +
          '<div class="me-scroll"><table class="data-table me-table"><thead><tr><th>Stock</th><th>Qty</th><th>Avg</th><th>LTP</th><th>Value</th><th>P&amp;L</th><th>Wt</th><th></th></tr></thead><tbody>' +
          st.rows.map((r) =>
            '<tr data-sym="' + esc(r.symbol) + '"><td><b>' + esc(r.symbol) + '</b></td><td>' + fmt(r.qty, r.qty % 1 ? 2 : 0) + '</td><td>' + fmt(r.avgCost) + '</td>' +
            '<td>' + (r.priced ? fmt(r.price) : '—') + '</td><td>' + fmt(r.value, 0) + '</td>' +
            '<td class="' + tone(r.pnl) + '">' + sgn(r.pnl, 0) + '<br><small>' + sgn(r.pnlPct, 1) + '%</small></td><td>' + fmt(r.weight, 1) + '%</td>' +
            '<td class="me-rowbtns"><button class="me-btn ghost" data-act="trade" aria-label="Mock trade ' + esc(r.symbol) + '">🎮</button>' +
            '<button class="me-btn ghost" data-act="hold-edit" aria-label="Edit ' + esc(r.symbol) + '">✎</button>' +
            '<button class="me-btn ghost" data-act="hold-remove" aria-label="Remove ' + esc(r.symbol) + '">✕</button></td></tr>').join('') +
          '</tbody></table></div><div class="me-note-line">' + (viaGoogle() ? 'Prices are from Google Finance (about 20 minutes delayed) because Yahoo Finance could not be reached.' : 'Prices come from Yahoo Finance and may be delayed.') + ' Weights use current value.</div></div>'
        : '') + mockCard();
  }

  let pMock = null; // the mock game, shown under the real holdings
  function mockCard() {
    if (!pMock) {
      return '<div class="me-card"><h3>🎮 Mock trading</h3><div class="me-empty">Practise buying and selling with pretend money.</div>' +
        '<button class="me-btn primary" data-act="mock-open">Start mock trading</button></div>';
    }
    const syms = Object.keys(pMock.positions).map((k) => MockTrade.parseKey(k).symbol);
    const quotes = cachedQuotes(syms);
    const prices = {};
    Object.keys(quotes).forEach((s) => { prices[s] = quotes[s].price; });
    const eq = MockTrade.equity(pMock, prices);
    const ret = (eq / pMock.startingCash - 1) * 100;
    return '<div class="me-card"><h3>🎮 Mock trading</h3><div class="me-stats">' +
      '<div class="me-stat"><div class="k">Total value</div><div class="v">' + inr(eq, 0) + '</div></div>' +
      '<div class="me-stat"><div class="k">Return</div><div class="v ' + tone(ret) + '">' + sgn(ret) + '%</div></div></div>' +
      MockTrade.unrealized(pMock, prices).map((r) =>
        '<div class="me-row"><div><div class="me-sym">' + esc(r.symbol) + (r.kind === 'SHORT' ? ' <span class="me-pill mis">Short</span>' : '') + '</div>' +
        '<div class="me-name">' + fmt(r.qty, 0) + ' × ' + fmt(r.avgPrice) + (r.priced ? '' : ' · no live price') + '</div></div>' +
        '<div class="me-px"><div class="me-price">' + inr(r.last) + '</div><div class="me-chg ' + tone(r.pnl) + '">' + sgn(r.pnl, 0) + ' (' + sgn(r.pnlPct, 1) + '%)</div></div></div>').join('') +
      '<button class="me-btn primary wide" data-act="mock-open">Buy or sell</button></div>';
  }

  async function renderPortfolio() {
    const t = ++token.portfolio;
    try {
      pItems = await Vault.holdings.list();
      if (t !== token.portfolio) return;
      pMock = await Vault.mock.account().catch(() => null);
      if (t !== token.portfolio) return;
      paintPortfolio();
      await refreshPortfolioQuotes(false, t);
    } catch (e) {
      if (t === token.portfolio) $('#me-pane-portfolio').innerHTML = errorCard(e, 'portfolio');
    }
  }
  async function refreshPortfolioQuotes(force, t) {
    const mine = t || token.portfolio;
    const syms = Array.from(new Set(pItems.map((h) => h.symbol)
      .concat(pMock ? Object.keys(pMock.positions).map((k) => MockTrade.parseKey(k).symbol) : [])));
    if (!syms.length) return;
    await getQuotes(syms, force);
    if (mine === token.portfolio && tab === 'portfolio') paintPortfolio();
  }
  async function holdSave() {
    const out = $('#me-h-msg');
    try {
      await Vault.holdings.upsert($('#me-h-sym').value, $('#me-h-qty').value, $('#me-h-cost').value);
      await renderPortfolio();
    } catch (e) {
      if (out) out.innerHTML = msg('err', e.message);
    }
  }

  // ------------------------------- mock trading -------------------------------
  // Delivery-style only: Buy, Sell, Short, Cover. Orders are Market or Limit; a limit
  // order that isn't marketable, and any order placed while the market is closed (an
  // AMO), waits and fills later. Positions can carry automatic exits (target, stop,
  // trailing stop, sell date). Nothing runs while the app is closed: each time it
  // opens, runAutomation() replays the daily bars since the order or exit was set.
  const SIDE_WORD = { BUY: 'Buy', SELL: 'Sell', SHORT: 'Short', COVER: 'Cover' };
  const SIDE_PAST = { BUY: 'Bought', SELL: 'Sold', SHORT: 'Shorted', COVER: 'Covered' };
  const REASON_TEXT = { target: 'target reached', stop: 'stop-loss hit', date: 'sell date reached' };
  const REASON_NOTE = { target: 'Target hit', stop: 'Stop-loss hit', date: 'Sell date reached' };
  const SIDE_HINT = {
    BUY: '',
    SELL: 'Sell shares you own.',
    SHORT: "Short sell: borrow and sell shares you don't own, hoping to buy them back cheaper. The sale value is set aside from your own cash as collateral, and your loss can never be more than that.",
    COVER: 'Cover: buy back shares you shorted. Profit or loss is settled in cash and the collateral is released.'
  };

  let acct = null;
  let orders = [];
  let exits = [];
  let waiting = [];
  const exitState = {}; // exit id -> { stop, extreme } from the last check, for display
  let ticket = blankTicket('');
  let ticketQuote = null;
  let autoBusy = false;
  let autoNotice = null; // { lines: [], at } kept in memory: the panel is redrawn right after a refresh
  let exitEditKey = null;

  function blankTicket(sym) {
    return { symbol: sym || '', side: 'BUY', qty: '', type: 'MARKET', limit: '', gtt: false, till: '', practice: false, legacy: false, plan: false, stop: '', target: '', trail: '', sellOn: '' };
  }

  const barsCache = new Map();
  async function getBars(sym) {
    const c = barsCache.get(sym);
    if (c && Date.now() - c.at < 5 * 60000) return c.bars;
    try {
      const bars = await DataService.fetchDailyBars(tk(sym), '6mo');
      barsCache.set(sym, { bars, at: Date.now() });
      return bars;
    } catch (e) {
      return c ? c.bars : [];
    }
  }

  const todayIST = () => MockTrade.ist(Date.now()).date;
  const fmtDay = (d) => {
    const t = new Date(d + 'T00:00:00Z');
    return t.toLocaleDateString('en-IN', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' });
  };
  const planFrom = (t) => {
    const p = {};
    if (t.stop !== '' && t.stop != null) p.stop = Number(t.stop);
    if (t.target !== '' && t.target != null) p.target = Number(t.target);
    if (t.trail !== '' && t.trail != null) p.trailPct = Number(t.trail);
    if (t.sellOn) p.sellOn = String(t.sellOn);
    return p;
  };
  function exitSummary(x) {
    const parts = [];
    if (x.target != null) parts.push('target ' + inr(x.target));
    if (x.stop != null) parts.push('stop ' + inr(x.stop));
    if (x.trailPct != null) parts.push('trailing ' + fmt(x.trailPct, 1) + '%');
    if (x.sellOn) parts.push('sells on ' + fmtDay(x.sellOn));
    return parts.join(', ');
  }
  function describeWaiting(p) {
    const what = SIDE_WORD[p.side].toUpperCase() + ' ' + fmt(p.qty, 0) + ' ' + p.symbol;
    const price = p.type === 'LIMIT' ? 'limit ' + inr(p.limitPrice) : 'at market';
    const life = p.validity === 'DATE' ? 'open till ' + fmtDay(p.validTill) : 'day order';
    return what + ', ' + price + ', ' + life;
  }

  function tradeShell() {
    $('#me-pane-trade').innerHTML =
      '<div id="me-t-auto"></div><div id="me-t-summary"></div><div id="me-t-ticket"></div><div id="me-t-open"></div>' +
      '<div id="me-t-positions"></div><div id="me-t-orders"></div><div id="me-t-board"></div>';
    paintAutoNotice();
  }

  function paintAutoNotice() {
    const el = $('#me-t-auto');
    if (!el) return;
    el.innerHTML = autoNotice && Date.now() - autoNotice.at < 10 * 60000 ? autoNotice.lines.map((l) => msg('warn', l)).join('') : '';
  }

  function startCard() {
    return '<div class="me-card"><h3>🎮 Mock trading</h3>' +
      '<p class="me-note-line">Practise with virtual money and real prices. You can buy, sell and short sell, and hold for as long as you like. ' +
      'Orders can be Market or Limit. After hours they become AMO (after-market) orders that run at the next open. ' +
      'You can attach a stop-loss, a target, a trailing stop or a sell date to any position, and the app sells for you. ' +
      'Nothing here is real money or advice.</p>' +
      '<div class="me-form"><select id="me-t-bank" aria-label="Starting money">' +
      [100000, 500000, 1000000, 5000000].map((n) => '<option value="' + n + '"' + (n === 1000000 ? ' selected' : '') + '>' + inr(n, 0) + '</option>').join('') +
      '</select><button class="me-btn primary" data-act="game-start">Start game</button></div><div id="me-t-startmsg"></div></div>';
  }

  function priceMap() {
    const prices = {};
    if (!acct) return prices;
    Object.keys(acct.positions).forEach((k) => {
      const s = MockTrade.parseKey(k).symbol;
      const c = cachedQuotes([s])[s];
      if (c) prices[s] = c.price;
    });
    return prices;
  }

  function paintSummary() {
    if (!acct) return;
    const prices = priceMap();
    const eq = MockTrade.equity(acct, prices);
    const ret = (eq / acct.startingCash - 1) * 100;
    const open = MockTrade.unrealized(acct, prices).reduce((a, r) => a + r.pnl, 0);
    const free = MockTrade.availableCash(acct);
    $('#me-t-summary').innerHTML =
      '<div class="me-card"><div class="me-toolbar"><h3>🎮 Your game</h3><span>' +
      '<button class="me-btn" data-act="trade-refresh">Refresh prices</button> <button class="me-btn ghost" data-act="game-reset">Reset</button></span></div>' +
      '<div class="me-stats"><div class="me-stat"><div class="k">Total value</div><div class="v">' + inr(eq, 0) + '</div></div>' +
      '<div class="me-stat"><div class="k">Return</div><div class="v ' + tone(ret) + '">' + sgn(ret) + '%</div></div>' +
      '<div class="me-stat"><div class="k">Free cash</div><div class="v">' + inr(free, 0) + '</div></div>' +
      '<div class="me-stat"><div class="k">Open P&amp;L</div><div class="v ' + tone(open) + '">' + sgn(open, 0) + '</div></div></div>' +
      '<div class="me-note-line">Started with ' + inr(acct.startingCash, 0) + ', ' + acct.orderCount + ' order' + (acct.orderCount === 1 ? '' : 's') +
      (acct.locked > 0 ? ', ' + inr(acct.locked, 0) + ' set aside as collateral for shorts' : '') + '.</div></div>';
  }

  function marketLine(q) {
    const live = MockTrade.isMarketLive(Date.now(), q ? q.time : 0);
    return '<span class="me-pill ' + (live ? 'on' : 'off') + '">' + (live ? 'Market open' : 'Market closed') + '</span>' +
      (q && q.time ? ' as of ' + esc(clock(q.time)) + (live ? '' : ' (last trade)') : '') +
      (viaGoogle() ? ' · Google Finance, delayed' : '');
  }

  function paintTicket() {
    const el = $('#me-t-ticket');
    if (!el || !acct) return;
    const known = Array.from(new Set(pItems.map((h) => h.symbol).concat(wItems.map((i) => i.symbol), Object.keys(acct.positions).map((k) => MockTrade.parseKey(k).symbol))));
    el.innerHTML =
      '<div class="me-card"><h3>Order ticket</h3>' +
      '<div class="me-form"><input id="me-t-sym" list="me-t-syms" placeholder="NSE symbol, e.g. TCS" autocomplete="off" autocapitalize="characters" value="' + esc(ticket.symbol) + '" />' +
      '<datalist id="me-t-syms">' + known.map((s) => '<option value="' + esc(s) + '"></option>').join('') + '</datalist>' +
      '<button class="me-btn" data-act="tk-get">Get price</button></div>' +
      '<div id="me-t-quote" class="me-quoteline"></div>' +
      '<div class="me-segs" role="group" aria-label="Side">' + ['BUY', 'SELL', 'SHORT', 'COVER'].map((s) => '<button class="me-seg" data-side="' + s + '">' + SIDE_WORD[s] + '</button>').join('') + '</div>' +
      '<div id="me-t-hint" class="me-note-line"></div>' +
      '<div class="me-toolbar"><span class="me-note-line">No. of shares</span><span id="me-t-maxq" class="me-note-line"></span></div>' +
      '<div class="me-form"><input id="me-t-qty" placeholder="Quantity" inputmode="numeric" value="' + esc(ticket.qty) + '" />' +
      '<button class="me-btn" data-act="tk-max">Max</button></div>' +
      '<div class="me-toolbar"><span class="me-note-line">Price</span><span class="me-segs" role="group" aria-label="Order type" style="margin:0;min-width:170px">' +
      '<button class="me-seg" data-type="MARKET">Market</button><button class="me-seg" data-type="LIMIT">Limit</button></span></div>' +
      '<div id="me-t-limitrow" class="me-form"><button class="me-btn" data-act="lim-dec" aria-label="Lower limit price">−</button>' +
      '<input id="me-t-limit" inputmode="decimal" placeholder="Limit price" value="' + esc(ticket.limit) + '" />' +
      '<button class="me-btn" data-act="lim-inc" aria-label="Raise limit price">+</button></div>' +
      '<div id="me-t-closed" class="me-msg warn"></div>' +
      '<label class="me-check"><input type="checkbox" id="me-t-gtt"' + (ticket.gtt ? ' checked' : '') + ' /> Keep the order open till a date (good till)</label>' +
      '<div id="me-t-gttrow" class="me-form"><input type="date" id="me-t-till" value="' + esc(ticket.till) + '" /></div>' +
      '<label class="me-check" id="me-t-planlabel"><input type="checkbox" id="me-t-plan"' + (ticket.plan ? ' checked' : '') + ' /> Add an automatic exit (stop-loss, target, trailing stop, sell date)</label>' +
      '<div id="me-t-planrow">' +
      '<div class="me-form"><input id="me-t-stop" inputmode="decimal" placeholder="Stop-loss price" value="' + esc(ticket.stop) + '" />' +
      '<input id="me-t-target" inputmode="decimal" placeholder="Target price" value="' + esc(ticket.target) + '" /></div>' +
      '<div class="me-form"><input id="me-t-trail" inputmode="decimal" placeholder="Trailing stop %" value="' + esc(ticket.trail) + '" />' +
      '<input type="date" id="me-t-sellon" value="' + esc(ticket.sellOn) + '" aria-label="Sell on this date" /></div>' +
      '<div class="me-note-line">Pick any of these. The sell date sells at that day\'s closing price.</div></div>' +
      '<div id="me-t-preview" class="me-preview"></div>' +
      '<button id="me-t-place" class="me-btn wide" data-act="tk-place">Place order</button>' +
      '<div id="me-t-msg"></div></div>';
    updateTicketUI();
  }

  const show2 = (sel, on) => { const e = $(sel); if (e) e.style.display = on ? '' : 'none'; };

  function updateTicketUI() {
    if (!$('#me-t-ticket') || !acct) return;
    const now = Date.now();
    $$('[data-side]').forEach((b) => b.classList.toggle('active', b.dataset.side === ticket.side));
    $$('[data-type]').forEach((b) => b.classList.toggle('active', b.dataset.type === ticket.type));
    const opens = ticket.side === 'BUY' || ticket.side === 'SHORT';
    const hint = $('#me-t-hint');
    if (hint) hint.textContent = ticket.legacy ? 'This is an old intraday position. It can only be sold.' : SIDE_HINT[ticket.side];
    show2('#me-t-limitrow', ticket.type === 'LIMIT');
    show2('#me-t-gttrow', ticket.gtt);
    show2('#me-t-planlabel', opens);
    show2('#me-t-planrow', opens && ticket.plan);
    const q = $('#me-t-quote');
    if (q) q.innerHTML = ticketQuote ? '<b>' + esc(ticket.symbol) + '</b> ' + inr(ticketQuote.price) +
      (ticketQuote.changePct == null ? '' : ' <span class="' + tone(ticketQuote.changePct) + '">' + sgn(ticketQuote.changePct) + '%</span>') + ' · ' + marketLine(ticketQuote)
      : marketLine(null);
    const chk = checkTicket(ticket, acct, ticketQuote, now);
    const closed = ticketQuote && !MockTrade.isMarketLive(now, ticketQuote.time);
    const cl = $('#me-t-closed');
    if (cl) {
      cl.style.display = closed && !ticket.legacy ? '' : 'none';
      cl.innerHTML = ticket.type === 'LIMIT'
        ? 'The market is closed, so this becomes an <b>AMO</b> (after-market order). It runs at the next open and fills at your limit price or better.'
        : 'The market is closed, so this becomes an <b>AMO</b> (after-market order) and runs at the next open. ' +
          '<label class="me-check"><input type="checkbox" id="me-t-practice"' + (ticket.practice ? ' checked' : '') + ' /> Trade now at the last price instead (practice)</label>';
    }
    const mx = $('#me-t-maxq');
    if (mx) mx.textContent = ticketQuote ? 'Max qty ' + chk.max : '';
    const prev = $('#me-t-preview');
    if (prev) {
      if (!chk.ok) prev.innerHTML = esc(chk.text);
      else if (chk.decision.mode === 'queue') {
        prev.innerHTML = chk.decision.amo
          ? 'AMO: runs at the next market open. ' + (ticket.type === 'LIMIT' ? 'Fills at ' + inr(chk.ref) + ' or better.' : 'Fills at that day\'s opening price.')
          : 'Waits until the price reaches <b>' + inr(chk.ref) + '</b>. ' + (ticket.gtt ? 'Open till ' + esc(fmtDay(ticket.till)) + '.' : 'Valid for today only, and only while this app is open.');
        prev.innerHTML += ' Margin needed about <b>' + inr(chk.margin) + '</b>, free cash ' + inr(MockTrade.availableCash(acct)) + '.';
      } else {
        prev.innerHTML = (ticket.side === 'BUY' ? 'Cost ' : ticket.side === 'SELL' ? 'You receive ' : ticket.side === 'SHORT' ? 'Collateral set aside ' : 'Collateral released ') +
          '<b>' + inr(chk.value) + '</b>' + (chk.fees ? ' + ' + inr(chk.fees) + ' brokerage' : '') + ' · free cash after <b>' + inr(MockTrade.availableCash({ cash: chk.cashAfter, locked: chk.lockedAfter })) + '</b>';
      }
    }
    const place = $('#me-t-place');
    if (place) {
      place.disabled = !chk.ok;
      place.className = 'me-btn wide ' + (ticket.side === 'BUY' || ticket.side === 'COVER' ? 'buy' : 'sell');
      place.textContent = chk.ok ? chk.label : 'Place order';
    }
  }

  async function loadTicketQuote() {
    const out = $('#me-t-msg');
    try {
      ticket.symbol = Vault.normSymbol($('#me-t-sym').value);
    } catch (e) {
      ticketQuote = null;
      updateTicketUI();
      if (out) out.innerHTML = msg('err', e.message);
      return;
    }
    if (out) out.innerHTML = '';
    const q = $('#me-t-quote');
    if (q) q.textContent = 'Fetching price…';
    ticketQuote = await freshQuote(ticket.symbol);
    if (ticketQuote && ticket.type === 'LIMIT' && !ticket.limit) ticket.limit = ticketQuote.price.toFixed(2);
    if (ticketQuote && $('#me-t-limit') && !$('#me-t-limit').value) $('#me-t-limit').value = ticket.limit;
    updateTicketUI();
    if (!ticketQuote && out) out.innerHTML = msg('err', "Couldn't get a price for " + ticket.symbol + '. Check the symbol, or try again in a moment.');
  }

  function paintOpenOrders() {
    const el = $('#me-t-open');
    if (!el) return;
    el.innerHTML = waiting.length
      ? '<div class="me-card"><h3>Open orders <span class="me-count">' + waiting.length + '</span></h3>' +
        waiting.map((p) =>
          '<div class="me-row" data-id="' + esc(p.id) + '"><div class="me-row-main"><div class="me-sym">' + esc(p.symbol) +
          ' <span class="me-pill ' + (p.amo ? 'mis' : 'off') + '">' + (p.amo ? 'AMO' : 'Waiting') + '</span></div>' +
          '<div class="me-name">' + esc(describeWaiting(p)) + (p.plan ? ', with an automatic exit' : '') + '</div></div>' +
          '<div class="me-actions"><button class="me-btn" data-act="pend-cancel">Cancel</button></div></div>').join('') +
        '<div class="me-note-line">These are checked while this app is open. If it was closed, the next time you open it the app looks at the days it missed and fills at your price, or at the open if the price jumped past it.</div></div>'
      : '';
  }

  function paintPositions() {
    const el = $('#me-t-positions');
    if (!el || !acct) return;
    const rows = MockTrade.unrealized(acct, priceMap());
    el.innerHTML = '<div class="me-card"><h3>Positions</h3>' + (rows.length
      ? rows.map((r) => {
          const x = r.kind === 'LEGACY' ? null : exits.find((e) => e.symbol === r.symbol && e.side === (r.kind === 'SHORT' ? 'SHORT' : 'LONG'));
          const st = x && exitState[x.id] && exitState[x.id].stop != null && x.trailPct != null ? ' (stop now ' + inr(exitState[x.id].stop) + ')' : '';
          const editing = exitEditKey === r.key && r.kind !== 'LEGACY';
          return '<div class="me-row" data-key="' + esc(r.key) + '"><div class="me-row-main"><div class="me-sym">' + esc(r.symbol) +
            ' <span class="me-pill ' + (r.kind === 'SHORT' ? 'mis' : 'off') + '">' + (r.kind === 'SHORT' ? 'Short' : r.kind === 'LEGACY' ? 'Old intraday' : 'Long') + '</span></div>' +
            '<div class="me-name">' + fmt(r.qty, 0) + ' × ' + fmt(r.avgPrice) + (r.priced ? '' : ' · no live price') + '</div>' +
            (x ? '<div class="me-name">Auto-exit: ' + esc(exitSummary(x)) + esc(st) + '</div>' : '') + '</div>' +
            '<div class="me-px"><div class="me-price">' + inr(r.last) + '</div><div class="me-chg ' + tone(r.pnl) + '">' + sgn(r.pnl, 0) + ' (' + sgn(r.pnlPct, 1) + '%)</div></div>' +
            '<div class="me-actions"><button class="me-btn" data-act="pos-close">' + (r.kind === 'SHORT' ? 'Cover' : 'Sell') + '</button>' +
            (r.kind === 'LEGACY' ? '' : '<button class="me-btn" data-act="exit-open">' + (x ? 'Edit auto-exit' : 'Auto-exit') + '</button>') + '</div>' +
            (editing
              ? '<div class="me-exitform" style="grid-column:1 / -1"><div class="me-form"><input id="me-x-stop" inputmode="decimal" placeholder="Stop-loss price" value="' + esc(x && x.stop != null ? x.stop : '') + '" />' +
                '<input id="me-x-target" inputmode="decimal" placeholder="Target price" value="' + esc(x && x.target != null ? x.target : '') + '" /></div>' +
                '<div class="me-form"><input id="me-x-trail" inputmode="decimal" placeholder="Trailing stop %" value="' + esc(x && x.trailPct != null ? x.trailPct : '') + '" />' +
                '<input type="date" id="me-x-sellon" aria-label="Sell on this date" value="' + esc(x && x.sellOn ? x.sellOn : '') + '" /></div>' +
                '<div class="me-form"><button class="me-btn primary" data-act="exit-save">Save</button>' + (x ? '<button class="me-btn" data-act="exit-remove">Remove</button>' : '') +
                '<button class="me-btn ghost" data-act="exit-close">Close</button></div><div id="me-x-msg"></div></div>'
              : '') + '</div>';
        }).join('')
      : '<div class="me-empty">No open positions. Use the ticket above to place your first order.</div>') +
      '<div class="me-note-line">Automatic exits sell (or buy back, for a short) your whole position, and are checked while this app is open and replayed from daily prices when you come back.</div></div>';
  }

  function paintOrders() {
    const el = $('#me-t-orders');
    if (!el) return;
    el.innerHTML = '<div class="me-card"><h3>Recent orders</h3>' + (orders.length
      ? '<div class="me-scroll"><table class="data-table me-table"><thead><tr><th>When (IST)</th><th>Order</th><th>Price</th><th>Note</th></tr></thead><tbody>' +
        orders.slice(0, 15).map((o) =>
          '<tr><td>' + esc(when(o.ts)) + '</td><td class="' + (o.side === 'BUY' || o.side === 'COVER' ? 'me-up' : 'me-down') + '"><b>' + esc(o.side) + '</b> ' +
          esc(o.symbol) + ' × ' + fmt(o.qty, 0) + '</td><td>' + fmt(o.price) + '</td><td>' + esc(o.note || (o.fees ? 'brokerage ' + fmt(o.fees) : '')) + '</td></tr>').join('') +
        '</tbody></table></div>'
      : '<div class="me-empty">No orders yet.</div>') + '</div>';
  }

  function paintBoard(rows, note) {
    const el = $('#me-t-board');
    if (!el) return;
    const mine = Vault.mode() === 'cloud' && typeof FB !== 'undefined' && FB.user() ? FB.user().uid : null;
    const google = Vault.mode() === 'cloud' && !Vault.isGuest();
    el.innerHTML = '<div class="me-card"><h3>🏆 Leaderboard</h3>' +
      (Vault.mode() !== 'cloud'
        ? '<div class="me-note-line">Sign in with Google (box at the bottom of the page) to post your score and see other players.</div>'
        : '<div class="me-form">' + (google ? '<button class="me-btn primary" data-act="lb-post">Post my score</button>' : '') +
          '<button class="me-btn" data-act="lb-load">' + (rows ? 'Refresh' : 'Show top players') + '</button></div>' +
          (google ? '' : '<div class="me-note-line">Guests can look but not post. Sign in with Google to join.</div>')) +
      (rows ? (rows.length
        ? '<div class="me-scroll"><table class="data-table me-table"><thead><tr><th>#</th><th>Player</th><th>Value</th><th>Return</th></tr></thead><tbody>' +
          rows.map((r, i) => '<tr' + (r.uid === mine ? ' class="me-mine"' : '') + '><td>' + (i + 1) + '</td><td>' + esc(r.displayName) + (r.uid === mine ? ' (you)' : '') + '</td><td>' + fmt(r.equity, 0) + '</td><td class="' + tone(r.returnPct) + '">' + sgn(r.returnPct) + '%</td></tr>').join('') + '</tbody></table></div>'
        : '<div class="me-empty">Nobody has posted yet.</div>') : '') +
      (note ? msg(note.kind, note.text) : '') +
      '<div class="me-note-line">Scores are self-reported. The database checks that each trade adds up, but it cannot verify market prices, so treat this as friendly competition.</div></div>';
  }

  async function loadTradeState() {
    acct = await Vault.mock.account();
    if (!acct) return false;
    const [o, h, w, x, p] = await Promise.all([
      Vault.mock.orders(60), Vault.holdings.list().catch(() => []), Vault.watchlist.list().catch(() => []),
      Vault.mock.list('exits').catch(() => []), Vault.mock.list('pending').catch(() => [])
    ]);
    orders = o; pItems = h; wItems = w; exits = x; waiting = p;
    return true;
  }

  function paintTrade() {
    paintSummary(); paintTicket(); paintOpenOrders(); paintPositions(); paintOrders();
  }

  async function renderTrade() {
    const t = ++token.trade;
    const pane = $('#me-pane-trade');
    try {
      const has = await loadTradeState();
      if (t !== token.trade) return;
      if (!has) {
        pane.innerHTML = startCard();
        return;
      }
      if (!ticket.symbol) {
        const cur = currentTicker();
        if (cur) ticket.symbol = cur;
      }
      tradeShell();
      paintTrade();
      paintBoard(null);
      await refreshTradeQuotes(false, t);
    } catch (e) {
      if (t === token.trade) pane.innerHTML = errorCard(e, 'trade');
    }
  }

  async function refreshTradeQuotes(force, t) {
    const mine = t || token.trade;
    if (!acct) return;
    const syms = Array.from(new Set(Object.keys(acct.positions).map((k) => MockTrade.parseKey(k).symbol).concat(ticket.symbol ? [ticket.symbol] : [])));
    if (syms.length) {
      const res = await getQuotes(syms, force);
      if (mine !== token.trade || tab !== 'trade') return;
      if (ticket.symbol && res[ticket.symbol]) ticketQuote = res[ticket.symbol];
      paintSummary(); paintPositions(); updateTicketUI();
    }
    await runAutomation();
  }

  // ---- automation: waiting orders first (they may open positions), then exits ----
  function toast(text) {
    if (typeof document === 'undefined') return;
    let el = $('#me-toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'me-toast';
      el.style.cssText = 'position:fixed;left:12px;right:12px;bottom:78px;z-index:60;background:#1b1f3b;color:#fff;padding:12px 14px;border-radius:10px;font-size:13px;line-height:1.5;box-shadow:0 8px 24px rgba(0,0,0,.3);cursor:pointer';
      el.addEventListener('click', () => { el.style.display = 'none'; select('trade'); if (typeof App !== 'undefined') App.showView('me'); });
      document.body.appendChild(el);
    }
    el.textContent = text + ' Tap to open Mock trading.';
    el.style.display = 'block';
    clearTimeout(toast.t);
    toast.t = setTimeout(() => { el.style.display = 'none'; }, 15000);
  }

  async function runAutomation() {
    if (autoBusy) return;
    autoBusy = true;
    const lines = [];
    try {
      if (!acct) acct = await Vault.mock.account();
      if (!acct) return;
      exits = await Vault.mock.list('exits');
      waiting = await Vault.mock.list('pending');
      if (!exits.length && !waiting.length) return;
      const symbols = Array.from(new Set(exits.concat(waiting).map((x) => x.symbol)));
      let quotes = {};
      try { quotes = await getQuotes(symbols, true); } catch (e) { /* bars alone can still settle past days */ }
      const bars = {};
      await Promise.all(symbols.map(async (s) => { bars[s] = await getBars(s); }));
      const now = Date.now();
      const live = (s) => (quotes[s] ? { price: quotes[s].price, time: quotes[s].time } : null);

      for (const p of waiting.slice().sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))) {
        const res = MockTrade.evaluatePending(p, bars[p.symbol], live(p.symbol), now);
        if (res.fill) {
          lines.push(await fillWaiting(p, res.fill));
        } else if (res.expired) {
          await Vault.mock.remove('pending', p.id);
          lines.push('Your order to ' + describeWaiting(p) + ' expired without filling.');
        }
      }
      acct = await Vault.mock.account();
      exits = await Vault.mock.list('exits');

      for (const x of exits) {
        const key = x.side === 'SHORT' ? x.symbol + ':SHORT' : x.symbol;
        const pos = acct.positions[key];
        if (!pos) { await Vault.mock.remove('exits', x.id); continue; }
        const res = MockTrade.evaluateExit(x, bars[x.symbol], live(x.symbol), now);
        exitState[x.id] = { stop: res.stop, extreme: res.extreme };
        if (!res.fire) continue;
        const side = x.side === 'SHORT' ? 'COVER' : 'SELL';
        try {
          await Vault.mock.trade({ symbol: x.symbol, side, qty: pos.qty, price: res.fire.price, product: 'CNC', note: REASON_NOTE[res.fire.reason] },
            { remove: [{ col: 'exits', id: x.id }] });
          lines.push(SIDE_PAST[side] + ' ' + fmt(pos.qty, 0) + ' ' + x.symbol + ' at ' + inr(res.fire.price) + ' (' + REASON_TEXT[res.fire.reason] + ').');
        } catch (e) {
          if (e.code !== 'already-done') lines.push('Could not run the automatic exit on ' + x.symbol + ': ' + e.message);
        }
        acct = await Vault.mock.account();
      }
    } finally {
      autoBusy = false;
    }
    if (!lines.length) { paintPositions(); return; }
    autoNotice = { lines, at: Date.now() };
    acct = await Vault.mock.account();
    orders = await Vault.mock.orders(60);
    exits = await Vault.mock.list('exits');
    waiting = await Vault.mock.list('pending');
    if ($('#me-t-summary')) { paintAutoNotice(); paintSummary(); paintOpenOrders(); paintPositions(); paintOrders(); updateTicketUI(); }
    toast(lines[0] + (lines.length > 1 ? ' (+' + (lines.length - 1) + ' more)' : ''));
  }

  async function fillWaiting(p, fill) {
    const label = (p.amo ? 'AMO' : 'Limit order') + ': ';
    const order = { symbol: p.symbol, side: p.side, qty: p.qty, price: fill.price, product: 'CNC', note: p.amo ? 'AMO' : 'Limit' };
    const extras = { remove: [{ col: 'pending', id: p.id }] };
    let skipped = '';
    if (p.plan && (p.side === 'BUY' || p.side === 'SHORT')) {
      const x = MockTrade.exitFromPlan(p.plan, p.side, p.symbol, fill.price, fill.date);
      if (x.exit) extras.save = [{ col: 'exits', id: p.symbol + ':' + x.exit.side, data: x.exit }];
      else if (x.skipped) skipped = ' Its automatic exit was not set: ' + x.skipped;
    }
    try {
      await Vault.mock.trade(order, extras);
      return label + SIDE_PAST[p.side] + ' ' + fmt(p.qty, 0) + ' ' + p.symbol + ' at ' + inr(fill.price) + '.' + skipped;
    } catch (e) {
      if (e.code === 'already-done') return label + describeWaiting(p) + ' was already handled.';
      await Vault.mock.remove('pending', p.id);
      return label + 'could not run (' + e.message + ') so it was cancelled: ' + describeWaiting(p) + '.';
    }
  }

  async function placeOrder() {
    const out = $('#me-t-msg');
    const place = $('#me-t-place');
    if (!acct || !place || place.disabled) return;
    place.disabled = true;
    try {
      // Fill at the freshest price, not the one on screen a minute ago.
      const fresh = await freshQuote(ticket.symbol);
      if (!fresh) throw new Error("Couldn't get a fresh price, so the order was not placed. Try again.");
      const moved = ticketQuote && Math.abs(fresh.price / ticketQuote.price - 1) > 0.002;
      const prevPrice = ticketQuote ? ticketQuote.price : fresh.price;
      ticketQuote = fresh;
      const now = Date.now();
      const today = MockTrade.ist(now).date;
      const chk = checkTicket(ticket, acct, fresh, now);
      if (!chk.ok) throw new Error(chk.text);
      const qty = Number(ticket.qty);
      const d = chk.decision;
      let text;
      if (d.mode === 'now') {
        const order = { symbol: ticket.symbol, side: ticket.side, qty, price: d.price, product: ticket.legacy ? 'MIS' : 'CNC', note: ticket.type === 'LIMIT' ? 'Limit' : d.practice ? 'Practice fill' : '' };
        const extras = {};
        let skipped = '';
        if (chk.plan) {
          const x = MockTrade.exitFromPlan(chk.plan, ticket.side, ticket.symbol, d.price, today);
          if (x.exit) extras.save = [{ col: 'exits', id: ticket.symbol + ':' + x.exit.side, data: x.exit }];
          else if (x.skipped) skipped = ' Its automatic exit was not set: ' + x.skipped;
        }
        const r = await Vault.mock.trade(order, extras);
        text = SIDE_PAST[ticket.side] + ' ' + fmt(qty, 0) + ' ' + ticket.symbol + ' at ' + inr(d.price) + (r.fees ? ' (brokerage ' + inr(r.fees) + ')' : '') + '.' +
          (extras.save ? ' Automatic exit set: ' + exitSummary(extras.save[0].data) + '.' : '') + skipped +
          (moved ? ' The price moved from ' + inr(prevPrice) + ' while you were deciding.' : '');
      } else {
        const doc = {
          symbol: ticket.symbol, side: ticket.side, qty, type: ticket.type, validity: ticket.gtt ? 'DATE' : 'DAY', amo: d.amo,
          activeFrom: d.amo ? MockTrade.amoActiveFrom(now) : today, createdDate: today, note: d.amo ? 'AMO' : 'Limit'
        };
        if (ticket.type === 'LIMIT') doc.limitPrice = Number(ticket.limit);
        if (ticket.gtt) doc.validTill = ticket.till;
        if (chk.plan) doc.plan = chk.plan;
        await Vault.mock.save('pending', null, doc);
        text = d.amo
          ? 'AMO placed: ' + describeWaiting(doc) + '. It runs at the next market open.'
          : 'Limit order placed: ' + describeWaiting(doc) + '. It waits until the price gets there.';
      }
      await loadTradeState();
      ticket.qty = '';
      paintTrade();
      const o2 = $('#me-t-msg');
      if (o2) o2.innerHTML = msg('ok', text);
    } catch (e) {
      if (out) out.innerHTML = msg('err', e.message);
      updateTicketUI();
    }
  }

  async function saveExit(key) {
    const out = $('#me-x-msg');
    try {
      const k = MockTrade.parseKey(key);
      const side = k.kind === 'SHORT' ? 'SHORT' : 'LONG';
      const price = (await freshQuote(k.symbol));
      if (!price) throw new Error("Couldn't get a price to check your levels against. Try again.");
      const x = { target: $('#me-x-target').value, stop: $('#me-x-stop').value, trailPct: $('#me-x-trail').value, sellOn: $('#me-x-sellon').value };
      const err = MockTrade.validateExit(side, price.price, x, todayIST());
      if (err) throw new Error(err);
      const data = { symbol: k.symbol, side, startPrice: price.price, createdDate: todayIST() };
      if (x.target !== '') data.target = Number(x.target);
      if (x.stop !== '') data.stop = Number(x.stop);
      if (x.trailPct !== '') data.trailPct = Number(x.trailPct);
      if (x.sellOn) data.sellOn = x.sellOn;
      await Vault.mock.save('exits', k.symbol + ':' + side, data);
      exitEditKey = null;
      exits = await Vault.mock.list('exits');
      paintPositions();
      runAutomation().catch(() => {});
    } catch (e) {
      if (out) out.innerHTML = msg('err', e.message);
    }
  }

  async function runBackground() {
    try {
      await runAutomation();
    } catch (e) {
      console.warn('Automatic order check failed:', e);
    }
  }

  // --------------------------------- title buttons ---------------------------------
  async function syncTitleButtons() {
    const row = $('#asset-actions');
    const btn = $('#watch-toggle');
    if (!row || !btn) return;
    const cur = currentTicker();
    row.style.display = cur ? 'flex' : 'none';
    if (!cur) return;
    try {
      const list = await Vault.watchlist.list();
      const on = list.some((i) => i.symbol === cur);
      btn.textContent = on ? '★ Watching' : '☆ Watch';
      btn.dataset.on = on ? '1' : '0';
    } catch (e) {
      btn.textContent = '☆ Watch';
    }
  }

  // ------------------------------------ wiring ------------------------------------
  function select(name) {
    tab = ['watch', 'portfolio', 'trade'].includes(name) ? name : 'watch';
  }
  function paintTabs() {
    $$('.me-tab').forEach((b) => b.classList.toggle('active', b.dataset.meTab === tab));
    ['watch', 'portfolio', 'trade'].forEach((n) => {
      const p = $('#me-pane-' + n);
      if (p) p.classList.toggle('hidden', n !== tab);
    });
  }
  async function render() {
    paintTabs();
    renderBanner();
    if (tab === 'watch') await renderWatch();
    else if (tab === 'portfolio') await renderPortfolio();
    else await renderTrade();
  }
  function show() {
    startTick();
    return render();
  }
  function hide() {
    stopTick();
  }
  function startTick() {
    stopTick();
    tickTimer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      if (tab === 'watch') { refreshWatchQuotes(true).catch(() => {}); runBackground(); }
      else if (tab === 'portfolio') { refreshPortfolioQuotes(true).catch(() => {}); runBackground(); }
      else refreshTradeQuotes(true).catch(() => {});
    }, 60000);
  }
  function stopTick() {
    if (tickTimer) clearInterval(tickTimer);
    tickTimer = null;
  }

  async function onClick(e) {
    const el = e.target.closest('[data-act],[data-side],[data-type]');
    if (!el) return;
    if (el.dataset.side) {
      ticket.side = el.dataset.side;
      if (ticket.side !== 'SELL') ticket.legacy = false;
      updateTicketUI();
      return;
    }
    if (el.dataset.type) {
      ticket.type = el.dataset.type;
      if (ticket.type === 'LIMIT' && !ticket.limit && ticketQuote) {
        ticket.limit = ticketQuote.price.toFixed(2);
        if ($('#me-t-limit')) $('#me-t-limit').value = ticket.limit;
      }
      updateTicketUI();
      return;
    }
    const act = el.dataset.act;
    const row = el.closest('[data-sym]');
    const sym = row ? row.dataset.sym : null;
    try {
      if (act === 'retry') { select(el.dataset.tab); await render(); }
      else if (act === 'migrate') {
        el.disabled = true;
        const status = $('#me-migrate-status');
        try {
          const s = await Vault.migrate((m) => { if (status) status.textContent = ' ' + m; });
          await render();
          const b = $('#me-banner');
          if (b) b.innerHTML = '<div class="me-msg ok">Moved to your account: ' + s.watchlist + ' watchlist stock(s), ' + s.holdings + ' holding(s)' +
            (s.holdingsKept ? ' (' + s.holdingsKept + ' already in your account were kept)' : '') +
            (s.game === 'moved' ? ', and your mock game.' : s.game === 'kept-account' ? '. Your account already had a mock game, so that one was kept.' : '.') + '</div>';
        } catch (err) {
          el.disabled = false;
          if (status) status.textContent = ' ' + err.message;
        }
      }
      else if (act === 'watch-add') await watchAdd($('#me-w-sym').value);
      else if (act === 'watch-add-current') await watchAdd(currentTicker());
      else if (act === 'watch-refresh') { el.disabled = true; await refreshWatchQuotes(true); }
      else if (act === 'scan-run') { scanAuto = true; await runScan(true); }
      else if (act === 'scan-stop') { scanAuto = false; scan.stop = true; el.disabled = true; el.textContent = 'Stopping after this one…'; }
      else if (act === 'scan-share') await shareScan();
      else if (act === 'remove' && sym) { await Vault.watchlist.remove(sym); syncTitleButtons(); await renderWatch(); }
      else if (act === 'note' && sym) {
        const cur = (wItems.find((i) => i.symbol === sym) || {}).note || '';
        const n = window.prompt('Note for ' + sym + ' (up to 280 characters)', cur);
        if (n !== null) { await Vault.watchlist.add(sym, n); await renderWatch(); }
      }
      else if (act === 'analyse' && sym) { App.analyse(sym); }
      else if (act === 'trade' && sym) { ticket.symbol = sym; ticketQuote = null; select('trade'); await render(); loadTicketQuote(); }
      else if (act === 'mock-open') { select('trade'); await render(); }
      else if (act === 'hold-save') await holdSave();
      else if (act === 'hold-refresh') { el.disabled = true; await refreshPortfolioQuotes(true); }
      else if (act === 'hold-edit' && sym) { paintPortfolio(sym); const f = $('#me-h-qty'); if (f) f.focus(); }
      else if (act === 'hold-remove' && sym) { if (window.confirm('Remove ' + sym + ' from your portfolio?')) { await Vault.holdings.remove(sym); await renderPortfolio(); } }
      else if (act === 'game-start') {
        const out = $('#me-t-startmsg');
        try { await Vault.mock.create(Number($('#me-t-bank').value)); await renderTrade(); }
        catch (err) { if (out) out.innerHTML = msg('err', err.message); }
      }
      else if (act === 'game-reset') {
        if (window.confirm('Delete this game and start over? Your order history will be erased.')) { await Vault.mock.reset(); ticketQuote = null; autoNotice = null; exitEditKey = null; await renderTrade(); }
      }
      else if (act === 'trade-refresh') { el.disabled = true; await refreshTradeQuotes(true); await renderTrade(); }
      else if (act === 'tk-get') await loadTicketQuote();
      else if (act === 'tk-max') { const c = checkTicket(ticket, acct, ticketQuote, Date.now()); if (c.max) { ticket.qty = String(c.max); $('#me-t-qty').value = ticket.qty; updateTicketUI(); } }
      else if (act === 'tk-place') await placeOrder();
      else if (act === 'pos-close') {
        const key = el.closest('[data-key]').dataset.key; const k = MockTrade.parseKey(key);
        ticket = Object.assign(blankTicket(k.symbol), { side: k.kind === 'SHORT' ? 'COVER' : 'SELL', qty: String(acct.positions[key].qty), legacy: k.kind === 'LEGACY' });
        ticketQuote = null; paintTicket(); loadTicketQuote();
        const t = $('#me-t-ticket'); if (t && t.scrollIntoView) t.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
      else if (act === 'pend-cancel') {
        const id = el.closest('[data-id]').dataset.id;
        await Vault.mock.remove('pending', id); waiting = await Vault.mock.list('pending'); paintOpenOrders();
      }
      else if (act === 'lim-dec' || act === 'lim-inc') {
        const cur = Number(ticket.limit) || (ticketQuote ? ticketQuote.price : 0);
        if (cur > 0) { ticket.limit = Math.max(0.05, Math.round((cur + (act === 'lim-inc' ? 0.05 : -0.05)) * 100) / 100).toFixed(2); $('#me-t-limit').value = ticket.limit; updateTicketUI(); }
      }
      else if (act === 'exit-open') { exitEditKey = el.closest('[data-key]').dataset.key; paintPositions(); }
      else if (act === 'exit-close') { exitEditKey = null; paintPositions(); }
      else if (act === 'exit-save') await saveExit(el.closest('[data-key]').dataset.key);
      else if (act === 'exit-remove') {
        const k = MockTrade.parseKey(el.closest('[data-key]').dataset.key);
        await Vault.mock.remove('exits', k.symbol + ':' + (k.kind === 'SHORT' ? 'SHORT' : 'LONG'));
        exitEditKey = null; exits = await Vault.mock.list('exits'); paintPositions();
      }
      else if (act === 'lb-load') { paintBoard(await Vault.leaderboard.top(20)); }
      else if (act === 'lb-post') {
        const syms = Object.keys(acct.positions).map((k) => MockTrade.parseKey(k).symbol);
        const px = {}; const qs = await getQuotes(syms, true); syms.forEach((s) => { if (qs[s]) px[s] = qs[s].price; });
        let note;
        try { const r = await Vault.leaderboard.publish(px); note = { kind: 'ok', text: 'Posted: ' + inr(r.equity, 0) + ' (' + sgn(r.returnPct) + '%).' }; }
        catch (err) { note = { kind: 'err', text: /permission|insufficient/i.test(err.message) ? 'You can post once a minute. Try again shortly.' : err.message }; }
        paintBoard(await Vault.leaderboard.top(20), note);
      }
    } catch (err) {
      console.warn(err);
      const out = $('#me-t-msg') || $('#me-w-msg') || $('#me-h-msg');
      if (out) out.innerHTML = msg('err', err.message || 'Something went wrong.');
    }
  }

  function init() {
    if (started) return;
    started = true;
    const root = $('#view-me');
    if (!root) return;
    root.addEventListener('click', onClick);
    $$('.me-tab').forEach((b) => b.addEventListener('click', () => { select(b.dataset.meTab); render(); }));
    root.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      if (e.target.id === 'me-w-sym') watchAdd(e.target.value);
      else if (e.target.id === 'me-t-sym') loadTicketQuote();
      else if (e.target.id === 'me-h-cost' || e.target.id === 'me-h-qty') holdSave();
    });
    const ticketFields = { 'me-t-limit': 'limit', 'me-t-till': 'till', 'me-t-stop': 'stop', 'me-t-target': 'target', 'me-t-trail': 'trail', 'me-t-sellon': 'sellOn' };
    root.addEventListener('input', (e) => {
      if (e.target.id === 'me-t-qty') { ticket.qty = e.target.value.replace(/[^0-9]/g, ''); if (e.target.value !== ticket.qty) e.target.value = ticket.qty; updateTicketUI(); }
      else if (e.target.id === 'me-t-sym') { ticket.symbol = e.target.value.toUpperCase(); ticketQuote = null; updateTicketUI(); }
      else if (ticketFields[e.target.id]) { ticket[ticketFields[e.target.id]] = e.target.value; updateTicketUI(); }
    });
    root.addEventListener('change', (e) => {
      if (e.target.id === 'me-w-sort') { wSort = e.target.value; paintWatch(); }
      else if (e.target.id === 'me-t-sym') loadTicketQuote();
      else if (e.target.id === 'me-t-gtt') { ticket.gtt = e.target.checked; updateTicketUI(); }
      else if (e.target.id === 'me-t-plan') { ticket.plan = e.target.checked; updateTicketUI(); }
      else if (e.target.id === 'me-t-practice') { ticket.practice = e.target.checked; updateTicketUI(); }
      else if (ticketFields[e.target.id]) { ticket[ticketFields[e.target.id]] = e.target.value; updateTicketUI(); }
    });
    $$('.more-item[data-me]').forEach((b) =>
      b.addEventListener('click', () => {
        select(b.dataset.me);
        const sheet = $('#more-sheet');
        if (sheet) sheet.classList.remove('open');
        App.showView('me');
      })
    );
    const wt = $('#watch-toggle');
    if (wt) wt.addEventListener('click', async () => {
      const cur = currentTicker();
      if (!cur) return;
      wt.disabled = true;
      try {
        if (wt.dataset.on === '1') await Vault.watchlist.remove(cur);
        else await Vault.watchlist.add(cur, '');
      } catch (err) { console.warn(err); }
      wt.disabled = false;
      syncTitleButtons();
    });
    const top = $('#money-top');
    if (top) top.addEventListener('click', () => App.showView('me'));
    const ts = $('#trade-shortcut');
    if (ts) ts.addEventListener('click', () => {
      const cur = currentTicker();
      if (cur) { ticket = blankTicket(cur); ticketQuote = null; }
      select('trade');
      App.showView('me');
    });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) {
        if (tickTimer && tab === 'trade') refreshTradeQuotes(true).catch(() => {});
        else runBackground();
      }
    });
    if (typeof FB !== 'undefined') {
      FB.onAuth(() => {
        syncTitleButtons();
        if ($('#view-me') && !$('#view-me').classList.contains('hidden')) render();
        else setTimeout(runBackground, 1500);
      });
    }
    syncTitleButtons();
    // Waiting orders and automatic exits can only act while the app is open, so check as soon as it opens.
    setTimeout(runBackground, 2500);
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
  }

  return { init, show, hide, select, syncTitleButtons, portfolioStats, concentrationNote, checkTicket, runBackground };
})();
