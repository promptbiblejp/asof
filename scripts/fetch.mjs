// Builds public/data/solana.json from the CoinGecko API.
//
//   node scripts/fetch.mjs                 full run (needs COINGECKO_API_KEY, Analyst plan or above)
//   node scripts/fetch.mjs --limit 20      only the first 20 coins, to try things out
//
// Without a key it falls back to the public API: active coins only, last 365 days. That is enough
// to develop against, but it is NOT a survivorship-free dataset and the output says so.
//
// Every response is cached on disk under .cache/, one small file per coin, so a run can be
// stopped and resumed and nothing large is held in memory.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { existsSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { DAY_MS, toDay, toIso } from '../public/js/engine.mjs';
import { toSeries, everTopN, pack, nativeChain, dropBrokenMcaps, dropBrokenPrices } from '../public/js/dataset.mjs';

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};

const KEY = process.env.COINGECKO_API_KEY || '';
const BASE = KEY ? 'https://pro-api.coingecko.com/api/v3' : 'https://api.coingecko.com/api/v3';
const PER_MINUTE = Number(flag('rate', KEY ? 120 : 6));           // well under the plan limit
const LIMIT = Number(flag('limit', 0));
const KEEP_TOP = Number(flag('keep', 100));                       // keep coins that were ever in the top N
const TO = toDay(flag('to', new Date(Date.now() - DAY_MS).toISOString().slice(0, 10)));
const FROM = toDay(flag('from', toIso(TO - (KEY ? 365 * 4 : 364))));
const MAX_RSS_MB = 1024;
const CACHE = new URL('../.cache/', import.meta.url);
const OUT = new URL('../public/data/solana.json', import.meta.url);

let calls = 0;
async function get(path) {
  for (let attempt = 0; attempt < 5; attempt++) {
    await sleep(60_000 / PER_MINUTE);
    calls += 1;
    const res = await fetch(BASE + path, { headers: KEY ? { 'x-cg-pro-api-key': KEY } : {} });
    if (res.ok) return res.json();
    if (res.status === 429 || res.status >= 500) {
      const wait = Number(res.headers.get('retry-after')) || 20 * (attempt + 1);
      console.error(`  ${res.status} on ${path.split('?')[0]}, waiting ${wait}s`);
      await sleep(wait * 1000);
      continue;
    }
    const body = await res.text();
    const err = new Error(`${res.status} on ${path.split('?')[0]}: ${body.slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  throw new Error(`Gave up on ${path.split('?')[0]}`);
}

async function cached(name, make) {
  const file = new URL(name, CACHE);
  if (existsSync(file)) return JSON.parse(await readFile(file, 'utf8'));
  const value = await make();
  await writeFile(file, JSON.stringify(value));
  return value;
}

const isSolana = (coin) => Boolean(coin.platforms && coin.platforms.solana);

async function main() {
  await mkdir(CACHE, { recursive: true });
  await mkdir(new URL('./', OUT), { recursive: true });
  console.log(KEY ? 'Using the Pro API.' : 'No COINGECKO_API_KEY: public API, active coins only, last 365 days.');
  console.log(`Range ${toIso(FROM)} to ${toIso(TO)}`);

  const active = await cached('list-active.json', () => get('/coins/list?include_platform=true'));
  let inactive = [];
  if (KEY) inactive = await cached('list-inactive.json', () => get('/coins/list?include_platform=true&status=inactive'));

  let coins = [
    ...active.filter(isSolana).map((c) => ({ ...c, inactive: false })),
    ...inactive.filter(isSolana).map((c) => ({ ...c, inactive: true })),
  ];
  console.log(`Lists: ${active.length} active, ${inactive.length} delisted. On Solana: ${coins.filter((c) => !c.inactive).length} active, ${coins.filter((c) => c.inactive).length} delisted.`);
  const listed = { active: coins.filter((c) => !c.inactive).length, delisted: coins.filter((c) => c.inactive).length };

  // Keep only coins that are native to Solana. A coin with a single address is settled by the
  // list alone. For a coin on several chains /coins/{id} names the native one, but that endpoint
  // does not answer for delisted coins, so those fall back to the order of the list. How often
  // the list order agrees with /coins/{id} is measured on the active coins and written out.
  const DETAIL = '?localization=false&tickers=false&market_data=false&community_data=false&developer_data=false&sparkline=false';
  const native = { onlyChain: 0, coingecko: 0, listOrder: 0, orderChecked: 0, orderAgreed: 0 };
  const solanaNative = [];
  for (const [i, coin] of coins.entries()) {
    if (process.memoryUsage().rss > MAX_RSS_MB * 1024 * 1024) throw new Error(`Stopped: using more than ${MAX_RSS_MB} MB of memory`);
    let verdict = nativeChain(coin);
    if (verdict.source === 'list-order' && KEY && !coin.inactive) {
      const detail = await cached(`native-${encodeURIComponent(coin.id)}.json`, async () => {
        try {
          const j = await get(`/coins/${encodeURIComponent(coin.id)}${DETAIL}`);
          return { found: true, assetPlatformId: j.asset_platform_id ?? null };
        } catch (err) {
          if (err.status === 404) return { found: false };
          throw err;
        }
      });
      if (detail.found) {
        native.orderChecked += 1;
        if (verdict.chain === detail.assetPlatformId) native.orderAgreed += 1;
        verdict = nativeChain(coin, detail.assetPlatformId);
      }
    }
    if (verdict.chain === 'solana') {
      solanaNative.push(coin);
      if (verdict.source === 'only-chain') native.onlyChain += 1;
      else if (verdict.source === 'coingecko') native.coingecko += 1;
      else native.listOrder += 1;
    }
    if ((i + 1) % 1000 === 0) console.log(`  native chain: ${i + 1}/${coins.length} coins, ${calls} calls`);
  }
  coins = solanaNative;
  const nativeCounts = { active: coins.filter((c) => !c.inactive).length, delisted: coins.filter((c) => c.inactive).length };
  console.log(`Native to Solana: ${nativeCounts.active} active, ${nativeCounts.delisted} delisted. List order agreed with /coins/{id} for ${native.orderAgreed} of ${native.orderChecked} multi-chain coins.`);
  if (LIMIT) coins = coins.slice(0, LIMIT);

  const series = [];
  let missing = 0;
  let brokenMcapDays = 0;
  let brokenMcapCoins = 0;
  let brokenPriceDays = 0;
  let brokenPriceCoins = 0;
  for (const [i, coin] of coins.entries()) {
    if (process.memoryUsage().rss > MAX_RSS_MB * 1024 * 1024) throw new Error(`Stopped: using more than ${MAX_RSS_MB} MB of memory`);
    try {
      const chart = await cached(`chart-${encodeURIComponent(coin.id)}-${FROM}-${TO}.json`, () =>
        get(`/coins/${encodeURIComponent(coin.id)}/market_chart/range?vs_currency=usd&from=${FROM * 86400}&to=${(TO + 1) * 86400}`));
      const s = toSeries(coin, chart, FROM, TO);
      if (s) {
        const spikes = dropBrokenPrices(s);
        if (spikes) { brokenPriceDays += spikes; brokenPriceCoins += 1; }
        const dropped = dropBrokenMcaps(s);
        if (dropped) { brokenMcapDays += dropped; brokenMcapCoins += 1; }
        series.push(s);
      } else missing += 1;
    } catch (err) {
      if (err.status === 404 || err.status === 400) { missing += 1; await writeFile(new URL(`chart-${encodeURIComponent(coin.id)}-${FROM}-${TO}.json`, CACHE), '{"prices":[],"market_caps":[]}'); }
      else throw err;
    }
    if ((i + 1) % 50 === 0) console.log(`  ${i + 1}/${coins.length} coins, ${calls} calls, ${Math.round(process.memoryUsage().rss / 1048576)} MB`);
  }

  const kept = everTopN(series, FROM, TO, KEEP_TOP);
  const data = pack(kept, {
    generatedAt: new Date().toISOString(),
    from: toIso(FROM),
    to: toIso(TO),
    survivorshipFree: Boolean(KEY),
    source: 'CoinGecko API',
    counts: {
      solanaActive: listed.active,
      solanaDelisted: listed.delisted,
      nativeActive: nativeCounts.active,
      nativeDelisted: nativeCounts.delisted,
      nativeBy: native,
      brokenMcapDays,
      brokenMcapCoins,
      brokenPriceDays,
      brokenPriceCoins,
      fetched: coins.length,
      withData: series.length,
      withoutData: missing,
      kept: kept.length,
      keptDelisted: kept.filter((c) => c.inactive).length,
      keepRule: `ever in the top ${KEEP_TOP} by market cap`,
    },
  });
  const json = JSON.stringify(data);
  await writeFile(OUT, json);
  await writeFile(new URL(OUT.href + '.gz'), gzipSync(json, { level: 9 })); // the copy the site loads
  console.log(`Wrote ${kept.length} coins (${data.counts.keptDelisted} delisted) with ${calls} API calls.`);
}

main().catch((err) => { console.error(err.message); process.exit(1); });
