# Tideglass SOL — trend long, volatility-sized, cash in storms

[![make.fun · u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc?utm_source=github&utm_medium=readme&utm_campaign=entry)
[![make.fun rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/Auuuaa/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc-entry/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=entry)
[![make.fun reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/Auuuaa/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc-entry/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=entry)

Hourly SOL/USDC paper-trading bot for the make.fun `solana-bars-1h`
template (`agent-fun/bars-replay/v1`). Long/cash only, fully deterministic,
Node standard library only, single file: `main.ts`.

## Strategy

Be long SOL only while the hourly trend is actually up, size that long by
how violent the tape is, and sit in USDC cash otherwise. Beating
buy-and-hold over a short forward window is mostly about keeping full-ish
exposure in a clean uptrend and refusing to donate the drawdown back.

- **Trend gate (entry):** EMA(9) above EMA(26) by a fee-aware spread,
  close above EMA(26) and not materially below EMA(55), fast-EMA slope
  positive over 6 bars, 24h momentum not negative, RSI(14) in [48, 78],
  and ATR(14)/price inside [0.08%, 2.8%] — no fresh entries into a
  volatility spike or a dead tape. At least 20 bars of history first.
- **Volatility sizing:** target exposure targets a 0.75% hourly ATR;
  above that it shrinks with the square root of excess volatility, scaled
  by trend strength (EMA spread + 24h momentum), trimmed when RSI > 75,
  ATR% > 2%, or realized vol runs hot. Exposure is capped at 97% of
  equity (and by the harness max-weight cap); the rest stays USDC cash.
- **Exits:** hard stop at max(2%, 2.4× entry ATR%) below average cost
  (capped at 5.5%); chandelier trailing stop at max(3.2×ATR, 2.8%) below
  the peak close since entry; full exit after two consecutive bars with
  EMA(9) < EMA(26) and close < EMA(26). Downtrend = full cash.
- **Partial take-profit:** once per position, sell 35% at +max(4.5%,
  4.5×ATR%) gain (or RSI ≥ 82 with ≥ +2.5% gain); the remainder rides
  the trailing stop. A volatility explosion (ATR% ≥ 3.2%) cuts exposure
  toward 35% immediately.
- **Anti-whipsaw:** after any exit a cooldown locks out re-entry
  (9 bars trailing stop, 12 hard stop, 5 trend break; doubled when two
  stop-outs land within 48 bars), and re-entry then needs 2 consecutive
  entry-signal bars. Rebalancing uses a 13%-of-equity hysteresis band
  and a 5-bar minimum trade gap, so fees and pool impact are paid only
  for moves that matter. A rejected order clears its own trade-gap so
  the retry is not delayed.
- **Order bounds:** buys cap slippage at 250 bps vs the latest close,
  exits at 400 bps (a rejected exit is worse than a slipped one). Buy
  size is capped by cash on hand, the max-weight room, and the minimum
  notional; sells are fractions of the held quantity. Never short,
  never leveraged, quantities always finite and within holdings.

## Risk notes

This is a trend follower: in a sideways chop it will take small
stop-outs (mitigated, not eliminated, by cooldowns and confirmation),
and in a V-shaped reversal it will exit late and re-enter later than
buy-and-hold. Orders fill at the next bar's open with slippage and
constant-product pool impact, so realized fills differ from decision
closes. Paper trading only; nothing here is financial advice.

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
(SOL bar + `fills: []` + the account snapshot), and a final `done`
line — see `protocol.schema.json` in the competition kit for the exact
shapes. Locally verified with a synthetic feed (uptrend, downtrend,
chop/whipsaw, volatility spike, malformed lines): one valid JSON reply
per batch, long/cash only, exposure within [0, 1], cooldown visible
after stop-outs, deterministic across runs, exit code 0.
