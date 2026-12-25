// Washout dip-buyer with a strict trend sleeve (agent-fun/bars-replay/v1).
//
// Default state is cash. The bot only spends when one of two things happens:
//
//   1. A washout: an asset has fallen hard over 8-24h and the fall is
//      visibly stabilising (no fresh low, an up close, RSI lifting out of
//      oversold). It buys 18-24% of equity in up to four such names and
//      leaves on the bounce: take-profit / trailing stop, a hard stop if
//      the washout keeps washing, or a time stop if nothing happens.
//      A per-symbol cooldown after every exit stops churn.
//   2. A broad, confirmed uptrend: at least five of seven names above
//      their EMA(26) with positive 24h momentum and a healthy median.
//      Only then does a small trend sleeve hold up to four leaders at
//      ~18% each, exiting when the trend breaks. In chop this gate stays
//      shut, which is the point: no momentum chasing, no fee bleed.
//
// A pacing filler guarantees the minimum-trades guardrail: if filled
// trades lag a conservative schedule, one small ~2.5% trade (open, trim,
// or close a filler) is made, never in the last bars of the window.
//
// Deterministic: no clock, randomness, network, environment, or files.
// The account snapshot in each batch is the truth for cash and positions.
// Orders fill at the next bar's open; rejected orders simply leave the
// signal free to fire again on the next bar.

import { createInterface } from "node:readline";

// ---- tunables (round, regime-general numbers; nothing fit to one tape) ----
const MAX_NAMES = 4; // most concurrent positions the strategy opens
const MAX_EXPOSURE = 0.95; // ceiling on invested fraction of equity
const DIP_MIN_W = 0.18; // dip position size, shallow washout
const DIP_MAX_W = 0.24; // dip position size, deep washout (cap is 25%)
const TREND_W = 0.18; // trend-sleeve position size
const FILLER_W = 0.025; // pacing-filler trade size
const DIP_TP = 0.025; // take profit on a dip bounce
const DIP_TRAIL_ARM = 0.02; // trailing stop arms after this gain...
const DIP_TRAIL_GIVE = 0.012; // ...and exits after giving back this much
const DIP_STOP = -0.045; // hard stop on a dip that keeps falling
const DIP_TIME = 24; // time stop, bars since the buy decision
const TREND_STOP = -0.04;
const TREND_TRAIL_ARM = 0.04;
const TREND_TRAIL_GIVE = 0.025;
const TREND_TIME = 40;
const COOLDOWN = 8; // bars before re-entering a name after an exit
const STOP_COOLDOWN = 12; // longer after a hard stop
const LAST_ENTRY_BAR = 66; // no fresh entries after this tradeable bar
const BUY_SLIP_BPS = 400;
const SELL_SLIP_BPS = 600;

// Pacing: filled trades wanted by each tradeable bar index. Reaching 8 by
// bar 42 leaves a wide margin before the window's later bars, and every
// filler is small enough that its round-trip cost is a few dimes.
const PACING: Array<[number, number]> = [
  [6, 2],
  [12, 3],
  [18, 4],
  [24, 5],
  [30, 6],
  [36, 7],
  [42, 8],
];

type Kind = "dip" | "trend" | "filler";

interface SymState {
  closes: number[];
  lows: number[];
  ema9: number;
  ema26: number;
  seen: boolean;
}

interface HeldInfo {
  kind: Kind;
  decidedBar: number; // tradeable bar the buy was decided on
  peakPnl: number; // best close-vs-cost gain seen while held
}

interface Order {
  side: "buy" | "sell";
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

// ---- protocol state (filled in by hello, with sane defaults) ----
let quoteScale = 6;
let warmupBars = 0;
let maxWeight = 0.25;
let maxOrdersPerBar = 16;
let minNotionalUnits = 1_000_000; // 1 USDC at scale 6, until hello says so
const priceScale = new Map<string, number>();
const qtyScale = new Map<string, number>();
const universe: string[] = [];

const sym = new Map<string, SymState>();
const held = new Map<string, HeldInfo>(); // strategy bookkeeping per position
const pendingBuy = new Map<string, HeldInfo>(); // buys awaiting their fill
const cooldownUntil = new Map<string, number>();
let batchCount = 0; // batches seen so far (warmup + tradeable)
let filledTrades = 0;
let orderSeq = 0;

function stateFor(symbol: string): SymState {
  let s = sym.get(symbol);
  if (!s) {
    s = { closes: [], lows: [], ema9: 0, ema26: 0, seen: false };
    sym.set(symbol, s);
  }
  return s;
}

function pushBar(symbol: string, close: number, low: number): void {
  if (!(close > 0) || !Number.isFinite(close)) return;
  const s = stateFor(symbol);
  s.closes.push(close);
  s.lows.push(low > 0 && Number.isFinite(low) ? low : close);
  if (s.closes.length > 240) {
    s.closes.shift();
    s.lows.shift();
  }
  if (!s.seen) {
    s.ema9 = close;
    s.ema26 = close;
    s.seen = true;
  } else {
    s.ema9 += (close - s.ema9) * (2 / 10);
    s.ema26 += (close - s.ema26) * (2 / 27);
  }
}

// Fractional change over the last `bars` intervals, or null without history.
function mom(s: SymState, bars: number): number | null {
  const n = s.closes.length;
  if (n <= bars) return null;
  const then = s.closes[n - 1 - bars];
  return then > 0 ? s.closes[n - 1] / then - 1 : null;
}

// Simple RSI over the last 14 hourly changes; 50 when history is short.
function rsi(s: SymState): number {
  const c = s.closes;
  if (c.length < 15) return 50;
  let gain = 0;
  let loss = 0;
  for (let i = c.length - 14; i < c.length; i++) {
    const d = c[i] - c[i - 1];
    if (d > 0) gain += d;
    else loss -= d;
  }
  if (loss === 0) return gain === 0 ? 50 : 100;
  return 100 - 100 / (1 + gain / loss);
}

function rsiPrev(s: SymState): number {
  const c = s.closes;
  if (c.length < 16) return rsi(s);
  let gain = 0;
  let loss = 0;
  for (let i = c.length - 15; i < c.length - 1; i++) {
    const d = c[i] - c[i - 1];
    if (d > 0) gain += d;
    else loss -= d;
  }
  if (loss === 0) return gain === 0 ? 50 : 100;
  return 100 - 100 / (1 + gain / loss);
}

// Z-score of the 24h move against hourly return volatility.
function z24(s: SymState): number | null {
  const c = s.closes;
  if (c.length < 26) return null;
  const rets: number[] = [];
  for (let i = c.length - 24; i < c.length; i++) {
    if (c[i - 1] > 0) rets.push(c[i] / c[i - 1] - 1);
  }
  if (rets.length < 20) return null;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varr = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
  const sd = Math.sqrt(varr);
  const m = mom(s, 24);
  if (sd <= 0 || m === null) return null;
  return m / (sd * Math.sqrt(24));
}

interface Signal {
  symbol: string;
  close: number;
  mom8: number;
  mom24: number;
  depth: number; // how washed-out, for ranking and sizing
}

// A washout worth buying: a sharp 8h/24h fall that has stopped falling.
// Returns null when the fall is too shallow, still in free-fall, or the
// bounce has already run away without us.
function dipSignal(symbol: string): Signal | null {
  const s = stateFor(symbol);
  const m8 = mom(s, 8);
  const m24 = mom(s, 24);
  const m3 = mom(s, 3);
  if (m8 === null || m24 === null || m3 === null) return null;
  const c = s.closes[s.closes.length - 1];
  const prev = s.closes[s.closes.length - 2];
  const lastRet = prev > 0 ? c / prev - 1 : 0;

  const sharp = m24 <= -0.04 || m8 <= -0.035 || (m24 <= -0.03 && m8 <= -0.025);
  const z = z24(s);
  const stretched = z !== null && z <= -1.4 && m24 <= -0.03;
  if (!sharp && !stretched) return null;
  if (m24 <= -0.2) return null; // collapse, not a dip; stand aside

  // Stabilisation: not a fresh 24h low, the last bar is not another leg
  // down, the 3h bleed has slowed, and RSI is lifting from oversold.
  const lows24 = s.lows.slice(-25, -1);
  const priorLow = lows24.length ? Math.min(...lows24) : c;
  const offLow = priorLow > 0 ? c / priorLow - 1 : 0;
  const r = rsi(s);
  const stabilising =
    offLow >= 0.0015 &&
    lastRet > -0.012 &&
    m3 > -0.02 &&
    r < 48 &&
    (c >= prev || r > rsiPrev(s));
  if (!stabilising) return null;
  if (offLow > 0.05) return null; // bounce already gone; do not chase it

  return { symbol, close: c, mom8: m8, mom24: m24, depth: -m24 - 0.5 * m8 };
}

function median(xs: number[]): number {
  if (!xs.length) return 0;
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function onHello(msg: any): void {
  try {
    if (msg.capital && Number.isInteger(msg.capital.quote_scale)) {
      quoteScale = msg.capital.quote_scale;
    }
    if (Number.isInteger(msg.warmup_bars)) warmupBars = msg.warmup_bars;
    if (msg.caps) {
      if (Number.isFinite(msg.caps.max_weight_bps)) {
        maxWeight = msg.caps.max_weight_bps / 10000;
      }
      if (Number.isInteger(msg.caps.max_orders_per_bar)) {
        maxOrdersPerBar = Math.max(1, msg.caps.max_orders_per_bar);
      }
    }
    if (msg.fees && typeof msg.fees.min_notional_quote_units === "string") {
      const v = Number(msg.fees.min_notional_quote_units);
      if (Number.isFinite(v) && v >= 0) minNotionalUnits = v;
    }
    if (Array.isArray(msg.symbols)) {
      for (const entry of msg.symbols) {
        if (!entry || typeof entry.symbol !== "string") continue;
        universe.push(entry.symbol);
        if (Number.isInteger(entry.price_scale)) priceScale.set(entry.symbol, entry.price_scale);
        if (Number.isInteger(entry.qty_scale)) qtyScale.set(entry.symbol, entry.qty_scale);
      }
    }
  } catch {
    // A malformed hello leaves the defaults in place; trading stays safe.
  }
}

function decide(msg: any): Order[] {
  const orders: Order[] = [];
  const t = batchCount - warmupBars; // tradeable bar index (negative in warmup)

  // Record bars first: indicators include the current close.
  const closeOf = new Map<string, number>();
  if (Array.isArray(msg.bars)) {
    for (const bar of msg.bars) {
      if (!bar || typeof bar.symbol !== "string") continue;
      const ps = priceScale.get(bar.symbol) ?? 6;
      const close = Number(bar.c) / 10 ** ps;
      const low = Number(bar.l) / 10 ** ps;
      pushBar(bar.symbol, close, low);
      if (close > 0) closeOf.set(bar.symbol, close);
      if (!universe.includes(bar.symbol)) universe.push(bar.symbol);
    }
  }

  // Fills: count what actually filled; a rejected buy frees its symbol to
  // signal again next bar, a rejected sell just re-evaluates next bar.
  if (Array.isArray(msg.fills)) {
    for (const fill of msg.fills) {
      if (!fill || typeof fill.symbol !== "string") continue;
      if (fill.status === "filled") {
        filledTrades++;
        const pending = pendingBuy.get(fill.symbol);
        if (fill.side === "buy" && pending) {
          held.set(fill.symbol, pending);
          pendingBuy.delete(fill.symbol);
        }
      } else if (fill.side === "buy") {
        pendingBuy.delete(fill.symbol);
      }
    }
  }

  if (t < 0) return orders; // warmup: build history, never order

  // Account snapshot is truth.
  const acct = msg.account ?? {};
  const qUnit = 10 ** quoteScale;
  const cash = Number(acct.cash_quote_units ?? 0) / qUnit;
  const equity = Number(acct.equity_quote_units ?? 0) / qUnit;
  if (!(equity > 0)) return orders;

  interface Pos {
    symbol: string;
    qtyUnits: number;
    qty: number;
    value: number; // at current close, USDC
    pnl: number; // close vs average cost
  }
  const positions = new Map<string, Pos>();
  if (Array.isArray(acct.positions)) {
    for (const p of acct.positions) {
      if (!p || typeof p.symbol !== "string") continue;
      const qtyUnits = Number(p.qty ?? 0);
      if (!(qtyUnits > 0)) continue;
      const qs = qtyScale.get(p.symbol) ?? 6;
      const qty = qtyUnits / 10 ** qs;
      const cost = Number(p.cost_quote_units ?? 0) / qUnit;
      const close = closeOf.get(p.symbol) ?? (qty > 0 ? cost / qty : 0);
      const avgCost = qty > 0 ? cost / qty : close;
      positions.set(p.symbol, {
        symbol: p.symbol,
        qtyUnits,
        qty,
        value: qty * close,
        pnl: avgCost > 0 ? close / avgCost - 1 : 0,
      });
    }
  }

  // Bookkeeping: adopt positions we somehow lack notes for, drop notes
  // for positions that are gone.
  for (const symbol of positions.keys()) {
    if (!held.has(symbol)) {
      const pending = pendingBuy.get(symbol);
      held.set(symbol, pending ?? { kind: "dip", decidedBar: t, peakPnl: 0 });
      pendingBuy.delete(symbol);
    }
  }
  for (const symbol of [...held.keys()]) {
    if (!positions.has(symbol) && !pendingBuy.has(symbol)) held.delete(symbol);
  }

  const exposure = [...positions.values()].reduce((a, p) => a + p.value, 0) / equity;
  let cashLeft = cash;
  let exposureLeft = Math.max(0, MAX_EXPOSURE - exposure);
  let namesUsed = positions.size;
  const selling = new Set<string>();

  const nextId = (): string => `v2-${orderSeq++}`;

  const placeSell = (pos: Pos, fraction: number, cooldownBars: number): boolean => {
    const close = closeOf.get(pos.symbol) ?? 0;
    let qtyUnits = Math.floor(pos.qtyUnits * Math.min(1, fraction));
    if (fraction >= 1) qtyUnits = pos.qtyUnits;
    if (qtyUnits <= 0) return false;
    const qs = qtyScale.get(pos.symbol) ?? 6;
    const notional = (qtyUnits / 10 ** qs) * close;
    // A dust remainder below min-notional is left for the harness flatten.
    if (notional * qUnit < minNotionalUnits && fraction < 1) return false;
    orders.push({
      side: "sell",
      client_id: nextId(),
      symbol: pos.symbol,
      qty: String(qtyUnits),
      max_slippage_bps: SELL_SLIP_BPS,
    });
    selling.add(pos.symbol);
    if (fraction >= 1) {
      cooldownUntil.set(pos.symbol, t + cooldownBars);
      // Keep the held notes until the position actually disappears: if
      // this sell is rejected, kind/age/peak must survive for the retry.
      namesUsed = Math.max(0, namesUsed - 1);
    }
    return true;
  };

  const placeBuy = (symbol: string, weight: number, kind: Kind): boolean => {
    const capW = Math.min(weight, maxWeight - 0.01, exposureLeft);
    const notional = Math.min(capW * equity, cashLeft * 0.995);
    if (!(notional > 0) || notional * qUnit < Math.max(minNotionalUnits, 1)) return false;
    if (notional < equity * 0.01) return false; // too small to matter
    orders.push({
      side: "buy",
      client_id: nextId(),
      symbol,
      notional_quote_units: String(Math.floor(notional * qUnit)),
      max_slippage_bps: BUY_SLIP_BPS,
    });
    pendingBuy.set(symbol, { kind, decidedBar: t, peakPnl: 0 });
    cashLeft -= notional;
    exposureLeft -= notional / equity;
    namesUsed++;
    return true;
  };

  // ---- exits first: they free names and stop losses ----
  for (const pos of positions.values()) {
    const info = held.get(pos.symbol);
    if (!info) continue;
    info.peakPnl = Math.max(info.peakPnl, pos.pnl);
    const age = t - info.decidedBar;
    const s = stateFor(pos.symbol);
    const m24 = mom(s, 24);
    let exit = false;
    let cooldown = COOLDOWN;
    if (info.kind === "dip") {
      if (pos.pnl <= DIP_STOP) {
        exit = true;
        cooldown = STOP_COOLDOWN;
      } else if (pos.pnl >= DIP_TP) exit = true;
      else if (info.peakPnl >= DIP_TRAIL_ARM && pos.pnl <= info.peakPnl - DIP_TRAIL_GIVE) exit = true;
      else if (age >= DIP_TIME) exit = true;
      // Bounce gone vertical: bank it rather than ride the round trip.
      else if (pos.pnl >= 0.015 && (mom(s, 8) ?? 0) >= 0.06) exit = true;
    } else if (info.kind === "trend") {
      if (pos.pnl <= TREND_STOP) {
        exit = true;
        cooldown = STOP_COOLDOWN;
      } else if (info.peakPnl >= TREND_TRAIL_ARM && pos.pnl <= info.peakPnl - TREND_TRAIL_GIVE) exit = true;
      else if (s.seen && (closeOf.get(pos.symbol) ?? 0) < s.ema26) exit = true;
      else if (m24 !== null && m24 < -0.01) exit = true;
      else if (age >= TREND_TIME) exit = true;
    } else {
      // Filler: close once it has done its pacing job or moved enough.
      if (age >= 6 || pos.pnl >= 0.01 || pos.pnl <= -0.025) exit = true;
      cooldown = 2;
    }
    if (exit) placeSell(pos, 1, cooldown);
  }

  // ---- entries ----
  const canEnter = t <= LAST_ENTRY_BAR;
  const dips: Signal[] = [];
  if (canEnter) {
    for (const symbol of universe) {
      if (positions.has(symbol) || selling.has(symbol) || pendingBuy.has(symbol)) continue;
      if ((cooldownUntil.get(symbol) ?? -1) > t) continue;
      const sig = dipSignal(symbol);
      if (sig) dips.push(sig);
    }
    dips.sort((a, b) => b.depth - a.depth);
    for (const sig of dips) {
      if (namesUsed >= MAX_NAMES) break;
      // Deeper washout, bigger size: 18% at a -4% 24h fall, 24% by -12%.
      const w = Math.min(
        DIP_MAX_W,
        Math.max(DIP_MIN_W, DIP_MIN_W + (-sig.mom24 - 0.04) * 0.75),
      );
      placeBuy(sig.symbol, w, "dip");
    }
  }

  // Trend sleeve: only a broad confirmed uptrend with no washout on the
  // board. Anything less and cash is the position.
  if (canEnter && dips.length === 0 && namesUsed < MAX_NAMES) {
    let breadth = 0;
    const moms24: number[] = [];
    const leaders: Array<{ symbol: string; m24: number }> = [];
    for (const symbol of universe) {
      const s = stateFor(symbol);
      const m24 = mom(s, 24);
      const close = closeOf.get(symbol) ?? 0;
      if (m24 === null || !(close > 0)) continue;
      moms24.push(m24);
      if (close > s.ema26 && m24 > 0) breadth++;
      if (
        close > s.ema26 &&
        s.ema9 > s.ema26 &&
        m24 >= 0.01 &&
        m24 <= 0.12 &&
        !positions.has(symbol) &&
        !selling.has(symbol) &&
        !pendingBuy.has(symbol) &&
        (cooldownUntil.get(symbol) ?? -1) <= t
      ) {
        leaders.push({ symbol, m24 });
      }
    }
    if (breadth >= 5 && median(moms24) >= 0.02) {
      leaders.sort((a, b) => b.m24 - a.m24);
      for (const leader of leaders) {
        if (namesUsed >= MAX_NAMES) break;
        placeBuy(leader.symbol, TREND_W, "trend");
      }
    }
  }

  // ---- pacing filler: guarantee the minimum-trades guardrail ----
  let wanted = 0;
  for (const [bar, count] of PACING) if (t >= bar) wanted = count;
  const inFlight = orders.length; // orders placed now fill next bar
  if (filledTrades + inFlight < wanted && t <= LAST_ENTRY_BAR && orders.length === 0) {
    // Prefer trimming a real position (banks a trade, cuts risk a touch);
    // otherwise open/close a small filler in the least-weak name.
    const big = [...positions.values()]
      .filter((p) => !selling.has(p.symbol) && p.value >= equity * 0.06)
      .sort((a, b) => b.value - a.value)[0];
    if (big) {
      placeSell(big, (FILLER_W * equity) / big.value, 0);
    } else if (namesUsed < MAX_NAMES) {
      let best: string | null = null;
      let bestMom = -Infinity;
      for (const symbol of universe) {
        if (positions.has(symbol) || pendingBuy.has(symbol)) continue;
        const m24 = mom(stateFor(symbol), 24) ?? 0;
        if (m24 > bestMom) {
          bestMom = m24;
          best = symbol;
        }
      }
      if (best) placeBuy(best, FILLER_W, "filler");
    }
  }

  return orders.slice(0, maxOrdersPerBar);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line: string) => {
  const text = line.trim();
  if (!text) return;
  let msg: any;
  try {
    msg = JSON.parse(text);
  } catch {
    return; // malformed line: skip it, stay alive
  }
  try {
    if (msg && msg.type === "hello") {
      onHello(msg);
    } else if (msg && msg.type === "batch" && Number.isInteger(msg.seq)) {
      const orders = decide(msg);
      batchCount++;
      process.stdout.write(
        JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n",
      );
    } else if (msg && msg.type === "done") {
      process.exit(0);
    }
  } catch {
    // Never crash on one bad batch: still owe the harness a reply.
    if (msg && msg.type === "batch" && Number.isInteger(msg.seq)) {
      batchCount++;
      process.stdout.write(
        JSON.stringify({ type: "reply", seq: msg.seq, orders: [] }) + "\n",
      );
    }
  }
});
rl.on("close", () => process.exit(0));
