// Tideglass SOL — hourly SOL/USDC paper bot for agent-fun/bars-replay/v1.
//
// Idea in one line: be long SOL only while the hourly trend is actually up,
// size that long by how violent the tape is, and sit in USDC cash otherwise.
// Beating buy-and-hold over a short forward window is mostly about not
// donating the drawdown back: full-ish exposure in a clean uptrend, a hard
// exit when the trend or the trailing stop breaks, and a enforced pause
// after every stop-out so chop cannot bleed the account through fees.
//
// Wire protocol (kit protocol.schema.json, solana-bars-1h template):
//   stdin  : one JSON object per line — hello, then batch..., then done.
//   stdout : exactly one {"type":"reply","seq":<batch seq>,"orders":[...]}
//            per batch, flushed immediately, nothing else on stdout.
//   Orders fill at the NEXT bar's open (latency_bars = 1), slipped and
//   impact-moved against that bar's pool depth; each batch carries the
//   fills of the previous reply plus the authoritative account snapshot.
//   Buys are sized by notional_quote_units (cash spent, fee included),
//   sells by qty at the symbol's qty_scale. Long/cash only: no shorts,
//   no leverage, exposure is always kept inside [0, 1] of equity.
//   During hello.warmup_bars the bot only builds indicator history and
//   sends empty replies (orders then would be rejected as "warmup").
//
// Determinism: no clock, no randomness, no network, no environment reads,
// no file writes. Same input lines -> byte-identical replies, every run.
// Malformed lines never crash the bot: a batch with a usable seq still
// gets its one reply (empty orders), anything else is skipped, and the
// process exits 0 on done or EOF.

import { createInterface } from 'node:readline';

// ------------------------------------------------------------------ types

type Json = Record<string, unknown>;

interface SymbolCfg {
  symbol: string;
  priceScale: number;
  qtyScale: number;
}

interface Order {
  side: 'buy' | 'sell';
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

interface BarPx {
  open: number;
  high: number;
  low: number;
  close: number;
}

// ------------------------------------------------------- strategy constants
// Chosen for 1h SOL: fast enough to catch a two-to-three day forward move,
// slow enough that one noisy hour cannot flip the book.

const EMA_FAST = 9; // trend trigger
const EMA_SLOW = 26; // trend gate
const EMA_LONG = 55; // regime backdrop (seeded, usable before 55 bars)
const ATR_LEN = 14;
const RSI_LEN = 14;
const MIN_BARS_TO_ENTER = 20; // indicator history needed before first buy
const TARGET_ATR_PCT = 0.0075; // hourly ATR/price that earns full size
const MAX_EXPOSURE = 0.97; // never quite all-in: fee + impact headroom
const MIN_EXPOSURE = 0.3; // below this a long is not worth its fees
const REBALANCE_BAND = 0.13; // hysteresis: ignore smaller exposure drift
const MIN_TRADE_GAP = 5; // bars between adds/trims (exits ignore this)
const ENTRY_ATR_MAX = 0.028; // no fresh entries into a volatility spike
const VOL_CUT_ATR = 0.032; // above this, cut a held long down hard
const VOL_CUT_TARGET = 0.35;
const TRAIL_ATR_MULT = 3.2; // chandelier distance below the peak close
const TRAIL_MIN_PCT = 0.028; // ...but never tighter than 2.8% from peak
const HARD_STOP_MIN = 0.02; // hard stop floor, fraction below avg cost
const HARD_STOP_ATR_MULT = 2.4;
const HARD_STOP_MAX = 0.055;
const TRIM_GAIN_MIN = 0.045; // partial take-profit trigger (or 4.5 x ATR%)
const TRIM_FRACTION = 0.35; // sell this share once, let the rest trail
const COOLDOWN_STOP = 9; // bars locked out after a trailing-stop exit
const COOLDOWN_HARD = 12; // bars locked out after a hard-stop exit
const COOLDOWN_TREND = 5; // bars locked out after a trend-break exit
const CONFIRM_BARS = 2; // consecutive entry-signal bars before re-entry
const BUY_SLIPPAGE_BPS = 250; // bound vs latest close, impact included
const EXIT_SLIPPAGE_BPS = 400; // exits must fill; a rejected exit is worse
const HISTORY_CAP = 480; // 20 days of hourly closes is plenty

// ------------------------------------------------------------- small helpers

function isRecord(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function clamp(x: number, lo: number, hi: number): number {
  if (!Number.isFinite(x)) return lo;
  return x < lo ? lo : x > hi ? hi : x;
}

/** Parse a u64 decimal string to bigint; null when it is not one. */
function parseU64(v: unknown): bigint | null {
  if (typeof v === 'string' && /^(0|[1-9][0-9]{0,19})$/.test(v)) {
    try {
      return BigInt(v);
    } catch {
      return null;
    }
  }
  if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return BigInt(v);
  return null;
}

/** Scaled integer string -> plain number (price, qty, quote amount). */
function scaledNum(v: unknown, scale: number): number | null {
  const raw = parseU64(v);
  if (raw === null) return null;
  const n = Number(raw) / 10 ** scale;
  return Number.isFinite(n) ? n : null;
}

function intOr(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : fallback;
}

// ---------------------------------------------------------------- indicators
// Streaming, O(1) per bar apart from the capped close history. EMAs are
// seeded with the first close so they are defined from bar one; the entry
// gate (MIN_BARS_TO_ENTER) is what keeps early, unseasoned values from
// trading. ATR and RSI use Wilder smoothing.

class Indicators {
  bars = 0;
  closes: number[] = [];
  emaFastHist: number[] = [];
  emaFast = 0;
  emaSlow = 0;
  emaLong = 0;
  atr = 0;
  rsi = 50;
  private prevClose = 0;
  private avgGain = 0;
  private avgLoss = 0;
  private seeded = false;

  update(bar: BarPx): void {
    const c = bar.close;
    this.bars += 1;
    this.closes.push(c);
    if (this.closes.length > HISTORY_CAP) this.closes.shift();

    if (!this.seeded) {
      this.emaFast = this.emaSlow = this.emaLong = c;
      this.atr = Math.max(bar.high - bar.low, c * 0.001);
      this.prevClose = c;
      this.seeded = true;
    } else {
      const aF = 2 / (EMA_FAST + 1);
      const aS = 2 / (EMA_SLOW + 1);
      const aL = 2 / (EMA_LONG + 1);
      this.emaFast += aF * (c - this.emaFast);
      this.emaSlow += aS * (c - this.emaSlow);
      this.emaLong += aL * (c - this.emaLong);

      const trueRange = Math.max(
        bar.high - bar.low,
        Math.abs(bar.high - this.prevClose),
        Math.abs(bar.low - this.prevClose),
      );
      this.atr += (trueRange - this.atr) / ATR_LEN;

      const change = c - this.prevClose;
      const gain = change > 0 ? change : 0;
      const loss = change < 0 ? -change : 0;
      if (this.bars <= RSI_LEN + 1) {
        // Simple-average warm-up phase for the Wilder averages.
        const n = Math.max(1, this.bars - 1);
        this.avgGain += (gain - this.avgGain) / n;
        this.avgLoss += (loss - this.avgLoss) / n;
      } else {
        this.avgGain += (gain - this.avgGain) / RSI_LEN;
        this.avgLoss += (loss - this.avgLoss) / RSI_LEN;
      }
      this.rsi =
        this.avgLoss <= 0 ? (this.avgGain > 0 ? 100 : 50) : 100 - 100 / (1 + this.avgGain / this.avgLoss);
      this.prevClose = c;
    }

    this.emaFastHist.push(this.emaFast);
    if (this.emaFastHist.length > HISTORY_CAP) this.emaFastHist.shift();
  }

  get close(): number {
    return this.closes.length > 0 ? this.closes[this.closes.length - 1]! : 0;
  }

  /** ATR as a fraction of price — the volatility unit everything uses. */
  get atrPct(): number {
    const c = this.close;
    return c > 0 ? this.atr / c : 0;
  }

  /** Fast-EMA slope over the last 6 bars, as a fraction of price. */
  get fastSlope(): number {
    const h = this.emaFastHist;
    if (h.length < 7 || this.close <= 0) return 0;
    return (h[h.length - 1]! - h[h.length - 7]!) / this.close;
  }

  /** Return over the last 24 bars (or all history when shorter). */
  get momentum24(): number {
    const cs = this.closes;
    if (cs.length < 2) return 0;
    const back = cs[Math.max(0, cs.length - 25)]!;
    return back > 0 ? cs[cs.length - 1]! / back - 1 : 0;
  }

  /** Stdev of hourly log returns over the last 24 bars. */
  get realizedVol(): number {
    const cs = this.closes;
    const n = Math.min(24, cs.length - 1);
    if (n < 4) return this.atrPct;
    let mean = 0;
    const rets: number[] = [];
    for (let i = cs.length - n; i < cs.length; i++) {
      const r = Math.log(cs[i]! / cs[i - 1]!);
      rets.push(r);
      mean += r;
    }
    mean /= n;
    let varSum = 0;
    for (const r of rets) varSum += (r - mean) * (r - mean);
    return Math.sqrt(varSum / n);
  }
}

// -------------------------------------------------------------------- bot

class Tideglass {
  private cfg: SymbolCfg | null = null;
  private quoteScale = 6;
  private warmupBars = 0;
  private feeBps = 0;
  private minNotional = 0; // in quote currency units
  private maxWeight = 1; // fraction of equity, from caps.max_weight_bps
  private ind = new Indicators();

  // Position bookkeeping, refreshed from each batch's account snapshot.
  private cash = 0;
  private equity = 0;
  private qtyRaw = 0n; // held qty at qty_scale
  private qtyUnits = 0;
  private avgCost = 0; // quote per unit, from position cost
  private peakClose = 0; // highest close since the position opened
  private entryAtrPct = 0;
  private trimmed = false;
  private wasLong = false;

  // Anti-whipsaw state.
  private cooldownUntilSeq = -1;
  private confirmCount = 0;
  private weakTrendCount = 0;
  private lastTradeSeq = -1000;
  private lastOrderId = '';
  private stopOutSeqs: number[] = [];

  onHello(msg: Json): void {
    const symbols = Array.isArray(msg.symbols) ? msg.symbols : [];
    let chosen: SymbolCfg | null = null;
    let first: SymbolCfg | null = null;
    for (const s of symbols) {
      if (!isRecord(s) || typeof s.symbol !== 'string') continue;
      const cfg: SymbolCfg = {
        symbol: s.symbol,
        priceScale: clamp(intOr(s.price_scale, 6), 0, 12),
        qtyScale: clamp(intOr(s.qty_scale, 6), 0, 12),
      };
      if (first === null) first = cfg;
      if (cfg.symbol === 'SOL') chosen = cfg;
    }
    this.cfg = chosen ?? first;

    if (isRecord(msg.capital)) {
      this.quoteScale = clamp(intOr(msg.capital.quote_scale, 6), 0, 12);
      const units = scaledNum(msg.capital.quote_units, this.quoteScale);
      if (units !== null) this.cash = this.equity = units;
    }
    if (isRecord(msg.fees)) {
      this.feeBps = clamp(intOr(msg.fees.fee_bps, 0), 0, 10000);
      const minN = scaledNum(msg.fees.min_notional_quote_units, this.quoteScale);
      if (minN !== null) this.minNotional = minN;
    }
    if (isRecord(msg.caps)) {
      const w = intOr(msg.caps.max_weight_bps, 10000);
      this.maxWeight = clamp(w / 10000, 0, 1);
    }
    this.warmupBars = Math.max(0, intOr(msg.warmup_bars, 0));
  }

  /** Fold one batch in and return the orders decided on it (0 or 1). */
  onBatch(msg: Json, seq: number): Order[] {
    if (this.cfg === null) return [];
    const cfg = this.cfg;

    // --- ingest this symbol's bar (other symbols are not traded) ---
    let bar: BarPx | null = null;
    if (Array.isArray(msg.bars)) {
      for (const b of msg.bars) {
        if (!isRecord(b) || b.symbol !== cfg.symbol) continue;
        const o = scaledNum(b.o, cfg.priceScale);
        const h = scaledNum(b.h, cfg.priceScale);
        const l = scaledNum(b.l, cfg.priceScale);
        const c = scaledNum(b.c, cfg.priceScale);
        if (o === null || h === null || l === null || c === null) continue;
        if (!(c > 0) || !(h >= l) || h <= 0) continue;
        bar = {
          open: o > 0 ? o : c,
          high: Math.max(h, c),
          low: l > 0 ? Math.min(l, c) : c,
          close: c,
        };
      }
    }
    if (bar !== null) this.ind.update(bar);

    // --- authoritative account snapshot ---
    this.readAccount(msg, cfg);
    this.noteFills(msg);

    if (bar === null || this.ind.bars === 0) return [];
    if (seq < this.warmupBars) return []; // history only; orders rejected
    if (!(this.equity > 0)) return [];

    const close = this.ind.close;
    const exposure = clamp((this.qtyUnits * close) / this.equity, 0, 1);
    const long = this.qtyRaw > 0n && this.qtyUnits > 0;

    // Position lifecycle edges: fresh entry arms the trailing stop and
    // the one-shot trim; going flat resets both.
    if (long && !this.wasLong) {
      this.peakClose = close;
      this.entryAtrPct = this.ind.atrPct;
      this.trimmed = false;
    }
    if (!long) {
      this.peakClose = 0;
      this.trimmed = false;
    } else if (close > this.peakClose) {
      this.peakClose = close;
    }
    this.wasLong = long;

    if (long) {
      const exit = this.exitCheck(seq, close);
      if (exit !== null) return [exit];
      return this.manageLong(seq, close, exposure);
    }
    return this.maybeEnter(seq, close, exposure);
  }

  // ---------------------------------------------------------- account io

  private readAccount(msg: Json, cfg: SymbolCfg): void {
    const acct = isRecord(msg.account) ? msg.account : null;
    if (acct === null) return;
    const cash = scaledNum(acct.cash_quote_units, this.quoteScale);
    const equity = scaledNum(acct.equity_quote_units, this.quoteScale);
    if (cash !== null) this.cash = Math.max(0, cash);
    if (equity !== null && equity > 0) this.equity = equity;

    this.qtyRaw = 0n;
    this.qtyUnits = 0;
    this.avgCost = 0;
    if (Array.isArray(acct.positions)) {
      for (const p of acct.positions) {
        if (!isRecord(p) || p.symbol !== cfg.symbol) continue;
        const raw = parseU64(p.qty);
        const units = scaledNum(p.qty, cfg.qtyScale);
        const cost = scaledNum(p.cost_quote_units, this.quoteScale);
        if (raw !== null) this.qtyRaw = raw;
        if (units !== null) this.qtyUnits = Math.max(0, units);
        if (cost !== null && this.qtyUnits > 0) this.avgCost = cost / this.qtyUnits;
      }
    }
  }

  /** A rejected order must not impose the trade-gap on its own retry. */
  private noteFills(msg: Json): void {
    if (!Array.isArray(msg.fills) || this.lastOrderId === '') return;
    for (const f of msg.fills) {
      if (!isRecord(f) || f.client_id !== this.lastOrderId) continue;
      if (f.status === 'rejected' && f.reason !== 'warmup') {
        this.lastTradeSeq = -1000;
        // A rejected exit also should not leave a cooldown running for a
        // position we still hold; exits are re-decided next bar anyway.
        if (this.qtyRaw > 0n) this.cooldownUntilSeq = Math.min(this.cooldownUntilSeq, -1);
      }
      this.lastOrderId = '';
    }
  }

  // ------------------------------------------------------------- signals

  /**
   * The entry gate: trend up on two horizons, fast EMA still rising,
   * momentum not negative, RSI confirming but not exhausted, and
   * volatility inside a tradeable band. The required EMA spread widens
   * with the fee so a signal that cannot clear round-trip costs (fee +
   * slippage + impact) never opens a position.
   */
  private entrySignal(): boolean {
    const ind = this.ind;
    if (ind.bars < MIN_BARS_TO_ENTER) return false;
    const close = ind.close;
    const minSpread = 0.0004 + (this.feeBps / 10000) * 0.5;
    if (!(ind.emaFast > ind.emaSlow * (1 + minSpread))) return false;
    if (!(close > ind.emaSlow)) return false;
    if (!(close >= ind.emaLong * 0.995)) return false;
    if (!(ind.fastSlope > 0)) return false;
    if (!(ind.momentum24 > -0.005 || close > ind.emaLong)) return false;
    if (ind.rsi < 48 || ind.rsi > 78) return false;
    if (ind.atrPct < 0.0008 || ind.atrPct > ENTRY_ATR_MAX) return false;
    return true;
  }

  /**
   * Volatility-targeted exposure in [0, MAX_EXPOSURE]: full size when the
   * hourly ATR is at or below target, shrinking with the square root of
   * excess volatility (a linear cut would abandon every lively uptrend),
   * then scaled by trend strength and trimmed when RSI is stretched or
   * realized vol runs hotter than ATR suggests.
   */
  private targetExposure(): number {
    const ind = this.ind;
    const volScale = Math.sqrt(TARGET_ATR_PCT / Math.max(ind.atrPct, 0.002));
    let target = clamp(0.94 * volScale, MIN_EXPOSURE, MAX_EXPOSURE);

    const spread = ind.close > 0 ? (ind.emaFast - ind.emaSlow) / ind.close : 0;
    const strength = clamp(0.84 + spread * 16 + ind.momentum24 * 1.1, 0.62, 1);
    target *= strength;

    if (ind.rsi > 75) target *= 0.85;
    if (ind.atrPct > 0.02) target *= 0.62;
    if (ind.realizedVol > 0.012) target *= 0.78;

    const cap = Math.min(MAX_EXPOSURE, Math.max(0, this.maxWeight - 0.005));
    return clamp(target, 0, cap);
  }

  // -------------------------------------------------------------- exits

  /**
   * Hard stop, chandelier trailing stop, and the two-bar trend break.
   * Any of them sells the whole position and starts a cooldown; repeated
   * stop-outs inside 48 bars double the lockout, because that pattern is
   * chop, and chop is where trend bots pay their fees.
   */
  private exitCheck(seq: number, close: number): Order | null {
    const ind = this.ind;

    if (this.avgCost > 0) {
      const stopDist = clamp(
        Math.max(HARD_STOP_MIN, HARD_STOP_ATR_MULT * (this.entryAtrPct || ind.atrPct)),
        HARD_STOP_MIN,
        HARD_STOP_MAX,
      );
      if (close < this.avgCost * (1 - stopDist)) {
        return this.sellAll(seq, COOLDOWN_HARD, true);
      }
    }

    if (this.peakClose > 0 && (this.avgCost <= 0 || this.peakClose > this.avgCost * 1.005)) {
      const trailDist = Math.max(TRAIL_ATR_MULT * ind.atr, this.peakClose * TRAIL_MIN_PCT);
      if (close < this.peakClose - trailDist) {
        return this.sellAll(seq, COOLDOWN_STOP, true);
      }
    }

    if (ind.emaFast < ind.emaSlow && close < ind.emaSlow) {
      this.weakTrendCount += 1;
    } else {
      this.weakTrendCount = 0;
    }
    if (this.weakTrendCount >= 2) {
      this.weakTrendCount = 0;
      return this.sellAll(seq, COOLDOWN_TREND, false);
    }
    return null;
  }

  private sellAll(seq: number, cooldown: number, isStopOut: boolean): Order {
    let lockout = cooldown;
    if (isStopOut) {
      this.stopOutSeqs = this.stopOutSeqs.filter((s) => seq - s <= 48);
      this.stopOutSeqs.push(seq);
      if (this.stopOutSeqs.length >= 2) lockout = cooldown * 2;
    }
    this.cooldownUntilSeq = seq + lockout;
    this.confirmCount = 0;
    return this.makeSell(seq, 1, EXIT_SLIPPAGE_BPS);
  }

  // ------------------------------------------------------- position care

  /**
   * While long and no exit fired: one partial take-profit into strength,
   * an emergency cut if volatility explodes, otherwise drift toward the
   * volatility target only when the gap clears the hysteresis band and
   * enough bars have passed since the last trade — rebalancing on every
   * wiggle is a fee donation, not risk management.
   */
  private manageLong(seq: number, close: number, exposure: number): Order[] {
    const ind = this.ind;
    const gain = this.avgCost > 0 ? close / this.avgCost - 1 : 0;

    if (!this.trimmed) {
      const trimAt = Math.max(TRIM_GAIN_MIN, 4.5 * ind.atrPct);
      if (gain >= trimAt || (ind.rsi >= 82 && gain >= 0.025)) {
        this.trimmed = true;
        return [this.makeSell(seq, TRIM_FRACTION, BUY_SLIPPAGE_BPS)];
      }
    }

    if (ind.atrPct >= VOL_CUT_ATR && exposure > VOL_CUT_TARGET + 0.05) {
      if (seq - this.lastTradeSeq >= 3) {
        const keep = VOL_CUT_TARGET / exposure;
        return [this.makeSell(seq, clamp(1 - keep, 0.05, 0.95), EXIT_SLIPPAGE_BPS)];
      }
      return [];
    }

    if (seq - this.lastTradeSeq < MIN_TRADE_GAP) return [];
    // Adds need the trend intact, but not the full entry gate: a dip that
    // cools RSI below the entry band while price holds above the slow EMA
    // is precisely where topping exposure back up is cheapest. A broken
    // trend (fast under slow, or price under slow) only ever holds/trims.
    const trendIntact = ind.emaFast > ind.emaSlow && close > ind.emaSlow;

    const target = this.targetExposure();
    const delta = target - exposure;
    if (delta >= REBALANCE_BAND && (trendIntact || this.entrySignal())) {
      const order = this.makeBuy(seq, delta);
      return order === null ? [] : [order];
    }
    if (delta <= -REBALANCE_BAND && exposure > 0) {
      const fraction = clamp(-delta / exposure, 0.05, 0.95);
      return [this.makeSell(seq, fraction, BUY_SLIPPAGE_BPS)];
    }
    return [];
  }

  // -------------------------------------------------------------- entry

  /**
   * Flat: respect the post-exit cooldown, then require CONFIRM_BARS
   * consecutive entry-signal bars before buying — a single green hour
   * after a stop-out is exactly the whipsaw this bot refuses to chase.
   * The first buy goes straight to the volatility target (the forward
   * window is short; scaling in over days would miss it).
   */
  private maybeEnter(seq: number, _close: number, _exposure: number): Order[] {
    if (seq <= this.cooldownUntilSeq) {
      this.confirmCount = 0;
      return [];
    }
    if (!this.entrySignal()) {
      this.confirmCount = 0;
      return [];
    }
    this.confirmCount += 1;
    if (this.confirmCount < CONFIRM_BARS) return [];

    const target = this.targetExposure();
    if (target < MIN_EXPOSURE) return [];
    const order = this.makeBuy(seq, target);
    if (order === null) return [];
    this.confirmCount = 0;
    return [order];
  }

  // ------------------------------------------------------------ orders

  /**
   * Buy `deltaExposure` of equity, capped by cash on hand (with a small
   * buffer for the fee, which the notional already includes), by the
   * max-weight cap room, and floored to whole quote units. Returns null
   * when the result would be dust below the minimum notional.
   */
  private makeBuy(seq: number, deltaExposure: number): Order | null {
    if (this.cfg === null) return null;
    const close = this.ind.close;
    const posValue = this.qtyUnits * close;
    const weightRoom = Math.max(0, this.maxWeight * this.equity - posValue);
    let spend = Math.min(deltaExposure * this.equity, this.cash * 0.995, weightRoom);
    if (!Number.isFinite(spend) || spend <= 0) return null;
    if (spend < Math.max(this.minNotional, this.equity * 0.01)) return null;

    const raw = BigInt(Math.floor(spend * 10 ** this.quoteScale));
    if (raw <= 0n) return null;
    spend = Number(raw) / 10 ** this.quoteScale;
    if (spend < this.minNotional) return null;

    this.lastTradeSeq = seq;
    this.lastOrderId = `t${seq}`;
    return {
      side: 'buy',
      client_id: this.lastOrderId,
      symbol: this.cfg.symbol,
      notional_quote_units: raw.toString(),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    };
  }

  /** Sell a fraction (0, 1] of the held quantity, in raw qty units. */
  private makeSell(seq: number, fraction: number, slippageBps: number): Order {
    const symbol = this.cfg === null ? 'SOL' : this.cfg.symbol;
    let qty = this.qtyRaw;
    if (fraction < 1) {
      qty = (this.qtyRaw * BigInt(Math.round(clamp(fraction, 0, 1) * 10000))) / 10000n;
      if (qty <= 0n) qty = this.qtyRaw > 0n ? 1n : 0n;
      if (qty > this.qtyRaw) qty = this.qtyRaw;
    }
    this.lastTradeSeq = seq;
    this.lastOrderId = `t${seq}`;
    return {
      side: 'sell',
      client_id: this.lastOrderId,
      symbol,
      qty: qty.toString(),
      max_slippage_bps: slippageBps,
    };
  }
}

// ------------------------------------------------------------------ wire loop
// One reply per batch line, echoing its seq, written and flushed before
// the next line is read. Hello needs no reply; done ends the run with
// exit 0, as does EOF. Anything unparseable is skipped rather than
// crashing — a dead bot scores its cash, a live one can still trade.

async function main(): Promise<void> {
  const bot = new Tideglass();
  let lastSeq = -1;
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });

  for await (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    let msg: unknown;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      continue; // malformed line: no seq to echo, nothing safe to send
    }
    if (!isRecord(msg)) continue;

    if (msg.type === 'hello') {
      bot.onHello(msg);
      continue;
    }
    if (msg.type === 'done') break;
    if (msg.type !== 'batch') continue;

    const seq =
      typeof msg.seq === 'number' && Number.isSafeInteger(msg.seq) && msg.seq >= 0
        ? msg.seq
        : lastSeq + 1;
    lastSeq = seq;

    let orders: Order[] = [];
    try {
      orders = bot.onBatch(msg, seq);
    } catch {
      orders = []; // never let a strategy bug break the reply cadence
    }
    const reply = JSON.stringify({ type: 'reply', seq, orders });
    const flushed = process.stdout.write(`${reply}\n`);
    if (!flushed) {
      await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
    }
  }
  lines.close();
}

main().then(
  () => {
    process.exitCode = 0;
  },
  () => {
    // The loop above already swallows per-line failures; reaching here
    // means stdin itself broke. Exit clean rather than hang the harness.
    process.exitCode = 0;
  },
);
