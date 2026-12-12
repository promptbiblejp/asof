// Turning CoinGecko responses into the compact daily series the engine reads. Pure functions.

import { DAY_MS, mcapAt } from './engine.mjs';

const round = (v) => (v == null ? null : Number(v.toPrecision(6)));

/**
 * `chart` is a /coins/{id}/market_chart/range response: { prices: [[ms, v]...], market_caps: [[ms, v]...] }.
 * Returns one value per UTC day between `from` and `to` (day numbers), null where there is no data.
 * When several points fall on one day the first is kept, which is the 00:00 UTC point.
 * A market cap of 0 means "unknown" in CoinGecko data, so it becomes null.
 */
export function toSeries(coin, chart, from, to) {
  const perDay = (rows) => {
    const out = new Map();
    for (const [ms, v] of rows || []) {
      const day = Math.floor(ms / DAY_MS);
      if (day < from || day > to || out.has(day)) continue;
      if (v != null && Number.isFinite(v) && v > 0) out.set(day, v);
    }
    return out;
  };
  const p = perDay(chart.prices);
  if (p.size === 0) return null;
  const m = perDay(chart.market_caps);
  const days = [...p.keys()];
  const start = Math.min(...days);
  const end = Math.max(...days);
  const prices = [];
  const mcaps = [];
  for (let d = start; d <= end; d++) {
    prices.push(round(p.get(d) ?? null));
    mcaps.push(round(m.get(d) ?? null));
  }
  return {
    id: coin.id,
    symbol: String(coin.symbol || '').toUpperCase(),
    name: coin.name || coin.id,
    address: coin.platforms?.solana || null,
    inactive: Boolean(coin.inactive),
    start,
    prices,
    mcaps,
  };
}

/**
 * Which chain a coin is native to, from the `platforms` object of /coins/list.
 * CoinGecko lists the native chain first, so a coin whose first address is not on Solana is a
 * bridged copy (USDT, WBTC, LINK...) and does not belong in a Solana universe.
 * `assetPlatformId` is the answer from /coins/{id} when there is one; it wins over the list order.
 */
export function nativeChain(coin, assetPlatformId) {
  const chains = Object.entries(coin.platforms || {}).filter(([, address]) => address).map(([chain]) => chain);
  if (chains.length === 0) return { chain: null, source: 'none' };
  if (chains.length === 1) return { chain: chains[0], source: 'only-chain' };
  if (assetPlatformId !== undefined) return { chain: assetPlatformId, source: 'coingecko' };
  return { chain: chains[0], source: 'list-order' };
}

/**
 * Removes market caps that are plain data errors, in place, and returns how many were removed.
 *
 * Market cap divided by price is the supply CoinGecko used that day. Supply moves slowly, so a day
 * whose implied supply is more than `factor` times away (either way) from the median of the
 * `window` days before and after it is treated as unknown. The price is left alone.
 * With the default of 100 this only catches values that are off by orders of magnitude.
 */
export function dropBrokenMcaps(series, { window = 30, factor = 100, minNeighbours = 5 } = {}) {
  const supply = series.mcaps.map((m, i) => (m != null && series.prices[i] != null ? m / series.prices[i] : null));
  const broken = [];
  for (let i = 0; i < supply.length; i++) {
    if (supply[i] == null) continue;
    const near = [];
    for (let j = Math.max(0, i - window); j <= Math.min(supply.length - 1, i + window); j++) {
      if (j !== i && supply[j] != null) near.push(supply[j]);
    }
    if (near.length < minNeighbours) continue;
    near.sort((a, b) => a - b);
    const median = near[Math.floor(near.length / 2)];
    if (supply[i] > median * factor || supply[i] < median / factor) broken.push(i);
  }
  for (const i of broken) series.mcaps[i] = null;
  return broken.length;
}

/**
 * Removes price spikes that are plain data errors, in place, and returns how many days were removed.
 *
 * A day is removed when its price is more than `factor` times away, in the same direction, from
 * BOTH the median of the `window` known prices before it and the median of the `window` known
 * prices after it. A move that stays (a real pump, a real collapse) is never removed, because one
 * of the two sides then agrees with it. The removed day becomes a gap: no price, no market cap.
 * The cost is stated plainly: a real spike that fully reverses within a few days is removed too.
 */
export function dropBrokenPrices(series, { window = 7, factor = 10, minNeighbours = 3 } = {}) {
  const p = series.prices;
  const known = [];
  for (let i = 0; i < p.length; i++) if (p[i] != null) known.push(i);
  const median = (idx) => {
    const v = idx.map((i) => p[i]).sort((a, b) => a - b);
    return v[Math.floor(v.length / 2)];
  };
  const broken = [];
  for (let k = 0; k < known.length; k++) {
    const before = known.slice(Math.max(0, k - window), k);
    const after = known.slice(k + 1, k + 1 + window);
    if (before.length < minNeighbours || after.length < minNeighbours) continue;
    const price = p[known[k]];
    const b = median(before);
    const a = median(after);
    if ((price > b * factor && price > a * factor) || (price < b / factor && price < a / factor)) broken.push(known[k]);
  }
  for (const i of broken) { series.prices[i] = null; series.mcaps[i] = null; }
  return broken.length;
}

/** Coins that were in the top `n` by market cap on at least one day. Keeps the download small. */
export function everTopN(coins, from, to, n) {
  const keep = new Set();
  for (let day = from; day <= to; day++) {
    const rows = [];
    for (const c of coins) {
      const mcap = mcapAt(c, day);
      if (mcap != null && mcap > 0) rows.push([mcap, c.id]);
    }
    rows.sort((a, b) => b[0] - a[0]);
    for (const [, id] of rows.slice(0, n)) keep.add(id);
  }
  return coins.filter((c) => keep.has(c.id));
}

export function pack(coins, meta) {
  return { ...meta, coins };
}
