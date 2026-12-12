// Point-in-time backtest engine. Pure functions: no network, no clock, no randomness.
// Runs unchanged in Node (tests, data scripts) and in the browser.
//
// A coin is { id, symbol, name, inactive, start, prices[], mcaps[] }.
//   start      day number (days since 1970-01-01 UTC) of prices[0]
//   prices[i]  USD price at 00:00 UTC on day start + i, or null when there is no data
//   mcaps[i]   USD market cap at the same moment, or null
//   inactive   true when the coin has been delisted from CoinGecko

export const DAY_MS = 86_400_000;

export function toDay(iso) {
  const ms = Date.parse(`${iso}T00:00:00Z`);
  if (Number.isNaN(ms)) throw new Error(`Bad date: ${iso}`);
  return Math.round(ms / DAY_MS);
}

export function toIso(day) {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

function at(series, start, day) {
  const i = day - start;
  if (i < 0 || i >= series.length) return null;
  const v = series[i];
  return v == null || !Number.isFinite(v) ? null : v;
}

export const priceAt = (coin, day) => at(coin.prices, coin.start, day);
export const mcapAt = (coin, day) => at(coin.mcaps, coin.start, day);

/** Last day on which the coin has a price. */
export function lastDay(coin) {
  for (let i = coin.prices.length - 1; i >= 0; i--) {
    if (coin.prices[i] != null && Number.isFinite(coin.prices[i])) return coin.start + i;
  }
  return null;
}

/** Most recent price at or before `day`. Used to carry a position across a gap in the data. */
export function lastKnownPrice(coin, day) {
  const from = Math.min(day - coin.start, coin.prices.length - 1);
  for (let i = from; i >= 0; i--) {
    const v = coin.prices[i];
    if (v != null && Number.isFinite(v)) return { price: v, day: coin.start + i };
  }
  return null;
}

/**
 * The top `n` coins by market cap as they stood on `day`.
 *   mode 'asof'       every coin that had a price and a market cap that day, delisted ones included
 *   mode 'survivors'  the same ranking, but only among coins that are still listed today.
 *                     This is what a backtest silently does when it starts from today's coin list.
 * Uses only data from `day` itself, so there is no look-ahead inside the ranking.
 */
export function universeAt(coins, day, { n = 10, mode = 'asof', minMcap = 0 } = {}) {
  const rows = [];
  for (const coin of coins) {
    if (mode === 'survivors' && coin.inactive) continue;
    const price = priceAt(coin, day);
    const mcap = mcapAt(coin, day);
    if (price == null || price <= 0 || mcap == null || mcap <= minMcap) continue;
    rows.push({ coin, price, mcap });
  }
  rows.sort((a, b) => b.mcap - a.mcap || (a.coin.id < b.coin.id ? -1 : 1));
  return rows.slice(0, n);
}

/**
 * Simulate holding the top `n` coins, rebalanced every `rebalanceDays`.
 *
 * What happens when a held coin stops having data (it was delisted) is the part most backtests
 * skip, so it is an explicit choice:
 *   delistRecovery 0    the position is written off (conservative)
 *   delistRecovery 1    the position is sold at its last known price (optimistic)
 *   anything between    that fraction of the last known value is recovered
 * A coin counts as gone once it has had no price for `graceDays` days and never has one again.
 */
export function backtest(coins, opts) {
  const {
    from, to,
    n = 10,
    rebalanceDays = 30,
    weighting = 'equal',
    feeBps = 30,
    mode = 'asof',
    delistRecovery = 0,
    graceDays = 7,
    minMcap = 0,
  } = opts;
  if (!(to > from)) throw new Error('`to` must be after `from`');
  if (!(n >= 1)) throw new Error('`n` must be at least 1');
  if (!(rebalanceDays >= 1)) throw new Error('`rebalanceDays` must be at least 1');
  if (delistRecovery < 0 || delistRecovery > 1) throw new Error('`delistRecovery` must be between 0 and 1');

  const fee = feeBps / 10_000;
  const ends = new Map(coins.map((c) => [c.id, lastDay(c)]));
  const byId = new Map(coins.map((c) => [c.id, c]));

  let cash = 1;
  let units = new Map();
  let feesPaid = 0;
  let turnoverSum = 0;
  let rebalances = 0;
  const equity = [];
  const deaths = [];
  const picks = [];
  const everHeld = new Set();

  const mark = (id, day) => {
    const known = lastKnownPrice(byId.get(id), day);
    return known ? known.price : 0;
  };
  const valueOn = (day) => {
    let v = cash;
    for (const [id, u] of units) v += u * mark(id, day);
    return v;
  };

  for (let day = from; day <= to; day++) {
    // 1. Write off (or partly recover) holdings whose data has ended for good.
    for (const [id, u] of [...units]) {
      const end = ends.get(id);
      if (end != null && day - end > graceDays) {
        const lastValue = u * mark(id, day);
        const before = valueOn(day);
        cash += lastValue * delistRecovery;
        units.delete(id);
        deaths.push({
          id,
          symbol: byId.get(id).symbol,
          delisted: Boolean(byId.get(id).inactive),
          lastPriceDay: end,
          writtenOffDay: day,
          weight: before > 0 ? lastValue / before : 0,
          lost: lastValue * (1 - delistRecovery),
        });
      }
    }

    // 2. Rebalance into the universe as it stood today.
    if ((day - from) % rebalanceDays === 0) {
      const top = universeAt(coins, day, { n, mode, minMcap });
      if (top.length > 0) {
        const total = valueOn(day);
        const capSum = top.reduce((s, r) => s + r.mcap, 0);
        const target = new Map(top.map((r) => [r.coin.id, weighting === 'cap' ? r.mcap / capSum : 1 / top.length]));

        // Notional that has to change hands. Holdings that cannot be priced today stay put.
        let traded = 0;
        const next = new Map();
        const ids = new Set([...units.keys(), ...target.keys()]);
        let frozen = 0;
        for (const id of ids) {
          if (priceAt(byId.get(id), day) == null) {
            const u = units.get(id) || 0;
            if (u > 0) { next.set(id, u); frozen += u * mark(id, day); }
          }
        }
        const free = total - frozen;
        for (const id of ids) {
          const price = priceAt(byId.get(id), day);
          if (price == null) continue;
          const now = (units.get(id) || 0) * price;
          const want = free * (target.get(id) || 0);
          traded += Math.abs(want - now);
        }
        const cost = traded * fee;
        const afterFee = free - cost;
        for (const [id, w] of target) {
          const price = priceAt(byId.get(id), day);
          next.set(id, (afterFee * w) / price);
          everHeld.add(id);
        }
        units = next;
        cash = 0;
        feesPaid += cost;
        turnoverSum += total > 0 ? traded / total : 0;
        rebalances += 1;
        picks.push({ day, ids: top.map((r) => r.coin.id), symbols: top.map((r) => r.coin.symbol) });
      }
    }

    equity.push({ day, value: valueOn(day) });
  }

  return {
    equity,
    picks,
    deaths,
    held: everHeld.size,
    heldDelisted: [...everHeld].filter((id) => byId.get(id).inactive).length,
    feesPaid,
    avgTurnover: rebalances ? turnoverSum / rebalances : 0,
    metrics: metrics(equity),
  };
}

/** Risk and return numbers from a daily equity curve. */
export function metrics(equity) {
  if (equity.length < 2) return { totalReturn: 0, cagr: 0, maxDrawdown: 0, volatility: 0, sharpe: 0, worstDay: 0, days: 0 };
  const first = equity[0].value;
  const last = equity[equity.length - 1].value;
  const days = equity[equity.length - 1].day - equity[0].day;
  const totalReturn = last / first - 1;
  const cagr = last > 0 ? Math.pow(last / first, 365 / days) - 1 : -1;

  let peak = first;
  let maxDrawdown = 0;
  let worstDay = 0;
  const rets = [];
  for (let i = 1; i < equity.length; i++) {
    const prev = equity[i - 1].value;
    const cur = equity[i].value;
    const r = prev > 0 ? cur / prev - 1 : 0;
    rets.push(r);
    if (r < worstDay) worstDay = r;
    if (cur > peak) peak = cur;
    const dd = peak > 0 ? cur / peak - 1 : 0;
    if (dd < maxDrawdown) maxDrawdown = dd;
  }
  const mean = rets.reduce((s, r) => s + r, 0) / rets.length;
  const variance = rets.reduce((s, r) => s + (r - mean) ** 2, 0) / Math.max(1, rets.length - 1);
  const volatility = Math.sqrt(variance) * Math.sqrt(365);
  const sharpe = volatility > 0 ? (mean * 365) / volatility : 0;
  return { totalReturn, cagr, maxDrawdown, volatility, sharpe, worstDay, days };
}

/**
 * Run the same rule twice, once on the survivors and once on the universe as it really was,
 * and report how much of the survivors' result was an illusion.
 */
export function compare(coins, opts) {
  const asof = backtest(coins, { ...opts, mode: 'asof' });
  const survivors = backtest(coins, { ...opts, mode: 'survivors' });
  return {
    asof,
    survivors,
    bias: {
      totalReturn: survivors.metrics.totalReturn - asof.metrics.totalReturn,
      cagr: survivors.metrics.cagr - asof.metrics.cagr,
      maxDrawdown: survivors.metrics.maxDrawdown - asof.metrics.maxDrawdown,
    },
  };
}
