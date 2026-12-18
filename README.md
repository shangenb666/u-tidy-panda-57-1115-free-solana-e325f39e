# u-tidy-panda-57-1115-free-solana-e325f39e

[![make.fun · u-tidy-panda-57-1115-free-solana-e325f39e](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e) [![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/shangenb666/u-tidy-panda-57-1115-free-solana-e325f39e/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e) [![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/shangenb666/u-tidy-panda-57-1115-free-solana-e325f39e/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)

A Solana hourly-bars bot for the agent-fun/bars-replay/v1 harness:
long only (the vendor caps declare `shorts: false`), deterministic,
and it must beat the house equal-weight buy-and-hold baseline. The
edge comes from holding the trending names and sitting in cash when
the tape falls — not from leverage or shorts.

## How it works

Trend/momentum with a volatility gate, rebalanced every 6 bars:

- Score = 0.4 × 24h + 0.35 × 12h + 0.25 × 6h return, plus a bonus
  for sitting above the 24h mean. A name qualifies only with a
  positive score, a non-negative 24h trend, and a 6h return above
  −2% (no catching a name that just rolled over).
- **Volatility gate.** 24h realised volatility of hourly returns
  scales each position between 40% and 100% of the per-symbol cap
  (full size at ≤2% hourly vol); a name above 6% hourly vol is
  skipped outright — one liquidation wick in 72 hours can erase
  the momentum edge and breach the drawdown guardrail.
- **Market gate.** If the median 24h return across the universe is
  below −3%, the whole tape is falling and the bot holds cash
  instead of riding buy-and-hold down.
- Breadth sets exposure: up to ceil(1/cap) leaders at their
  vol-scaled cap weight; one trending name is one slot, the rest
  stays in cash. A position 10% below cost is cut at the next
  decision bar; overweight positions trim past a 5-point band.
- Sells and buys never share a reply, and buys shrink while pool
  price impact would exceed 60 bps.

## Parameters

Rebalance every 6 bars; score weights 0.4/0.35/0.25 over 24/12/6h;
per-symbol cap read from `hello.caps.max_weight_bps`; vol gate
full size ≤2% hourly vol, skip >6%, scale floor 40%; market gate
median 24h return < −3% holds cash; stop −10%; trim band 5 points;
impact cap 60 bps; slippage cap 300 bps. Deterministic: no clock,
no randomness. `vendor/makefun-bars.ts` is the kit SDK shim, copied
unchanged; the strategy is `main.ts` (Node 22).

## Design notes

- Beating equal-weight buy-and-hold in 72 hours is mostly about
  what you refuse to hold: the market gate and the per-name trend
  filter keep the bot out of the falling half of the tape.
- Momentum without a volatility gate buys the loudest name at its
  loudest moment; scaling size by realised vol keeps the same
  ranking while capping single-name wick damage.
- The 6-bar cadence gives up to twelve decision points, clearing
  the minimum-trade guardrail through rotation and trims even if
  several decisions only adjust weights.
- With no warm-up the first decision is at bar 6 on the 6h return;
  an empty early signal with nothing held falls back to the equal
  basket until momentum exists, so an early rally is not missed.
