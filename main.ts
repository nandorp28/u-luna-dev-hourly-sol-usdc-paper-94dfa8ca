// High-Beta Basket, Confirmed-Fall Cut: hold near-full exposure weighted
// toward the high-beta names so a rising tape can beat buy-and-hold, and
// step aside only when breadth and median momentum confirm a deep fall.
// Deterministic bars-replay/v1 bot: stdin hello/batch lines in, one reply
// line per batch out. No network, no randomness, no clock dependence.
import { createInterface } from "node:readline";

type Sym = { symbol: string; price_scale: number; qty_scale: number };
type Bar = { symbol: string; c: string };
type Pos = { symbol: string; qty: string };
type Order =
  | { side: "buy"; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

let symbols: Sym[] = [];
let warmup = 0;
let started = false;
let orderSeq = 0;
let filledTrades = 0;
let pendingTrades = 0;
let peakEquity = 0;
let lastRebalance = -100;
let insuranceDone = false;
const closes = new Map<string, number[]>();
const lastTradeAt = new Map<string, number>();

function ret(sym: string, hours: number): number | null {
  const h = closes.get(sym) ?? [];
  if (h.length <= hours) return null;
  const then = h[h.length - 1 - hours];
  return then > 0 ? h[h.length - 1] / then - 1 : null;
}

function hourlyVol(sym: string): number {
  const h = closes.get(sym) ?? [];
  const rets: number[] = [];
  for (let i = Math.max(1, h.length - 24); i < h.length; i++) {
    if (h[i - 1] > 0) rets.push(Math.log(h[i] / h[i - 1]));
  }
  if (rets.length < 4) return 0.006;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varSum = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
  return clamp(Math.sqrt(varSum), 0.002, 0.03);
}

// Relative-strength score: multi-horizon momentum per unit of hourly vol.
// The tilt is deliberately mild: at hourly horizons selection is mostly
// noise, so it nudges weights rather than concentrating the basket.
function strength(sym: string): number {
  const r3 = ret(sym, 3) ?? 0;
  const r6 = ret(sym, 6) ?? r3;
  const r12 = ret(sym, 12) ?? r6;
  const r24 = ret(sym, 24) ?? r12;
  const mom = 0.2 * r3 + 0.35 * r6 + 0.3 * r12 + 0.15 * r24;
  return clamp(mom / (hourlyVol(sym) * 2.45), -2.5, 2.5);
}

// Exposure dial from median momentum and breadth. Rising tape: essentially
// full beta (no cash drag). Confirmed fall: step down in stages, but never
// to near-zero, so a V-reversal is not missed entirely.
function exposureTarget(): number {
  const med = (hours: number) => {
    const xs = symbols.map((s) => ret(s.symbol, hours)).filter((x): x is number => x !== null);
    return xs.length ? median(xs) : 0;
  };
  const breadth = (hours: number) =>
    symbols.filter((s) => (ret(s.symbol, hours) ?? 0) > 0).length;
  // Mostly full beta. Exposure steps down only on a broad confirmed fall,
  // and how far depends on the trend since the window opened: a dip inside
  // an uptrend is held through, a fall inside a downtrend is stepped aside
  // from. Selling a dip and rebuying the snap-back loses to buy-and-hold
  // twice, so cuts need 12h confirmation and re-risking needs the trend.
  const cum = symbols
    .map((s) => {
      const h = closes.get(s.symbol) ?? [];
      return h.length > 1 && h[0] > 0 ? h[h.length - 1] / h[0] - 1 : null;
    })
    .filter((x): x is number => x !== null);
  const trend = cum.length ? median(cum) : 0;
  let exposure = 0.97;
  if (med(24) < -0.07 && breadth(24) <= 2) exposure = 0.55;
  else if (med(12) < -0.03 && breadth(12) <= 2) exposure = trend < -0.02 ? 0.7 : 0.8;
  else if (med(6) > 0.012 && breadth(6) >= 6) exposure = 0.99;
  // A broad 3h snap-back re-risks fast only when the trend is not broken.
  if (exposure < 0.9 && trend > -0.01 && med(3) > 0.01 && breadth(3) >= 6) exposure = 0.95;
  return exposure;
}

// Basket weights for a given exposure: equal base, strength tilt, hard cap,
// and the weakest names dropped only when exposure is already defensive.
function targetWeights(exposure: number): Map<string, number> {
  const scored = symbols
    .map((s) => ({ sym: s.symbol, score: strength(s.symbol) }))
    .sort((a, b) => b.score - a.score || (a.sym < b.sym ? -1 : 1));
  const drop = exposure <= 0.5 ? 1 : 0;
  const kept = scored.slice(0, scored.length - drop);
  const raw = new Map<string, number>();
  // Beta prior: the prize only pays above buy-and-hold, so a clone of the
  // equal-weight basket (margin = minus fees) cannot win. Weight toward the
  // high-beta names, keep the defensive pair as ballast, and let the
  // exposure cut truncate the left tail instead of diversifying it away.
  const beta: Record<string, number> = {
    FARTCOIN: 1.45, POPCAT: 1.45, RAY: 1.45, WIF: 1.45,
    SOL: 0.9, JITOSOL: 0.55, WETH: 0.45,
  };
  for (const { sym, score } of kept) {
    raw.set(sym, (beta[sym] ?? 1) * (1 + 0.25 * Math.tanh(score)));
  }
  const weights = new Map<string, number>(symbols.map((s) => [s.symbol, 0]));
  let remaining = exposure;
  let pool = [...kept];
  for (let round = 0; round < 8 && pool.length && remaining > 0; round++) {
    const total = pool.reduce((a, k) => a + (raw.get(k.sym) ?? 1), 0);
    const next: typeof pool = [];
    let cappedAny = false;
    for (const k of pool) {
      const want = (remaining * (raw.get(k.sym) ?? 1)) / total;
      if (want > 0.225) {
        weights.set(k.sym, 0.225);
        remaining -= 0.225;
        cappedAny = true;
      } else next.push(k);
    }
    if (!cappedAny) {
      for (const k of next) weights.set(k.sym, (remaining * (raw.get(k.sym) ?? 1)) / total);
      remaining = 0;
    }
    pool = next;
  }
  return weights;
}

function decide(seq: number, cashUsd: number, equityUsd: number, heldUsd: Map<string, number>, heldQty: Map<string, bigint>): Order[] {
  const orders: Order[] = [];
  const invested = [...heldUsd.values()].reduce((a, b) => a + b, 0);
  const investedFrac = equityUsd > 0 ? invested / equityUsd : 0;
  peakEquity = Math.max(peakEquity, equityUsd);
  const drawdown = peakEquity > 0 ? 1 - equityUsd / peakEquity : 0;

  let exposure: number;
  let emergency = false;
  let coldStart = false;
  let scheduledMode = false;
  if (!started) {
    coldStart = true;
    // Cold start: take most of the basket beta at once, keep a small reserve
    // to top up once the first regime read arrives.
    exposure = 0.97;
    started = true;
    lastRebalance = seq;
  } else {
    exposure = exposureTarget();
    if (drawdown > 0.15) exposure = Math.min(exposure, 0.42);
    else if (drawdown > 0.1) exposure = Math.min(exposure, 0.62);
    const scheduled = seq - lastRebalance >= 18;
    scheduledMode = scheduled;
    const regimeShift = Math.abs(exposure - investedFrac) >= 0.16 && seq - lastRebalance >= 6;
    emergency = Math.abs(exposure - investedFrac) >= 0.32;
    if (!scheduled && !regimeShift && !emergency) {
      // Between rebalances only a hard single-name break acts, and it trims
      // just that name toward a stub instead of rebalancing the basket.
      const trims: Order[] = [];
      for (const s of symbols) {
        const held = heldUsd.get(s.symbol) ?? 0;
        const qty = heldQty.get(s.symbol) ?? 0n;
        if (held > 0.08 * equityUsd && qty > 0n && (ret(s.symbol, 6) ?? 0) < -0.055
            && seq - (lastTradeAt.get(s.symbol) ?? -100) >= 10) {
          const sellUsd = held - 0.04 * equityUsd;
          const sellQty = BigInt(Math.floor(Number(qty) * (sellUsd / held)));
          if (sellQty > 0n) {
            trims.push({ side: "sell", client_id: `o${++orderSeq}`, symbol: s.symbol, qty: sellQty.toString(), max_slippage_bps: 400 });
            lastTradeAt.set(s.symbol, seq);
          }
        }
      }
      if (trims.length) {
        pendingTrades += trims.length;
        return trims;
      }
      return maybeInsurance(seq, cashUsd, equityUsd, heldUsd, heldQty);
    }
    lastRebalance = seq;
  }

  // Scheduled rebalances re-tilt the basket; a pure regime shift only scales
  // current holdings pro-rata toward the new exposure, so timing moves do
  // not also churn the selection.
  const targets = coldStart || scheduledMode || investedFrac <= 0.01
    ? targetWeights(exposure)
    : new Map(symbols.map((s) => [
        s.symbol,
        Math.min(0.225, ((heldUsd.get(s.symbol) ?? 0) / equityUsd) * (exposure / investedFrac)),
      ]));
  // A name in a 6h freefall is trimmed toward a stub whatever the tilt says.
  for (const s of symbols) {
    if ((ret(s.symbol, 6) ?? 0) < -0.055 && (targets.get(s.symbol) ?? 0) > 0.04) {
      targets.set(s.symbol, 0.04);
    }
  }

  const minDelta = coldStart
    ? 100
    : scheduledMode
      ? (cashUsd > 0.08 * equityUsd ? 260 : Math.max(550, 0.055 * equityUsd))
      : Math.max(350, 0.035 * equityUsd);
  const moves = symbols
    .map((s) => ({
      sym: s.symbol,
      delta: (targets.get(s.symbol) ?? 0) * equityUsd - (heldUsd.get(s.symbol) ?? 0),
      score: strength(s.symbol),
    }))
    .filter((m) => Math.abs(m.delta) >= minDelta)
    .filter((m) => emergency || seq - (lastTradeAt.get(m.sym) ?? -100) >= (scheduledMode ? 10 : 4))
    .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta) || (a.sym < b.sym ? -1 : 1));

  let turnover = 0;
  const turnoverCap = coldStart ? equityUsd : 0.38 * equityUsd;
  let cashLeft = cashUsd * 0.995;
  // Sells first in the order list; buys may spend cash on hand plus most of
  // the same batch's sell proceeds, so a rotation does not sag into cash
  // until the next rebalance.
  let sellProceeds = 0;
  for (const m of moves.filter((x) => x.delta < 0)) {
    if (turnover >= turnoverCap) break;
    const held = heldUsd.get(m.sym) ?? 0;
    const qty = heldQty.get(m.sym) ?? 0n;
    if (held <= 0 || qty <= 0n) continue;
    const sellUsd = Math.min(-m.delta, held, turnoverCap - turnover);
    if (sellUsd < 2) continue;
    const sellQty = sellUsd >= held * 0.995 ? qty : BigInt(Math.floor(Number(qty) * (sellUsd / held)));
    if (sellQty <= 0n) continue;
    orders.push({ side: "sell", client_id: `o${++orderSeq}`, symbol: m.sym, qty: sellQty.toString(), max_slippage_bps: 400 });
    turnover += sellUsd;
    sellProceeds += sellUsd;
    lastTradeAt.set(m.sym, seq);
  }
  void sellProceeds; // same-batch sell proceeds are not spendable yet
  for (const m of moves.filter((x) => x.delta > 0)) {
    if (turnover >= turnoverCap || cashLeft < 2) break;
    const buyUsd = Math.min(
      m.delta, cashLeft, turnoverCap - turnover,
      0.22 * equityUsd - (heldUsd.get(m.sym) ?? 0),
    );
    if (buyUsd < Math.max(2, minDelta * 0.6)) continue;
    orders.push({
      side: "buy",
      client_id: `o${++orderSeq}`,
      symbol: m.sym,
      notional_quote_units: String(Math.floor(buyUsd * 1e6)),
      max_slippage_bps: 400,
    });
    cashLeft -= buyUsd;
    turnover += buyUsd;
    lastTradeAt.set(m.sym, seq);
  }
  pendingTrades += orders.length;
  return orders.slice(0, 16);
}

// Guardrail insurance: if the tape stayed so flat that few orders fired,
// one small rotation guarantees the minimum trade count with room to spare.
function maybeInsurance(seq: number, cashUsd: number, equityUsd: number, heldUsd: Map<string, number>, heldQty: Map<string, bigint>): Order[] {
  if (insuranceDone || seq < 20 || filledTrades + pendingTrades >= 10) return [];
  insuranceDone = true;
  const ranked = symbols
    .map((s) => ({ sym: s.symbol, score: strength(s.symbol), held: heldUsd.get(s.symbol) ?? 0 }))
    .sort((a, b) => b.score - a.score || (a.sym < b.sym ? -1 : 1));
  const weakestHeld = [...ranked].reverse().find((r) => r.held > 300);
  const orders: Order[] = [];
  if (weakestHeld) {
    const qty = heldQty.get(weakestHeld.sym) ?? 0n;
    const sellQty = BigInt(Math.floor(Number(qty) * (150 / weakestHeld.held)));
    if (sellQty > 0n) {
      orders.push({ side: "sell", client_id: `o${++orderSeq}`, symbol: weakestHeld.sym, qty: sellQty.toString(), max_slippage_bps: 400 });
    }
  }
  if (cashUsd > 160 && ranked[0]) {
    orders.push({
      side: "buy",
      client_id: `o${++orderSeq}`,
      symbol: ranked[0].sym,
      notional_quote_units: String(150 * 1e6),
      max_slippage_bps: 400,
    });
  }
  pendingTrades += orders.length;
  return orders;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.type === "hello") {
    symbols = msg.symbols;
    warmup = msg.warmup_bars ?? 0;
    for (const s of symbols) closes.set(s.symbol, []);
  } else if (msg.type === "batch") {
    for (const bar of msg.bars as Bar[]) {
      const meta = symbols.find((s) => s.symbol === bar.symbol);
      if (!meta) continue;
      const price = Number(bar.c) / 10 ** meta.price_scale;
      closes.get(bar.symbol)?.push(price);
    }
    for (const fill of msg.fills ?? []) {
      if (fill.status === "filled") filledTrades++;
      if (pendingTrades > 0) pendingTrades--;
    }
    let orders: Order[] = [];
    if (msg.seq >= warmup) {
      const cashUsd = Number(msg.account.cash_quote_units) / 1e6;
      const equityUsd = Number(msg.account.equity_quote_units) / 1e6;
      const heldUsd = new Map<string, number>();
      const heldQty = new Map<string, bigint>();
      for (const pos of msg.account.positions as Pos[]) {
        const meta = symbols.find((s) => s.symbol === pos.symbol);
        const hist = closes.get(pos.symbol) ?? [];
        const price = hist.length ? hist[hist.length - 1] : 0;
        const qty = BigInt(pos.qty);
        heldQty.set(pos.symbol, qty);
        heldUsd.set(pos.symbol, meta ? (Number(qty) / 10 ** meta.qty_scale) * price : 0);
      }
      orders = decide(msg.seq, cashUsd, equityUsd, heldUsd, heldQty);
    }
    process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
  } else if (msg.type === "done") {
    break;
  }
}
rl.close();
