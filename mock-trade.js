/**
 * Mock trading engine - pure functions, no Firebase or DOM dependency.
 *
 * applyOrder() turns "account before + order" into "account after". The
 * arithmetic here is deliberately the same arithmetic firestore.rules
 * re-checks (orderOk / buyOk / sellOk), so a trade built by this module is
 * accepted by the rules and a hand-edited one is not.
 */
const MockTrade = (() => {
  const DEFAULT_CASH = 1000000; // Rs 10,00,000 - one of the starting amounts the rules allow
  const MAX_POSITIONS = 50; // rules cap the positions map at 50 symbols
  const SYMBOL_RE = /^[A-Z0-9&.^-]{1,20}$/;

  const round2 = (n) => Math.round(n * 100) / 100;
  const round4 = (n) => Math.round(n * 10000) / 10000;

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
    const held = positions[order.symbol] || { qty: 0, avgPrice: 0 };
    const fee = fees(order);
    const value = round2(order.qty * order.price);
    let cash;

    if (order.side === 'BUY') {
      const cost = round2(value + fee);
      if (cost > account.cash) {
        throw new Error('Not enough cash: this needs ' + cost.toFixed(2) + ' but you have ' + account.cash.toFixed(2) + '.');
      }
      const qty = held.qty + order.qty;
      positions[order.symbol] = {
        qty,
        avgPrice: round4((held.qty * held.avgPrice + order.qty * order.price) / qty)
      };
      if (Object.keys(positions).length > MAX_POSITIONS) {
        throw new Error('You can hold at most ' + MAX_POSITIONS + ' different stocks.');
      }
      cash = round2(account.cash - cost);
    } else {
      if (order.qty > held.qty) {
        throw new Error('You only hold ' + held.qty + ' share(s) of ' + order.symbol + '.');
      }
      const qty = held.qty - order.qty;
      if (qty === 0) delete positions[order.symbol];
      else positions[order.symbol] = { qty, avgPrice: held.avgPrice };
      cash = round2(account.cash + value - fee);
    }

    return { cash, positions, orderCount: (account.orderCount || 0) + 1, fees: fee, value };
  }

  // Cash plus open positions marked at the given prices (symbol -> price).
  // Falls back to the average buy price for a symbol with no price, so a
  // missing quote never makes holdings look worthless.
  function equity(account, prices) {
    let total = account.cash;
    const p = prices || {};
    Object.keys(account.positions || {}).forEach((sym) => {
      const pos = account.positions[sym];
      const px = typeof p[sym] === 'number' ? p[sym] : pos.avgPrice;
      total += pos.qty * px;
    });
    return round2(total);
  }

  function unrealized(account, prices) {
    const p = prices || {};
    return Object.keys(account.positions || {}).map((sym) => {
      const pos = account.positions[sym];
      const last = typeof p[sym] === 'number' ? p[sym] : pos.avgPrice;
      const pnl = round2((last - pos.avgPrice) * pos.qty);
      return {
        symbol: sym,
        qty: pos.qty,
        avgPrice: pos.avgPrice,
        last,
        pnl,
        pnlPct: pos.avgPrice > 0 ? round2(((last - pos.avgPrice) / pos.avgPrice) * 100) : 0
      };
    });
  }

  return { DEFAULT_CASH, MAX_POSITIONS, fees, applyOrder, equity, unrealized, round2 };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = MockTrade;
