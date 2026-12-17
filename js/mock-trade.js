/**
 * Mock trading engine - pure functions, no Firebase or DOM dependency.
 *
 * applyOrder() turns "account before + order" into "account after". The
 * arithmetic here is deliberately the same arithmetic firestore.rules
 * re-checks (orderOk / buyOk / sellOk), so a trade built by this module is
 * accepted by the rules and a hand-edited one is not.
 *
 * Positions are keyed by symbol for delivery (CNC) and by "SYMBOL:MIS" for
 * intraday, so the two kinds of holding in one stock are tracked, valued and
 * squared off separately. Long-only: no short selling.
 */
const MockTrade = (() => {
  const DEFAULT_CASH = 1000000; // Rs 10,00,000 - one of the starting amounts the rules allow
  const MAX_POSITIONS = 50; // rules cap the positions map at 50 entries
  const SYMBOL_RE = /^[A-Z0-9&.^-]{1,20}$/;
  const MIS_SUFFIX = ':MIS';

  // NSE equity session, India time (UTC+5:30, no daylight saving).
  const SESSION_OPEN_MIN = 9 * 60 + 15; // 09:15
  const SESSION_CLOSE_MIN = 15 * 60 + 30; // 15:30
  const SQUARE_OFF_MIN = 15 * 60 + 20; // intraday positions are closed at 15:20
  const QUOTE_FRESH_MS = 30 * 60 * 1000;

  const round2 = (n) => Math.round(n * 100) / 100;
  const round4 = (n) => Math.round(n * 10000) / 10000;

  function posKey(order) {
    return order.product === 'MIS' ? order.symbol + MIS_SUFFIX : order.symbol;
  }
  function parseKey(key) {
    return key.endsWith(MIS_SUFFIX)
      ? { symbol: key.slice(0, -MIS_SUFFIX.length), product: 'MIS' }
      : { symbol: key, product: 'CNC' };
  }

  // ---- India-time helpers (no Intl needed, so they behave the same everywhere) ----
  function ist(ms) {
    const d = new Date(ms + 19800000);
    return { date: d.toISOString().slice(0, 10), dow: d.getUTCDay(), minutes: d.getUTCHours() * 60 + d.getUTCMinutes() };
  }
  const isWeekday = (dow) => dow >= 1 && dow <= 5;
  function isMarketOpen(ms) {
    const t = ist(ms);
    return isWeekday(t.dow) && t.minutes >= SESSION_OPEN_MIN && t.minutes < SESSION_CLOSE_MIN;
  }
  // New intraday orders need the session open (and before the 15:20 square-off)
  // AND a recent quote: a weekday holiday has trading hours but no fresh price.
  function canTradeIntraday(nowMs, quoteMs) {
    const t = ist(nowMs);
    const inWindow = isWeekday(t.dow) && t.minutes >= SESSION_OPEN_MIN && t.minutes < SQUARE_OFF_MIN;
    return inWindow && typeof quoteMs === 'number' && nowMs - quoteMs <= QUOTE_FRESH_MS;
  }

  // Delivery (CNC) is free; intraday (MIS) pays min(Rs 20, 0.03% of turnover),
  // a simple stand-in for a discount broker's brokerage.
  function fees(order) {
    const turnover = order.qty * order.price;
    return order.product === 'MIS' ? round2(Math.min(20, turnover * 0.0003)) : 0;
  }

  function validate(order) {
    if (!order || typeof order !== 'object') throw new Error('Missing order.');
    if (!SYMBOL_RE.test(order.symbol || '')) throw new Error('Invalid symbol.');
    if (order.side !== 'BUY' && order.side !== 'SELL') throw new Error('Side must be BUY or SELL.');
    if (order.product !== 'CNC' && order.product !== 'MIS') throw new Error('Product must be CNC or MIS.');
    if (!Number.isInteger(order.qty) || order.qty < 1 || order.qty > 1000000) {
      throw new Error('Quantity must be a whole number of shares.');
    }
    if (!(typeof order.price === 'number') || !(order.price >= 0.01) || !(order.price <= 1000000)) {
      throw new Error('Price must be between 0.01 and 1,000,000.');
    }
  }

  function applyOrder(account, order) {
    validate(order);
    if (!account || typeof account.cash !== 'number') throw new Error('No mock account.');
    const positions = JSON.parse(JSON.stringify(account.positions || {}));
    const key = posKey(order);
    const held = positions[key] || { qty: 0, avgPrice: 0 };
    const fee = fees(order);
    const value = round2(order.qty * order.price);
    let cash;

    if (order.side === 'BUY') {
      const cost = round2(value + fee);
      if (cost > account.cash) {
        throw new Error('Not enough cash: this needs ' + cost.toFixed(2) + ' but you have ' + account.cash.toFixed(2) + '.');
      }
      const qty = held.qty + order.qty;
      positions[key] = {
        qty,
        avgPrice: round4((held.qty * held.avgPrice + order.qty * order.price) / qty)
      };
      if (Object.keys(positions).length > MAX_POSITIONS) {
        throw new Error('You can hold at most ' + MAX_POSITIONS + ' different positions.');
      }
      cash = round2(account.cash - cost);
    } else {
      if (order.qty > held.qty) {
        const what = order.product === 'MIS' ? 'intraday ' : '';
        throw new Error('You only hold ' + held.qty + ' ' + what + 'share(s) of ' + order.symbol + '.');
      }
      const qty = held.qty - order.qty;
      if (qty === 0) delete positions[key];
      else positions[key] = { qty, avgPrice: held.avgPrice };
      cash = round2(account.cash + value - fee);
    }

    return { cash, positions, orderCount: (account.orderCount || 0) + 1, fees: fee, value };
  }

  // The most shares you can buy with the cash you have, fees included.
  function maxBuyQty(cash, price, product) {
    if (!(price > 0) || !(cash > 0)) return 0;
    let q = Math.min(Math.floor(cash / price), 1000000);
    while (q > 0 && round2(q * price + fees({ qty: q, price, product })) > cash) q--;
    return Math.max(0, q);
  }

  // Cash plus open positions marked at the given prices (symbol -> price).
  // Falls back to the average buy price for a symbol with no price, so a
  // missing quote never makes holdings look worthless.
  function equity(account, prices) {
    let total = account.cash;
    const p = prices || {};
    Object.keys(account.positions || {}).forEach((key) => {
      const pos = account.positions[key];
      const sym = parseKey(key).symbol;
      const px = typeof p[sym] === 'number' ? p[sym] : pos.avgPrice;
      total += pos.qty * px;
    });
    return round2(total);
  }

  function unrealized(account, prices) {
    const p = prices || {};
    return Object.keys(account.positions || {}).map((key) => {
      const pos = account.positions[key];
      const k = parseKey(key);
      const priced = typeof p[k.symbol] === 'number';
      const last = priced ? p[k.symbol] : pos.avgPrice;
      const pnl = round2((last - pos.avgPrice) * pos.qty);
      return {
        key,
        symbol: k.symbol,
        product: k.product,
        qty: pos.qty,
        avgPrice: pos.avgPrice,
        last,
        priced,
        pnl,
        pnlPct: pos.avgPrice > 0 ? round2(((last - pos.avgPrice) / pos.avgPrice) * 100) : 0
      };
    });
  }

  // Intraday positions that should already have been closed. `orders` is the
  // ledger newest-first, each with ts in ms. 'stale' = opened on an earlier
  // India date (price it at that day's close); 'cutoff' = opened today and it
  // is now past 15:20 on a weekday (price it at the live quote).
  function dueSquareOffs(account, orders, nowMs) {
    const now = ist(nowMs);
    const due = [];
    Object.keys(account.positions || {}).forEach((key) => {
      const k = parseKey(key);
      const pos = account.positions[key];
      if (k.product !== 'MIS' || !(pos.qty > 0)) return;
      const last = (orders || []).find((o) => o.product === 'MIS' && o.symbol === k.symbol);
      const openDate = last && last.ts ? ist(last.ts).date : null;
      let reason = null;
      if (!openDate || openDate < now.date) reason = 'stale';
      else if (isWeekday(now.dow) && now.minutes >= SQUARE_OFF_MIN) reason = 'cutoff';
      if (reason) due.push({ key, symbol: k.symbol, qty: pos.qty, reason, openDate });
    });
    return due;
  }

  return {
    DEFAULT_CASH, MAX_POSITIONS, fees, applyOrder, maxBuyQty, equity, unrealized, round2,
    posKey, parseKey, ist, isMarketOpen, canTradeIntraday, dueSquareOffs
  };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = MockTrade;
