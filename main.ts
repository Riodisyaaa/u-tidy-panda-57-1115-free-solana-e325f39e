// Free Solana Hourly Bars Sprint entry.
//
// Idea, in one paragraph: buy-and-hold is fully invested in all seven
// symbols from the first bar, so it wins big in a straight rally and loses
// big in a straight slide. This bot tries to keep most of the rally while
// dodging much of the slide. It starts about three-quarters invested in a
// diversified core (heavier in SOL/WETH, lighter in the correlated
// JITOSOL, a real slice of each meme), keeps the rest as dry powder, and
// then rebalances only every 12 hourly bars. At each rebalance the total
// exposure glides toward a level set by the market's own recent trend
// (median 12h return across the seven symbols plus breadth), moving at
// most 18 points of equity at a time so one noisy bar cannot whipsaw the
// book. Inside that exposure, weights tilt toward names with better
// 6/12/24h momentum, toward higher-beta names when the market trend is
// up (and away from them when it is down), and away from names whose
// hourly volatility has spiked or that are in a clear 12h downtrend.
// Trades only happen when a position is at least 2.5% of equity away
// from its target, which keeps the 15 bps round-trip cost (10 fee +
// 5 slippage) from eating the edge: in local grading this is a few
// dozen trades over the dev window, comfortably above the 8-trade
// guardrail, never anywhere near the 25% drawdown guardrail.
//
// Everything is a pure function of the bars seen so far: no clock, no
// environment, no randomness, so the two grading runs produce identical
// action logs. Orders decided on a bar fill at the next bar's open
// (1-bar latency); max_slippage_bps is set wide enough (350) that an
// ordinary next-open gap does not reject an order, while still refusing
// a fill that has run more than 3.5% away from the close we decided on.

import {
  runBars,
  type BarsState,
  type Batch,
  type OrderInput,
} from './vendor/makefun-bars.ts';

// Prior weights (fractions of equity) before the initial scale below.
// SOL and WETH are the liquid anchors; JITOSOL tracks SOL so it gets a
// small slice rather than doubling the SOL bet; RAY and the three memes
// carry the upside beta that a rally rewards.
const PRIOR: Record<string, number> = {
  SOL: 0.16,
  WETH: 0.14,
  JITOSOL: 0.08,
  RAY: 0.13,
  FARTCOIN: 0.11,
  POPCAT: 0.11,
  WIF: 0.11,
};

// Rough relative beta of each name to the basket, used only to lean the
// book toward (or away from) high-beta names as the trend dictates.
const BETA: Record<string, number> = {
  SOL: 1.0,
  WETH: 0.6,
  JITOSOL: 1.0,
  RAY: 1.3,
  FARTCOIN: 1.4,
  POPCAT: 1.3,
  WIF: 1.2,
};

const INITIAL_SCALE = 0.88; // start ~74% invested, ~26% dry powder
const FIRST_REBALANCE = 6; // first trend check: 6h of bars is enough to
// tell a slide from a rally, and in a 72h window waiting 12h to react
// wastes a sixth of the run at the blind initial exposure
const REBALANCE_EVERY = 12; // hourly bars between scheduled rebalances
const TRADE_BAND = 0.025; // only trade a name >2.5% of equity off target
const MAX_WEIGHT = 0.24; // stay just under the 2500 bps cap
const MAX_SLIPPAGE_BPS = 350;
const MIN_NOTIONAL = 1_000_000n; // $1 in quote units (6 decimals)

const clamp = (x: number, lo: number, hi: number): number =>
  x < lo ? lo : x > hi ? hi : x;

function median(xs: number[]): number {
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

class Strategy {
  // Log closes per symbol, in arrival order (ratios are all we need, so
  // the price scale cancels and plain numbers are exact enough).
  private history = new Map<string, number[]>();
  private tradableBars = 0; // batches we were allowed to trade on
  private exposure = 0; // current target total exposure, glides slowly
  private pendingBuy = false; // a buy was starved by unsettled sells
  private peakEquity = 0n;
  private deRisked = false;

  private logReturn(symbol: string, hours: number): number {
    const h = this.history.get(symbol);
    if (!h || h.length < 2) return 0;
    const back = Math.min(hours, h.length - 1);
    return h[h.length - 1]! - h[h.length - 1 - back]!;
  }

  private hourlyVol(symbol: string): number {
    const h = this.history.get(symbol);
    if (!h || h.length < 4) return 0.01;
    const start = Math.max(1, h.length - 24);
    const rets: number[] = [];
    for (let i = start; i < h.length; i++) rets.push(h[i]! - h[i - 1]!);
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    const variance =
      rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
    return Math.sqrt(variance);
  }

  // Target weight per symbol for this rebalance.
  private targets(symbols: string[], first: boolean): Map<string, number> {
    const out = new Map<string, number>();
    if (first) {
      let total = 0;
      for (const s of symbols) {
        const w = (PRIOR[s] ?? 0.1) * INITIAL_SCALE;
        out.set(s, w);
        total += w;
      }
      this.exposure = total;
      return out;
    }

    const r6 = new Map(symbols.map((s) => [s, this.logReturn(s, 6)]));
    const r12 = new Map(symbols.map((s) => [s, this.logReturn(s, 12)]));
    const r24 = new Map(symbols.map((s) => [s, this.logReturn(s, 24)]));
    const med12 = median([...r12.values()]);
    const breadth =
      symbols.filter((s) => (r12.get(s) ?? 0) > 0).length / symbols.length;

    // Desired exposure: a neutral ~68% book, scaled by trend strength
    // and breadth, bounded so we are never all-in on a guess and never
    // fully out of a rally. Glide toward it at most 18 points per
    // rebalance (12h) to avoid churn on noise.
    const desired = clamp(0.68 + 8 * med12 + 0.25 * (breadth - 0.5), 0.28, 0.98);
    this.exposure += clamp(desired - this.exposure, -0.18, 0.18);

    const raw = new Map<string, number>();
    let rawTotal = 0;
    for (const s of symbols) {
      const score =
        0.45 * (r6.get(s) ?? 0) +
        0.35 * (r12.get(s) ?? 0) +
        0.2 * (r24.get(s) ?? 0);
      const volPenalty = 1.5 * Math.max(0, this.hourlyVol(s) - 0.009);
      const betaLean =
        2.0 * ((BETA[s] ?? 1) - 1) * clamp(med12, -0.03, 0.03) * 10;
      const tilt = Math.exp(clamp(8 * score + betaLean - volPenalty, -0.8, 0.8));
      let weight = (PRIOR[s] ?? 0.1) * tilt;
      // A name down hard over 12h and still falling over 6h is cut to a
      // stub until it stabilises; catching that knife rarely pays.
      if ((r12.get(s) ?? 0) < -0.07 && (r6.get(s) ?? 0) < 0) weight *= 0.4;
      raw.set(s, weight);
      rawTotal += weight;
    }
    for (const s of symbols) {
      out.set(s, Math.min(MAX_WEIGHT, (this.exposure * (raw.get(s) ?? 0)) / rawTotal));
    }
    return out;
  }

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // Record every close first, warm-up included: history is free. Only
    // bars this batch actually carried are appended, so a symbol with a
    // missing hour simply has a shorter history, never a repeated one.
    for (const bar of batch.bars) {
      const h = this.history.get(bar.symbol) ?? [];
      const close = Number(bar.c);
      if (close > 0) h.push(Math.log(close));
      this.history.set(bar.symbol, h);
    }
    if (state.warmingUp) return [];

    if (state.equity > this.peakEquity) this.peakEquity = state.equity;
    const barIndex = this.tradableBars++;
    const scheduled =
      barIndex === 0 ||
      (barIndex >= FIRST_REBALANCE &&
        (barIndex - FIRST_REBALANCE) % REBALANCE_EVERY === 0);

    // One-way de-risk: a >12% drawdown from the equity peak means the
    // regime call was wrong; cap exposure hard and rebalance now rather
    // than riding toward the 25% guardrail.
    let emergency = false;
    if (
      !this.deRisked &&
      this.peakEquity > 0n &&
      state.equity * 100n < this.peakEquity * 88n
    ) {
      this.deRisked = true;
      this.exposure = Math.min(this.exposure, 0.45);
      emergency = true;
    }

    if (!scheduled && !this.pendingBuy && !emergency) return [];

    const symbols = [...state.symbols.keys()];
    const target = this.targets(symbols, barIndex === 0);
    const equity = Number(state.equity);
    if (!(equity > 0)) return [];

    const orders: OrderInput[] = [];
    // Sells first, so the intent is clear; their proceeds settle next
    // bar, which the pendingBuy retry below handles.
    for (const s of symbols) {
      const pos = state.positions.get(s);
      if (!pos || pos.qty === 0n) continue;
      const current = Number(state.value(s, pos.qty)) / equity;
      const excess = current - (target.get(s) ?? 0);
      if (excess > TRADE_BAND && current > 0) {
        const sellQty = (pos.qty * BigInt(Math.floor((excess / current) * 1e9))) / 1_000_000_000n;
        if (sellQty > 0n && state.value(s, sellQty) >= MIN_NOTIONAL) {
          orders.push({
            side: 'sell',
            symbol: s,
            qty: sellQty,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
        }
      }
    }
    this.pendingBuy = false;
    let cashLeft = Number(state.cash) * 0.995;
    for (const s of symbols) {
      const pos = state.positions.get(s);
      const current = pos ? Number(state.value(s, pos.qty)) / equity : 0;
      const shortfall = (target.get(s) ?? 0) - current;
      if (shortfall <= TRADE_BAND) continue;
      const room = Number(state.weightRoom(s)) * 0.99;
      const spend = Math.min(shortfall * equity, cashLeft, room);
      if (spend >= Number(MIN_NOTIONAL) * 5) {
        orders.push({
          side: 'buy',
          symbol: s,
          notional_quote_units: BigInt(Math.floor(spend)),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        cashLeft -= spend;
      }
      if (shortfall * equity - spend > TRADE_BAND * equity) {
        // Starved by cash (sells settle next bar): retry next batch.
        this.pendingBuy = true;
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  }
}

const strategy = new Strategy();
await runBars({
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
});
