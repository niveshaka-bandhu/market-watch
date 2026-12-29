// Runs ../firestore.rules against the real Firestore emulator.
//   from the project root:   npm --prefix rules-tests install
//                            npx --prefix rules-tests firebase emulators:exec --only firestore --project demo-quant "npm --prefix rules-tests test"
import { readFileSync } from 'node:fs';
import { test, before, after, beforeEach, describe } from 'node:test';
import { initializeTestEnvironment, assertSucceeds, assertFails } from '@firebase/rules-unit-testing';
import {
  doc, collection, setDoc, getDoc, getDocs, updateDoc, deleteDoc,
  serverTimestamp, runTransaction, writeBatch
} from 'firebase/firestore';

const [host, port] = (process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080').split(':');
let env;

before(async () => {
  env = await initializeTestEnvironment({
    projectId: 'demo-quant',
    firestore: { rules: readFileSync(new URL('../firestore.rules', import.meta.url), 'utf8'), host, port: Number(port) }
  });
});
after(async () => { await env.cleanup(); });
beforeEach(async () => { await env.clearFirestore(); });

const asGoogle = (uid, name = 'Asha Rao') => env.authenticatedContext(uid, { name }).firestore();
const asGuest = (uid) => env.authenticatedContext(uid, { firebase: { sign_in_provider: 'anonymous' } }).firestore();
const asNobody = () => env.unauthenticatedContext().firestore();
const seed = (fn) => env.withSecurityRulesDisabled(async (ctx) => fn(ctx.firestore()));

// ---- helpers that build documents the way js/firebase.js does ----
const newAccount = (db, uid, cash = 1000000) => setDoc(doc(db, 'mock', uid), {
  cash, locked: 0, startingCash: cash, positions: {}, orderCount: 0, lastOrderId: '',
  createdAt: serverTimestamp(), updatedAt: serverTimestamp()
});
const base = { symbol: 'TCS', side: 'BUY', qty: 10, price: 3500, fees: 0, product: 'CNC' };
const keyOf = (o) => (o.side === 'SHORT' || o.side === 'COVER' ? o.symbol + ':SHORT' : o.symbol);
// One atomic trade, built exactly like MockTrade.applyOrder does. `tweak` lets a test
// corrupt the account update or the order to attempt a cheat. `extra` runs inside the same
// transaction (to create or remove an exit / waiting order).
async function trade(db, uid, o = {}, tweak = {}, extra = null) {
  const order = { ...base, ...o };
  const accountRef = doc(db, 'mock', uid);
  const orderRef = doc(collection(db, 'mock', uid, 'orders'));
  return runTransaction(db, async (tx) => {
    const a = (await tx.get(accountRef)).data();
    const key = keyOf(order);
    const held = a.positions[key] || { qty: 0, avgPrice: 0 };
    const value = order.qty * order.price;
    let cash = a.cash, locked = a.locked || 0, positions = { ...a.positions };
    if (order.side === 'BUY' || order.side === 'SHORT') {
      const qty = held.qty + order.qty;
      positions[key] = { qty, avgPrice: (held.qty * held.avgPrice + value) / qty };
      if (order.side === 'BUY') cash -= value + order.fees; else { locked += value; cash -= order.fees; }
    } else {
      const qty = held.qty - order.qty;
      if (qty === 0) delete positions[key]; else positions[key] = { qty, avgPrice: held.avgPrice };
      if (order.side === 'SELL') cash += value - order.fees;
      else {
        const pe = order.price > 2 * held.avgPrice ? 2 * held.avgPrice : order.price;
        cash += order.qty * (held.avgPrice - pe) - order.fees;
        locked = Math.max(0, locked - order.qty * held.avgPrice);
      }
    }
    tx.update(accountRef, {
      cash, locked, positions, orderCount: a.orderCount + 1, lastOrderId: orderRef.id, updatedAt: serverTimestamp(),
      ...(tweak.account || {})
    });
    tx.set(orderRef, { ...order, ts: serverTimestamp(), ...(tweak.order || {}) });
    if (extra) extra(tx);
  });
}

describe('signed out', () => {
  test('cannot read or write anything', async () => {
    const db = asNobody();
    await assertFails(getDoc(doc(db, 'users', 'alice')));
    await assertFails(setDoc(doc(db, 'users', 'alice', 'watchlist', 'TCS'), { symbol: 'TCS', addedAt: serverTimestamp() }));
    await assertFails(getDocs(collection(db, 'leaderboard')));
  });
});

describe('profile', () => {
  const profile = () => ({ displayName: 'Asha', createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
  test('owner can create; nobody else can read', async () => {
    await assertSucceeds(setDoc(doc(asGoogle('alice'), 'users', 'alice'), profile()));
    await assertSucceeds(getDoc(doc(asGoogle('alice'), 'users', 'alice')));
    await assertFails(getDoc(doc(asGoogle('bob'), 'users', 'alice')));
  });
  test('rejects extra fields and client-side timestamps', async () => {
    const db = asGoogle('alice');
    await assertFails(setDoc(doc(db, 'users', 'alice'), { ...profile(), isAdmin: true }));
    await assertFails(setDoc(doc(db, 'users', 'alice'), { ...profile(), createdAt: new Date() }));
  });
  test("cannot write into someone else's profile", async () => {
    await assertFails(setDoc(doc(asGoogle('bob'), 'users', 'alice'), profile()));
  });
});

describe('watchlist', () => {
  const ref = (db, uid = 'alice', sym = 'TCS') => doc(db, 'users', uid, 'watchlist', sym);
  test('create, edit note, delete', async () => {
    const db = asGoogle('alice');
    await assertSucceeds(setDoc(ref(db), { symbol: 'TCS', note: 'results soon', addedAt: serverTimestamp() }));
    await assertSucceeds(updateDoc(ref(db), { note: 'updated' }));
    await assertSucceeds(deleteDoc(ref(db)));
  });
  test('addedAt can never change; a naive re-set is refused', async () => {
    const db = asGoogle('alice');
    await setDoc(ref(db), { symbol: 'TCS', addedAt: serverTimestamp() });
    await assertFails(setDoc(ref(db), { symbol: 'TCS', note: 'x', addedAt: serverTimestamp() }));
  });
  test('validates symbol, id match, note length and extra fields', async () => {
    const db = asGoogle('alice');
    await assertFails(setDoc(doc(db, 'users', 'alice', 'watchlist', 'bad id!'), { symbol: 'bad id!', addedAt: serverTimestamp() }));
    await assertFails(setDoc(ref(db), { symbol: 'INFY', addedAt: serverTimestamp() }));
    await assertFails(setDoc(ref(db), { symbol: 'TCS', note: 'x'.repeat(281), addedAt: serverTimestamp() }));
    await assertFails(setDoc(ref(db), { symbol: 'TCS', addedAt: serverTimestamp(), extra: 1 }));
  });
  test('private to the owner', async () => {
    await seed((db) => setDoc(ref(db), { symbol: 'TCS', addedAt: new Date() }));
    await assertFails(getDoc(ref(asGoogle('bob'))));
    await assertFails(getDocs(collection(asGoogle('bob'), 'users', 'alice', 'watchlist')));
    await assertSucceeds(getDocs(collection(asGoogle('alice'), 'users', 'alice', 'watchlist')));
  });
  test('guests (anonymous accounts) get the same private access', async () => {
    await assertSucceeds(setDoc(ref(asGuest('g1'), 'g1'), { symbol: 'TCS', addedAt: serverTimestamp() }));
  });
});

describe('holdings and transactions', () => {
  test('holdings: valid write ok, bad numbers refused', async () => {
    const db = asGoogle('alice'); const r = doc(db, 'users', 'alice', 'holdings', 'RELIANCE');
    const h = (o) => ({ symbol: 'RELIANCE', qty: 10, avgCost: 2450.5, updatedAt: serverTimestamp(), ...o });
    await assertSucceeds(setDoc(r, h()));
    await assertSucceeds(setDoc(r, h({ qty: 15 })));
    await assertFails(setDoc(r, h({ qty: 0 })));
    await assertFails(setDoc(r, h({ avgCost: -5 })));
    await assertFails(setDoc(r, h({ qty: '10' })));
    await assertFails(setDoc(r, h({ note: 'extra' })));
  });
  test('transactions: validates side, whole quantity and date format', async () => {
    const db = asGoogle('alice'); const col = collection(db, 'users', 'alice', 'transactions');
    const t = (o) => ({ symbol: 'TCS', side: 'BUY', qty: 5, price: 3400, fees: 12.5, tradeDate: '2026-03-27', createdAt: serverTimestamp(), ...o });
    await assertSucceeds(setDoc(doc(col), t()));
    await assertFails(setDoc(doc(col), t({ side: 'HOLD' })));
    await assertFails(setDoc(doc(col), t({ qty: 2.5 })));
    await assertFails(setDoc(doc(col), t({ tradeDate: '27-03-2026' })));
    await assertFails(setDoc(doc(col), t({ tradeDate: '2026-13-01' })));
  });
});

describe('alerts', () => {
  const a = (o) => ({ symbol: 'TCS', level: 4000, direction: 'above', active: true, createdAt: serverTimestamp(), ...o });
  test('client can create and edit, but never set triggeredAt', async () => {
    const db = asGoogle('alice'); const r = doc(collection(db, 'users', 'alice', 'alerts'));
    await assertSucceeds(setDoc(r, a()));
    await assertSucceeds(updateDoc(r, { level: 4100 }));
    await assertFails(updateDoc(r, { triggeredAt: serverTimestamp() }));
    await assertFails(setDoc(doc(collection(db, 'users', 'alice', 'alerts')), a({ triggeredAt: serverTimestamp() })));
    await assertFails(setDoc(doc(collection(db, 'users', 'alice', 'alerts')), a({ direction: 'sideways' })));
  });
  test('a server-set triggeredAt survives later client edits but cannot be altered', async () => {
    await seed((db) => setDoc(doc(db, 'users', 'alice', 'alerts', 'a1'), a({ createdAt: new Date(), triggeredAt: new Date(1700000000000) })));
    const r = doc(asGoogle('alice'), 'users', 'alice', 'alerts', 'a1');
    await assertSucceeds(updateDoc(r, { active: false }));
    await assertFails(updateDoc(r, { triggeredAt: new Date() }));
  });
});

describe('mock account', () => {
  test('starts with a fixed bankroll; anything else is refused', async () => {
    const db = asGoogle('alice');
    await assertSucceeds(newAccount(db, 'alice'));
    await assertFails(newAccount(asGoogle('bob'), 'bob', 9000000000));
    await assertFails(setDoc(doc(asGoogle('carol'), 'mock', 'carol'), {
      cash: 1000000, startingCash: 1000000, positions: { TCS: { qty: 99, avgPrice: 1 } }, orderCount: 0, lastOrderId: '',
      createdAt: serverTimestamp(), updatedAt: serverTimestamp() }));
  });
  test('private to the owner', async () => {
    await newAccount(asGoogle('alice'), 'alice');
    await assertFails(getDoc(doc(asGoogle('bob'), 'mock', 'alice')));
    await assertSucceeds(getDoc(doc(asGoogle('alice'), 'mock', 'alice')));
  });
  test('a new account cannot start with collateral already locked', async () => {
    await assertFails(setDoc(doc(asGoogle('carol'), 'mock', 'carol'), {
      cash: 1000000, locked: 500000, startingCash: 1000000, positions: {}, orderCount: 0, lastOrderId: '',
      createdAt: serverTimestamp(), updatedAt: serverTimestamp() }));
  });
  test('collateral cannot be edited directly', async () => {
    const db = asGoogle('alice'); await newAccount(db, 'alice');
    await assertFails(updateDoc(doc(db, 'mock', 'alice'), { locked: 0, updatedAt: serverTimestamp() }));
  });
  test('cash cannot be edited directly', async () => {
    const db = asGoogle('alice'); await newAccount(db, 'alice');
    await assertFails(updateDoc(doc(db, 'mock', 'alice'), { cash: 99999999, updatedAt: serverTimestamp() }));
  });
});

describe('mock trades', () => {
  let db;
  beforeEach(async () => { db = asGoogle('alice'); await newAccount(db, 'alice'); });
  const acct = async () => (await getDoc(doc(db, 'mock', 'alice'))).data();

  test('legitimate buy then partial sell then full sell', async () => {
    await assertSucceeds(trade(db, 'alice', { qty: 10, price: 3500 }));
    await assertSucceeds(trade(db, 'alice', { side: 'SELL', qty: 4, price: 3600 }));
    await assertSucceeds(trade(db, 'alice', { side: 'SELL', qty: 6, price: 3550 }));
    const a = await acct();
    assert(a.orderCount === 3 && Object.keys(a.positions).length === 0, 'position closed, three fills recorded');
  });
  test('a note on an order is allowed (up to 60 characters)', async () => {
    await assertSucceeds(trade(db, 'alice', { note: 'Target hit' }));
    await assertFails(trade(db, 'alice', { note: 'x'.repeat(61) }));
  });
  test('cannot create an order without updating the account', async () => {
    await assertFails(setDoc(doc(collection(db, 'mock', 'alice', 'orders')), { ...base, ts: serverTimestamp() }));
  });
  test('cannot credit extra cash alongside a real order', async () => {
    await assertFails(trade(db, 'alice', {}, { account: { cash: 9999999 } }));
  });
  test('cannot overspend, cannot sell what is not held', async () => {
    await assertFails(trade(db, 'alice', { qty: 100000, price: 150000 }));
    await assertFails(trade(db, 'alice', { side: 'SELL', qty: 1 }));
  });
  test('cannot inflate a position or improve its average price', async () => {
    await assertFails(trade(db, 'alice', {}, { account: { positions: { TCS: { qty: 500, avgPrice: 3500 } } } }));
    await assertFails(trade(db, 'alice', {}, { account: { positions: { TCS: { qty: 10, avgPrice: 1 } } } }));
  });
  test('cannot touch a different symbol, skip the order counter, or trade on another account', async () => {
    await assertFails(trade(db, 'alice', {}, { account: { positions: { TCS: { qty: 10, avgPrice: 3500 }, INFY: { qty: 1000, avgPrice: 1 } } } }));
    await assertFails(trade(db, 'alice', {}, { account: { orderCount: 7 } }));
    await assertFails(trade(asGoogle('bob'), 'alice', {}));
  });
  test('ledger entries are immutable but can be cleared when resetting', async () => {
    await trade(db, 'alice', {});
    const [first] = (await getDocs(collection(db, 'mock', 'alice', 'orders'))).docs;
    await assertFails(updateDoc(first.ref, { price: 1 }));
    await assertSucceeds(deleteDoc(first.ref));
    await assertSucceeds(deleteDoc(doc(db, 'mock', 'alice')));
  });
  test('intraday is gone: a new MIS buy or short is refused, an old MIS position can only be sold', async () => {
    await assertFails(trade(db, 'alice', { product: 'MIS', fees: 5 }));
    await assertFails(trade(db, 'alice', { side: 'SHORT', product: 'MIS' }));
    await seed((sdb) => updateDoc(doc(sdb, 'mock', 'alice'), { positions: { 'TCS:MIS': { qty: 5, avgPrice: 3500 } } }));
    await assertSucceeds(runTransaction(db, async (tx) => {
      const ref = doc(db, 'mock', 'alice'); const ord = doc(collection(db, 'mock', 'alice', 'orders'));
      const a = (await tx.get(ref)).data();
      tx.update(ref, { cash: a.cash + 17500 - 5.25, positions: {}, orderCount: a.orderCount + 1, lastOrderId: ord.id, updatedAt: serverTimestamp() });
      tx.set(ord, { symbol: 'TCS', side: 'SELL', qty: 5, price: 3500, fees: 5.25, product: 'MIS', ts: serverTimestamp() });
    }));
  });
  test('KNOWN LIMIT: a consistent fill at an invented price is accepted (see STRICT MODE in the rules)', async () => {
    await assertSucceeds(trade(db, 'alice', { price: 1 }));
  });

  describe('short selling', () => {
    test('a short locks its sale value as collateral and credits nothing', async () => {
      await assertSucceeds(trade(db, 'alice', { symbol: 'YESBANK', side: 'SHORT', qty: 1000, price: 20 }));
      const a = await acct();
      assert(a.locked === 20000 && a.cash === 1000000 && a.positions['YESBANK:SHORT'].qty === 1000, 'collateral 20,000, cash unchanged, short position keyed :SHORT');
    });
    test('cannot short more than free cash backs', async () => {
      await assertFails(trade(db, 'alice', { symbol: 'TCS', side: 'SHORT', qty: 1000, price: 4000 }));
    });
    test('cannot short and release the collateral, or credit the proceeds as cash', async () => {
      await assertFails(trade(db, 'alice', { symbol: 'YESBANK', side: 'SHORT', qty: 1000, price: 20 }, { account: { locked: 0 } }));
      await assertFails(trade(db, 'alice', { symbol: 'YESBANK', side: 'SHORT', qty: 1000, price: 20 }, { account: { cash: 1020000 } }));
    });
    test('a short cannot be booked into the long position', async () => {
      await assertFails(trade(db, 'alice', { symbol: 'YESBANK', side: 'SHORT', qty: 1000, price: 20 }, { account: { positions: { YESBANK: { qty: 1000, avgPrice: 20 } } } }));
    });
    test('collateral cannot be spent on a purchase', async () => {
      await trade(db, 'alice', { symbol: 'YESBANK', side: 'SHORT', qty: 40000, price: 20 });   // locks 8,00,000
      await assertFails(trade(db, 'alice', { qty: 100, price: 3500 }));                      // needs 3,50,000 but only 2,00,000 is free
      await assertSucceeds(trade(db, 'alice', { qty: 50, price: 3500 }));                    // 1,75,000 fits
    });
    test('cover books the profit and releases the collateral', async () => {
      await trade(db, 'alice', { symbol: 'YESBANK', side: 'SHORT', qty: 1000, price: 20 });
      await assertSucceeds(trade(db, 'alice', { symbol: 'YESBANK', side: 'COVER', qty: 400, price: 18 }));
      let a = await acct();
      assert(a.cash === 1000800 && a.locked === 12000 && a.positions['YESBANK:SHORT'].qty === 600, 'profit 800, 8,000 released');
      await assertSucceeds(trade(db, 'alice', { symbol: 'YESBANK', side: 'COVER', qty: 600, price: 23 }));
      a = await acct();
      assert(a.locked === 0 && Object.keys(a.positions).length === 0 && a.cash === 999000, 'loss of 1,800 settled, collateral fully released');
    });
    test('cover cannot invent profit, skip releasing collateral, or cover more than was shorted', async () => {
      await trade(db, 'alice', { symbol: 'YESBANK', side: 'SHORT', qty: 1000, price: 20 });
      await assertFails(trade(db, 'alice', { symbol: 'YESBANK', side: 'COVER', qty: 400, price: 18 }, { account: { cash: 1005000 } }));
      await assertFails(trade(db, 'alice', { symbol: 'YESBANK', side: 'COVER', qty: 400, price: 18 }, { account: { locked: 20000 } }));
      await assertFails(trade(db, 'alice', { symbol: 'YESBANK', side: 'COVER', qty: 2000, price: 18 }));
    });
    test('a loss can never exceed the collateral (price counts as at most double the entry)', async () => {
      await trade(db, 'alice', { symbol: 'ZZZ', side: 'SHORT', qty: 1000, price: 100 });
      await assertSucceeds(trade(db, 'alice', { symbol: 'ZZZ', side: 'COVER', qty: 1000, price: 350 }));
      assert((await acct()).cash === 900000, 'loss capped at the 1,00,000 collateral');
    });
    test('cover with a cheater-friendly cash figure after a spike is refused', async () => {
      await trade(db, 'alice', { symbol: 'ZZZ', side: 'SHORT', qty: 1000, price: 100 });
      await assertFails(trade(db, 'alice', { symbol: 'ZZZ', side: 'COVER', qty: 1000, price: 350 }, { account: { cash: 1000000 - 250000 } }));
    });
  });

  describe('exits (target / stop / trailing stop / sell date)', () => {
    const exitDoc = (o) => ({ symbol: 'TCS', side: 'LONG', target: 3800, stop: 3300, startPrice: 3500, createdDate: '2026-12-09', createdAt: serverTimestamp(), ...o });
    const ref = (id = 'TCS:LONG', uid = 'alice', d = db) => doc(d, 'mock', uid, 'exits', id);
    test('owner can create, replace and delete; document id must be SYMBOL:SIDE', async () => {
      await assertSucceeds(setDoc(ref(), exitDoc()));
      await assertSucceeds(setDoc(ref(), exitDoc({ target: 3900, trailPct: 5, sellOn: '2026-12-30' })));
      await assertFails(setDoc(ref('WRONG'), exitDoc()));
      await assertFails(setDoc(ref('TCS:SHORT'), exitDoc()));
      await assertSucceeds(deleteDoc(ref()));
    });
    test('must set at least one condition, with sane values', async () => {
      await assertFails(setDoc(ref(), { symbol: 'TCS', side: 'LONG', startPrice: 3500, createdDate: '2026-12-09', createdAt: serverTimestamp() }));
      await assertFails(setDoc(ref(), exitDoc({ trailPct: 0.1 })));
      await assertFails(setDoc(ref(), exitDoc({ trailPct: 60 })));
      await assertFails(setDoc(ref(), exitDoc({ target: -5 })));
      await assertFails(setDoc(ref(), exitDoc({ sellOn: '30-12-2026' })));
      await assertFails(setDoc(ref(), exitDoc({ extra: 1 })));
      await assertFails(setDoc(ref(), exitDoc({ createdAt: new Date() })));
    });
    test('private to the owner', async () => {
      await seed((sdb) => setDoc(ref('TCS:LONG', 'alice', sdb), exitDoc({ createdAt: new Date() })));
      await assertFails(getDoc(ref('TCS:LONG', 'alice', asGoogle('bob'))));
      await assertFails(setDoc(ref('TCS:LONG', 'alice', asGoogle('bob')), exitDoc()));
      await assertSucceeds(getDoc(ref()));
    });
    test('a trade can create and consume exits in the same transaction', async () => {
      await assertSucceeds(trade(db, 'alice', {}, {}, (tx) => tx.set(ref(), exitDoc())));
      await assertSucceeds(trade(db, 'alice', { side: 'SELL', qty: 10, price: 3800, note: 'Target hit' }, {}, (tx) => tx.delete(ref())));
      assert(!(await getDoc(ref())).exists(), 'exit consumed by the sale');
    });
  });

  describe('waiting orders (limit / AMO / valid till a date)', () => {
    const pend = (o) => ({ symbol: 'INFY', side: 'BUY', qty: 5, type: 'LIMIT', limitPrice: 1400, validity: 'DATE', validTill: '2026-12-20', amo: false, activeFrom: '2026-12-09', createdDate: '2026-12-09', createdAt: serverTimestamp(), ...o });
    const col = () => collection(db, 'mock', 'alice', 'pending');
    test('valid limit, AMO and valid-till orders are accepted, including an exit plan', async () => {
      await assertSucceeds(setDoc(doc(col()), pend()));
      await assertSucceeds(setDoc(doc(col()), pend({ type: 'MARKET', limitPrice: undefined, validity: 'DAY', validTill: undefined, amo: true, activeFrom: '2026-12-10', note: 'AMO' })));
      await assertSucceeds(setDoc(doc(col()), pend({ plan: { stop: 1300, target: 1600, trailPct: 5, sellOn: '2026-12-30' } })));
    });
    test('malformed waiting orders are refused', async () => {
      await assertFails(setDoc(doc(col()), pend({ side: 'LEND' })));
      await assertFails(setDoc(doc(col()), pend({ limitPrice: undefined })));
      await assertFails(setDoc(doc(col()), pend({ validTill: undefined })));
      await assertFails(setDoc(doc(col()), pend({ qty: 2.5 })));
      await assertFails(setDoc(doc(col()), pend({ amo: 'yes' })));
      await assertFails(setDoc(doc(col()), pend({ plan: { stop: 1300, bonus: 1 } })));
      await assertFails(setDoc(doc(col()), pend({ plan: { trailPct: 99 } })));
      await assertFails(setDoc(doc(col()), pend({ activeFrom: 'tomorrow' })));
      await assertFails(setDoc(doc(col()), pend({ extra: 1 })));
    });
    test('private to the owner', async () => {
      await assertFails(setDoc(doc(collection(asGoogle('bob'), 'mock', 'alice', 'pending')), pend()));
      await assertFails(getDocs(collection(asGoogle('bob'), 'mock', 'alice', 'pending')));
      await assertSucceeds(getDocs(col()));
    });
    test('filling one is a trade plus the removal of the waiting order in one transaction', async () => {
      const r = doc(col()); await setDoc(r, pend());
      await assertSucceeds(trade(db, 'alice', { symbol: 'INFY', qty: 5, price: 1390, note: 'Limit' }, {}, (tx) => tx.delete(r)));
      assert(!(await getDoc(r)).exists(), 'waiting order removed with the fill');
    });
  });
});

describe('leaderboard', () => {
  const entry = (o) => ({ displayName: 'Asha Rao', equity: 1050000, returnPct: 5, updatedAt: serverTimestamp(), ...o });
  test('Google player with an account can publish a consistent entry; anyone signed in can read', async () => {
    const db = asGoogle('alice'); await newAccount(db, 'alice');
    await assertSucceeds(setDoc(doc(db, 'leaderboard', 'alice'), entry()));
    await assertSucceeds(getDocs(collection(asGoogle('bob'), 'leaderboard')));
    await assertSucceeds(getDocs(collection(asGuest('g1'), 'leaderboard')));
    await assertFails(getDocs(collection(asNobody(), 'leaderboard')));
  });
  test('guests cannot publish', async () => {
    const db = asGuest('g1'); await newAccount(db, 'g1');
    await assertFails(setDoc(doc(db, 'leaderboard', 'g1'), entry({ displayName: 'Guest' })));
  });
  test('name must be the Google name; return must match equity', async () => {
    const db = asGoogle('alice'); await newAccount(db, 'alice');
    await assertFails(setDoc(doc(db, 'leaderboard', 'alice'), entry({ displayName: 'Warren Buffett' })));
    await assertFails(setDoc(doc(db, 'leaderboard', 'alice'), entry({ returnPct: 500 })));
    await assertFails(setDoc(doc(db, 'leaderboard', 'alice'), entry({ equity: -1, returnPct: -100.0001 })));
  });
  test('updates are throttled to once a minute', async () => {
    const db = asGoogle('alice'); await newAccount(db, 'alice');
    await assertSucceeds(setDoc(doc(db, 'leaderboard', 'alice'), entry()));
    await assertFails(setDoc(doc(db, 'leaderboard', 'alice'), entry({ equity: 1100000, returnPct: 10 })));
  });
  test("cannot write another player's entry", async () => {
    await newAccount(asGoogle('alice'), 'alice');
    await assertFails(setDoc(doc(asGoogle('bob', 'Bob B'), 'leaderboard', 'alice'), entry({ displayName: 'Bob B' })));
  });
});

describe('everything else', () => {
  test('quotes are readable but never writable by clients', async () => {
    await seed((db) => setDoc(doc(db, 'quotes', 'TCS'), { price: 3500, updatedAt: new Date() }));
    await assertSucceeds(getDoc(doc(asGoogle('alice'), 'quotes', 'TCS')));
    await assertFails(setDoc(doc(asGoogle('alice'), 'quotes', 'TCS'), { price: 1, updatedAt: serverTimestamp() }));
  });
  test('unknown collections are denied', async () => {
    await assertFails(setDoc(doc(asGoogle('alice'), 'secrets', 'x'), { a: 1 }));
    await assertFails(getDoc(doc(asGoogle('alice'), 'secrets', 'x')));
  });
});

function assert(cond, msg) { if (!cond) throw new Error('Assertion failed: ' + msg); }
