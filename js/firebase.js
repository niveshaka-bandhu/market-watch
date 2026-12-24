/**
 * Firebase layer: sign-in, cloud-synced personal data, mock trading, leaderboard.
 *
 * The Firebase SDK is loaded on demand from Google's CDN (pinned version) with a
 * dynamic import(), so nothing is downloaded until js/firebase-config.js is filled in.
 * Every document shape written here is what firestore.rules accepts - change one
 * side and the other must change with it.
 */
const FB = (() => {
  const SDK_VERSION = '13.4.0';
  const SDK_BASE = 'https://www.gstatic.com/firebasejs/' + SDK_VERSION + '/';
  // window.__fbImporter is a test seam; in the browser this is a plain import().
  const importer = (url) =>
    typeof window !== 'undefined' && window.__fbImporter ? window.__fbImporter(url) : import(url);

  let sdk = null;
  let auth = null;
  let db = null;
  let currentUser = null;
  let initPromise = null;
  let busy = null; // a second tap while a popup is open must not start another one
  const authListeners = new Set();

  function isConfigured() {
    const c = typeof FIREBASE_CONFIG !== 'undefined' ? FIREBASE_CONFIG : null;
    return !!(c && c.apiKey && c.projectId && c.appId && !/^YOUR_/.test(c.apiKey) && !/^YOUR_/.test(c.projectId));
  }

  // ------------------------------- account chip -------------------------------
  function friendlyError(e) {
    const code = (e && e.code) || '';
    if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') return '';
    if (code === 'auth/popup-blocked') return 'Your browser blocked the sign-in popup. Allow popups for this site and try again.';
    if (code === 'auth/unauthorized-domain') return "This site's domain isn't authorized in Firebase Authentication yet.";
    if (code === 'auth/operation-not-allowed') return "That sign-in method isn't enabled in the Firebase console yet.";
    if (code === 'auth/network-request-failed') return 'Network problem. Check your connection and try again.';
    return (e && e.message) || 'Something went wrong.';
  }

  function render(message) {
    if (typeof document === 'undefined') return;
    const el = document.getElementById('account-chip');
    if (!el) return;
    el.textContent = '';
    if (!isConfigured()) {
      el.style.display = 'none';
      return;
    }
    el.style.display = 'block';

    const text = document.createElement('div');
    text.style.cssText = 'font-size:12.5px;color:var(--text-muted);line-height:1.5;margin-bottom:8px';
    const actions = document.createElement('div');
    actions.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;justify-content:center';
    const button = (label, fn) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.style.cssText =
        'background:var(--surface-2);color:var(--text);border:1px solid var(--border);border-radius:8px;padding:7px 14px;font-size:12.5px;font-weight:600;cursor:pointer';
      b.addEventListener('click', () => run(fn));
      return b;
    };

    if (!sdk) {
      text.textContent = 'Connecting to your account…';
    } else if (!currentUser) {
      text.textContent = 'Sign in to sync your watchlist and mock trades across devices.';
      actions.append(button('Sign in with Google', signInGoogle), button('Play as guest', signInGuest));
    } else if (currentUser.isAnonymous) {
      text.textContent = 'Playing as a guest. Sign in with Google to keep your data and appear on the leaderboard.';
      actions.append(button('Sign in with Google', signInGoogle), button('Leave', signOut));
    } else {
      text.textContent = 'Signed in as ' + (currentUser.displayName || currentUser.email || 'you') + '.';
      actions.append(button('Sign out', signOut));
    }
    el.append(text, actions);
    if (message) {
      const m = document.createElement('div');
      m.style.cssText = 'font-size:12px;color:var(--red);margin-top:8px';
      m.textContent = message;
      el.append(m);
    }
  }

  async function run(fn) {
    if (busy) return busy;
    busy = (async () => {
      try {
        await fn();
        render();
      } catch (e) {
        render(friendlyError(e));
      }
    })();
    try {
      await busy;
    } finally {
      busy = null;
    }
  }

  // ---------------------------------- startup ----------------------------------
  function init() {
    if (initPromise) return initPromise;
    initPromise = (async () => {
      if (!isConfigured()) {
        render();
        return false;
      }
      render();
      const [appM, authM, fsM] = await Promise.all([
        importer(SDK_BASE + 'firebase-app.js'),
        importer(SDK_BASE + 'firebase-auth.js'),
        importer(SDK_BASE + 'firebase-firestore.js')
      ]);
      sdk = Object.assign({}, appM, authM, fsM);
      const app = sdk.getApps().length ? sdk.getApp() : sdk.initializeApp(FIREBASE_CONFIG);
      auth = sdk.getAuth(app);
      try {
        // Offline cache shared across tabs, so the PWA still shows your data without a connection.
        db = sdk.initializeFirestore(app, {
          localCache: sdk.persistentLocalCache({ tabManager: sdk.persistentMultipleTabManager() })
        });
      } catch (e) {
        db = sdk.getFirestore(app); // already initialised, or persistence unsupported here
      }
      await new Promise((resolve) => {
        let first = true;
        sdk.onAuthStateChanged(auth, (u) => {
          currentUser = u;
          render();
          authListeners.forEach((fn) => {
            try {
              fn(u);
            } catch (err) {
              console.warn(err);
            }
          });
          if (u) ensureProfile(u).catch((err) => console.warn('Profile not saved:', err));
          if (first) {
            first = false;
            resolve();
          }
        });
      });
      return true;
    })().catch((e) => {
      console.warn('Firebase failed to start:', e);
      sdk = null;
      render('Could not connect to Firebase. Everything else keeps working.');
      return false;
    });
    return initPromise;
  }

  async function ensureProfile(u) {
    const ref = sdk.doc(db, 'users', u.uid);
    const snap = await sdk.getDoc(ref);
    if (snap.exists()) return;
    await sdk.setDoc(ref, {
      displayName: String(u.displayName || 'Guest').slice(0, 60),
      createdAt: sdk.serverTimestamp(),
      updatedAt: sdk.serverTimestamp()
    });
  }

  // ---------------------------------- sign-in ----------------------------------
  async function signInGoogle() {
    if (!auth) throw new Error('Firebase is not connected.');
    const provider = new sdk.GoogleAuthProvider();
    // A guest who signs in keeps the same uid (and so all their data) by linking.
    if (auth.currentUser && auth.currentUser.isAnonymous) {
      try {
        await sdk.linkWithPopup(auth.currentUser, provider);
        await auth.currentUser.getIdToken(true); // refresh claims so the leaderboard rule sees the name
        currentUser = auth.currentUser;
        return;
      } catch (e) {
        if (!e || e.code !== 'auth/credential-already-in-use') throw e;
        // That Google account already exists: sign in to it instead (guest data stays with the guest).
      }
    }
    await sdk.signInWithPopup(auth, provider);
  }

  async function signInGuest() {
    if (!auth) throw new Error('Firebase is not connected.');
    await sdk.signInAnonymously(auth);
  }

  async function signOut() {
    if (!auth) return;
    await sdk.signOut(auth);
  }

  // ------------------------------ data helpers ------------------------------
  const SYMBOL_RE = /^[A-Z0-9&.^-]{1,20}$/;
  function normSymbol(s) {
    const sym = String(s || '').trim().toUpperCase().replace(/\.(NS|BO)$/, '');
    if (!SYMBOL_RE.test(sym)) throw new Error('Invalid symbol: ' + s);
    return sym;
  }
  function uid() {
    if (!db || !currentUser) throw new Error('Sign in first.');
    return currentUser.uid;
  }
  // Every data call goes through fb(): it throws a clear "Sign in first." instead
  // of a confusing null error when Firebase is unconfigured, down, or signed out.
  function fb() {
    if (!sdk || !db || !currentUser) throw new Error('Sign in first.');
    return sdk;
  }
  const plain = (snap) => Object.assign({ id: snap.id }, snap.data());

  // ------------------------------- watchlist -------------------------------
  const watchlist = {
    async list() {
      const snap = await fb().getDocs(fb().collection(db, 'users', uid(), 'watchlist'));
      return snap.docs.map(plain);
    },
    // Create, or update the note of an existing entry (addedAt never changes).
    async add(symbol, note) {
      const sym = normSymbol(symbol);
      const ref = fb().doc(db, 'users', uid(), 'watchlist', sym);
      const n = String(note || '').slice(0, 280);
      const existing = await fb().getDoc(ref);
      if (existing.exists()) await fb().updateDoc(ref, { note: n });
      else await fb().setDoc(ref, { symbol: sym, note: n, addedAt: fb().serverTimestamp() });
    },
    async remove(symbol) {
      await fb().deleteDoc(fb().doc(db, 'users', uid(), 'watchlist', normSymbol(symbol)));
    }
  };

  // ------------------------------- holdings -------------------------------
  const holdings = {
    async list() {
      const snap = await fb().getDocs(fb().collection(db, 'users', uid(), 'holdings'));
      return snap.docs.map(plain);
    },
    async upsert(symbol, qty, avgCost) {
      const sym = normSymbol(symbol);
      if (!(qty > 0) || !(avgCost > 0)) throw new Error('Quantity and average cost must be positive.');
      await fb().setDoc(fb().doc(db, 'users', uid(), 'holdings', sym), {
        symbol: sym,
        qty: Number(qty),
        avgCost: Number(avgCost),
        updatedAt: fb().serverTimestamp()
      });
    },
    async remove(symbol) {
      await fb().deleteDoc(fb().doc(db, 'users', uid(), 'holdings', normSymbol(symbol)));
    }
  };

  // --------------------- transactions (tax P&L helper input) ---------------------
  const transactions = {
    async list() {
      const snap = await fb().getDocs(fb().collection(db, 'users', uid(), 'transactions'));
      return snap.docs.map(plain);
    },
    async add(t) {
      const sym = normSymbol(t.symbol);
      if (t.side !== 'BUY' && t.side !== 'SELL') throw new Error('Side must be BUY or SELL.');
      if (!Number.isInteger(t.qty) || t.qty < 1) throw new Error('Quantity must be a whole number.');
      if (!(t.price > 0)) throw new Error('Price must be positive.');
      if (!/^20\d{2}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(t.tradeDate || '')) {
        throw new Error('Trade date must look like 2026-03-27.');
      }
      const ref = fb().doc(fb().collection(db, 'users', uid(), 'transactions'));
      const data = {
        symbol: sym,
        side: t.side,
        qty: t.qty,
        price: Number(t.price),
        fees: Number(t.fees || 0),
        tradeDate: t.tradeDate,
        createdAt: fb().serverTimestamp()
      };
      if (t.note) data.note = String(t.note).slice(0, 200);
      await fb().setDoc(ref, data);
      return ref.id;
    },
    async remove(id) {
      await fb().deleteDoc(fb().doc(db, 'users', uid(), 'transactions', id));
    }
  };

  // ------------------------------- mock trading -------------------------------
  // Besides the account and its order ledger there are two small collections of
  // standing instructions: exits (target / stop / trailing stop / sell date) and
  // pending (limit, after-market and valid-till-a-date orders). Neither moves money by
  // itself: when one triggers, the app places an ordinary order via trade().
  const MOCK_DOCS = ['exits', 'pending'];
  function mockCol(col) {
    if (MOCK_DOCS.indexOf(col) < 0) throw new Error('Unknown collection: ' + col);
    return col;
  }
  const mock = {
    async account() {
      const snap = await fb().getDoc(fb().doc(db, 'mock', uid()));
      return snap.exists() ? snap.data() : null;
    },
    async create(startingCash) {
      const cash = startingCash || MockTrade.DEFAULT_CASH;
      await fb().setDoc(fb().doc(db, 'mock', uid()), {
        cash,
        locked: 0,
        startingCash: cash,
        positions: {},
        orderCount: 0,
        lastOrderId: '',
        createdAt: fb().serverTimestamp(),
        updatedAt: fb().serverTimestamp()
      });
    },
    // One atomic read-modify-write: the account update and the order document commit
    // together (the rules only accept them as a pair), and a second device trading at
    // the same moment forces a retry instead of a lost update.
    //
    // extras.remove / extras.save ride in the SAME transaction. That is what makes an
    // automatic fill exactly-once: the waiting order or exit that triggered it is read
    // first and deleted with the trade, so a second device that tries to fill the same
    // one finds it gone and stops instead of trading twice.
    async trade(order, extras) {
      extras = extras || {};
      const me = uid();
      const accountRef = fb().doc(db, 'mock', me);
      const orderRef = fb().doc(fb().collection(db, 'mock', me, 'orders'));
      const refOf = (col, id) => fb().doc(db, 'mock', me, mockCol(col), id);
      return fb().runTransaction(db, async (tx) => {
        for (const item of extras.remove || []) {
          const s = await tx.get(refOf(item.col, item.id));
          if (!s.exists()) {
            const e = new Error('That order was already handled.');
            e.code = 'already-done';
            throw e;
          }
        }
        const snap = await tx.get(accountRef);
        if (!snap.exists()) throw new Error('Create your mock account first.');
        const r = MockTrade.applyOrder(snap.data(), order);
        tx.update(accountRef, {
          cash: r.cash,
          locked: r.locked,
          positions: r.positions,
          orderCount: r.orderCount,
          lastOrderId: orderRef.id,
          updatedAt: fb().serverTimestamp()
        });
        const doc = {
          symbol: order.symbol,
          side: order.side,
          qty: order.qty,
          price: order.price,
          fees: r.fees,
          product: order.product,
          ts: fb().serverTimestamp()
        };
        if (order.note) doc.note = String(order.note).slice(0, 60);
        tx.set(orderRef, doc);
        (extras.remove || []).forEach((item) => tx.delete(refOf(item.col, item.id)));
        (extras.save || []).forEach((item) =>
          tx.set(refOf(item.col, item.id), Object.assign({}, item.data, { createdAt: fb().serverTimestamp() }))
        );
        return { orderId: orderRef.id, cash: r.cash, locked: r.locked, positions: r.positions, fees: r.fees, value: r.value };
      });
    },
    async orders(n) {
      const q = fb().query(fb().collection(db, 'mock', uid(), 'orders'), fb().orderBy('ts', 'desc'), fb().limit(n || 50));
      const snap = await fb().getDocs(q);
      return snap.docs.map(plain);
    },
    async list(col) {
      const snap = await fb().getDocs(fb().collection(db, 'mock', uid(), mockCol(col)));
      return snap.docs.map(plain);
    },
    // id = null lets the database pick one (waiting orders); exits use SYMBOL:LONG / SYMBOL:SHORT.
    async save(col, id, data) {
      const me = uid();
      const ref = id ? fb().doc(db, 'mock', me, mockCol(col), id) : fb().doc(fb().collection(db, 'mock', me, mockCol(col)));
      await fb().setDoc(ref, Object.assign({}, data, { createdAt: fb().serverTimestamp() }));
      return ref.id;
    },
    async remove(col, id) {
      await fb().deleteDoc(fb().doc(db, 'mock', uid(), mockCol(col), id));
    },
    // Start over: clear the ledger and the standing instructions, then the account.
    async reset() {
      const me = uid();
      for (;;) {
        const snap = await fb().getDocs(fb().query(fb().collection(db, 'mock', me, 'orders'), fb().limit(400)));
        if (snap.empty) break;
        const batch = fb().writeBatch(db);
        snap.docs.forEach((d) => batch.delete(d.ref));
        await batch.commit();
      }
      for (const col of MOCK_DOCS) {
        const snap = await fb().getDocs(fb().collection(db, 'mock', me, col));
        if (!snap.empty) {
          const batch = fb().writeBatch(db);
          snap.docs.forEach((d) => batch.delete(d.ref));
          await batch.commit();
        }
      }
      await fb().deleteDoc(fb().doc(db, 'mock', me));
    }
  };

  // ------------------------------- leaderboard -------------------------------
  // Equity is self-reported (the rules cannot see market prices) - label it as such in the UI.
  const leaderboard = {
    async publish(prices) {
      const me = uid();
      if (currentUser.isAnonymous) throw new Error('Sign in with Google to join the leaderboard.');
      const acct = await mock.account();
      if (!acct) throw new Error('Create your mock account first.');
      const equity = MockTrade.equity(acct, prices);
      const returnPct = MockTrade.round2((equity / acct.startingCash - 1) * 100);
      await fb().setDoc(fb().doc(db, 'leaderboard', me), {
        displayName: String(currentUser.displayName || '').slice(0, 60),
        equity,
        returnPct,
        updatedAt: fb().serverTimestamp()
      });
      return { equity, returnPct };
    },
    async top(n) {
      const q = fb().query(fb().collection(db, 'leaderboard'), fb().orderBy('equity', 'desc'), fb().limit(n || 20));
      const snap = await fb().getDocs(q);
      return snap.docs.map(plain);
    }
  };

  return {
    version: SDK_VERSION,
    init,
    isConfigured,
    user: () => currentUser,
    onAuth(fn) {
      authListeners.add(fn);
      return () => authListeners.delete(fn);
    },
    signInGoogle,
    signInGuest,
    signOut,
    watchlist,
    holdings,
    transactions,
    mock,
    leaderboard
  };
})();

if (typeof document !== 'undefined') {
  const start = () => FB.init();
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
}
