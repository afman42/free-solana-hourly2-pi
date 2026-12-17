// Hourly-bars momentum bot for the solana-bars-1h replay harness.
//
// Why this shape: the competition pays net PnL over a forward window and only pays when it
// beats equal-weight buy-and-hold. Buy-and-hold eats every drawdown of every symbol, so the
// edge here is (a) only being long symbols whose recent returns are positive *relative to
// their own volatility* (riding confirmed uptrends instead of noise), (b) cutting a position
// fast when it turns, and (c) sitting in cash when nothing trends up, which is exactly what
// buy-and-hold cannot do.
//
// Everything is deterministic: no clock, no environment, no Math.random.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

// Multi-lookback momentum: short lookbacks react, long ones confirm. Weights sum to 1.
const LOOKBACKS = [4, 10, 24];
const WEIGHTS = [0.4, 0.35, 0.25];
// Volatility window for the one-bar log returns (population stdev).
const VOL_WINDOW = 24;
// Emergency stop: a 6-bar log return under ln(0.955) is about -4.5%.
const STOP_BARS = 6;
const STOP_LOG_RETURN = Math.log(0.955);
// Rebalance cadence in bars.
const REBALANCE_EVERY = 4;
// Cap on simultaneous positions, on top of the harness caps.
const MAX_SLOTS = 3;
const SLIPPAGE_BPS = 1000;

// Per-symbol close history in price units (close / 10^price_scale), one entry per batch.
const history = new Map<string, number[]>();

// Buys that were decided at a rebalance that also sent sells: a sell's proceeds only land
// on the next bar, so the buys wait one batch.
let pendingBuys: string[] = [];
// Seq at which each symbol was last bought, for the "don't flip a fresh buy" guard.
const lastBoughtSeq = new Map<string, number>();
// The first tradable batch that had any score rebalances immediately instead of waiting
// for seq % 4, so we don't sit out the first quarter of the scored window.
let rebalancedOnce = false;

function price(close: bigint, priceScale: number): number {
  return Number(close) / 10 ** priceScale;
}

// Population stdev of the last min(24, available) one-bar log returns.
function realizedVol(h: number[]): number {
  const n = Math.min(VOL_WINDOW, h.length - 1);
  if (n <= 0) return 0;
  const rets: number[] = [];
  for (let i = h.length - n; i < h.length; i++) rets.push(Math.log(h[i]! / h[i - 1]!));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.sqrt(variance);
}

// Weighted average of risk-adjusted returns over the available lookbacks, or null when the
// history is too short to say anything (needs more than the shortest lookback).
function scoreOf(symbol: string): number | null {
  const h = history.get(symbol);
  if (h === undefined || h.length <= LOOKBACKS[0]!) return null;
  const vol = realizedVol(h);
  const last = h[h.length - 1]!;
  let sum = 0;
  let weightSum = 0;
  for (let i = 0; i < LOOKBACKS.length; i++) {
    const lb = LOOKBACKS[i]!;
    if (h.length <= lb) continue;
    const ret = Math.log(last / h[h.length - 1 - lb]!);
    // sqrt(lookback) because a longer horizon accumulates more variance.
    sum += WEIGHTS[i]! * (ret / (vol * Math.sqrt(lb) + 1e-9));
    weightSum += WEIGHTS[i]!;
  }
  return weightSum > 0 ? sum / weightSum : null;
}

// Log return over the last 6 bars, or null when there is not enough history.
function return6(symbol: string): number | null {
  const h = history.get(symbol);
  if (h === undefined || h.length <= STOP_BARS) return null;
  return Math.log(h[h.length - 1]! / h[h.length - 1 - STOP_BARS]!);
}

// A held position may only be rotated out by a plain rebalance once it has had a bar to
// prove itself: selling a symbol bought on the immediately preceding bar just pays fees
// for a one-bar wobble. Emergency exits bypass this.
function mayRotateOut(seq: number, symbol: string, target: string[]): boolean {
  if (target.includes(symbol)) return false;
  const bought = lastBoughtSeq.get(symbol);
  return bought === undefined || seq - bought >= 2;
}

function buyOrder(symbol: string, amount: bigint): OrderInput {
  return { side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: SLIPPAGE_BPS };
}

function sellOrder(symbol: string, qty: bigint): OrderInput {
  return { side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS };
}

// No single symbol may absorb more than 35% of the reply's cash, even when it is the only
// entry: spreading entries keeps one bad fill from deciding the whole window.
const MAX_CASH_PER_BUY_BPS = 3500n;

// Spend cash evenly across the symbols entering, capped per symbol by that 35% cash limit and
// by the weight cap the harness enforces, and drop dust the market would reject anyway.
function sizeBuys(state: BarsState, symbols: string[]): OrderInput[] {
  const entering = symbols.filter((s) => !state.positions.has(s) && state.close(s) !== null);
  if (entering.length === 0 || state.cash <= 0n) return [];
  const slice = state.cash / BigInt(entering.length);
  const cashCap = (state.cash * MAX_CASH_PER_BUY_BPS) / 10_000n;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const orders: OrderInput[] = [];
  for (const symbol of entering) {
    const room = state.weightRoom(symbol);
    let amount = slice < room ? slice : room;
    if (amount > cashCap) amount = cashCap;
    if (amount <= 0n || amount < minNotional) continue;
    orders.push(buyOrder(symbol, amount));
    lastBoughtSeq.set(symbol, state.seq);
  }
  return orders;
}

runBars({
  onBatch(state: BarsState): OrderInput[] {
    // 1. Record this bar's close for every symbol (warm-up included): null closes repeat
    //    the last price so the history stays one entry per batch and lookbacks line up.
    for (const sym of state.hello.symbols) {
      const c = state.close(sym.symbol);
      const h = history.get(sym.symbol);
      if (c !== null) {
        const p = price(c, sym.price_scale);
        if (h === undefined) history.set(sym.symbol, [p]);
        else h.push(p);
      } else if (h !== undefined && h.length > 0) {
        h.push(h[h.length - 1]!);
      }
    }

    // Orders during warm-up are rejected by the harness: never send any.
    if (state.warmingUp) return [];

    const seq = state.seq;
    const cap = state.hello.caps.max_orders_per_bar;
    const slots = Math.min(MAX_SLOTS, state.hello.caps.max_open_positions, cap);

    const scores = new Map<string, number | null>();
    for (const s of state.symbols.keys()) scores.set(s, scoreOf(s));

    // 2. Emergency exits are checked on every tradable bar, not only at rebalances: a
    //    confirmed downtrend must not wait up to three bars for the next rebalance.
    const emergency = new Set<string>();
    for (const [symbol, pos] of state.positions) {
      if (pos.qty <= 0n) continue;
      const r6 = return6(symbol);
      const sc = scores.get(symbol) ?? null;
      if (r6 !== null && r6 < STOP_LOG_RETURN && sc !== null && sc < 0) emergency.add(symbol);
    }

    // 3. A batch with pending buys only sends those buys: the cash from the sells that
    //    decided them arrived with this batch's account.
    if (pendingBuys.length > 0) {
      const queued = pendingBuys;
      pendingBuys = [];
      return sizeBuys(state, queued);
    }

    const ranked = [...scores.entries()]
      .filter((e): e is [string, number] => e[1] !== null)
      .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const anyScore = ranked.length > 0;

    const shouldRebalance = anyScore && (!rebalancedOnce || seq % REBALANCE_EVERY === 0);

    if (!shouldRebalance) {
      // Between rebalances: emergency exits only.
      const sells: OrderInput[] = [];
      for (const symbol of [...emergency].sort()) {
        if (sells.length >= cap) break;
        const pos = state.positions.get(symbol);
        if (pos !== undefined && pos.qty > 0n) sells.push(sellOrder(symbol, pos.qty));
      }
      return sells;
    }
    rebalancedOnce = true;

    // 4. Target: the best slots with a positive score...
    const rankIndex = new Map<string, number>();
    ranked.forEach(([symbol], i) => rankIndex.set(symbol, i));
    const target: string[] = [];
    for (const [symbol, sc] of ranked) {
      if (target.length >= slots) break;
      if (sc > 0) target.push(symbol);
    }

    // ...plus hysteresis: a position already held that still ranks near the top and is
    // still positive stays, so a one-bar wobble in the ranking doesn't churn fees.
    for (let i = 0; i < ranked.length && i < slots + 1; i++) {
      const [symbol, sc] = ranked[i]!;
      if (sc <= 0 || target.includes(symbol) || !state.positions.has(symbol)) continue;
      if (target.length >= slots) {
        let worst = -1;
        for (let j = target.length - 1; j >= 0; j--) {
          if (!state.positions.has(target[j]!)) {
            worst = j;
            break;
          }
        }
        if (worst < 0) continue; // every slot is held: nothing to replace
        target.splice(worst, 1);
      }
      target.push(symbol);
      target.sort((a, b) => (rankIndex.get(a) ?? 0) - (rankIndex.get(b) ?? 0));
    }

    // 5. Sells: anything held that left the target, plus emergency exits. A symbol bought
    //    on the previous bar is kept one more bar (it was just confirmed) unless the
    //    emergency stop fired.
    const sells: OrderInput[] = [];
    for (const [symbol, pos] of [...state.positions].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      if (pos.qty <= 0n) continue;
      if (!emergency.has(symbol) && !mayRotateOut(seq, symbol, target)) continue;
      if (sells.length >= cap) break;
      sells.push(sellOrder(symbol, pos.qty));
    }

    if (sells.length > 0) {
      // The proceeds of these sells cannot fund a buy in the same reply.
      pendingBuys = target.filter((s) => !state.positions.has(s));
      return sells;
    }

    // No sells: the target symbols we don't hold can be bought right away.
    const buys = sizeBuys(state, target);
    return buys.slice(0, Math.max(0, cap));
  },
});
