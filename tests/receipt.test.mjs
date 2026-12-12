import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MEMO_PROGRAM, base58Decode, base58Encode, buildMemoTransaction, encodeMemo, parseMemo, ruleOf, runDigest, sha256Hex,
} from '../public/js/receipt.mjs';

const rule = ruleOf({ n: 50, weighting: 'equal', rebalanceDays: 30, feeBps: 30, from: '2022-12-11', to: '2026-12-10', delistRecovery: 0 });
const dataset = 'ab'.repeat(32);
const result = (s, a, deaths) => ({
  survivors: { metrics: { totalReturn: s } },
  asof: { metrics: { totalReturn: a }, deaths: new Array(deaths).fill({}) },
});

test('base58 round-trips and keeps leading zeros', () => {
  assert.deepEqual(base58Decode('11111111111111111111111111111111'), new Uint8Array(32));
  assert.equal(base58Encode(new Uint8Array(32)), '11111111111111111111111111111111');
  assert.equal(base58Decode(MEMO_PROGRAM).length, 32);
  assert.equal(base58Encode(base58Decode(MEMO_PROGRAM)), MEMO_PROGRAM);
  assert.equal(base58Encode(Uint8Array.from([0, 0, 1, 2, 3])), '11Ldp');
  assert.deepEqual(base58Decode('11Ldp'), Uint8Array.from([0, 0, 1, 2, 3]));
  assert.throws(() => base58Decode('0OIl'));
});

test('sha256 matches the known value for "abc"', async () => {
  assert.equal(await sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('a receipt line reads back to the same rule', async () => {
  const digest = await runDigest(dataset, rule, result(-0.58, -0.74, 5));
  const memo = encodeMemo(dataset, rule, digest);
  assert.equal(memo, `asof1 d=abababababababab n=50 w=equal r=30 f=30 a=2022-12-11 b=2026-12-10 x=0 h=${digest}`);
  assert.deepEqual(parseMemo(memo), { dataset: 'abababababababab', rule, digest });
  const half = { ...rule, delistRecovery: 0.5 };
  assert.deepEqual(parseMemo(encodeMemo(dataset, half, digest)).rule, half);
});

test('text that is not a receipt is refused', () => {
  assert.equal(parseMemo('hello'), null);
  assert.equal(parseMemo(''), null);
  const good = `asof1 d=abababababababab n=50 w=equal r=30 f=30 a=2022-12-11 b=2026-12-10 x=0 h=${'0'.repeat(32)}`;
  assert.ok(parseMemo(good));
  assert.equal(parseMemo(good.replace('n=50', 'n=0')), null);
  assert.equal(parseMemo(good.replace('w=equal', 'w=other')), null);
  assert.equal(parseMemo(good.replace('a=2022-12-11', 'a=2022-13-41')), null);
  assert.equal(parseMemo(good.replace('x=0', 'x=2')), null);
  assert.equal(parseMemo(`${good} extra`), null);
});

test('the fingerprint changes when the dataset, the rule or the outcome changes', async () => {
  const base = await runDigest(dataset, rule, result(-0.58, -0.74, 5));
  assert.equal(base.length, 32);
  assert.equal(await runDigest(dataset, rule, result(-0.58, -0.74, 5)), base);
  assert.notEqual(await runDigest('cd'.repeat(32), rule, result(-0.58, -0.74, 5)), base);
  assert.notEqual(await runDigest(dataset, { ...rule, n: 10 }, result(-0.58, -0.74, 5)), base);
  assert.notEqual(await runDigest(dataset, rule, result(-0.58, -0.740001, 5)), base);
  assert.notEqual(await runDigest(dataset, rule, result(-0.58, -0.74, 4)), base);
});

test('the memo transaction has one empty signature slot, two accounts and the memo as data', () => {
  const payer = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
  const blockhash = base58Encode(Uint8Array.from({ length: 32 }, (_, i) => 255 - i));
  const memo = 'asof1 '.padEnd(140, 'x'); // longer than 127 bytes: the length takes two bytes
  const tx = buildMemoTransaction({ payer, blockhash, memo });
  assert.equal(tx[0], 1);
  assert.deepEqual(tx.slice(1, 65), new Uint8Array(64));
  assert.deepEqual([...tx.slice(65, 68)], [1, 0, 1]);
  assert.equal(tx[68], 2);
  assert.deepEqual(tx.slice(69, 101), payer);
  assert.equal(base58Encode(tx.slice(101, 133)), MEMO_PROGRAM);
  assert.equal(base58Encode(tx.slice(133, 165)), blockhash);
  assert.deepEqual([...tx.slice(165, 169)], [1, 1, 1, 0]);
  assert.deepEqual([...tx.slice(169, 171)], [140 & 0x7f | 0x80, 1]);
  assert.equal(new TextDecoder().decode(tx.slice(171)), memo);
  assert.throws(() => buildMemoTransaction({ payer: new Uint8Array(31), blockhash, memo }));
  assert.throws(() => buildMemoTransaction({ payer, blockhash, memo: 'x'.repeat(501) }));
});
