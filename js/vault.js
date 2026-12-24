/**
 * One storage interface for the watchlist, portfolio and mock game.
 *
 * Signed in (including as a guest)  -> your Firebase account, synced across devices.
 * Not signed in, or Firebase not set up -> this device only (localStorage).
 *
 * The screens never care which one is active. When someone signs in and still has
 * on-device data, migrate() moves it into their account.
 */
const Vault = (() => {
  const PREFIX = 'quantVault:v1:';
  const MAX_LOCAL_ORDERS = 300;
  const SYMBOL_RE = /^[A-Z0-9&.^-]{1,20}$/;

  const store = {
    get(k, d) {
      try {
        const v = localStorage.getItem(PREFIX + k);
        return v == null ? d : JSON.parse(v);
      } catch (e) {
        return d;
      }
    },
    set(k, v) {
      try {
        localStorage.setItem(PREFIX + k, JSON.stringify(v));
      } catch (e) {
        throw new Error('Could not save on this device (storage is full or blocked).');
      }
    },
    del(k) {
      try {
        localStorage.removeItem(PREFIX + k);
      } catch (e) {
        /* ignore */
      }
    }
  };

  function cloud() {
    return typeof FB !== 'undefined' && FB.user() ? FB : null;
  }
  const mode = () => (cloud() ? 'cloud' : 'local');
  const canSync = () => typeof FB !== 'undefined' && FB.isConfigured();
  const isGuest = () => !!(cloud() && FB.user().isAnonymous);

  function normSymbol(s) {
    const sym = String(s || '').trim().toUpperCase().replace(/\.(NS|BO)$/, '');
    if (!SYMBOL_RE.test(sym)) throw new Error('"' + s + '" is not a valid NSE symbol.');
    return sym;
  }
  // Firestore Timestamps expose toMillis(); the test double exposes .ms; local data is already a number.
  function toMs(t) {
    if (t == null) return null;
    if (typeof t.toMillis === 'function') return t.toMillis();
    if (typeof t.ms === 'number') return t.ms;
    return Number(t) || null;
  }
  const byTime = (key) => (a, b) => (a[key] || 0) - (b[key] || 0);

  // ------------------------------- watchlist -------------------------------
  const watchlist = {
    async list() {
      const c = cloud();
      const items = c
        ? (await c.watchlist.list()).map((x) => ({ symbol: x.symbol || x.id, note: x.note || '', addedAt: toMs(x.addedAt) }))
        : store.get('watchlist', []);
      return items.slice().sort(byTime('addedAt'));
    },
    async add(symbol, note) {
      const sym = normSymbol(symbol);
      const c = cloud();
      if (c) return c.watchlist.add(sym, note);
      const list = store.get('watchlist', []);
      const n = String(note || '').slice(0, 280);
      const existing = list.find((x) => x.symbol === sym);
      if (existing) existing.note = n;
      else list.push({ symbol: sym, note: n, addedAt: Date.now() });
      store.set('watchlist', list);
    },
    async remove(symbol) {
      const sym = normSymbol(symbol);
      const c = cloud();
      if (c) return c.watchlist.remove(sym);
      store.set('watchlist', store.get('watchlist', []).filter((x) => x.symbol !== sym));
    }
  };

  // ------------------------------- holdings -------------------------------
  const holdings = {
    async list() {
      const c = cloud();
      const items = c
        ? (await c.holdings.list()).map((x) => ({ symbol: x.symbol || x.id, qty: x.qty, avgCost: x.avgCost, updatedAt: toMs(x.updatedAt) }))
        : store.get('holdings', []);
      return items.slice().sort(byTime('updatedAt'));
    },
    async upsert(symbol, qty, avgCost) {
      const sym = normSymbol(symbol);
      qty = Number(qty);
      avgCost = Number(avgCost);
      if (!(qty > 0) || !(avgCost > 0)) throw new Error('Quantity and average cost must both be above zero.');
      const c = cloud();
      if (c) return c.holdings.upsert(sym, qty, avgCost);
      const list = store.get('holdings', []);
      const existing = list.find((x) => x.symbol === sym);
      if (existing) Object.assign(existing, { qty, avgCost, updatedAt: Date.now() });
      else list.push({ symbol: sym, qty, avgCost, updatedAt: Date.now() });
      store.set('holdings', list);
    },
    async remove(symbol) {
      const sym = normSymbol(symbol);
      const c = cloud();
      if (c) return c.holdings.remove(sym);
      store.set('holdings', store.get('holdings', []).filter((x) => x.symbol !== sym));
    }
  };

  // ------------------------------- mock game -------------------------------
  // On the device the account, its ledger, the exits and the waiting orders live under
  // ONE key and are written together, so a trade (which may also consume a waiting
  // order or create an exit) can never half-save.
  const MOCK_DOCS = ['exits', 'pending'];
  function localGame() {
    const g = store.get('mock', null); // { account, orders (newest first), exits: [], pending: [] }
    if (!g) return null;
    g.exits = g.exits || [];
    g.pending = g.pending || [];
    g.account.locked = g.account.locked || 0; // games saved before shorting existed
    return g;
  }
  const alreadyDone = () => Object.assign(new Error('That order was already handled.'), { code: 'already-done' });

  const mock = {
    async account() {
      const c = cloud();
      if (c) {
        const a = await c.mock.account();
        if (a && a.locked == null) a.locked = 0;
        return a;
      }
      const g = localGame();
      return g ? g.account : null;
    },
    async create(startingCash) {
      const cash = startingCash || MockTrade.DEFAULT_CASH;
      const c = cloud();
      if (c) return c.mock.create(cash);
      if (localGame()) throw new Error('A mock game already exists on this device.');
      store.set('mock', {
        account: { cash, locked: 0, startingCash: cash, positions: {}, orderCount: 0, lastOrderId: '', createdAt: Date.now() },
        orders: [],
        exits: [],
        pending: []
      });
    },
    // extras.remove = [{col, id}] must still exist (else 'already-done'); they are deleted with the trade.
    // extras.save   = [{col, id, data}] are written with it. All or nothing.
    async trade(order, extras) {
      extras = extras || {};
      const c = cloud();
      if (c) return c.mock.trade(order, extras);
      const g = localGame();
      if (!g) throw new Error('Create your mock account first.');
      (extras.remove || []).forEach((item) => {
        if (!g[item.col] || !g[item.col].some((x) => x.id === item.id)) throw alreadyDone();
      });
      const r = MockTrade.applyOrder(g.account, order);
      const id = 'L' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      g.account = Object.assign({}, g.account, { cash: r.cash, locked: r.locked, positions: r.positions, orderCount: r.orderCount, lastOrderId: id });
      const entry = { id, symbol: order.symbol, side: order.side, qty: order.qty, price: order.price, fees: r.fees, product: order.product, ts: Date.now() };
      if (order.note) entry.note = String(order.note).slice(0, 60);
      g.orders.unshift(entry);
      if (g.orders.length > MAX_LOCAL_ORDERS) g.orders.length = MAX_LOCAL_ORDERS;
      (extras.remove || []).forEach((item) => {
        g[item.col] = g[item.col].filter((x) => x.id !== item.id);
      });
      (extras.save || []).forEach((item) => {
        const doc = Object.assign({ id: item.id }, item.data, { createdAt: Date.now() });
        g[item.col] = g[item.col].filter((x) => x.id !== item.id).concat(doc);
      });
      store.set('mock', g);
      return { orderId: id, cash: r.cash, locked: r.locked, positions: r.positions, fees: r.fees, value: r.value };
    },
    async orders(n) {
      const c = cloud();
      if (c) {
        return (await c.mock.orders(n || 50)).map((o) => ({
          id: o.id, symbol: o.symbol, side: o.side, qty: o.qty, price: o.price, fees: o.fees, product: o.product, note: o.note || '', ts: toMs(o.ts)
        }));
      }
      const g = localGame();
      return g ? g.orders.slice(0, n || 50) : [];
    },
    async list(col) {
      if (MOCK_DOCS.indexOf(col) < 0) throw new Error('Unknown collection: ' + col);
      const c = cloud();
      if (c) return (await c.mock.list(col)).map((d) => Object.assign({}, d, { createdAt: toMs(d.createdAt) }));
      const g = localGame();
      return g ? g[col].slice() : [];
    },
    async save(col, id, data) {
      if (MOCK_DOCS.indexOf(col) < 0) throw new Error('Unknown collection: ' + col);
      const c = cloud();
      if (c) return c.mock.save(col, id, data);
      const g = localGame();
      if (!g) throw new Error('Create your mock account first.');
      const useId = id || 'P' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      g[col] = g[col].filter((x) => x.id !== useId).concat(Object.assign({ id: useId }, data, { createdAt: Date.now() }));
      store.set('mock', g);
      return useId;
    },
    async remove(col, id) {
      if (MOCK_DOCS.indexOf(col) < 0) throw new Error('Unknown collection: ' + col);
      const c = cloud();
      if (c) return c.mock.remove(col, id);
      const g = localGame();
      if (!g) return;
      g[col] = g[col].filter((x) => x.id !== id);
      store.set('mock', g);
    },
    async reset() {
      const c = cloud();
      if (c) return c.mock.reset();
      store.del('mock');
    }
  };

  const leaderboard = {
    async publish(prices) {
      const c = cloud();
      if (!c) throw new Error('Sign in with Google to join the leaderboard.');
      return c.leaderboard.publish(prices);
    },
    async top(n) {
      const c = cloud();
      if (!c) return [];
      return (await c.leaderboard.top(n || 20)).map((e) => ({
        uid: e.id, displayName: e.displayName, equity: e.equity, returnPct: e.returnPct, updatedAt: toMs(e.updatedAt)
      }));
    }
  };

  // --------------------- on-device data -> your account ---------------------
  function localSummary() {
    const g = localGame();
    return {
      watchlist: store.get('watchlist', []).length,
      holdings: store.get('holdings', []).length,
      game: !!g,
      orders: g ? g.orders.length : 0,
      waiting: g ? g.pending.length + g.exits.length : 0
    };
  }
  const hasLocalData = () => {
    const s = localSummary();
    return s.watchlist > 0 || s.holdings > 0 || s.game;
  };

  // Moves everything on this device into the signed-in account. Existing
  // account data always wins: a holding or game already in the account is kept
  // and the on-device copy of it is dropped. If replaying the game fails
  // part-way, the half-built cloud game is removed and the device copy is left
  // untouched, so the whole thing can simply be retried.
  async function migrate(progress) {
    const c = cloud();
    if (!c) throw new Error('Sign in first.');
    const say = (m) => progress && progress(m);
    const out = { watchlist: 0, holdings: 0, holdingsKept: 0, game: 'none' };

    const wl = store.get('watchlist', []);
    for (let i = 0; i < wl.length; i++) {
      say('Moving watchlist (' + (i + 1) + '/' + wl.length + ')…');
      await c.watchlist.add(wl[i].symbol, wl[i].note);
      out.watchlist++;
    }

    const hs = store.get('holdings', []);
    if (hs.length) {
      const have = new Set((await c.holdings.list()).map((h) => h.symbol || h.id));
      for (let i = 0; i < hs.length; i++) {
        say('Moving portfolio (' + (i + 1) + '/' + hs.length + ')…');
        if (have.has(hs[i].symbol)) {
          out.holdingsKept++;
          continue;
        }
        await c.holdings.upsert(hs[i].symbol, hs[i].qty, hs[i].avgCost);
        out.holdings++;
      }
    }

    const g = localGame();
    if (g) {
      if (await c.mock.account()) {
        out.game = 'kept-account';
      } else {
        await c.mock.create(g.account.startingCash);
        try {
          const chrono = g.orders.slice().reverse();
          for (let i = 0; i < chrono.length; i++) {
            say('Moving mock game (' + (i + 1) + '/' + chrono.length + ')…');
            const o = chrono[i];
            // The old intraday product no longer exists, so those fills are replayed as delivery.
            await c.mock.trade({ symbol: o.symbol, side: o.side, qty: o.qty, price: o.price, product: 'CNC', note: o.note });
          }
          for (const col of MOCK_DOCS) {
            for (const item of g[col]) {
              const data = Object.assign({}, item);
              delete data.id;
              delete data.createdAt;
              await c.mock.save(col, col === 'exits' ? item.id : null, data);
            }
          }
          out.game = 'moved';
        } catch (e) {
          await c.mock.reset().catch(() => {});
          throw new Error('Could not move your mock game (' + e.message + '). Nothing on this device was changed.');
        }
      }
    }

    store.del('watchlist');
    store.del('holdings');
    store.del('mock');
    return out;
  }

  return { mode, canSync, isGuest, watchlist, holdings, mock, leaderboard, localSummary, hasLocalData, migrate, normSymbol };
})();
