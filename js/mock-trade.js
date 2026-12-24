/**
 * Mock trading engine - pure functions, no Firebase or DOM dependency.
 *
 * applyOrder() turns "account before + order" into "account after". The
 * arithmetic here is deliberately the same arithmetic firestore.rules
 * re-checks (orderOk / buyOk / sellOk / shortOk / coverOk), so a trade built by
 * this module is accepted by the rules and a hand-edited one is not.
 *
 * Four order sides, all delivery-style (hold for as long as you like):
 *   BUY    open or add to a long position
 *   SELL   reduce or close a long position
 *   SHORT  sell shares you don't own, hoping to buy them back cheaper
 *   COVER  buy back shares you shorted
 *
 * Positions are keyed by symbol for longs and by "SYMBOL:SHORT" for shorts.
 * (A "SYMBOL:MIS" key can still exist from the earlier intraday version; it can
 * only be sold, never added to.)
 *
 * Shorting model: the sale value is set aside from your own cash as collateral
 * ("locked"); nothing is credited up front. Covering settles the profit or
 * loss. Your loss on a short can never exceed that collateral: the buy-back
 * price used for the loss is capped at twice your entry price.
 */
const MockTrade = (() => {
  const DEFAULT_CASH = 1000000;
  const MAX_POSITIONS = 50; // the rules cap the positions map at 50 entries
  const SYMBOL_RE = /^[A-Z0-9&.^-]{1,20}$/;
  const MIS_SUFFIX = ':MIS';
  const SHORT_SUFFIX = ':SHORT';
  const LOSS_CAP_MULTIPLE = 2; // a short's buy-back price counts for at most 2x the entry

  const SESSION_OPEN_MIN = 9 * 60 + 15; // 09:15 India time
  const SESSION_CLOSE_MIN = 15 * 60 + 30; // 15:30

  const round2 = (n) => Math.round(n * 100) / 100;
  const round4 = (n) => Math.round(n * 10000) / 10000;

  function posKey(order) {
    if (order.side === 'SHORT' || order.side === 'COVER') return order.symbol + SHORT_SUFFIX;
    return order.product === 'MIS' ? order.symbol + MIS_SUFFIX : order.symbol;
  }
  function parseKey(key) {
    if (key.endsWith(SHORT_SUFFIX)) return { symbol: key.slice(0, -SHORT_SUFFIX.length), kind: 'SHORT' };
    if (key.endsWith(MIS_SUFFIX)) return { symbol: key.slice(0, -MIS_SUFFIX.length), kind: 'LEGACY' };
    return { symbol: key, kind: 'LONG' };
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

  // Only the old intraday positions pay brokerage (min(Rs 20, 0.03%)); everything else is free.
  function fees(order) {
    return order.product === 'MIS' ? round2(Math.min(20, order.qty * order.price * 0.0003)) : 0;
  }

  const cappedCoverPrice = (entry, price) => (price > LOSS_CAP_MULTIPLE * entry ? LOSS_CAP_MULTIPLE * entry : price);
  const availableCash = (account) => round2(account.cash - (account.locked || 0));

  function validate(order) {
    if (!order || typeof order !== 'object') throw new Error('Missing order.');
    if (!SYMBOL_RE.test(order.symbol || '')) throw new Error('Invalid symbol.');
    if (['BUY', 'SELL', 'SHORT', 'COVER'].indexOf(order.side) < 0) throw new Error('Side must be BUY, SELL, SHORT or COVER.');
    if (order.product !== 'CNC' && order.product !== 'MIS') throw new Error('Invalid product.');
    if (order.product === 'MIS' && order.side !== 'SELL') throw new Error('Intraday trading has been removed. Only an old intraday position can still be sold.');
    if (!Number.isInteger(order.qty) || order.qty < 1 || order.qty > 1000000) throw new Error('Quantity must be a whole number of shares.');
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
    const free = availableCash(account);
    let cash = account.cash;
    let locked = account.locked || 0;

    if (order.side === 'BUY') {
      const cost = round2(value + fee);
      if (cost > free) {
        throw new Error('Not enough free cash: this needs ' + cost.toFixed(2) + ' but you have ' + free.toFixed(2) + ' free.' +
          (locked > 0 ? ' (' + locked.toFixed(2) + ' is set aside as collateral for your shorts.)' : ''));
      }
      const qty = held.qty + order.qty;
      positions[key] = { qty, avgPrice: round4((held.qty * held.avgPrice + order.qty * order.price) / qty) };
      cash = round2(cash - cost);
    } else if (order.side === 'SELL') {
      if (order.qty > held.qty) {
        throw new Error('You only hold ' + held.qty + ' share(s) of ' + order.symbol + '.');
      }
      const qty = held.qty - order.qty;
      if (qty === 0) delete positions[key];
      else positions[key] = { qty, avgPrice: held.avgPrice };
      cash = round2(cash + value - fee);
    } else if (order.side === 'SHORT') {
      if (value > free) {
        throw new Error('Not enough free cash to short: it must be backed by ' + value.toFixed(2) + ' of your own cash, and you have ' + free.toFixed(2) + ' free.');
      }
      const qty = held.qty + order.qty;
      positions[key] = { qty, avgPrice: round4((held.qty * held.avgPrice + order.qty * order.price) / qty) };
      locked = round2(locked + value);
    } else {
      // COVER
      if (order.qty > held.qty) {
        throw new Error('You are short only ' + held.qty + ' share(s) of ' + order.symbol + '.');
      }
      const entry = held.avgPrice;
      cash = round2(cash + order.qty * (entry - cappedCoverPrice(entry, order.price)) - fee);
      locked = Math.max(0, round2(locked - order.qty * entry));
      const qty = held.qty - order.qty;
      if (qty === 0) delete positions[key];
      else positions[key] = { qty, avgPrice: held.avgPrice };
    }
    if (Object.keys(positions).length > MAX_POSITIONS) {
      throw new Error('You can hold at most ' + MAX_POSITIONS + ' different positions.');
    }
    return { cash, locked, positions, orderCount: (account.orderCount || 0) + 1, fees: fee, value };
  }

  // Most shares affordable from FREE cash. (A short needs the same: 100% collateral.)
  function maxBuyQty(free, price) {
    if (!(price > 0) || !(free > 0)) return 0;
    return Math.max(0, Math.min(Math.floor(free / price), 1000000));
  }

  // Cash plus open positions marked at the given prices (symbol -> price). The
  // collateral for shorts is already inside cash, so a short adds only its
  // profit or loss. A symbol with no price counts at its entry price (no gain,
  // no loss), so a missing quote never makes holdings look worthless.
  function unrealized(account, prices) {
    const p = prices || {};
    return Object.keys(account.positions || {}).map((key) => {
      const pos = account.positions[key];
      const k = parseKey(key);
      const priced = typeof p[k.symbol] === 'number';
      const last = priced ? p[k.symbol] : pos.avgPrice;
      const isShort = k.kind === 'SHORT';
      const effective = isShort ? cappedCoverPrice(pos.avgPrice, last) : last;
      const pnl = round2((isShort ? pos.avgPrice - effective : effective - pos.avgPrice) * pos.qty);
      return {
        key, symbol: k.symbol, kind: k.kind, qty: pos.qty, avgPrice: pos.avgPrice, last, priced, pnl,
        pnlPct: pos.avgPrice > 0 ? round2((pnl / (pos.avgPrice * pos.qty)) * 100) : 0
      };
    });
  }
  function equity(account, prices) {
    let total = account.cash;
    const p = prices || {};
    unrealized(account, p).forEach((r) => {
      const pos = account.positions[r.key];
      total += r.kind === 'SHORT' ? r.pnl : pos.qty * r.last;
    });
    return round2(total);
  }

  // --------------------------- automatic exits ---------------------------
  // An exit is a standing instruction on one position: sell it (or buy it back,
  // for a short) when the price reaches a target, falls through a stop, falls
  // away from its best by a trailing percentage, or on a chosen date.
  //   exit = { symbol, side: 'LONG'|'SHORT', target?, stop?, trailPct?, sellOn?,
  //            startPrice, createdDate }            (dates are India dates, YYYY-MM-DD)
  // The app can't run while it is closed, so when it next opens it REPLAYS the
  // daily bars since the exit was set and finds what would have happened:
  //   - a level that was gapped through fills at that day's open (the worse price);
  //   - otherwise the level itself is the fill price;
  //   - if a stop and a target are both reached in one day, the stop counts
  //     (the cautious assumption, since a daily bar can't say which came first);
  //   - a trailing stop follows the best price seen on earlier days;
  //   - a sell date fills at that day's closing price, once the day is over.
  const DATE_RE = /^20\d{2}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

  function validateExit(side, price, x, todayStr) {
    const long = side === 'LONG';
    const has = (v) => v != null && v !== '';
    if (!(price > 0)) return 'Get a price first.';
    if (!has(x.target) && !has(x.stop) && !has(x.trailPct) && !has(x.sellOn)) {
      return 'Set at least one: a target, a stop, a trailing stop or a sell date.';
    }
    const num = (v) => Number(v);
    if (has(x.target)) {
      if (!(num(x.target) > 0 && num(x.target) <= 1000000)) return 'The target must be a price.';
      if (long && !(num(x.target) > price)) return 'A sell target must be above the current price (' + price.toFixed(2) + ').';
      if (!long && !(num(x.target) < price)) return 'A buy-back target must be below the current price (' + price.toFixed(2) + ').';
    }
    if (has(x.stop)) {
      if (!(num(x.stop) > 0 && num(x.stop) <= 1000000)) return 'The stop must be a price.';
      if (long && !(num(x.stop) < price)) return 'A stop-loss must be below the current price (' + price.toFixed(2) + ').';
      if (!long && !(num(x.stop) > price)) return 'A stop-loss on a short must be above the current price (' + price.toFixed(2) + ').';
    }
    if (has(x.trailPct) && !(num(x.trailPct) >= 0.5 && num(x.trailPct) <= 50)) return 'A trailing stop must be between 0.5% and 50%.';
    if (has(x.sellOn)) {
      if (!DATE_RE.test(String(x.sellOn))) return 'Pick a valid date.';
      if (String(x.sellOn) < todayStr) return 'The sell date has already passed.';
    }
    return null;
  }

  function evaluateExit(exit, bars, live, nowMs) {
    const long = exit.side === 'LONG';
    const now = ist(nowMs);
    const marketClosed = !isMarketOpen(nowMs);
    const hasTarget = exit.target != null;
    let extreme = exit.startPrice; // best price seen so far: highest for a long, lowest for a short

    const stopNow = () => {
      let s = exit.stop != null ? exit.stop : null;
      if (exit.trailPct != null) {
        const t = long ? extreme * (1 - exit.trailPct / 100) : extreme * (1 + exit.trailPct / 100);
        s = s == null ? t : long ? Math.max(s, t) : Math.min(s, t);
      }
      return s;
    };
    const done = (price, reason, date) => ({ fire: { price: round2(price), reason, date }, extreme, stop: stopNow() });

    const days = (bars || []).filter((b) => b.date > exit.createdDate && b.date <= now.date);
    for (const b of days) {
      const stop = stopNow();
      if (long) {
        if (stop != null && b.open <= stop) return done(b.open, 'stop', b.date);
        if (hasTarget && b.open >= exit.target) return done(b.open, 'target', b.date);
        if (stop != null && b.low <= stop) return done(stop, 'stop', b.date);
        if (hasTarget && b.high >= exit.target) return done(exit.target, 'target', b.date);
      } else {
        if (stop != null && b.open >= stop) return done(b.open, 'stop', b.date);
        if (hasTarget && b.open <= exit.target) return done(b.open, 'target', b.date);
        if (stop != null && b.high >= stop) return done(stop, 'stop', b.date);
        if (hasTarget && b.low <= exit.target) return done(exit.target, 'target', b.date);
      }
      const finished = b.date < now.date || marketClosed;
      if (exit.sellOn && b.date >= exit.sellOn && finished) return done(b.close, 'date', b.date);
      extreme = long ? Math.max(extreme, b.high) : Math.min(extreme, b.low);
    }

    // Right now: the live price covers the current session and anything the bars lag behind on.
    if (live && live.price > 0) {
      const stop = stopNow();
      if (long) {
        if (stop != null && live.price <= stop) return done(live.price, 'stop', now.date);
        if (hasTarget && live.price >= exit.target) return done(live.price, 'target', now.date);
      } else {
        if (stop != null && live.price >= stop) return done(live.price, 'stop', now.date);
        if (hasTarget && live.price <= exit.target) return done(live.price, 'target', now.date);
      }
      const covered = days.some((b) => b.date >= (exit.sellOn || '9999'));
      if (exit.sellOn && !covered && (now.date > exit.sellOn || (now.date === exit.sellOn && marketClosed))) {
        return done(live.price, 'date', now.date);
      }
      extreme = long ? Math.max(extreme, live.price) : Math.min(extreme, live.price);
    }
    return { fire: null, extreme, stop: stopNow() };
  }


  // ------------------------ waiting orders: limit and AMO ------------------------
  // A "pending" order waits for a condition and then fills:
  //   - AMO (after-market order): placed while the market is closed, it runs in the
  //     next session. A market AMO fills at that session's open; a limit AMO fills
  //     at the open if the open is already at least as good as the limit, otherwise
  //     at the limit price if the session reaches it.
  //   - Limit order during the session that isn't marketable yet: waits for the price.
  //   - Validity: DAY (one session) or DATE (every session up to and including validTill).
  //   pending = { symbol, side, qty, type: 'MARKET'|'LIMIT', limitPrice?, amo,
  //               validity: 'DAY'|'DATE', validTill?, activeFrom, createdDate, plan? }
  // Like exits, these are replayed against daily bars when the app next opens. An
  // order placed during a session is watched only while the app is open that day
  // (a daily bar can't tell whether its low came before or after you placed it), and
  // from the next session on it is checked against the bars.
  const isBuySide = (side) => side === 'BUY' || side === 'COVER';
  const addDays = (dateStr, n) => new Date(Date.parse(dateStr + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
  const QUOTE_FRESH_MS = 30 * 60 * 1000;

  // The market counts as live only if it is inside trading hours AND the price is recent
  // (a weekday holiday has trading hours but no fresh price). A price with no timestamp
  // is trusted for the hours check alone.
  function isMarketLive(nowMs, quoteMs) {
    return isMarketOpen(nowMs) && (!quoteMs || nowMs - quoteMs <= QUOTE_FRESH_MS);
  }

  // First day an after-market order can run: today if it is a weekday before 09:15,
  // otherwise tomorrow (weekends and holidays simply have no bar, so it rolls on).
  function amoActiveFrom(nowMs) {
    const t = ist(nowMs);
    return isWeekday(t.dow) && t.minutes < SESSION_OPEN_MIN ? t.date : addDays(t.date, 1);
  }

  // What happens to an order the moment it is placed. t = { side, type, limit?, practice? }.
  function planOrder(t, quote, nowMs) {
    const live = isMarketLive(nowMs, quote.time);
    const price = quote.price;
    if (t.type === 'LIMIT') {
      const limit = Number(t.limit);
      const marketable = isBuySide(t.side) ? limit >= price : limit <= price;
      if (live && marketable) return { mode: 'now', price };
      return { mode: 'queue', amo: !live, ref: limit };
    }
    if (live) return { mode: 'now', price };
    if (t.practice) return { mode: 'now', price, practice: true };
    return { mode: 'queue', amo: true, ref: price };
  }

  function validateLimit(side, limit, price) {
    const L = Number(limit);
    if (!(L > 0)) return 'Enter a limit price.';
    if (L < price * 0.5 || L > price * 2) return 'The limit price must be within half to double of the current price (' + price.toFixed(2) + ').';
    return null;
  }

  function evaluatePending(p, bars, live, nowMs) {
    const now = ist(nowMs);
    const afterClose = isWeekday(now.dow) ? now.minutes >= SESSION_CLOSE_MIN : true;
    const buySide = isBuySide(p.side);
    const limit = p.limitPrice;
    // placed during a session: that session is watched live only
    const intraday = !p.amo && p.activeFrom === p.createdDate;
    let sessions = (bars || []).filter((b) => b.date >= p.activeFrom && b.date <= now.date && !(intraday && b.date === p.createdDate));
    if (p.validity === 'DAY') sessions = intraday ? [] : sessions.slice(0, 1);
    else sessions = sessions.filter((b) => b.date <= p.validTill);

    const filled = (price, date, reason) => ({ fill: { price: round2(price), date, reason }, expired: false });
    for (const b of sessions) {
      if (p.type === 'MARKET') return filled(b.open, b.date, 'open');
      if (buySide) {
        if (b.open <= limit) return filled(b.open, b.date, 'limit');
        if (b.low <= limit) return filled(limit, b.date, 'limit');
      } else {
        if (b.open >= limit) return filled(b.open, b.date, 'limit');
        if (b.high >= limit) return filled(limit, b.date, 'limit');
      }
    }

    // Right now, for a session the bars don't cover yet (the live price stands in).
    if (live && live.price > 0 && isMarketOpen(nowMs)) {
      const eligibleToday = now.date >= p.activeFrom &&
        (p.validity === 'DATE' ? now.date <= p.validTill : intraday ? now.date === p.createdDate : true);
      const covered = sessions.some((b) => b.date === now.date);
      const dayAlreadyUsed = p.validity === 'DAY' && !intraday && sessions.length > 0;
      if (eligibleToday && !covered && !dayAlreadyUsed) {
        if (p.type === 'MARKET') return filled(live.price, now.date, 'open');
        if (buySide ? live.price <= limit : live.price >= limit) return filled(live.price, now.date, 'limit');
      }
    }

    let expired = false;
    if (p.validity === 'DATE') {
      expired = now.date > p.validTill || (now.date === p.validTill && afterClose);
    } else if (intraday) {
      expired = now.date > p.createdDate || (now.date === p.createdDate && afterClose);
    } else {
      const first = (bars || []).find((b) => b.date >= p.activeFrom);
      expired = (!!first && (first.date < now.date || (first.date === now.date && afterClose))) || now.date > addDays(p.activeFrom, 10);
    }
    return { fill: null, expired };
  }

  // The auto-exit planned with an order, turned into a real exit once the order has filled.
  // Returns { exit } or { skipped: reason } when a level has already been passed.
  function exitFromPlan(plan, entrySide, symbol, fillPrice, todayStr) {
    if (!plan || !['stop', 'target', 'trailPct', 'sellOn'].some((k) => plan[k] != null && plan[k] !== '')) return { exit: null };
    const side = entrySide === 'SHORT' ? 'SHORT' : 'LONG';
    const err = validateExit(side, fillPrice, plan, todayStr);
    if (err) return { exit: null, skipped: err };
    const exit = { symbol, side, startPrice: fillPrice, createdDate: todayStr };
    ['target', 'stop', 'trailPct'].forEach((k) => { if (plan[k] != null && plan[k] !== '') exit[k] = Number(plan[k]); });
    if (plan.sellOn) exit.sellOn = String(plan.sellOn);
    return { exit };
  }

  return {
    DEFAULT_CASH, MAX_POSITIONS, fees, applyOrder, maxBuyQty, availableCash, equity, unrealized, round2,
    posKey, parseKey, ist, isMarketOpen, cappedCoverPrice, validateExit, evaluateExit,
    isBuySide, addDays, isMarketLive, amoActiveFrom, planOrder, validateLimit, evaluatePending, exitFromPlan
  };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = MockTrade;
