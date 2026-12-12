# As Of

**Backtest on the coins that actually existed that day, delisted ones included.**

**Try it:** https://promptbiblejp.github.io/asof/ (nothing to install, no wallet needed)

**Demo video (2:39):** https://x.com/PromptBible_dev/status/2131840903304388901

Most crypto backtests start from today's coin list. Every token that was delisted since then is
already missing, so the test only ever buys coins that survived. The result looks better than
anything a trader could have got.

As Of runs one rule twice on Solana tokens and puts the two results side by side:

- **Survivors only**: the rule picks from tokens that are still listed today. This is what a
  backtest does without saying so when it starts from today's list.
- **As it was**: the rule picks from every token that had a price and a market cap *on that
  day*, including the ones that have been delisted since.

The gap between the two is return that was never there.

![The rule, the two results and the chart](docs/screenshot-result.png)

## What it shows

Default rule: hold the top 50 Solana-native tokens by market cap, equal weight, rebalance every
30 days, 0.30% trading cost, a holding whose price history ends is written off.
Dataset built 2026-12-11, covering 2022-12-11 to 2026-12-10.

| Hold the top | Survivors only | As it was | Gap | Tokens held | of which delisted |
|---|---|---|---|---|---|
| 5 | −79.9% | −79.9% | 0.0 pts | 25 | 0 |
| 10 | −53.7% | −47.5% | −6.2 pts | 48 | 3 |
| 20 | −50.0% | −58.9% | 8.9 pts | 98 | 5 |
| 50 | −58.0% | −74.0% | 16.0 pts | 254 | 24 |
| 100 | −27.7% | −49.0% | 21.3 pts | 524 | 85 |

Read it honestly:

- The bias grows as the rule reaches further down the ranking, where tokens die more often.
  At the very top it is zero, and for the top 10 it even goes the other way: a few tokens that
  were later delisted did well while the rule held them.
- **The numbers move a lot with the start date.** Start the top-100 rule on 2023-01-01 instead
  and it reads +25.5% on survivors against −25.8% as it was: a profit that turns into a loss.
  Start on 2024-01-01 and both runs lose more than 80%, 5.7 points apart. The page lets you
  move both dates; no single start date is "the" answer.
- These are results of a mechanical rule on past data. They say nothing certain about the
  future, and this is a research tool, not investment advice.

![Return and risk, and the holdings that stopped trading](docs/screenshot-numbers.png)

## How Coingecko API is used

The CoinGecko API is the only data source. Everything on the page is computed from it.

| Endpoint | What it is used for |
|---|---|
| `/coins/list?include_platform=true` | Every active coin with its contract addresses. Tokens with a Solana address are the starting set. |
| `/coins/list?include_platform=true&status=inactive` | The same for **delisted** coins. This is what makes the test survivorship-free, and it needs a paid plan. |
| `/coins/{id}` | `asset_platform_id`, to tell a Solana-native token from a bridged copy when a coin lives on several chains. |
| `/coins/{id}/market_chart/range` | Daily price and market cap for four years, for active and delisted coins alike. |

What the build found (all counts are in the dataset and shown on the page):

- 6,914 active and 3,875 delisted coins with a Solana address.
- 5,128 active and 3,725 delisted of them are native to Solana. Bridged copies of tokens from
  other chains (USDT, WBTC, LINK and the like) are left out, otherwise they fill the top ranks.
- 8,655 of those returned price history. The 738 that were in the top 100 by market cap on at
  least one day are shipped to the browser (132 of them delisted).
- About 12,400 API calls in total, at roughly 80 calls a minute, every response cached on disk.

The API key is used by one script, `scripts/fetch.mjs`, on the builder's machine. The website
is static: it loads the finished dataset and never sees the key or calls the API.

Data shown on the page carries the attribution "Data provided by CoinGecko" (or "Source: CoinGecko")
with a link, next to each place it appears.

## How Solana is used

**1. The universe is Solana.** The test runs on Solana-native tokens only, identified by their
mint address in CoinGecko's `platforms` data.

**2. A run can be put on record on Solana.** A backtest that can be quietly re-run until it
looks good proves little. So the page can stamp the run on screen into a Solana memo
transaction:

```
asof1 d=414631e6e43b3ffc n=50 w=equal r=30 f=30 a=2022-12-11 b=2026-12-10 x=0 h=784e0dd8cdba793d0efa90db0ddd385f
```

- `d` is a fingerprint (SHA-256) of the dataset file.
- `n w r f a b x` are the rule: how many tokens, weighting, rebalance days, cost in basis
  points, from, to, and what happens to a holding that stops trading.
- `h` is a fingerprint of dataset + rule + result.

The wallet signs one transaction that calls the SPL Memo program and nothing else: no transfer,
no token, no account created. The chain adds what a screenshot cannot: who signed, and when.

**3. Anyone can check a receipt, without a wallet.** Paste a transaction signature (or open a
receipt link). The page reads the memo from a Solana RPC node, repeats the run in the browser,
and answers "Match" only when the dataset, the rule and the result are the ones on record. A
changed number, a different dataset build or a memo that is not a receipt is reported as such.

**A receipt to try.** The memo above is on devnet, for the default rule and the dataset committed
in this repository:

```
haTNFc6bWxdPraWzqiGafyfeCe9KPZSqChqf4Fw4fEp33sHpp8FNhvN8EvectcnRcHeMEEG5Zune5Cpmi3Zi2Xh
```

Paste it under "Check a receipt" with the network set to Devnet, or open the page with
`?net=devnet&tx=<that signature>`. The transaction itself is on
[Solana Explorer](https://explorer.solana.com/tx/haTNFc6bWxdPraWzqiGafyfeCe9KPZSqChqf4Fw4fEp33sHpp8FNhvN8EvectcnRcHeMEEG5Zune5Cpmi3Zi2Xh?cluster=devnet).
If the dataset is rebuilt its fingerprint changes, and the page says so instead of "Match".

![A receipt read back from devnet and matched](docs/screenshot-receipt.png)

Built without an SDK: the transaction is assembled byte by byte in
[`public/js/receipt.mjs`](public/js/receipt.mjs) and wallets are found through the Wallet
Standard in [`public/js/solana.mjs`](public/js/solana.mjs). Devnet is the default network, so
trying it is free; mainnet can be chosen in the same menu.

## Run it locally

Needs Node.js 22 or newer. There are no dependencies to install.

```
git clone https://github.com/promptbiblejp/asof.git
cd asof
npm test        # 29 tests
npm start       # serves the site at http://127.0.0.1:8911
```

The repository already contains the built dataset, so the site works straight away.

### Rebuild the dataset

1. Copy `.env.example` to `.env`.
2. Put your own CoinGecko API key in it (Analyst plan or above, for the delisted coins and the
   four-year history). **Never commit `.env`**; it is in `.gitignore`.
3. Run `npm run data`.

The first full run makes about 12,400 calls and takes a little over two hours. Responses are
cached under `.cache/`, so a run can be stopped and resumed, and a second run makes no calls.
`node --env-file=.env scripts/fetch.mjs --limit 20` tries it on 20 coins first.

Without a key the script falls back to the public API (active coins only, last 365 days). The
page then says plainly that the dataset is not survivorship-free.

## Method

- One value per day, at 00:00 UTC. On a rebalance day the rule ranks by that day's market cap
  and trades at that day's price. Nothing from a later day is used.
- Trading cost is charged on every unit of notional that changes hands at a rebalance.
- A holding whose price history has ended for more than 7 days is written off, sold for half
  its last price, or sold at its last price. You choose; the default is written off.
- A gap in the data is carried at the last known price, not treated as a death.
- The engine ([`public/js/engine.mjs`](public/js/engine.mjs)) is pure functions with no
  network, clock or randomness, and runs unchanged in Node and in the browser.

### Data errors that are removed

CoinGecko history contains a small number of values that are plainly wrong. Two rules remove
them, and the page reports how many days each rule touched:

- **Price**: a day whose price is more than 10x away, in the same direction, from both the
  median of the 7 known prices before it and the 7 after it. 799 days in 325 tokens.
- **Market cap**: a day whose implied supply (market cap ÷ price) is more than 100x away from
  the median of the 30 days around it. 127 days in 40 tokens. The price is kept.

### What this test cannot see

- A token that was never listed on CoinGecko.
- Liquidity. There is no order book or pool depth, only the trading cost you set. Small tokens
  near the bottom of a top-100 list could not really be bought at the quoted price in size.
- A real price spike that fully reverses within a few days is removed by the price rule above.
- SOL itself has no token address on CoinGecko and is not in this universe.
- For delisted coins on several chains CoinGecko no longer names the native chain, so the first
  chain in its list is used. That order matched CoinGecko's own answer for 1,897 of 1,908
  active multi-chain coins (99.4%).

## Layout

```
public/            the static site
  index.html, app.js, style.css
  js/engine.mjs    the backtest
  js/dataset.mjs   CoinGecko responses -> daily series, and the error rules
  js/receipt.mjs   receipt line, fingerprints, memo transaction
  js/solana.mjs    wallets (Wallet Standard) and RPC
  data/solana.json.gz  the built dataset, gzipped (the page unpacks it; `npm run data` rebuilds it)
scripts/fetch.mjs  builds the dataset from the CoinGecko API (the only place the key is used)
scripts/serve.mjs  local web server
tests/             node --test
```

## Credits

Data provided by [CoinGecko](https://www.coingecko.com). Powered by [CoinGecko API](https://www.coingecko.com/en/api/).

Music in the demo video: "Marty Gots a Plan" Kevin MacLeod (incompetech.com), licensed under
[Creative Commons: By Attribution 4.0](https://creativecommons.org/licenses/by/4.0/).

Not affiliated with CoinGecko or the Solana Foundation. MIT licence.
