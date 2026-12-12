import test from 'node:test';
import assert from 'node:assert/strict';
import { toDay, toIso, universeAt, backtest, compare, metrics, lastDay, lastKnownPrice } from '../public/js/engine.mjs';

const D0 = toDay('2024-01-01');
const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} is not close to ${b}`);

// A coin whose price and market cap follow `fn(i)` for `len` days.
function coin(id, len, fn, { inactive = false, start = D0, cap = 1 } = {}) {
  const prices = Array.from({ length: len }, (_, i) => fn(i));
  return { id, symbol: id.toUpperCase(), name: id, inactive, start, prices, mcaps: prices.map((p) => (p == null ? null : p * cap)) };
}

test('toDay and toIso round-trip', () => {
  assert.equal(toIso(toDay('2024-02-29')), '2024-02-29');
  assert.equal(toDay('1970-01-02'), 1);
  assert.throws(() => toDay('not a date'));
});

test('lastDay and lastKnownPrice skip gaps', () => {
  const c = coin('gap', 5, (i) => (i === 2 || i === 4 ? null : 10 + i));
  assert.equal(lastDay(c), D0 + 3);
  assert.deepEqual(lastKnownPrice(c, D0 + 2), { price: 11, day: D0 + 1 });
  assert.deepEqual(lastKnownPrice(c, D0 + 99), { price: 13, day: D0 + 3 });
  assert.equal(lastKnownPrice(c, D0 - 1), null);
});

test('universeAt ranks by market cap on that day and can hide delisted coins', () => {
  const coins = [
    coin('big', 10, () => 1, { cap: 300 }),
    coin('dead', 10, () => 1, { cap: 200, inactive: true }),
    coin('small', 10, () => 1, { cap: 100 }),
    coin('late', 5, () => 1, { cap: 900, start: D0 + 5 }),
  ];
  assert.deepEqual(universeAt(coins, D0, { n: 2 }).map((r) => r.coin.id), ['big', 'dead']);
  assert.deepEqual(universeAt(coins, D0, { n: 2, mode: 'survivors' }).map((r) => r.coin.id), ['big', 'small']);
  // A coin that did not exist yet cannot be picked, however large it is later.
  assert.deepEqual(universeAt(coins, D0 + 5, { n: 1 }).map((r) => r.coin.id), ['late']);
  assert.equal(universeAt(coins, D0 - 1, { n: 5 }).length, 0);
});

test('a flat market with no fees ends where it started', () => {
  const coins = [coin('a', 100, () => 5), coin('b', 100, () => 7)];
  const r = backtest(coins, { from: D0, to: D0 + 99, n: 2, feeBps: 0 });
  near(r.equity.at(-1).value, 1);
  near(r.metrics.maxDrawdown, 0);
  near(r.metrics.volatility, 0);
  assert.equal(r.deaths.length, 0);
});

test('one coin that doubles gives a 100% return, and fees are charged once on entry', () => {
  const coins = [coin('a', 101, (i) => 1 + i / 100)];
  const free = backtest(coins, { from: D0, to: D0 + 100, n: 1, feeBps: 0, rebalanceDays: 1000 });
  near(free.metrics.totalReturn, 1);
  const paid = backtest(coins, { from: D0, to: D0 + 100, n: 1, feeBps: 100, rebalanceDays: 1000 });
  near(paid.feesPaid, 0.01);
  near(paid.equity.at(-1).value, 0.99 * 2);
});

test('equal weighting splits evenly and rebalancing sells the winner', () => {
  // `up` doubles on day 1 and stays; `flat` never moves.
  const coins = [coin('up', 3, (i) => (i === 0 ? 1 : 2)), coin('flat', 3, () => 1)];
  const r = backtest(coins, { from: D0, to: D0 + 2, n: 2, feeBps: 0, rebalanceDays: 1 });
  near(r.equity[0].value, 1);
  near(r.equity[1].value, 1.5);
  near(r.equity[2].value, 1.5);
  // Day 1 rebalance moves 0.25 from `up` to `flat`: 0.5 of notional changes hands out of 1.5.
  near(r.avgTurnover, (1 + 0.5 / 1.5 + 0) / 3);
});

test('cap weighting follows market cap', () => {
  const coins = [coin('big', 2, (i) => (i === 0 ? 1 : 2), { cap: 3 }), coin('small', 2, () => 1, { cap: 1 })];
  const r = backtest(coins, { from: D0, to: D0 + 1, n: 2, feeBps: 0, weighting: 'cap', rebalanceDays: 100 });
  near(r.equity[1].value, 0.75 * 2 + 0.25);
});

test('a delisted holding is written off after the grace period, or recovered at the chosen rate', () => {
  const coins = [
    coin('alive', 40, () => 1),
    coin('gone', 10, () => 1, { inactive: true }),
  ];
  const base = { from: D0, to: D0 + 39, n: 2, feeBps: 0, rebalanceDays: 1000, graceDays: 7 };

  const zero = backtest(coins, { ...base, delistRecovery: 0 });
  near(zero.equity[9 + 7].value, 1);          // still carried at the last price inside the grace period
  near(zero.equity[9 + 8].value, 0.5);        // then written off
  assert.equal(zero.deaths.length, 1);
  assert.equal(zero.deaths[0].id, 'gone');
  assert.equal(zero.deaths[0].lastPriceDay, D0 + 9);
  near(zero.deaths[0].weight, 0.5);
  near(zero.deaths[0].lost, 0.5);
  assert.equal(zero.heldDelisted, 1);

  const full = backtest(coins, { ...base, delistRecovery: 1 });
  near(full.equity.at(-1).value, 1);
  const half = backtest(coins, { ...base, delistRecovery: 0.5 });
  near(half.equity.at(-1).value, 0.75);
});

test('recovered cash is put back to work at the next rebalance', () => {
  const coins = [coin('alive', 40, (i) => (i < 30 ? 1 : 2)), coin('gone', 10, () => 1, { inactive: true })];
  const r = backtest(coins, { from: D0, to: D0 + 39, n: 2, feeBps: 0, rebalanceDays: 20, delistRecovery: 1 });
  // Day 20: everything goes into `alive` at price 1. Day 30: it doubles.
  near(r.equity.at(-1).value, 2);
});

test('a gap in the data is carried, not treated as a death', () => {
  const coins = [coin('gappy', 30, (i) => (i >= 5 && i < 25 ? null : 1 + (i >= 25 ? 1 : 0)))];
  const r = backtest(coins, { from: D0, to: D0 + 29, n: 1, feeBps: 0, rebalanceDays: 1000, graceDays: 7 });
  assert.equal(r.deaths.length, 0);
  near(r.equity[10].value, 1);
  near(r.equity.at(-1).value, 2);
});

test('compare shows the survivorship bias as a number', () => {
  // On day 0 the delisted coin is the largest. It collapses and disappears.
  const coins = [
    coin('rug', 20, (i) => Math.max(0.01, 1 - i * 0.05), { cap: 500, inactive: true }),
    coin('ok', 60, (i) => 1 + i * 0.01, { cap: 100 }),
    coin('meh', 60, () => 1, { cap: 50 }),
  ];
  const r = compare(coins, { from: D0, to: D0 + 59, n: 1, feeBps: 0, rebalanceDays: 1000 });
  assert.deepEqual(r.asof.picks[0].ids, ['rug']);
  assert.deepEqual(r.survivors.picks[0].ids, ['ok']);
  assert.ok(r.survivors.metrics.totalReturn > 0);
  near(r.asof.metrics.totalReturn, -1);
  near(r.bias.totalReturn, r.survivors.metrics.totalReturn - r.asof.metrics.totalReturn);
  assert.ok(r.bias.totalReturn > 1);
});

test('metrics on a known curve', () => {
  const eq = [1, 2, 1, 1.5].map((value, i) => ({ day: D0 + i, value }));
  const m = metrics(eq);
  near(m.totalReturn, 0.5);
  near(m.maxDrawdown, -0.5);
  near(m.worstDay, -0.5);
  assert.equal(m.days, 3);
  assert.deepEqual(metrics([{ day: D0, value: 1 }]).totalReturn, 0);
});

test('bad options are rejected', () => {
  const coins = [coin('a', 5, () => 1)];
  assert.throws(() => backtest(coins, { from: D0, to: D0 }));
  assert.throws(() => backtest(coins, { from: D0, to: D0 + 1, n: 0 }));
  assert.throws(() => backtest(coins, { from: D0, to: D0 + 1, delistRecovery: 2 }));
});
