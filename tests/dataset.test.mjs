import test from 'node:test';
import assert from 'node:assert/strict';
import { nativeChain, dropBrokenMcaps, dropBrokenPrices } from '../public/js/dataset.mjs';

test('dropBrokenPrices removes a one-day spike that comes straight back, price and market cap', () => {
  const prices = Array.from({ length: 30 }, () => 0.002);
  prices[15] = 6.6;
  const s = { prices, mcaps: prices.map((p) => p * 1e11) };
  assert.equal(dropBrokenPrices(s), 1);
  assert.equal(s.prices[15], null);
  assert.equal(s.mcaps[15], null);
  assert.equal(s.prices[14], 0.002);
});

test('dropBrokenPrices removes a short dip to almost nothing that comes straight back', () => {
  const prices = Array.from({ length: 30 }, () => 5);
  prices[10] = 0.0001; prices[11] = 0.0001;
  const s = { prices, mcaps: prices.map((p) => p * 10) };
  assert.equal(dropBrokenPrices(s), 2);
});

test('dropBrokenPrices keeps a move that stays: a real pump and a real collapse', () => {
  const pump = Array.from({ length: 30 }, (_, i) => (i < 15 ? 1 : 50));
  assert.equal(dropBrokenPrices({ prices: pump, mcaps: pump.slice() }), 0);
  const rug = Array.from({ length: 30 }, (_, i) => (i < 15 ? 1 : 0.001));
  assert.equal(dropBrokenPrices({ prices: rug, mcaps: rug.slice() }), 0);
});

test('dropBrokenPrices keeps ordinary volatility and works across gaps', () => {
  const wild = Array.from({ length: 60 }, (_, i) => (i % 2 ? 1 : 4));
  assert.equal(dropBrokenPrices({ prices: wild, mcaps: wild.slice() }), 0);
  const gappy = [1, null, 1, 1, null, 500, null, 1, 1, 1];
  const s = { prices: gappy, mcaps: gappy.slice() };
  assert.equal(dropBrokenPrices(s), 1);
  assert.equal(s.prices[5], null);
});

test('nativeChain: a single address settles it', () => {
  assert.deepEqual(nativeChain({ platforms: { solana: 'So1' } }), { chain: 'solana', source: 'only-chain' });
  assert.deepEqual(nativeChain({ platforms: { ethereum: '0x1' } }), { chain: 'ethereum', source: 'only-chain' });
  assert.deepEqual(nativeChain({ platforms: {} }), { chain: null, source: 'none' });
});

test('nativeChain: several chains fall back to the list order, and empty addresses are ignored', () => {
  assert.deepEqual(nativeChain({ platforms: { ethereum: '0x1', solana: 'So1' } }), { chain: 'ethereum', source: 'list-order' });
  assert.deepEqual(nativeChain({ platforms: { solana: 'So1', ethereum: '0x1' } }), { chain: 'solana', source: 'list-order' });
  assert.deepEqual(nativeChain({ platforms: { ethereum: '', solana: 'So1' } }), { chain: 'solana', source: 'only-chain' });
});

test('nativeChain: the answer from /coins/{id} wins over the list order', () => {
  const coin = { platforms: { solana: 'So1', ethereum: '0x1' } };
  assert.deepEqual(nativeChain(coin, 'ethereum'), { chain: 'ethereum', source: 'coingecko' });
  assert.deepEqual(nativeChain(coin, null), { chain: null, source: 'coingecko' });
});

test('dropBrokenMcaps removes a market cap that is off by orders of magnitude and nothing else', () => {
  const prices = Array.from({ length: 40 }, (_, i) => 1 + i * 0.01);
  const mcaps = prices.map((p) => p * 1e9);
  mcaps[20] = prices[20] * 1e9 * 1e6;   // supply a million times too large for one day
  mcaps[5] = prices[5] * 1e9 * 3;       // supply tripled: unusual, but not an error
  const s = { prices, mcaps };
  assert.equal(dropBrokenMcaps(s), 1);
  assert.equal(s.mcaps[20], null);
  assert.equal(s.mcaps[5], prices[5] * 3e9);
  assert.equal(s.prices[20], prices[20]);
});

test('dropBrokenMcaps catches values that are far too small, and leaves short series alone', () => {
  const prices = Array.from({ length: 40 }, () => 2);
  const mcaps = prices.map(() => 2e9);
  mcaps[10] = 2;
  const s = { prices, mcaps };
  assert.equal(dropBrokenMcaps(s), 1);
  assert.equal(s.mcaps[10], null);

  const short = { prices: [1, 1, 1], mcaps: [1e9, 1e20, 1e9] };
  assert.equal(dropBrokenMcaps(short), 0);
});

test('dropBrokenMcaps does not flag a supply that grows steadily', () => {
  const prices = Array.from({ length: 200 }, () => 1);
  const mcaps = prices.map((_, i) => 1e6 * Math.pow(1.05, i));   // 5% more supply every day
  assert.equal(dropBrokenMcaps({ prices, mcaps }), 0);
});
