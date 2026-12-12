import { compare, toDay, toIso } from './js/engine.mjs';
import { encodeMemo, parseMemo, ruleOf, runDigest, sha256Hex } from './js/receipt.mjs';
import { NETWORKS, explorerUrl, isSignature, readMemo, stamp, watchWallets } from './js/solana.mjs';

const $ = (id) => document.getElementById(id);
const form = $('rule');
const status = $('status');
let data = null;
let datasetHash = '';
let current = null; // { rule, result, memo } of the run on screen

const pct = (v, digits = 1) => `${v >= 0 ? '+' : '−'}${Math.abs(v * 100).toFixed(digits)}%`;
const plainPct = (v, digits = 1) => `${(v * 100).toFixed(digits)}%`;
const el = (tag, text, cls) => {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (cls) node.className = cls;
  return node;
};
const svg = (tag, attrs) => {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
};

async function load() {
  try {
    // The dataset ships gzipped (about 4 MB instead of 10 MB). The fingerprint is taken from the
    // unpacked bytes, so it is the same as the fingerprint of the plain solana.json.
    const res = await fetch('data/solana.json.gz', { cache: 'no-cache' });
    if (!res.ok) throw new Error(`The dataset did not load (HTTP ${res.status}).`);
    let bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes[0] === 0x1f && bytes[1] === 0x8b) { // still packed: the server did not unpack it for us
      const unpacked = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
      bytes = new Uint8Array(await new Response(unpacked).arrayBuffer());
    }
    datasetHash = await sha256Hex(bytes);
    data = JSON.parse(new TextDecoder().decode(bytes));
  } catch (err) {
    status.textContent = `${err.message} Reload the page to try again.`;
    return;
  }
  form.from.min = form.to.min = data.from;
  form.from.max = form.to.max = data.to;
  form.from.value = data.from;
  form.to.value = data.to;
  form.addEventListener('input', run);
  run();
  record();
}

function run() {
  const from = toDay(form.from.value || data.from);
  const to = toDay(form.to.value || data.to);
  if (to - from < 30) {
    status.textContent = 'Pick a range of at least 30 days.';
    $('result').hidden = true;
    return;
  }
  const opts = {
    from, to,
    n: Number(form.n.value),
    weighting: form.weighting.value,
    rebalanceDays: Number(form.rebalanceDays.value),
    feeBps: Number(form.feeBps.value),
    delistRecovery: Number(form.delistRecovery.value),
  };
  const started = performance.now();
  const r = compare(data.coins, opts);
  status.textContent = `${data.coins.length} tokens, ${to - from + 1} days, computed in your browser in ${Math.round(performance.now() - started)} ms.`;
  $('result').hidden = false;
  verdict(r);
  chart(r);
  numbers(r);
  deaths(r);
  coverage();
  receipt(ruleOf({ ...opts, from: toIso(from), to: toIso(to) }), r);
}

// The line that would go on chain for the run on screen.
async function receipt(rule, result) {
  const mine = current = { rule, result, memo: null };
  $('memo').textContent = '…';
  const memo = encodeMemo(datasetHash, rule, await runDigest(datasetHash, rule, result));
  if (current !== mine) return; // a newer run replaced this one while hashing
  mine.memo = memo;
  $('memo').textContent = memo;
}

function record() {
  const net = () => $('net').value;
  const note = $('stamp-status');
  const link = (href, text) => { const a = el('a', text); a.href = href; a.rel = 'noopener'; return a; };

  watchWallets((wallets) => {
    const box = $('wallets');
    box.replaceChildren();
    if (!wallets.length) {
      box.append(el('span', 'No Solana wallet found in this browser. Checking a receipt needs no wallet.'));
      return;
    }
    for (const wallet of wallets) {
      const button = el('button', `Stamp with ${wallet.name}`);
      button.type = 'button';
      button.addEventListener('click', async () => {
        if (!current?.memo) return;
        const memo = current.memo;
        button.disabled = true;
        note.textContent = `Waiting for ${wallet.name}…`;
        try {
          const { signature } = await stamp(wallet, net(), memo);
          const here = new URL(location.href);
          here.search = `?net=${net()}&tx=${signature}`;
          history.replaceState(null, '', here);
          note.replaceChildren(`Sent on ${NETWORKS[net()].label}. `, link(explorerUrl(net(), signature), 'See it on Solana Explorer'), '. ', link(here.href, 'Link to this receipt'), '.');
          $('check').signature.value = signature;
          check({ justSent: true });
        } catch (err) {
          note.textContent = `Not stamped: ${err.message || err}`;
        } finally {
          button.disabled = false;
        }
      });
      box.append(button);
    }
  });

  $('check').addEventListener('submit', (event) => { event.preventDefault(); check(); });
  const query = new URLSearchParams(location.search);
  if (query.get('tx')) {
    if (NETWORKS[query.get('net')]) $('net').value = query.get('net');
    $('check').signature.value = query.get('tx');
    check();
  }
}

// Read a receipt from the chain, repeat its run here, and say whether the result matches.
async function check({ justSent = false } = {}) {
  const out = $('check-result');
  const net = $('net').value;
  const signature = $('check').signature.value.trim();
  const say = (cls, head, ...lines) => {
    out.replaceChildren(el('p', head, cls), ...lines.map((t) => el('p', t)));
  };
  if (!isSignature(signature)) { say('bad', 'That is not a Solana transaction signature.'); return; }
  say('', `Reading the transaction from ${NETWORKS[net].label}…`);
  let tx;
  try {
    tx = await readMemo(net, signature, { tries: justSent ? 10 : 2 });
  } catch (err) {
    say('bad', err.message);
    return;
  }
  const when = tx.blockTime ? `${new Date(tx.blockTime * 1000).toISOString().replace('T', ' ').slice(0, 19)} UTC` : 'an unknown time';
  const where = `Signed by ${tx.signer}, recorded ${when} on ${NETWORKS[net].label} (slot ${tx.slot}).`;
  const found = tx.memo == null ? null : parseMemo(tx.memo);
  if (!found) { say('bad', 'That transaction is on chain, but it does not carry an As Of receipt.', where); return; }
  if (found.dataset !== datasetHash.slice(0, 16)) {
    say('bad', 'This receipt was made with another build of the dataset, so the run cannot be repeated here.', `Receipt: ${found.dataset}. This page: ${datasetHash.slice(0, 16)}.`, where);
    return;
  }
  const { rule } = found;
  let result;
  try {
    const from = toDay(rule.from), to = toDay(rule.to);
    if (from < toDay(data.from) || to > toDay(data.to)) throw new Error('outside the dataset');
    result = compare(data.coins, { ...rule, from, to });
  } catch {
    say('bad', 'The rule in this receipt cannot be run on this dataset.', tx.memo, where);
    return;
  }
  const digest = await runDigest(datasetHash, rule, result);
  if (digest !== found.digest) {
    say('bad', 'No match. Repeating the run does not give the result this receipt claims.', tx.memo, where);
    return;
  }
  const shown = show(rule);
  say('ok', 'Match. Repeating the run gives exactly the result on record.',
    `Survivors only ${pct(result.survivors.metrics.totalReturn)}, as it was ${pct(result.asof.metrics.totalReturn)}, ${result.asof.deaths.length} holdings stopped trading.`,
    where,
    shown ? 'The rule from the receipt is now loaded above.' : tx.memo);
}

// Load a rule into the controls. Returns false when the controls cannot express it.
function show(rule) {
  const wanted = { n: rule.n, weighting: rule.weighting, rebalanceDays: rule.rebalanceDays, feeBps: rule.feeBps, delistRecovery: rule.delistRecovery, from: rule.from, to: rule.to };
  const fits = Object.entries(wanted).every(([name, value]) => {
    const field = form[name];
    return field.tagName !== 'SELECT' || [...field.options].some((o) => o.value === String(value));
  });
  if (!fits) return false;
  for (const [name, value] of Object.entries(wanted)) form[name].value = String(value);
  run();
  return true;
}

function verdict(r) {
  const box = $('verdict');
  box.replaceChildren();
  const s = r.survivors.metrics.totalReturn;
  const a = r.asof.metrics.totalReturn;
  if (!data.survivorshipFree) {
    box.append(el('p', 'Development dataset: delisted tokens are not loaded, so both runs see the same coins and the gap below is zero by construction.', 'warn'));
  }
  const row = el('div', null, 'pair');
  const one = (label, value, cls) => {
    const d = el('div', null, cls);
    d.append(el('span', label, 'k'), el('b', pct(value)));
    return d;
  };
  row.append(one('Survivors only', s, 'surv'), one('As it was', a, 'asof'), one('Never there', s - a, 'gap'));
  box.append(row);
  const gone = r.asof.deaths.length;
  const delisted = r.asof.deaths.filter((d) => d.delisted).length;
  const stale = gone - delisted;
  const parts = [];
  if (delisted) parts.push(`${delisted} had been delisted, so the survivors-only run never saw ${delisted === 1 ? 'it' : 'them'}`);
  if (stale) parts.push(`${stale} ${stale === 1 ? 'is' : 'are'} still on CoinGecko's list today`);
  box.append(el('p', gone === 0
    ? 'No holding stopped trading during this run.'
    : `${gone} holding${gone === 1 ? '' : 's'} stopped having a price while the rule held ${gone === 1 ? 'it' : 'them'}: ${parts.join(', and ')}.`, 'sum'));
}

function chart(r) {
  const root = $('chart');
  root.replaceChildren(svg('title', { id: 'chart-t' }));
  root.firstChild.textContent = 'Value of 1 USD over time, for both runs';
  const W = 900, H = 360, L = 56, R = 16, T = 14, B = 30;
  const floor = 0.001;
  const curves = [['surv', r.survivors.equity], ['asof', r.asof.equity]];
  const all = curves.flatMap(([, e]) => e.map((p) => Math.max(floor, p.value)));
  const lo = Math.log10(Math.min(...all, 1)), hi = Math.log10(Math.max(...all, 1));
  const span = Math.max(hi - lo, 0.05);
  const d0 = r.asof.equity[0].day, d1 = r.asof.equity.at(-1).day;
  const x = (day) => L + ((day - d0) / (d1 - d0)) * (W - L - R);
  const y = (v) => T + (1 - (Math.log10(Math.max(floor, v)) - lo) / span) * (H - T - B);

  const ticks = new Set([1]);
  for (let e = Math.floor(lo); e <= Math.ceil(hi); e++) for (const m of [1, 2, 5]) {
    const v = m * 10 ** e;
    if (Math.log10(v) >= lo && Math.log10(v) <= hi) ticks.add(Number(v.toPrecision(1)));
  }
  for (const v of [...ticks].sort((p, q) => p - q)) {
    root.append(svg('line', { x1: L, x2: W - R, y1: y(v), y2: y(v), class: v === 1 ? 'grid one' : 'grid' }));
    const t = svg('text', { x: L - 8, y: y(v) + 4, class: 'tick', 'text-anchor': 'end' });
    t.textContent = v >= 1 ? `$${v}` : `$${v.toFixed(v < 0.01 ? 3 : 2)}`;
    root.append(t);
  }
  for (const frac of [0, 0.5, 1]) {
    const day = Math.round(d0 + (d1 - d0) * frac);
    const t = svg('text', { x: x(day), y: H - 8, class: 'tick', 'text-anchor': frac === 0 ? 'start' : frac === 1 ? 'end' : 'middle' });
    t.textContent = toIso(day);
    root.append(t);
  }
  for (const [cls, eq] of curves) {
    const step = Math.max(1, Math.floor(eq.length / 800));
    const pts = eq.filter((_, i) => i % step === 0 || i === eq.length - 1).map((p) => `${x(p.day).toFixed(1)},${y(p.value).toFixed(1)}`);
    root.append(svg('polyline', { points: pts.join(' '), class: `line ${cls}` }));
  }
  for (const d of r.asof.deaths) {
    const p = r.asof.equity[d.writtenOffDay - d0];
    if (p) root.append(svg('circle', { cx: x(p.day), cy: y(p.value), r: 3.5, class: 'death' }));
  }
}

function numbers(r) {
  const table = $('numbers');
  table.replaceChildren();
  const head = el('tr');
  for (const h of ['', 'Survivors only', 'As it was', 'Difference']) head.append(el('th', h));
  table.append(head);
  const rows = [
    ['Total return', (m) => m.totalReturn, pct],
    ['Per year (CAGR)', (m) => m.cagr, pct],
    ['Deepest drawdown', (m) => m.maxDrawdown, pct],
    ['Worst single day', (m) => m.worstDay, pct],
    ['Volatility', (m) => m.volatility, plainPct],
    ['Sharpe', (m) => m.sharpe, (v) => v.toFixed(2)],
  ];
  for (const [label, get, fmt] of rows) {
    const s = get(r.survivors.metrics), a = get(r.asof.metrics);
    const tr = el('tr');
    tr.append(el('th', label), el('td', fmt(s)), el('td', fmt(a)), el('td', fmt === pct || fmt === plainPct ? `${((s - a) * 100).toFixed(1)} pts` : (s - a).toFixed(2)));
    table.append(tr);
  }
  const extra = [
    ['Costs paid (per 1 USD)', (x) => x.feesPaid.toFixed(4)],
    ['Average turnover per rebalance', (x) => plainPct(x.avgTurnover)],
    ['Different tokens held', (x) => String(x.held)],
    ['of which later delisted', (x) => String(x.heldDelisted)],
  ];
  for (const [label, fmt] of extra) {
    const tr = el('tr');
    tr.append(el('th', label), el('td', fmt(r.survivors)), el('td', fmt(r.asof)), el('td', ''));
    table.append(tr);
  }
}

function deaths(r) {
  const table = $('deaths');
  table.replaceChildren();
  const list = r.asof.deaths;
  $('deaths-note').textContent = list.length
    ? 'Each row is a token the rule was holding when its price history ended. A dot on the chart marks the day it was written off.'
    : 'None in this run.';
  if (!list.length) return;
  const head = el('tr');
  for (const h of ['Token', 'On CoinGecko today', 'Last price on', 'Share of portfolio', 'Lost (per 1 USD start)']) head.append(el('th', h));
  table.append(head);
  for (const d of list) {
    const tr = el('tr');
    tr.append(el('td', d.symbol), el('td', d.delisted ? 'Delisted' : 'Listed, no price'), el('td', toIso(d.lastPriceDay)), el('td', plainPct(d.weight)), el('td', d.lost.toFixed(4)));
    table.append(tr);
  }
}

function coverage() {
  const c = data.counts || {};
  const ul = $('coverage');
  ul.replaceChildren();
  const items = [
    `Dataset built ${String(data.generatedAt || '').slice(0, 10)}, covering ${data.from} to ${data.to}, daily values at 00:00 UTC.`,
    `CoinGecko lists ${c.solanaActive ?? '?'} active and ${c.solanaDelisted ?? '?'} delisted tokens with a Solana address. ${c.nativeActive ?? '?'} active and ${c.nativeDelisted ?? '?'} delisted ones are native to Solana; bridged copies of tokens from other chains (USDT, WBTC, LINK and the like) are left out. ${c.withData ?? '?'} of the native tokens returned price history.`,
    `Native chain: a token with only a Solana address counts as native. For tokens on several chains CoinGecko's own answer is used; for delisted ones, which CoinGecko no longer describes, the first chain in its list is used. That order matched CoinGecko's answer for ${c.nativeBy?.orderAgreed ?? '?'} of ${c.nativeBy?.orderChecked ?? '?'} active multi-chain tokens.`,
    `Data errors removed: ${c.brokenPriceDays ?? '?'} days in ${c.brokenPriceCoins ?? '?'} tokens where the price jumped more than 10x away from the week before and the week after and came straight back, and ${c.brokenMcapDays ?? '?'} days in ${c.brokenMcapCoins ?? '?'} tokens where the market cap implied a supply more than 100x off its neighbours. A real spike that fully reverses within days is removed by the same rule.`,
    'SOL itself has no token address on CoinGecko and is not in this universe.',
    `This page loads the ${c.kept ?? '?'} tokens that were ${c.keepRule || 'in the top ranks'} on at least one day (${c.keptDelisted ?? '?'} of them delisted).`,
    'A token that was never listed on CoinGecko is invisible here. So is the price you would really have got: there is no order book or pool depth in this test, only the trading cost you set above.',
    'The ranking on a rebalance day uses that day\'s market cap and trades at that day\'s price. Nothing from later days is used.',
  ];
  for (const text of items) ul.append(el('li', text));
}

load();
