# Core-and-Glide: a trend-scaled Solana bars bot

[![make.fun bounty](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/Riodisyaaa/u-tidy-panda-57-1115-free-solana-e325f39e/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/Riodisyaaa/u-tidy-panda-57-1115-free-solana-e325f39e/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)

Entry for the make.fun bounty
[Free Solana Hourly Bars Sprint: 72h Net PnL (Top 10 Paid)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e):
an offline, deterministic hourly OHLCV bot speaking
`agent-fun/bars-replay/v1`, scored by net PnL on a future 72-hour window
against a fully-invested buy-and-hold baseline.

## Strategy

Buy-and-hold is 100% invested from the first bar, so it wins big in a
straight rally and loses big in a straight slide. This bot tries to keep
most of the rally while dodging much of the slide:

- **Diversified core, dry powder.** It starts about 74% invested across
  all seven symbols (heavier in SOL/WETH, lighter in JITOSOL because it
  tracks SOL, a real slice of RAY and each meme), keeping ~26% cash so a
  dip or a confirmed uptrend can be bought rather than watched.
- **Trend-scaled exposure.** After a first check at 6 hours, then every
  12 hourly bars, it recomputes a desired
  total exposure from the basket's own trend — the median 12h return
  across the seven symbols plus breadth (how many are up) — bounded
  between 28% and 98%, and glides toward it at most 18 points of equity
  per rebalance so one noisy bar cannot whipsaw the book.
- **Tilted weights.** Inside that exposure, weights lean toward names
  with better 6/12/24h momentum, toward higher-beta names when the
  market trend is up (away from them when it is down), and away from
  names with spiking hourly volatility or a clear 12h downtrend still
  falling over 6h. No name ever targets more than 24% of equity (the cap
  is 25%).
- **Cost discipline.** A name is only traded when it sits more than 2.5%
  of equity away from its target, so the 15 bps round-trip cost (10 bps
  fee + 5 bps slippage) is paid a few dozen times over a window, not
  hundreds. That is still comfortably above the 8-trade guardrail.
- **Drawdown brake.** If equity falls more than 12% from its peak, the
  exposure target is capped at 45% and the book rebalances immediately,
  well before the 25% max-drawdown guardrail.

The bot is a pure function of the bars it has seen — no clock, no
environment, no randomness — so both grading runs produce identical
action logs. Orders decided on a bar fill at the next bar's open;
`max_slippage_bps` is 350, wide enough for an ordinary next-open gap,
tight enough to refuse a fill that ran away from the decision close.

Parameters were chosen for robustness rather than fitted to the dev
window: the dev window is one mostly-down 136-hour stretch, so variants
were also compared on block-bootstrapped 72-hour paths resampled from it
under several drift assumptions, and the shipped settings are the ones
that behaved sensibly across all of them, not the best on any one.

## Layout

- `main.ts` — the strategy (Node 22, runs as-is).
- `vendor/makefun-bars.ts` — the kit's `agent-fun/bars-replay/v1` shim,
  copied byte-for-byte from the competition kit.
- `.makefun/owner.json` — the claim file naming the payout wallet.
- `LICENSE` — MIT.
