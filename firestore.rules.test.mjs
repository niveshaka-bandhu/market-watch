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
  cash, startingCash: cash, positions: {}, orderCount: 0, lastOrderId: '',
  createdAt: serverTimestamp(), updatedAt: serverTimestamp()
});
const base = { symbol: 'TCS', side: 'BUY', qty: 10, price: 3500, fees: 0, product: 'CNC' };
// One atomic trade. `tweak` lets a test corrupt the account update or the order to attempt a cheat.
async function trade(db, uid, o = {}, tweak = {}) {
  const order = { ...base, ...o };
  const accountRef = doc(db, 'mock', uid);
  const orderRef = doc(collection(db, 'mock', uid, 'orders'));
  return runTransaction(db, async (tx) => {
    const a = (await tx.get(accountRef)).data();
    const key = order.product === 'MIS' ? order.symbol + ':MIS' : order.symbol; // intraday is its own position
    const held = a.positions[key] || { qty: 0, avgPrice: 0 };
    const value = order.qty * order.price;
    let cash, positions = { ...a.positions };
    if (order.side === 'BUY') {
      const qty = held.qty + order.qty;
      positions[key] = { qty, avgPrice: (held.qty * held.avgPrice + value) / qty };
      cash = a.cash - value - order.fees;
    } else {
      const qty = held.qty - order.qty;
      if (qty === 0) delete positions[key]; else positions[key] = { qty, avgPrice: held.avgPrice };
      cash = a.cash + value - order.fees;
    }
    tx.update(accountRef, {
      cash, positions, orderCount: a.orderCount + 1, lastOrderId: orderRef.id, updatedAt: serverTimestamp(),
      ...(tweak.account || {})
    });
    tx.set(orderRef, { ...order, ts: serverTimestamp(), ...(tweak.order || {}) });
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
  test('cash cannot be edited directly', async () => {
    const db = asGoogle('alice'); await newAccount(db, 'alice');
    await assertFails(updateDoc(doc(db, 'mock', 'alice'), { cash: 99999999, updatedAt: serverTimestamp() }));
  });
});

describe('mock trades', () => {
  let db;
  beforeEach(async () => { db = asGoogle('alice'); await newAccount(db, 'alice'); });

  test('legitimate buy then partial sell then full sell', async () => {
    await assertSucceeds(trade(db, 'alice', { qty: 10, price: 3500 }));
    await assertSucceeds(trade(db, 'alice', { side: 'SELL', qty: 4, price: 3600, product: 'MIS', fees: 4.32 }));
    await assertSucceeds(trade(db, 'alice', { side: 'SELL', qty: 6, price: 3550 }));
    const a = (await getDoc(doc(db, 'mock', 'alice'))).data();
    assert(a.orderCount === 3 && Object.keys(a.positions).length === 0, 'position closed, three fills recorded');
  });
  test('cannot create an order without updating the account', async () => {
    await assertFails(setDoc(doc(collection(db, 'mock', 'alice', 'orders')), { ...base, ts: serverTimestamp() }));
  });
  test('cannot credit extra cash alongside a real order', async () => {
    await assertFails(trade(db, 'alice', {}, { account: { cash: 9999999 } }));
  });
  test('cannot overspend', async () => {
    await assertFails(trade(db, 'alice', { qty: 100000, price: 150000 }));
  });
  test('cannot sell what is not held (no shorting)', async () => {
    await assertFails(trade(db, 'alice', { side: 'SELL', qty: 1 }));
  });
  test('cannot inflate a position or improve its average price', async () => {
    await assertFails(trade(db, 'alice', {}, { account: { positions: { TCS: { qty: 500, avgPrice: 3500 } } } }));
    await assertFails(trade(db, 'alice', {}, { account: { positions: { TCS: { qty: 10, avgPrice: 1 } } } }));
  });
  test('intraday positions are kept separate from delivery', async () => {
    await assertSucceeds(trade(db, 'alice', { qty: 10, price: 3500 }));
    await assertSucceeds(trade(db, 'alice', { qty: 5, price: 3510, product: 'MIS', fees: 0.53 }));
    const a = (await getDoc(doc(db, 'mock', 'alice'))).data();
    assert(a.positions.TCS.qty === 10 && a.positions['TCS:MIS'].qty === 5, 'two separate positions');
    await assertSucceeds(trade(db, 'alice', { side: 'SELL', qty: 5, price: 3520, product: 'MIS', fees: 0.53 }));
    const b = (await getDoc(doc(db, 'mock', 'alice'))).data();
    assert(!('TCS:MIS' in b.positions) && b.positions.TCS.qty === 10, 'closing intraday leaves delivery alone');
  });
  test('an intraday buy cannot be booked into the delivery position (or the reverse)', async () => {
    await assertFails(trade(db, 'alice', { qty: 5, price: 3500, product: 'MIS' }, { account: { positions: { TCS: { qty: 5, avgPrice: 3500 } } } }));
    await assertFails(trade(db, 'alice', { qty: 5, price: 3500, product: 'CNC' }, { account: { positions: { 'TCS:MIS': { qty: 5, avgPrice: 3500 } } } }));
  });
  test('delivery shares cannot be sold as intraday', async () => {
    await trade(db, 'alice', { qty: 10, price: 3500 });
    await assertFails(trade(db, 'alice', { side: 'SELL', qty: 5, price: 3600, product: 'MIS' }));
  });
  test('cannot touch a different symbol in the same trade', async () => {
    await assertFails(trade(db, 'alice', {}, { account: { positions: { TCS: { qty: 10, avgPrice: 3500 }, INFY: { qty: 1000, avgPrice: 1 } } } }));
  });
  test('cannot skip the order counter or reuse an order id', async () => {
    await assertFails(trade(db, 'alice', {}, { account: { orderCount: 7 } }));
  });
  test('ledger entries are immutable but can be cleared when resetting', async () => {
    await trade(db, 'alice', {});
    const col = collection(db, 'mock', 'alice', 'orders'); const [first] = (await getDocs(col)).docs;
    await assertFails(updateDoc(first.ref, { price: 1 }));
    await assertSucceeds(deleteDoc(first.ref));
    await assertSucceeds(deleteDoc(doc(db, 'mock', 'alice')));
  });
  test("one player cannot trade on another's account", async () => {
    await assertFails(trade(asGoogle('bob'), 'alice', {}));
  });
  test('KNOWN LIMIT: a consistent fill at an invented price is accepted (see STRICT MODE in the rules)', async () => {
    await assertSucceeds(trade(db, 'alice', { price: 1 }));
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
