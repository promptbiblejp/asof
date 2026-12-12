// A receipt puts one backtest run on record: which dataset, which rule, what came out.
// It is one short line of text, written into a Solana memo transaction. Anyone can read the
// line back from the chain, run the same rule on the same dataset, and see whether the result
// matches. Pure functions: no network and no wallet in this file. Runs in Node and the browser.

export const MEMO_PROGRAM = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

export function base58Encode(bytes) {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  const digits = [];
  for (let k = zeros; k < bytes.length; k++) {
    let carry = bytes[k];
    for (let i = 0; i < digits.length; i++) {
      carry += digits[i] << 8;
      digits[i] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) { digits.push(carry % 58); carry = (carry / 58) | 0; }
  }
  let out = ALPHABET[0].repeat(zeros);
  for (let i = digits.length - 1; i >= 0; i--) out += ALPHABET[digits[i]];
  return out;
}

export function base58Decode(text) {
  let zeros = 0;
  while (zeros < text.length && text[zeros] === ALPHABET[0]) zeros++;
  const bytes = [];
  for (let k = zeros; k < text.length; k++) {
    let carry = ALPHABET.indexOf(text[k]);
    if (carry < 0) throw new Error('Not a base58 string.');
    for (let i = 0; i < bytes.length; i++) {
      carry += bytes[i] * 58;
      bytes[i] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) { bytes.push(carry & 0xff); carry >>= 8; }
  }
  return Uint8Array.from([...new Array(zeros).fill(0), ...bytes.reverse()]);
}

export async function sha256Hex(input) {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** The rule as it goes on record. `from` and `to` are ISO dates. */
export function ruleOf({ n, weighting, rebalanceDays, feeBps, from, to, delistRecovery }) {
  return { n, weighting, rebalanceDays, feeBps, from, to, delistRecovery };
}

const ruleText = (r) => `n=${r.n} w=${r.weighting} r=${r.rebalanceDays} f=${r.feeBps} a=${r.from} b=${r.to} x=${r.delistRecovery}`;

/**
 * Fingerprint of one run: dataset, rule and outcome. The outcome is the two total returns to
 * six decimals and the number of holdings that stopped trading.
 */
export async function runDigest(datasetHash, rule, result) {
  const outcome = [
    result.survivors.metrics.totalReturn.toFixed(6),
    result.asof.metrics.totalReturn.toFixed(6),
    result.asof.deaths.length,
  ].join('|');
  return (await sha256Hex(`asof1|${datasetHash}|${ruleText(rule)}|${outcome}`)).slice(0, 32);
}

export function encodeMemo(datasetHash, rule, digest) {
  return `asof1 d=${datasetHash.slice(0, 16)} ${ruleText(rule)} h=${digest}`;
}

const MEMO_RE = /^asof1 d=([0-9a-f]{16}) n=(\d{1,4}) w=(equal|cap) r=(\d{1,3}) f=(\d{1,5}) a=(\d{4}-\d{2}-\d{2}) b=(\d{4}-\d{2}-\d{2}) x=(0|1|0\.\d{1,4}) h=([0-9a-f]{32})$/;

/** Read a receipt line back. Returns null when the text is not an As Of receipt. */
export function parseMemo(text) {
  const m = MEMO_RE.exec(String(text).trim());
  if (!m) return null;
  const rule = {
    n: Number(m[2]), weighting: m[3], rebalanceDays: Number(m[4]), feeBps: Number(m[5]),
    from: m[6], to: m[7], delistRecovery: Number(m[8]),
  };
  if (rule.n < 1 || rule.rebalanceDays < 1 || rule.feeBps > 10_000) return null;
  if (Number.isNaN(Date.parse(`${rule.from}T00:00:00Z`)) || Number.isNaN(Date.parse(`${rule.to}T00:00:00Z`))) return null;
  return { dataset: m[1], rule, digest: m[9] };
}

function shortvec(n) {
  const out = [];
  for (;;) {
    const low = n & 0x7f;
    n >>= 7;
    if (n === 0) { out.push(low); return out; }
    out.push(low | 0x80);
  }
}

/**
 * An unsigned legacy Solana transaction that carries one memo and nothing else: no transfer,
 * no token, no account created. The payer signs it and pays the network fee.
 *   payer      32-byte public key
 *   blockhash  recent blockhash, base58
 */
export function buildMemoTransaction({ payer, blockhash, memo }) {
  if (payer.length !== 32) throw new Error('The payer key must be 32 bytes.');
  const hash = base58Decode(blockhash);
  if (hash.length !== 32) throw new Error('The blockhash must be 32 bytes.');
  const data = new TextEncoder().encode(memo);
  if (data.length > 500) throw new Error('The memo is too long.');
  return Uint8Array.from([
    ...shortvec(1), ...new Uint8Array(64),          // one signature slot, empty
    1, 0, 1,                                        // 1 signer, 0 read-only signers, 1 read-only non-signer
    ...shortvec(2), ...payer, ...base58Decode(MEMO_PROGRAM),
    ...hash,
    ...shortvec(1),                                 // one instruction
    1,                                              // program: account index 1 (memo)
    ...shortvec(1), 0,                              // accounts: the payer, as the memo's signer
    ...shortvec(data.length), ...data,
  ]);
}
