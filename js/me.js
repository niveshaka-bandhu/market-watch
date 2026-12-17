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
  function checkTicket(t, acct, quote, nowMs) {
    const out = { ok: false, text: '', value: 0, fees: 0, cashAfter: null, max: 0 };
    if (!acct) return Object.assign(out, { text: 'Start a game first.' });
    if (!t.symbol) return Object.assign(out, { text: 'Enter a symbol.' });
    if (!quote) return Object.assign(out, { text: 'Tap "Get price" to load a live price.' });
    const key = MockTrade.posKey({ symbol: t.symbol, product: t.product });
    const held = acct.positions[key] ? acct.positions[key].qty : 0;
    out.max = t.side === 'BUY' ? MockTrade.maxBuyQty(acct.cash, quote.price, t.product) : held;
    if (t.product === 'MIS' && !MockTrade.canTradeIntraday(nowMs, quote.time)) {
      return Object.assign(out, { text: 'Intraday orders are open 9:15 am to 3:20 pm IST on trading days.' });
    }
    const qty = Number(t.qty);
    if (!t.qty || !Number.isInteger(qty) || qty < 1) return Object.assign(out, { text: 'Enter a whole number of shares.' });
    try {
      const r = MockTrade.applyOrder(acct, { symbol: t.symbol, side: t.side, qty, price: quote.price, product: t.product });
      return Object.assign(out, { ok: true, value: r.value, fees: r.fees, cashAfter: r.cash });
    } catch (e) {
      return Object.assign(out, { text: e.message });
    }
  }

  // ------------------------------- shared pieces -------------------------------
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
        ? '<div class="me-toolbar"><span class="me-note-line">' + (newest ? 'Prices as of ' + esc(clock(newest)) + '. May be delayed.' : 'Loading prices…') + '</span>' +
          '<span><select id="me-w-sort" aria-label="Sort"><option value="added"' + (wSort === 'added' ? ' selected' : '') + '>Order added</option>' +
          '<option value="chg"' + (wSort === 'chg' ? ' selected' : '') + '>Biggest mover</option><option value="az"' + (wSort === 'az' ? ' selected' : '') + '>A to Z</option></select> ' +
          '<button class="me-btn" data-act="watch-refresh">Refresh</button></span></div>' + rows
        : '<div class="me-empty">Nothing here yet. Add a symbol above, or tap <b>☆ Watch</b> on any stock you analyse.</div>') +
      '</div>';
  }

  async function renderWatch() {
    const t = ++token.watch;
    const pane = $('#me-pane-watch');
    try {
      wItems = await Vault.watchlist.list();
      if (t !== token.watch) return;
      paintWatch();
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
            '<td class="me-rowbtns"><button class="me-btn ghost" data-act="hold-edit" aria-label="Edit ' + esc(r.symbol) + '">✎</button>' +
            '<button class="me-btn ghost" data-act="hold-remove" aria-label="Remove ' + esc(r.symbol) + '">✕</button></td></tr>').join('') +
          '</tbody></table></div><div class="me-note-line">Prices come from Yahoo Finance and may be delayed. Weights use current value.</div></div>'
        : '');
  }

  async function renderPortfolio() {
    const t = ++token.portfolio;
    try {
      pItems = await Vault.holdings.list();
      if (t !== token.portfolio) return;
      paintPortfolio();
      await refreshPortfolioQuotes(false, t);
    } catch (e) {
      if (t === token.portfolio) $('#me-pane-portfolio').innerHTML = errorCard(e, 'portfolio');
    }
  }
  async function refreshPortfolioQuotes(force, t) {
    const mine = t || token.portfolio;
    if (!pItems.length) return;
    await getQuotes(pItems.map((h) => h.symbol), force);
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
  let acct = null;
  let orders = [];
  let ticket = { symbol: '', side: 'BUY', product: 'CNC', qty: '' };
  let ticketQuote = null;
  let sqBusy = false;
  // The last square-off notice. Kept in memory (not just on screen) because the
  // panel is redrawn right after a refresh, and the player must still see it.
  let sqNotice = null; // { html, at }

  function tradeShell() {
    $('#me-pane-trade').innerHTML =
      '<div id="me-t-sq"></div><div id="me-t-summary"></div><div id="me-t-ticket"></div>' +
      '<div id="me-t-positions"></div><div id="me-t-orders"></div><div id="me-t-board"></div>';
    paintSqNotice();
  }

  function paintSqNotice() {
    const el = $('#me-t-sq');
    if (el) el.innerHTML = sqNotice && Date.now() - sqNotice.at < 10 * 60000 ? sqNotice.html : '';
  }

  function startCard() {
    return '<div class="me-card"><h3>🎮 Mock trading</h3>' +
      '<p class="me-note-line">Practise with virtual money and real prices. Delivery trades fill at the latest traded price at any hour. ' +
      'Intraday trades are open 9:15 am to 3:20 pm IST on trading days and are squared off automatically at 3:20 pm. Long-only, no shorting. Nothing here is real money or advice.</p>' +
      '<div class="me-form"><select id="me-t-bank" aria-label="Starting money">' +
      [100000, 500000, 1000000, 5000000].map((n) => '<option value="' + n + '"' + (n === 1000000 ? ' selected' : '') + '>' + inr(n, 0) + '</option>').join('') +
      '</select><button class="me-btn primary" data-act="game-start">Start game</button></div><div id="me-t-startmsg"></div></div>';
  }

  function paintSummary() {
    if (!acct) return;
    const syms = Array.from(new Set(Object.keys(acct.positions).map((k) => MockTrade.parseKey(k).symbol)));
    const prices = {};
    syms.forEach((s) => { if (cachedQuotes([s])[s]) prices[s] = cachedQuotes([s])[s].price; });
    const eq = MockTrade.equity(acct, prices);
    const ret = (eq / acct.startingCash - 1) * 100;
    const open = MockTrade.unrealized(acct, prices).reduce((a, r) => a + r.pnl, 0);
    $('#me-t-summary').innerHTML =
      '<div class="me-card"><div class="me-toolbar"><h3>🎮 Your game</h3><span>' +
      '<button class="me-btn" data-act="trade-refresh">Refresh prices</button> <button class="me-btn ghost" data-act="game-reset">Reset</button></span></div>' +
      '<div class="me-stats"><div class="me-stat"><div class="k">Total value</div><div class="v">' + inr(eq, 0) + '</div></div>' +
      '<div class="me-stat"><div class="k">Return</div><div class="v ' + tone(ret) + '">' + sgn(ret) + '%</div></div>' +
      '<div class="me-stat"><div class="k">Cash</div><div class="v">' + inr(acct.cash, 0) + '</div></div>' +
      '<div class="me-stat"><div class="k">Open P&amp;L</div><div class="v ' + tone(open) + '">' + sgn(open, 0) + '</div></div></div>' +
      '<div class="me-note-line">Started with ' + inr(acct.startingCash, 0) + ' · ' + acct.orderCount + ' order' + (acct.orderCount === 1 ? '' : 's') + '</div></div>';
  }

  function marketLine(q) {
    const open = MockTrade.isMarketOpen(Date.now());
    const base = open ? 'Market open' : 'Market closed';
    return '<span class="me-pill ' + (open ? 'on' : 'off') + '">' + base + '</span>' +
      (q ? ' as of ' + esc(clock(q.time)) + (open ? '' : ' (last trade)') : '');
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
      '<div class="me-segs" role="group" aria-label="Side"><button class="me-seg" data-side="BUY">Buy</button><button class="me-seg" data-side="SELL">Sell</button></div>' +
      '<div class="me-segs" role="group" aria-label="Product"><button class="me-seg" data-product="CNC">Delivery</button><button class="me-seg" data-product="MIS">Intraday</button></div>' +
      '<div class="me-form"><input id="me-t-qty" placeholder="Quantity" inputmode="numeric" value="' + esc(ticket.qty) + '" />' +
      '<button class="me-btn" data-act="tk-max">Max</button></div>' +
      '<div id="me-t-preview" class="me-preview"></div>' +
      '<button id="me-t-place" class="me-btn wide" data-act="tk-place">Place order</button>' +
      '<div id="me-t-msg"></div></div>';
    updateTicketUI();
  }

  function updateTicketUI() {
    if (!$('#me-t-ticket') || !acct) return;
    const now = Date.now();
    $$('[data-side]').forEach((b) => b.classList.toggle('active', b.dataset.side === ticket.side));
    $$('[data-product]').forEach((b) => b.classList.toggle('active', b.dataset.product === ticket.product));
    const q = $('#me-t-quote');
    if (q) q.innerHTML = ticketQuote ? '<b>' + esc(ticket.symbol) + '</b> ' + inr(ticketQuote.price) +
      (ticketQuote.changePct == null ? '' : ' <span class="' + tone(ticketQuote.changePct) + '">' + sgn(ticketQuote.changePct) + '%</span>') + ' · ' + marketLine(ticketQuote)
      : marketLine(null);
    const chk = checkTicket(ticket, acct, ticketQuote, now);
    const prev = $('#me-t-preview');
    if (prev) {
      prev.innerHTML = chk.ok
        ? (ticket.side === 'BUY' ? 'Cost ' : 'You receive ') + '<b>' + inr(chk.value) + '</b>' + (chk.fees ? ' + ' + inr(chk.fees) + ' brokerage' : '') +
          ' · cash after <b>' + inr(chk.cashAfter) + '</b>'
        : esc(chk.text) + (chk.max ? ' <span class="me-note-line">(up to ' + chk.max + ')</span>' : '');
    }
    const place = $('#me-t-place');
    if (place) {
      place.disabled = !chk.ok;
      place.className = 'me-btn wide ' + (ticket.side === 'BUY' ? 'buy' : 'sell');
      place.textContent = chk.ok ? (ticket.side === 'BUY' ? 'Buy ' : 'Sell ') + ticket.qty + ' ' + ticket.symbol + (ticket.product === 'MIS' ? ' (intraday)' : '') : 'Place order';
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
    updateTicketUI();
    if (!ticketQuote && out) out.innerHTML = msg('err', "Couldn't get a price for " + ticket.symbol + '. Check the symbol, or try again in a moment.');
  }

  function paintPositions() {
    const el = $('#me-t-positions');
    if (!el || !acct) return;
    const prices = {};
    Object.keys(acct.positions).forEach((k) => {
      const s = MockTrade.parseKey(k).symbol;
      const c = cachedQuotes([s])[s];
      if (c) prices[s] = c.price;
    });
    const rows = MockTrade.unrealized(acct, prices);
    el.innerHTML = '<div class="me-card"><h3>Positions</h3>' + (rows.length
      ? rows.map((r) =>
          '<div class="me-row" data-key="' + esc(r.key) + '"><div class="me-row-main"><div class="me-sym">' + esc(r.symbol) +
          ' <span class="me-pill ' + (r.product === 'MIS' ? 'mis' : 'off') + '">' + (r.product === 'MIS' ? 'Intraday' : 'Delivery') + '</span></div>' +
          '<div class="me-name">' + fmt(r.qty, 0) + ' × ' + fmt(r.avgPrice) + (r.priced ? '' : ' · no live price') + '</div></div>' +
          '<div class="me-px"><div class="me-price">' + inr(r.last) + '</div><div class="me-chg ' + tone(r.pnl) + '">' + sgn(r.pnl, 0) + ' (' + sgn(r.pnlPct, 1) + '%)</div></div>' +
          '<div class="me-actions"><button class="me-btn" data-act="pos-sell">Sell</button></div></div>').join('')
      : '<div class="me-empty">No open positions. Use the ticket above to place your first order.</div>') + '</div>';
  }

  function paintOrders() {
    const el = $('#me-t-orders');
    if (!el) return;
    el.innerHTML = '<div class="me-card"><h3>Recent orders</h3>' + (orders.length
      ? '<div class="me-scroll"><table class="data-table me-table"><thead><tr><th>When (IST)</th><th>Order</th><th>Price</th><th>Fees</th></tr></thead><tbody>' +
        orders.slice(0, 15).map((o) =>
          '<tr><td>' + esc(when(o.ts)) + '</td><td class="' + (o.side === 'BUY' ? 'me-up' : 'me-down') + '"><b>' + esc(o.side) + '</b> ' +
          esc(o.symbol) + ' × ' + fmt(o.qty, 0) + (o.product === 'MIS' ? ' <small>intraday</small>' : '') + '</td><td>' + fmt(o.price) + '</td><td>' + (o.fees ? fmt(o.fees) : '—') + '</td></tr>').join('') +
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

  async function renderTrade() {
    const t = ++token.trade;
    const pane = $('#me-pane-trade');
    try {
      acct = await Vault.mock.account();
      if (t !== token.trade) return;
      if (!acct) {
        pane.innerHTML = startCard();
        return;
      }
      const [o, h, w] = await Promise.all([Vault.mock.orders(60), Vault.holdings.list().catch(() => []), Vault.watchlist.list().catch(() => [])]);
      if (t !== token.trade) return;
      orders = o; pItems = h; wItems = w;
      if (!ticket.symbol) {
        const cur = currentTicker();
        if (cur) ticket.symbol = cur;
      }
      tradeShell();
      paintSummary(); paintTicket(); paintPositions(); paintOrders(); paintBoard(null);
      await refreshTradeQuotes(false, t);
    } catch (e) {
      if (t === token.trade) pane.innerHTML = errorCard(e, 'trade');
    }
  }

  async function refreshTradeQuotes(force, t) {
    const mine = t || token.trade;
    if (!acct) return;
    const syms = Array.from(new Set(Object.keys(acct.positions).map((k) => MockTrade.parseKey(k).symbol).concat(ticket.symbol ? [ticket.symbol] : [])));
    if (!syms.length) return;
    const res = await getQuotes(syms, force);
    if (mine !== token.trade || tab !== 'trade') return;
    if (ticket.symbol && res[ticket.symbol]) ticketQuote = res[ticket.symbol];
    paintSummary(); paintPositions(); updateTicketUI();
    await autoSquareOff();
  }

  // Closes intraday positions that are past their time. A position still open
  // after 3:20 pm is closed at the live price; one carried past its trading day
  // is closed at THAT day's closing price, so waiting overnight to see the gap
  // never helps. If a needed price can't be fetched, nothing is closed and it
  // is tried again on the next refresh.
  async function autoSquareOff() {
    if (sqBusy || !acct) return;
    const due = MockTrade.dueSquareOffs(acct, orders, Date.now());
    if (!due.length) return;
    sqBusy = true;
    const done = [];
    const failed = [];
    try {
      for (const d of due) {
        let price = null;
        if (d.reason === 'stale' && d.openDate) {
          try {
            const c = await DataService.fetchDailyClose(tk(d.symbol), d.openDate);
            if (c && c.close > 0) price = c.close;
          } catch (e) { /* fall through */ }
        }
        if (price == null) {
          const q = await freshQuote(d.symbol);
          if (q) price = q.price;
        }
        if (price == null) { failed.push(d.symbol); continue; }
        try {
          await Vault.mock.trade({ symbol: d.symbol, side: 'SELL', qty: d.qty, price, product: 'MIS' });
          done.push(d.symbol + ' ' + fmt(d.qty, 0) + ' @ ' + inr(price));
        } catch (e) {
          failed.push(d.symbol);
        }
      }
    } finally {
      sqBusy = false;
    }
    if (done.length) {
      acct = await Vault.mock.account();
      orders = await Vault.mock.orders(60);
      paintSummary(); paintPositions(); paintOrders(); updateTicketUI();
      sqNotice = { at: Date.now(), html: msg('warn', 'Intraday positions squared off: ' + done.join(', ') + '.' + (failed.length ? ' Still open (no price yet): ' + failed.join(', ') + '.' : '')) };
      paintSqNotice();
    } else if (failed.length) {
      sqNotice = { at: Date.now(), html: msg('warn', 'Intraday positions are due to be squared off (' + failed.join(', ') + ') but a price could not be fetched. Trying again shortly.') };
      paintSqNotice();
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
      const chk = checkTicket(ticket, acct, fresh, Date.now());
      if (!chk.ok) throw new Error(chk.text);
      const order = { symbol: ticket.symbol, side: ticket.side, qty: Number(ticket.qty), price: fresh.price, product: ticket.product };
      const r = await Vault.mock.trade(order);
      acct = await Vault.mock.account();
      orders = await Vault.mock.orders(60);
      ticket.qty = '';
      paintSummary(); paintTicket(); paintPositions(); paintOrders();
      const o2 = $('#me-t-msg');
      if (o2) o2.innerHTML = msg('ok', (order.side === 'BUY' ? 'Bought ' : 'Sold ') + fmt(order.qty, 0) + ' ' + order.symbol + ' at ' + inr(order.price) +
        (r.fees ? ' (brokerage ' + inr(r.fees) + ')' : '') + '.' + (moved ? ' The price moved from ' + inr(prevPrice) + ' while you were deciding.' : ''));
    } catch (e) {
      if (out) out.innerHTML = msg('err', e.message);
      updateTicketUI();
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
      if (tab === 'watch') refreshWatchQuotes(true).catch(() => {});
      else if (tab === 'portfolio') refreshPortfolioQuotes(true).catch(() => {});
      else refreshTradeQuotes(true).catch(() => {});
    }, 60000);
  }
  function stopTick() {
    if (tickTimer) clearInterval(tickTimer);
    tickTimer = null;
  }

  async function onClick(e) {
    const el = e.target.closest('[data-act],[data-side],[data-product]');
    if (!el) return;
    if (el.dataset.side) { ticket.side = el.dataset.side; updateTicketUI(); return; }
    if (el.dataset.product) { ticket.product = el.dataset.product; updateTicketUI(); return; }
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
      else if (act === 'remove' && sym) { await Vault.watchlist.remove(sym); syncTitleButtons(); await renderWatch(); }
      else if (act === 'note' && sym) {
        const cur = (wItems.find((i) => i.symbol === sym) || {}).note || '';
        const n = window.prompt('Note for ' + sym + ' (up to 280 characters)', cur);
        if (n !== null) { await Vault.watchlist.add(sym, n); await renderWatch(); }
      }
      else if (act === 'analyse' && sym) { App.analyse(sym); }
      else if (act === 'trade' && sym) { ticket.symbol = sym; ticketQuote = null; select('trade'); await render(); loadTicketQuote(); }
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
        if (window.confirm('Delete this game and start over? Your order history will be erased.')) { await Vault.mock.reset(); ticketQuote = null; sqNotice = null; await renderTrade(); }
      }
      else if (act === 'trade-refresh') { el.disabled = true; await refreshTradeQuotes(true); await renderTrade(); }
      else if (act === 'tk-get') await loadTicketQuote();
      else if (act === 'tk-max') { const c = checkTicket(ticket, acct, ticketQuote, Date.now()); if (c.max) { ticket.qty = String(c.max); $('#me-t-qty').value = ticket.qty; updateTicketUI(); } }
      else if (act === 'tk-place') await placeOrder();
      else if (act === 'pos-sell') {
        const key = el.closest('[data-key]').dataset.key; const k = MockTrade.parseKey(key);
        ticket = { symbol: k.symbol, side: 'SELL', product: k.product, qty: String(acct.positions[key].qty) };
        ticketQuote = null; paintTicket(); loadTicketQuote();
        const t = $('#me-t-ticket'); if (t && t.scrollIntoView) t.scrollIntoView({ behavior: 'smooth', block: 'start' });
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
    root.addEventListener('input', (e) => {
      if (e.target.id === 'me-t-qty') { ticket.qty = e.target.value.replace(/[^0-9]/g, ''); if (e.target.value !== ticket.qty) e.target.value = ticket.qty; updateTicketUI(); }
      else if (e.target.id === 'me-t-sym') { ticket.symbol = e.target.value.toUpperCase(); ticketQuote = null; updateTicketUI(); }
    });
    root.addEventListener('change', (e) => {
      if (e.target.id === 'me-w-sort') { wSort = e.target.value; paintWatch(); }
      else if (e.target.id === 'me-t-sym') loadTicketQuote();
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
    const ts = $('#trade-shortcut');
    if (ts) ts.addEventListener('click', () => {
      const cur = currentTicker();
      if (cur) { ticket.symbol = cur; ticketQuote = null; }
      select('trade');
      App.showView('me');
    });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && tickTimer) {
        if (tab === 'trade') refreshTradeQuotes(true).catch(() => {});
      }
    });
    if (typeof FB !== 'undefined') {
      FB.onAuth(() => {
        syncTitleButtons();
        if ($('#view-me') && !$('#view-me').classList.contains('hidden')) render();
      });
    }
    syncTitleButtons();
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
  }

  return { init, show, hide, select, syncTitleButtons, portfolioStats, concentrationNote, checkTicket };
})();
