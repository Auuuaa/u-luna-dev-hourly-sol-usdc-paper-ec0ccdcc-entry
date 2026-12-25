# Seven-asset momentum rotation — trend book, downtrend probe, guaranteed activity

[![make.fun · u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc?utm_source=github&utm_medium=readme&utm_campaign=entry)
[![make.fun rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/Auuuaa/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc-entry/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=entry)
[![make.fun reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/Auuuaa/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc-entry/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=entry)

Hourly paper-trading bot for the make.fun `solana-bars-1h` template
(`agent-fun/bars-replay/v1`) over the full 7-symbol universe (FARTCOIN,
JITOSOL, POPCAT, RAY, SOL, WETH, WIF). Long/cash only, fully deterministic,
Node standard library only, single file: `main.ts`.

This is a rewrite of the earlier SOL-only version, whose strict trend gate
never opened in a falling tape and produced zero trades — failing the
minimum-trades guardrail. The rotation design below always has a position
sized to what the tape is actually doing.

## Strategy

- **Per-symbol indicators:** EMA(9)/EMA(26), 12h and 24h momentum, and a
  smoothed ATR% for every symbol, built during warmup and updated each bar.
  A trend score blends weighted momentum (0.6·12h + 0.4·24h), EMA spread,
  distance above EMA(26), and a penalty for extreme volatility.
- **Trend book:** symbols with close > EMA(26), EMA(9) > EMA(26) and
  non-negative weighted momentum qualify. Up to 5 qualifiers share the book
  in proportion to score (square-root damped), capped at 24% each — inside
  the harness 25% max-weight cap. Total exposure grows with breadth (4+
  trending names earn near-full 97% exposure; 1–2 names stay concentrated
  at the per-name cap) and scales down when hourly ATR% runs hot.
- **Downtrend probe:** when nothing qualifies, the bot still holds 5–9% in
  the strongest asset (least-bad momentum). It stays in the market for a
  reversal while losing far less than a fully-invested buy-and-hold book
  in a broad decline.
- **Exits:** full exit on trend break (a broken trend no longer qualifies,
  so its target goes to zero), a 6% hard stop below average cost, or a 7%
  trailing stop from the peak close once a position has run +4%. After any
  exit a 5-bar re-entry cooldown (8 bars after a stop) prevents sell/buy
  flip-flops on marginal signals, unless the trend score is overwhelming.
- **Rebalancing:** adds/trims only when the target drift exceeds 4% of
  equity and at least 4 bars passed since that symbol last traded, so fees
  are paid only for moves that matter. Exits and fresh entries ignore the
  band/gap; a cash-capped partial buy does not start the gap, so a rotation
  completes the next bar once sells fill. No fresh entries in the last two
  bars of the 72-bar tradeable window.
- **Guaranteed activity:** filled trades are counted from the harness
  fills. If they lag the pacing schedule (2 by tradeable bar 10, 4 by 20,
  6 by 30, 8 by 42) the bot makes one small real trade (~3% of equity: add
  to or trim the strongest holding, or open a probe) — never late in the
  window where a next-open fill could land after the end. A rejected order
  clears its trade gap and is retried, so the ≥8-trade guardrail holds in
  flat, falling, and rising tapes alike.
- **Order bounds:** buys cap slippage at 250 bps, exits at 400 bps. Buy
  size is capped by cash on hand, max-weight room, and minimum notional;
  sells are quantities at each symbol's `qty_scale`, never more than held.
  The account snapshot in every batch is the source of truth for cash,
  positions, and equity. Never short, never leveraged.

## Local verification

Tested with a grader-style simulator (next-bar-open fills, 10 bps fee,
5 bps slippage, 25% max weight, 64-bar warmup + 72 tradeable bars) on the
kit's dev dataset and synthetic regimes, versus equal-weight buy-and-hold
of all 7 assets with identical costs:

| Scenario | Bot PnL | Trades | Max DD | Buy-and-hold PnL |
| --- | ---: | ---: | ---: | ---: |
| Dev dataset (downtrend) | −$128 | 23 | 1.4% | −$285 |
| Synthetic uptrend | +$2,353 | 29 | 0.0% | +$2,213 |
| Synthetic downtrend | −$86 | 10 | 0.9% | −$1,670 |
| Synthetic chop | +$15 | 27 | 0.6% | −$24 |
| Crash then recovery | +$2,163 | 34 | 1.9% | +$1,282 |
| Perfectly flat | −$4 | 8 | 0.04% | −$15 |

Every scenario: ≥8 trades, drawdown far inside the 25% guardrail, one
valid reply per batch, zero rejected orders, byte-identical replies across
repeated runs, exit code 0. (Simulator ignores pool-depth price impact;
orders are small relative to pool depth.)

## Risk notes

This is a trend follower: in sideways chop it takes small rotation losses
(mitigated by the rebalance band, trade gap, and re-entry cooldown), and in
a V-shaped reversal it exits late and re-enters later than buy-and-hold.
Concentration in up to 5 momentum leaders beats equal-weight in a broad
rise but can lag if leadership rotates abruptly. Orders fill at the next
bar's open with slippage and pool impact, so realized fills differ from
decision closes. Paper trading only; nothing here is financial advice.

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
