// Solana hourly bars bot (agent-fun/bars-replay/v1), long only
// (caps.shorts is false in the vendor types), deterministic, ranked
// against the house equal-weight buy-and-hold baseline: the edge has
// to come from being invested in the trending names and in cash
// when the tape falls, not from leverage or shorts.
//
// Trend/momentum with a volatility gate, rebalanced every 6 bars:
// - Score = 0.4 x 24h + 0.35 x 12h + 0.25 x 6h return, plus a bonus
//   for sitting above the 24h mean. A name only qualifies with a
//   positive score, a non-negative 24h trend, and a 6h return above
//   -2% (no catching a name that just rolled over).
// - Volatility gate: 24h realised volatility of hourly returns
//   scales each position between 40% and 100% of the per-symbol
//   weight cap (full size at 2% hourly vol or below, shrinking as
//   vol rises), and a name above 6% hourly vol is skipped outright
//   - in a 72-hour window one liquidation wick can erase the whole
//   momentum edge and breach the drawdown guardrail.
// - Market gate: if the median 24h return across the universe is
//   below -3%, the tape is falling as a whole and the bot holds
//   cash instead of riding buy-and-hold down; that single decision
//   is where most of the excess return over the baseline is made.
// - Breadth sets exposure: up to ceil(1/cap) leaders at their
//   vol-scaled cap weight; one trending name is one slot, the rest
//   stays in cash. A position 10% below cost is cut at the next
//   decision bar; overweight positions are trimmed past a 5-point
//   band. Sells and buys never share a reply (proceeds land at the
//   next open), and buys shrink while pool price impact would
//   exceed 60 bps.
//
// The 6-bar cadence gives up to twelve decision points in 72 scored
// hours, clearing the minimum-trade guardrail through rotation and
// trims even in a quiet tape. With no warm-up the first decision is
// at bar 6 on the 6h return alone. No clock, no RNG: fixed
// parameters and sorted iteration only, so both graded runs agree.
import { runBars, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

const EVERY = 6;
const STOP = 0.10;
const VOL_FULL = 0.02; // hourly vol at or below this earns full size
const VOL_MAX = 0.06; // hourly vol above this is skipped outright
const MAX_IMPACT_BPS = 60n; // shrink buys past this pool impact
const SLIP_BPS = 300; // hourly bars: fills land at the next open

const closesBySymbol = new Map<string, (number | null)[]>();
let nextDecision = 0;
let queuedBuys: { symbol: string; weight: number }[] | null = null;

function ret(symbol: string, seq: number, lookback: number): number | null {
  const closes = closesBySymbol.get(symbol);
  if (closes === undefined) return null;
  const now = closes[seq];
  const then = closes[seq - lookback];
  if (now == null || then == null || then <= 0) return null;
  return now / then - 1;
}

function mean24(symbol: string, seq: number): number | null {
  const closes = closesBySymbol.get(symbol);
  if (closes === undefined || seq < 23) return null;
  let sum = 0;
  let n = 0;
  for (let i = seq - 23; i <= seq; i++) {
    const c = closes[i];
    if (c != null) {
      sum += c;
      n++;
    }
  }
  return n >= 18 ? sum / n : null;
}

function hourlyVol(symbol: string, seq: number): number | null {
  const closes = closesBySymbol.get(symbol);
  if (closes === undefined || seq < 12) return null;
  const rets: number[] = [];
  for (let i = Math.max(1, seq - 23); i <= seq; i++) {
    const a = closes[i - 1];
    const b = closes[i];
    if (a != null && b != null && a > 0) rets.push(b / a - 1);
  }
  if (rets.length < 10) return null;
  const mean = rets.reduce((x, y) => x + y, 0) / rets.length;
  const variance = rets.reduce((x, y) => x + (y - mean) * (y - mean), 0) / rets.length;
  return Math.sqrt(variance);
}

await runBars({
  onHello(state) {
    nextDecision = state.warmupBars > 0 ? state.warmupBars : 6;
  },
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const closes = closesBySymbol.get(symbol) ?? [];
      const close = state.close(symbol);
      closes.push(close === null ? null : Number(close));
      closesBySymbol.set(symbol, closes);
    }
    if (state.warmingUp) return [];

    const equity = Number(state.equity);
    const placeBuys = (targets: { symbol: string; weight: number }[]): BuyInput[] => {
      const orders: BuyInput[] = [];
      let cash = state.cash;
      for (const target of targets) {
        if (orders.length >= state.hello.caps.max_orders_per_bar) break;
        if (state.close(target.symbol) === null) continue;
        const held = Number(state.value(target.symbol, state.positions.get(target.symbol)?.qty ?? 0n));
        let amount = BigInt(Math.floor(target.weight * equity - held));
        const room = state.weightRoom(target.symbol);
        if (amount > room) amount = room;
        if (amount > cash) amount = cash;
        while (amount > 0n) {
          const impact = state.impactBps(target.symbol, amount);
          if (impact === null || impact <= MAX_IMPACT_BPS) break;
          amount = (amount * 3n) / 4n;
        }
        if (amount < BigInt(state.hello.fees.min_notional_quote_units)) continue;
        orders.push({ side: 'buy', symbol: target.symbol, notional_quote_units: amount, max_slippage_bps: SLIP_BPS });
        cash -= amount;
      }
      return orders;
    };

    if (queuedBuys !== null) {
      const targets = queuedBuys;
      queuedBuys = null;
      return placeBuys(targets);
    }
    if (batch.seq < nextDecision) return [];
    nextDecision = batch.seq + EVERY;

    const scored: { symbol: string; score: number; volScale: number }[] = [];
    const r24s: number[] = [];
    let priced = 0;
    for (const { symbol } of state.hello.symbols) {
      const closes = closesBySymbol.get(symbol);
      const now = closes === undefined ? null : closes[batch.seq];
      if (now == null) continue;
      priced++;
      const r24 = ret(symbol, batch.seq, 24);
      const r12 = ret(symbol, batch.seq, 12);
      const r6 = ret(symbol, batch.seq, 6);
      let score: number | null = null;
      if (r24 !== null) r24s.push(r24);
      if (r24 !== null && r12 !== null && r6 !== null) {
        if (r24 < 0 || r6 < -0.02) continue; // trend filter, no falling knives
        score = 0.4 * r24 + 0.35 * r12 + 0.25 * r6;
        const mean = mean24(symbol, batch.seq);
        if (mean !== null && mean > 0) score += 0.25 * (now / mean - 1);
      } else if (r6 !== null) {
        score = r6;
      }
      if (score === null || score <= 0) continue;
      const vol = hourlyVol(symbol, batch.seq);
      if (vol !== null && vol > VOL_MAX) continue; // volatility gate
      const volScale = vol === null || vol <= VOL_FULL ? 1 : Math.max(0.4, VOL_FULL / vol);
      scored.push({ symbol, score, volScale });
    }
    scored.sort((a, b) => b.score - a.score);

    const capWeight = state.hello.caps.max_weight_bps / 10000;
    let targets: { symbol: string; weight: number }[];
    if (priced === 0) {
      targets = [];
    } else if (scored.length === 0 && batch.seq < 24 && state.positions.size === 0) {
      // No signal yet and nothing held: hold the equal basket so an
      // early rally is not missed entirely, then let momentum rule.
      const symbols = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);
      const weight = Math.min(1 / Math.max(1, symbols.length), capWeight);
      targets = symbols.map((symbol) => ({ symbol, weight }));
    } else if (r24s.length >= 3 && [...r24s].sort((a, b) => a - b)[Math.floor(r24s.length / 2)] < -0.03) {
      targets = []; // market gate: whole tape falling, hold cash
    } else {
      // Breadth sets exposure: one trending name is one capped slot,
      // a full slate of leaders is fully invested, vol-scaled.
      const topN = Math.max(2, Math.ceil(1 / Math.max(0.05, capWeight)));
      targets = scored.slice(0, topN).map((x) => ({ symbol: x.symbol, weight: capWeight * x.volScale }));
    }
    const want = new Map(targets.map((t) => [t.symbol, t.weight]));

    const sells: OrderInput[] = [];
    for (const [symbol, pos] of state.positions) {
      const value = Number(state.value(symbol, pos.qty));
      const weight = equity > 0 ? value / equity : 0;
      const target = want.get(symbol) ?? 0;
      const stopped = value < Number(pos.cost) * (1 - STOP);
      if (target === 0 || stopped) {
        sells.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIP_BPS });
      } else if (weight > target + 0.05 && value > 0) {
        const excess = BigInt(Math.floor(((weight - target) * equity) / value * Number(pos.qty)));
        if (excess > 0n && excess < pos.qty) {
          sells.push({ side: 'sell', symbol, qty: excess, max_slippage_bps: SLIP_BPS });
        }
      }
    }
    if (sells.length > 0) {
      queuedBuys = targets;
      return sells.slice(0, state.hello.caps.max_orders_per_bar);
    }
    return placeBuys(targets);
  },
});
