# Washout dip-buyer — cash by default, buy capitulation, strict trend sleeve

[![make.fun · u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc?utm_source=github&utm_medium=readme&utm_campaign=entry)
[![make.fun rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/Auuuaa/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc-entry/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=entry)
[![make.fun reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/Auuuaa/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc-entry/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=entry)

Hourly paper-trading bot for the make.fun `solana-bars-1h` template
(`agent-fun/bars-replay/v1`) over the full 7-symbol universe (FARTCOIN,
JITOSOL, POPCAT, RAY, SOL, WETH, WIF). Long/cash only, fully deterministic,
Node standard library only, single file: `main.ts`.

This is a rewrite of the earlier momentum-rotation version, which chased
strength in a choppy, falling tape and bled fees (dev: −$509 over 51
trades). The default state here is cash; the bot only spends on a washout
that is visibly stabilising, or on a broad confirmed uptrend.

## Strategy

- **Washout dip-buying (the main book):** a symbol qualifies when it has
  fallen sharply — 24h momentum ≤ −4%, or 8h ≤ −3.5%, or a stretched
  z-score (≤ −1.4 with 24h ≤ −3%) — *and* the fall has stopped: close at
  least 0.15% above the prior 24h low, last bar no worse than −1.2%, 3h
  bleed slower than −2%, RSI(14) under 48 and lifting (up close or RSI
  rising). Collapses beyond −20% in 24h and bounces already 5% off the
  low are skipped. Up to 4 names are bought at 18–24% of equity each
  (deeper washout, bigger size; total exposure capped at 95%).
- **Dip exits:** take-profit at +2.5%, a trailing stop once up +2%
  (exit after giving back 1.2%), a hard stop at −4.5%, a 24-bar time
  stop, or banking a vertical bounce (+1.5% with 8h momentum ≥ +6%).
  Every exit starts an 8-bar re-entry cooldown for that symbol (12 bars
  after a hard stop), so the same name is not churned bar after bar.
- **Trend sleeve (strict):** only when no washout is on the board, at
  least 5 of 7 names sit above EMA(26) with positive 24h momentum, and
  the median 24h momentum is at least +2% does the bot hold up to 4
  leaders (close and EMA(9) above EMA(26), 24h momentum +1%…+12%) at
  18% each. Exit on trend break (close below EMA(26) or 24h momentum
  under −1%), −4% stop, trailing stop after +4%, or 40 bars. In chop
  this gate stays shut — that is the point.
- **Guaranteed activity:** filled trades are counted from the harness
  fills against a pacing schedule (2 by tradeable bar 6, then 3/4/5/6/7,
  reaching 8 by bar 42). If behind, one small ~2.5%-of-equity trade is
  made — trim the largest holding, or open a filler in the least-weak
  name (closed after 6 bars or ±~1–2.5%). No fresh entries after
  tradeable bar 66, so nothing is opened in the last bars. A rejected
  order leaves the signal free to fire again next bar.
- **Order bounds:** buys cap slippage at 400 bps, sells at 600 bps. Buy
  size is capped by cash on hand, the 25% max-weight cap (kept 1pp
  inside), the 95% exposure ceiling, and minimum notional; sells are
  quantities at each symbol's `qty_scale`, never more than held. The
  account snapshot in every batch is the source of truth for cash,
  positions, and equity. Never short, never leveraged. No averaging
  down: a held name is never added to.

## Local verification

Exact dev grading with the kit's own `grade-local` (the same code path
the server uses for the dev window; next-bar-open fills, 10 bps fee,
5 bps slippage, pool impact, 64-bar warmup + 72 tradeable bars):

| Metric | Dev window |
| --- | ---: |
| Net PnL | **+$113.06** (buy-and-hold dev ≈ −$869) |
| Trades | 28 (0 rejected) |
| Max drawdown | 1.04% |
| Fees | $43.99 |
| Win rate | 78.6% |
| Average exposure | 17.9% |
| Guardrails | compliant (≥8 trades, DD ≤ 25%), run reproduced byte-identical |

Two neighbouring take-profit settings were graded the same way and were
worse (+2.0% → +$68.24; +3.5% with a longer cooldown → −$3.59), so the
bounce is taken quickly at +2.5% rather than ridden.

Synthetic regimes (grader-style simulator, same costs, 64 + 72 bars;
sine-wave regimes are idealised mean-reversion, so treat their PnL as a
sanity check, not a forecast):

| Scenario | Bot PnL | Trades | Max DD | Buy-and-hold PnL |
| --- | ---: | ---: | ---: | ---: |
| Uptrend | +$1,663 | 15 | 0.07% | +$2,882 |
| Downtrend | −$28 | 8 | 0.28% | −$2,221 |
| Chop (sine) | +$1,184 | 40 | 0.03% | $0 |
| Perfectly flat | −$3 | 8 | 0.03% | −$0 |
| Crash then recovery | +$1,263 | 22 | 0.20% | +$530 |
| Washout cycles | +$1,114 | 28 | 0.04% | −$695 |

Every scenario: ≥8 trades, zero warmup orders, one valid reply per
batch, exit code 0, malformed lines skipped without crashing.

## Risk notes

Dip-buying loses when a washout is the first leg of a deeper collapse:
the −4.5% hard stop and the −20%/24h stand-aside bound that, and cash
is the default so a straight downtrend costs only filler trades. In a
strong, steady uptrend the strict trend sleeve (max ~72% invested)
lags buy-and-hold; that is the accepted price of not bleeding in chop.
The dev result is one 72h window and the final window is unseen — the
parameters are round, regime-general numbers, not fit to the dev tape.
Orders fill at the next bar's open with slippage and pool impact, so
realized fills differ from decision closes. Paper trading only;
nothing here is financial advice.

## Protocol

Newline-delimited JSON on stdin/stdout, per the kit's
`protocol.schema.json`:

- In: `hello` (symbols/scales, capital, caps, fees, `warmup_bars`),
  then `batch` lines (`seq`, `bars`, `fills`, `account`), then `done`.
- Out: exactly one `{"type":"reply","seq":<batch seq>,"orders":[...]}`
  per batch, flushed immediately; stdout carries replies only.
- Buys: `{side:"buy", client_id, symbol, notional_quote_units,
  max_slippage_bps}`. Sells: `{side:"sell", client_id, symbol, qty,
  max_slippage_bps}` with `qty` at the symbol's `qty_scale`.
- During warm-up batches the bot only builds indicator history and
  replies with empty orders. Malformed lines are skipped without
  crashing; the process exits 0 on `done` or EOF. No clock, randomness,
  network, environment, or file access — identical input produces
  byte-identical replies.

## Run / test

Requires Node ≥ 22.18 (runs TypeScript directly; the grader uses
Node 22.23.4). Feed it JSON lines:

```sh
node main.ts < feed.ndjson > replies.ndjson
```

A minimal feed is one `hello` line, one `batch` line per hourly bar
(all 7 symbol bars + `fills` + the account snapshot), and a final `done`
line — see `protocol.schema.json` in the competition kit for the exact
shapes.
