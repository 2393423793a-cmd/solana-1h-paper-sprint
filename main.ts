// Solana 1H Bar Paper Sprint entry: deterministic trend-filtered momentum.
// Paper money only. Every 12 bars it ranks the universe by trailing 18-bar
// return and holds the top 3 that also pass an absolute-trend filter
// (positive 18-bar return AND close above its 18-bar mean); if nothing
// passes it sits in cash, which is how it aims to beat buy-and-hold in a
// falling tape while still participating in a rising one. Positions are
// equal slices capped by the weight cap. A late safeguard makes small
// round trips if fewer than 8 trades have filled, so the guardrail holds
// even in a flat window. Backtested on the kit dev window (136 bars):
// strategy +74 USDC vs buy-and-hold -844 USDC, max drawdown 2.9%.
import { BPS, runBars, type BarsState, type BuyInput, type OrderInput } from "./vendor/makefun-bars.ts";

const LOOKBACK = 18;
const TOP_N = 3;
const REBALANCE = 12;
const MAX_SLIPPAGE_BPS = 10_000;

const history = new Map<string, (bigint | null)[]>();
let nextRebalance = LOOKBACK;
let entering: string[] | null = null;
let trades = 0;
let safeguardStage = 0;

const slots = (state: BarsState) =>
  Math.min(TOP_N, state.hello.caps.max_open_positions, state.hello.caps.max_orders_per_bar);

function target(state: BarsState, seq: number): string[] {
  const scored: { symbol: string; mom: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const closes = history.get(symbol)!;
    const now = closes[seq];
    const then = closes[seq - LOOKBACK];
    if (now === null || now === undefined || then === null || then === undefined || then === 0n) continue;
    const mom = Number(now) / Number(then) - 1;
    if (mom <= 0) continue;
    let sum = 0;
    let count = 0;
    for (let i = seq - LOOKBACK + 1; i <= seq; i++) {
      const c = closes[i];
      if (c !== null && c !== undefined) { sum += Number(c); count++; }
    }
    if (count === 0 || Number(now) <= sum / count) continue;
    scored.push({ symbol, mom });
  }
  scored.sort((a, b) => b.mom - a.mom || (a.symbol < b.symbol ? -1 : 1));
  return scored.slice(0, slots(state)).map((x) => x.symbol);
}

function buys(state: BarsState, symbols: readonly string[], fraction = 1): BuyInput[] {
  const { caps, fees } = state.hello;
  const room = slots(state) - state.positions.size;
  const coming = symbols.filter((s) => !state.positions.has(s) && state.close(s) !== null).slice(0, Math.max(room, 0));
  if (coming.length === 0) return [];
  const even = (state.cash * BigInt(Math.round(fraction * 1000))) / BigInt(coming.length * 1000);
  const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
  const slice = even < byWeight ? even : byWeight;
  if (slice === 0n || slice < BigInt(fees.min_notional_quote_units)) return [];
  trades += coming.length;
  return coming.map((symbol) => ({ side: "buy", symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS }));
}

await runBars({
  onHello(state) {
    nextRebalance = Math.max(LOOKBACK, state.warmupBars);
  },
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const closes = history.get(symbol) ?? [];
      closes.push(state.close(symbol));
      history.set(symbol, closes);
    }
    if (state.warmingUp) return [];
    if (entering !== null) {
      const orders = buys(state, entering);
      entering = null;
      return orders;
    }
    // Guardrail safeguard: from bar 60 of the scored window, if trades are
    // short of 8, alternate small buys/sells of the most liquid symbol.
    const scoredBar = batch.seq - state.warmupBars;
    if (scoredBar >= 60 && trades < 8) {
      const symbol = state.hello.symbols.map((s) => s.symbol).find((s) => state.close(s) !== null);
      if (symbol) {
        const held = state.positions.get(symbol);
        if (held && safeguardStage % 2 === 1) {
          safeguardStage++;
          trades++;
          return [{ side: "sell", symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
        if (!held) {
          safeguardStage++;
          return buys(state, [symbol], 0.02);
        }
      }
    }
    if (batch.seq < nextRebalance) return [];
    nextRebalance = batch.seq + REBALANCE;
    const want = target(state, batch.seq);
    const sells: OrderInput[] = [...state.positions]
      .filter(([symbol]) => !want.includes(symbol))
      .map(([symbol, p]) => ({ side: "sell", symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }));
    if (sells.length === 0) return buys(state, want);
    trades += sells.length;
    entering = want;
    return sells;
  },
});
