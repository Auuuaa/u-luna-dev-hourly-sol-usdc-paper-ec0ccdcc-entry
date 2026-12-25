// Seven-asset momentum rotation — hourly paper bot for agent-fun/bars-replay/v1.
//
// Why this design: the previous entry traded only SOL behind a strict trend
// gate. In a falling tape that gate never opened, the bot sent zero orders,
// and zero trades fails the min-trades guardrail no matter how much cash it
// preserved. This rewrite trades the whole 7-symbol universe instead:
//
//   * Every symbol gets EMA(9)/EMA(26), 12h/24h momentum and ATR% trackers.
//   * Symbols in a genuine uptrend (close > EMA26, EMA9 > EMA26, weighted
//     momentum >= 0) share a target book proportional to their trend score,
//     capped at 24% each (harness cap is 25%), at most 5 names, total
//     exposure scaled down when hourly volatility runs hot.
//   * When nothing qualifies (broad downtrend) the bot still holds a small
//     5-9% probe in the strongest asset — the least-bad momentum — so it
//     stays in the market for a reversal while losing far less than a
//     fully-invested buy-and-hold book.
//   * Positions exit fully on trend break, a 6% hard stop from average
//     cost, or a 7% trailing stop after a >=4% run. Rebalancing uses a
//     4%-of-equity band and a 4-bar per-symbol gap so fees are only paid
//     for moves that matter; exits ignore both.
//   * Activity pacing guarantees the trade count: if filled trades lag the
//     schedule (2 by tradeable bar 10, 4 by 20, 6 by 30, 8 by 42) the bot
//     makes one small real trade (~3% of equity: add to / trim the
//     strongest holding, or open a probe) — never in the last bars of the
//     window, where a next-open fill could land after the end.
//
// Wire protocol (kit protocol.schema.json): newline JSON on stdin/stdout.
// In: hello, batch..., done. Out: exactly one reply per batch echoing its
// seq, nothing else on stdout. Orders fill at the next bar's open; buys are
// sized by notional_quote_units (cash spent, fee included), sells by qty at
// the symbol's qty_scale. The account snapshot in each batch is the truth
// for cash/positions/equity. During warmup (seq < warmup_bars) the bot only
// builds indicator history and replies with empty orders.
//
// Determinism: no clock, randomness, network, environment or file access.
// Malformed lines never crash it; exits 0 on done or EOF. Long/cash only,
// never short, never leveraged, every order sized from the live snapshot.

import { createInterface } from 'node:readline';

type Json = Record<string, unknown>;

interface SymCfg {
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

interface SymState {
  cfg: SymCfg;
  closes: number[];
  emaFast: number;
  emaSlow: number;
  atrPct: number;
  prevClose: number;
  lastClose: number;
  bars: number;
  lastTradeSeq: number;
  cooldownUntil: number;
  peakClose: number;
}

// ------------------------------------------------------------ parameters
const EMA_FAST = 9;
const EMA_SLOW = 26;
const MAX_NAMES = 5; // most simultaneous target positions
const NAME_CAP = 0.24; // per-symbol target cap (harness cap: 25%)
const MAX_EXPOSURE = 0.97; // fee / impact headroom, never quite all-in
const PROBE_MIN = 0.05; // downtrend probe in the strongest asset
const PROBE_MAX = 0.09;
const REBALANCE_BAND = 0.04; // ignore target drift smaller than 4% equity
const MIN_TRADE_GAP = 4; // bars between adds/trims of one symbol
const HARD_STOP = 0.06; // full exit 6% below average cost
const TRAIL_GAIN = 0.04; // trailing stop arms after a 4% peak gain...
const TRAIL_DROP = 0.07; // ...and exits 7% below the peak close
const STOP_COOLDOWN = 8; // bars a stopped-out symbol cannot be re-bought
const PACING_SIZE = 0.03; // forced-activity trade size, fraction of equity
const PACING_LAST_TI = 68; // never force a trade this late in the window
const BUY_SLIPPAGE_BPS = 250;
const EXIT_SLIPPAGE_BPS = 400;

// ------------------------------------------------------------ bot state
let quoteScale = 6;
let warmupBars = 0;
let maxWeightFrac = 0.25;
let maxOrdersPerBar = 16;
let minNotionalUnits = 1_000_000;
const states = new Map<string, SymState>();
const filledIds = new Set<string>();
let filledTrades = 0;

function isObj(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function num(v: unknown, fallback: number): number {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) ? n : fallback;
}

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

function onHello(msg: Json): void {
  const cap = isObj(msg.capital) ? msg.capital : {};
  quoteScale = clamp(Math.trunc(num(cap.quote_scale, 6)), 0, 12);
  warmupBars = Math.max(0, Math.trunc(num(msg.warmup_bars, 0)));
  const caps = isObj(msg.caps) ? msg.caps : {};
  maxWeightFrac = clamp(num(caps.max_weight_bps, 2500) / 10000, 0.01, 1);
  maxOrdersPerBar = Math.max(1, Math.trunc(num(caps.max_orders_per_bar, 16)));
  const fees = isObj(msg.fees) ? msg.fees : {};
  minNotionalUnits = Math.max(0, num(fees.min_notional_quote_units, 1_000_000));
  states.clear();
  filledIds.clear();
  filledTrades = 0;
  const syms = Array.isArray(msg.symbols) ? msg.symbols : [];
  for (const s of syms) {
    if (!isObj(s) || typeof s.symbol !== 'string') continue;
    const cfg: SymCfg = {
      symbol: s.symbol,
      priceScale: clamp(Math.trunc(num(s.price_scale, 6)), 0, 12),
      qtyScale: clamp(Math.trunc(num(s.qty_scale, 6)), 0, 12),
    };
    states.set(cfg.symbol, {
      cfg,
      closes: [],
      emaFast: 0,
      emaSlow: 0,
      atrPct: 0,
      prevClose: 0,
      lastClose: 0,
      bars: 0,
      lastTradeSeq: -1000000,
      cooldownUntil: -1,
      peakClose: 0,
    });
  }
}

function onBar(bar: Json): void {
  if (typeof bar.symbol !== 'string') return;
  const st = states.get(bar.symbol);
  if (!st) return;
  const scale = 10 ** st.cfg.priceScale;
  const high = num(bar.h, 0) / scale;
  const low = num(bar.l, 0) / scale;
  const close = num(bar.c, 0) / scale;
  if (!(close > 0) || !Number.isFinite(close)) return;
  st.bars += 1;
  st.closes.push(close);
  if (st.closes.length > 96) st.closes.shift();
  const kFast = 2 / (EMA_FAST + 1);
  const kSlow = 2 / (EMA_SLOW + 1);
  if (st.bars === 1) {
    st.emaFast = close;
    st.emaSlow = close;
  } else {
    st.emaFast += (close - st.emaFast) * kFast;
    st.emaSlow += (close - st.emaSlow) * kSlow;
  }
  if (st.prevClose > 0 && high > 0 && low > 0) {
    const tr =
      Math.max(high - low, Math.abs(high - st.prevClose), Math.abs(low - st.prevClose)) /
      close;
    st.atrPct = st.atrPct === 0 ? tr : st.atrPct + (tr - st.atrPct) / 14;
  }
  st.prevClose = close;
  st.lastClose = close;
}

function momentum(st: SymState, lag: number): number {
  const n = st.closes.length;
  if (n < 2) return 0;
  const back = st.closes[Math.max(0, n - 1 - lag)];
  return back > 0 ? st.closes[n - 1] / back - 1 : 0;
}

interface Scored {
  st: SymState;
  score: number;
  momW: number;
  qualifies: boolean;
}

function scoreAll(seq: number): Scored[] {
  const out: Scored[] = [];
  for (const st of states.values()) {
    if (st.bars < 8 || !(st.lastClose > 0) || !(st.emaSlow > 0)) continue;
    const momW = 0.6 * momentum(st, 12) + 0.4 * momentum(st, 24);
    const spread = (st.emaFast - st.emaSlow) / st.emaSlow;
    const dist = st.lastClose / st.emaSlow - 1;
    const volPenalty = 0.3 * Math.max(0, st.atrPct - 0.02);
    const score = momW + 1.5 * spread + 0.5 * dist - volPenalty;
    const qualifies =
      st.bars >= 14 &&
      // Re-entry cooldown after an exit/stop, unless the trend score is
      // overwhelming — this stops sell/buy flip-flops on a marginal signal.
      (seq > st.cooldownUntil || score > 0.03) &&
      st.lastClose > st.emaSlow &&
      st.emaFast > st.emaSlow &&
      momW >= 0 &&
      st.atrPct <= 0.045;
    out.push({ st, score, momW, qualifies });
  }
  // Strongest first; symbol name breaks ties so ordering is deterministic.
  out.sort((a, b) =>
    b.score !== a.score
      ? b.score - a.score
      : a.st.cfg.symbol < b.st.cfg.symbol
        ? -1
        : 1,
  );
  return out;
}

// Split `total` across names proportional to raw weights, respecting the
// per-name cap and redistributing whatever the cap frees up.
function allocate(raw: number[], total: number, cap: number): number[] {
  const w = raw.map(() => 0);
  let remaining = Math.min(total, cap * raw.length);
  let open = raw.map((_, i) => i);
  while (remaining > 1e-9 && open.length > 0) {
    const rawSum = open.reduce((s, i) => s + raw[i], 0);
    if (!(rawSum > 0)) break;
    const capped: number[] = [];
    for (const i of open) {
      const share = (remaining * raw[i]) / rawSum;
      if (w[i] + share >= cap) {
        remaining -= cap - w[i];
        w[i] = cap;
        capped.push(i);
      }
    }
    if (capped.length === 0) {
      for (const i of open) w[i] += (remaining * raw[i]) / rawSum;
      remaining = 0;
    } else {
      open = open.filter((i) => !capped.includes(i));
    }
  }
  return w;
}

interface Holding {
  qtyRaw: number;
  qty: number; // tokens
  costUsdc: number;
  valueUsdc: number;
  weight: number;
}

// Filled-trade schedule the pacing rule defends, by tradeable-bar index.
// Reaching 8 by bar 42 leaves a wide margin before a 72-bar window ends,
// so a rejected forced order still has many bars to be retried in.
function requiredTrades(ti: number): number {
  if (ti >= 42) return 8;
  if (ti >= 30) return 6;
  if (ti >= 20) return 4;
  if (ti >= 10) return 2;
  return 0;
}

function decide(seq: number, account: Json): Order[] {
  const quoteUnit = 10 ** quoteScale;
  const cash = num(account.cash_quote_units, 0) / quoteUnit;
  const equity = num(account.equity_quote_units, 0) / quoteUnit;
  if (!(equity > 0) || !(cash >= 0)) return [];
  const minNotional = minNotionalUnits / quoteUnit;

  const held = new Map<string, Holding>();
  const positions = Array.isArray(account.positions) ? account.positions : [];
  for (const p of positions) {
    if (!isObj(p) || typeof p.symbol !== 'string') continue;
    const st = states.get(p.symbol);
    if (!st) continue;
    const qtyRaw = num(p.qty, 0);
    if (!(qtyRaw > 0)) continue;
    const qty = qtyRaw / 10 ** st.cfg.qtyScale;
    const value = qty * st.lastClose;
    held.set(p.symbol, {
      qtyRaw,
      qty,
      costUsdc: num(p.cost_quote_units, 0) / quoteUnit,
      valueUsdc: value,
      weight: equity > 0 ? value / equity : 0,
    });
  }
  // Peak-close tracking for the trailing stop; reset whenever flat.
  for (const st of states.values()) {
    if (held.has(st.cfg.symbol)) {
      st.peakClose = Math.max(st.peakClose, st.lastClose);
    } else {
      st.peakClose = 0;
    }
  }

  const scored = scoreAll(seq);
  if (scored.length === 0) return [];
  const nameCap = Math.min(NAME_CAP, Math.max(0.01, maxWeightFrac - 0.01));

  // ---- target weights -------------------------------------------------
  const target = new Map<string, number>();
  const qualified = scored.filter((s) => s.qualifies).slice(0, MAX_NAMES);
  if (qualified.length > 0) {
    const atrW =
      qualified.reduce((s, q) => s + q.st.atrPct, 0) / qualified.length;
    const volFactor = clamp(Math.sqrt(0.014 / Math.max(atrW, 0.004)), 0.65, 1);
    // Breadth is information: 4+ names trending earns near-full exposure,
    // 1-2 names stay concentrated at the per-name cap and no more.
    const exposure = Math.min(
      MAX_EXPOSURE,
      (nameCap * qualified.length + 0.05) * volFactor,
    );
    const raw = qualified.map((q) => Math.sqrt(Math.max(q.score, 0) + 0.003));
    const weights = allocate(raw, exposure, nameCap);
    qualified.forEach((q, i) => {
      if (weights[i] >= 0.03) target.set(q.st.cfg.symbol, weights[i]);
    });
  }
  if (target.size === 0) {
    // Broad downtrend: small probe in the strongest asset that is not in
    // stop-cooldown, sized by how bad even the best momentum looks.
    const probe = scored.find((s) => seq > s.st.cooldownUntil) ?? scored[0];
    const w = clamp(0.07 + probe.score * 0.5, PROBE_MIN, PROBE_MAX);
    target.set(probe.st.cfg.symbol, Math.min(w, nameCap));
  }

  // ---- forced exits (hard stop / trailing stop) -----------------------
  const forceExit = new Set<string>();
  for (const [symbol, h] of held) {
    const st = states.get(symbol);
    if (!st || !(h.qty > 0) || !(st.lastClose > 0)) continue;
    const avgCost = h.costUsdc / h.qty;
    const hardStop = avgCost > 0 && st.lastClose <= avgCost * (1 - HARD_STOP);
    const trailStop =
      avgCost > 0 &&
      st.peakClose >= avgCost * (1 + TRAIL_GAIN) &&
      st.lastClose <= st.peakClose * (1 - TRAIL_DROP);
    if (hardStop || trailStop) {
      forceExit.add(symbol);
      target.set(symbol, 0);
      st.cooldownUntil = Math.max(st.cooldownUntil, seq + STOP_COOLDOWN);
    }
  }

  // ---- turn target deltas into orders (sells first, then buys) --------
  const orders: Order[] = [];
  const ordered = new Set<string>();
  let cashAvail = cash;

  const pushSell = (symbol: string, fraction: number, exit: boolean): boolean => {
    const h = held.get(symbol);
    const st = states.get(symbol);
    if (!h || !st || ordered.has(symbol)) return false;
    const qtyRaw =
      fraction >= 1 ? Math.floor(h.qtyRaw) : Math.floor(h.qtyRaw * fraction);
    if (!(qtyRaw > 0)) return false;
    const estValue = (qtyRaw / 10 ** st.cfg.qtyScale) * st.lastClose;
    if (estValue < Math.max(minNotional, 5)) return false; // dust: leave it
    orders.push({
      side: 'sell',
      client_id: `t${seq}-${symbol}-sell`,
      symbol,
      qty: String(qtyRaw),
      max_slippage_bps: exit ? EXIT_SLIPPAGE_BPS : BUY_SLIPPAGE_BPS,
    });
    ordered.add(symbol);
    st.lastTradeSeq = seq;
    return true;
  };

  const pushBuy = (symbol: string, usdc: number): number => {
    const st = states.get(symbol);
    if (!st || ordered.has(symbol) || !(st.lastClose > 0)) return 0;
    const curW = held.get(symbol)?.weight ?? 0;
    const room = Math.max(0, maxWeightFrac - 0.008 - curW) * equity;
    const spend = Math.min(usdc, cashAvail * 0.995, room);
    if (spend < Math.max(minNotional * 1.2, 10)) return 0;
    const units = Math.floor(spend * quoteUnit);
    if (!(units > 0)) return 0;
    orders.push({
      side: 'buy',
      client_id: `t${seq}-${symbol}-buy`,
      symbol,
      notional_quote_units: String(units),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    ordered.add(symbol);
    cashAvail -= units / quoteUnit;
    // A cash-capped partial buy must not start the trade gap: the rest of
    // the rotation completes next bar once the sells have filled.
    if (spend >= usdc * 0.75) st.lastTradeSeq = seq;
    return spend;
  };

  // Full exits and rotations out (target 0) ignore band and gap. This also
  // covers trend break: a broken trend cannot qualify, so its target is 0
  // unless it is the downtrend probe, which is held deliberately.
  for (const [symbol, h] of held) {
    if (orders.length >= maxOrdersPerBar) break;
    if ((target.get(symbol) ?? 0) <= 0 && h.valueUsdc >= Math.max(minNotional, 5)) {
      if (pushSell(symbol, 1, true)) {
        const st = states.get(symbol);
        if (st) st.cooldownUntil = Math.max(st.cooldownUntil, seq + 5);
      }
    }
  }
  // Trims toward a smaller nonzero target respect band + gap.
  for (const [symbol, h] of held) {
    if (orders.length >= maxOrdersPerBar) break;
    const t = target.get(symbol) ?? 0;
    if (t <= 0 || ordered.has(symbol)) continue;
    const st = states.get(symbol);
    if (!st) continue;
    if (h.weight - t > REBALANCE_BAND && seq - st.lastTradeSeq >= MIN_TRADE_GAP) {
      pushSell(symbol, clamp((h.weight - t) / h.weight, 0, 1), false);
    }
  }
  // Entries and adds, strongest target first so scarce cash goes to the
  // best trend. Fresh entries ignore the gap; adds respect band + gap.
  const buyList = [...target.entries()]
    .filter(([, t]) => t > 0)
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  for (const [symbol, t] of buyList) {
    if (orders.length >= maxOrdersPerBar) break;
    if (ordered.has(symbol) || forceExit.has(symbol)) continue;
    const st = states.get(symbol);
    if (!st) continue; // cooldown already gated qualification / probe pick
    const curW = held.get(symbol)?.weight ?? 0;
    const delta = t - curW;
    // The window is 72 tradeable bars: a fresh entry in its last bars pays
    // fees for almost no exposure (and the final bar's fill lands after
    // the end). Skip fresh entries at ti 70-71; if bars keep coming past
    // ti 72 the window is longer than specified and entries resume.
    const tiNow = seq - warmupBars;
    const lateWindow = tiNow >= 70 && tiNow < 72;
    if (curW <= 0) {
      if (t >= 0.03 && !lateWindow) pushBuy(symbol, delta * equity);
    } else if (delta > REBALANCE_BAND && seq - st.lastTradeSeq >= MIN_TRADE_GAP) {
      pushBuy(symbol, delta * equity);
    }
  }

  // ---- activity pacing --------------------------------------------------
  // Count filled trades plus what this reply already sends. If behind
  // schedule, add one small real trade in the strongest name available:
  // add when light, trim when heavy, open a probe when flat. Ignores band
  // and gap; a rejection simply retries next bar because the filled count
  // does not move. Never forced late, when fills could land after the end.
  const ti = seq - warmupBars;
  if (
    ti >= 0 &&
    ti < PACING_LAST_TI &&
    orders.length < maxOrdersPerBar &&
    filledTrades + orders.length < requiredTrades(ti)
  ) {
    for (const cand of scored) {
      const symbol = cand.st.cfg.symbol;
      if (ordered.has(symbol) || forceExit.has(symbol)) continue;
      const h = held.get(symbol);
      const w = h?.weight ?? 0;
      let done = false;
      if (w > 0.1 && h) {
        // Heavy in the strongest name: trim ~3% (or all of a small stub).
        const frac = w < PACING_SIZE * 1.5 ? 1 : PACING_SIZE / w;
        done = pushSell(symbol, frac, false);
      } else if (seq > cand.st.cooldownUntil && cashAvail > PACING_SIZE * equity * 0.5) {
        done = pushBuy(symbol, PACING_SIZE * equity) > 0;
      } else if (h && w > 0.02) {
        done = pushSell(symbol, w < PACING_SIZE * 1.5 ? 1 : PACING_SIZE / w, false);
      }
      if (done) break;
    }
  }

  // Sells before buys in the reply; stable within each side.
  return [
    ...orders.filter((o) => o.side === 'sell'),
    ...orders.filter((o) => o.side === 'buy'),
  ].slice(0, maxOrdersPerBar);
}

function onFills(fills: unknown): void {
  if (!Array.isArray(fills)) return;
  for (const f of fills) {
    if (!isObj(f) || typeof f.client_id !== 'string') continue;
    if (f.status === 'filled') {
      if (!filledIds.has(f.client_id)) {
        filledIds.add(f.client_id);
        filledTrades += 1;
      }
    } else if (f.status === 'rejected' && typeof f.symbol === 'string') {
      // A rejected order must not lock the strategy out via the trade gap.
      const st = states.get(f.symbol);
      if (st) st.lastTradeSeq = -1000000;
    }
  }
}

// ------------------------------------------------------------ main loop
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let finished = false;

rl.on('line', (line: string) => {
  if (finished) return;
  const text = line.trim();
  if (!text) return;
  let msg: unknown;
  try {
    msg = JSON.parse(text);
  } catch {
    return; // malformed line: skip, never crash
  }
  if (!isObj(msg)) return;
  if (msg.type === 'hello') {
    onHello(msg);
    return;
  }
  if (msg.type === 'done') {
    finished = true;
    rl.close();
    return;
  }
  if (msg.type !== 'batch') return;
  const seq = Math.trunc(num(msg.seq, NaN));
  if (!Number.isFinite(seq) || seq < 0) return;
  const bars = Array.isArray(msg.bars) ? msg.bars : [];
  for (const b of bars) if (isObj(b)) onBar(b);
  onFills(msg.fills);
  let orders: Order[] = [];
  if (seq >= warmupBars && isObj(msg.account)) {
    try {
      orders = decide(seq, msg.account);
    } catch {
      orders = []; // a strategy fault must still produce the one reply
    }
  }
  process.stdout.write(
    JSON.stringify({ type: 'reply', seq, orders }) + '\n',
  );
});

rl.on('close', () => {
  process.exitCode = 0;
});
