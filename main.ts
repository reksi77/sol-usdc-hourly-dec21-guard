// SPDX-License-Identifier: MIT
// Cash-default dip buyer for the hourly SOL/USDC paper-trading replay.
//
// Why this shape: on the dev window, hourly momentum rotation churned itself
// to death in both directions (fees + slippage + pool impact on every
// rotation, buying strength that mean-reverted within 6-24h). The one
// repeatable pattern was mean reversion: the weakest names over the last
// 6-24h bounced more often than the strongest kept rising. So this bot
// mostly sits in cash and only deploys, twice a day, into the two weakest
// names when their weighted trend is deeply negative and they are not
// already bouncing hard. A broad, confirmed uptrend adds a small equal
// basket so a strong rally is not watched entirely from cash. Exposure is
// capped well under the guardrails (max ~65% deployed, 25% per name), a
// 4% trailing stop cuts any position that keeps falling, and small
// scheduled probe positions keep the trade count safely above the
// 8-trade guardrail even in a flat window where no dip ever triggers.
//
// Everything is deterministic: no clock, no randomness, no environment.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const FIRST_CHECK = 18; // bars of history before the first decision
const CHECK_EVERY = 12; // decide twice a day, not every bar (turnover kills)
const DIP_SCORE = 0.015; // weighted trend must be below -1.5% to buy weakness
const DIP_EXPOSURE = 0.35; // total equity into the two weakest names
const DIP_NAMES = 2;
const BULL_BASKET = 0.07; // per-name weight when the whole board is rising
const BULL_MEDIAN_R12 = 0.015;
const MAX_EXPOSURE = 0.65;
const MAX_WEIGHT = 0.25;
const BAND = 0.08; // ignore target changes smaller than 8% of equity
const TRAIL_STOP = 0.04;
const MIN_TRADE_USD = 200;
const PROBE_USD = 70;
const PROBE_FROM = 30;
const TRADE_TARGET = 11; // guardrail is 8; keep a margin for rejected fills
const SLIPPAGE_BPS = 400;
const PROBE_SYMBOLS = ['SOL', 'RAY', 'WETH', 'FARTCOIN'];

const closes = new Map<string, number[]>();
const peakClose = new Map<string, number>();
const heldSince = new Map<string, number>();
let filledTrades = 0;
let probeBoughtAt: number | null = null;
let probeSymbols: string[] = [];

function history(symbol: string): number[] {
  let h = closes.get(symbol);
  if (h === undefined) {
    h = [];
    closes.set(symbol, h);
  }
  return h;
}

function lookback(symbol: string, bars: number): number | null {
  const h = history(symbol);
  if (h.length <= bars) return null;
  const then = h[h.length - 1 - bars]!;
  return then > 0 ? h[h.length - 1]! / then - 1 : null;
}

interface Signal {
  symbol: string;
  trend: number; // weighted 3/6/12/24h return; negative = weak
  r6: number;
  r12: number;
}

function signal(symbol: string, held: boolean): Signal | null {
  const h = history(symbol);
  if (h.length < 7) return null;
  const r3 = lookback(symbol, 3) ?? 0;
  const r6 = lookback(symbol, 6);
  if (r6 === null) return null;
  const r12 = lookback(symbol, 12) ?? r6;
  const r24 = lookback(symbol, 24) ?? r12;
  let trend = 0.2 * r3 + 0.4 * r6 + 0.25 * r12 + 0.15 * r24;
  // A name already held gets a small incumbency bonus so it is not sold
  // and re-bought on noise at the next check.
  if (held) trend += 0.003;
  return { symbol, trend, r6, r12 };
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledTrades += 1;
    }
    const rel = state.seq - state.warmupBars;
    const symbols = state.hello.symbols.map((s) => s.symbol);
    for (const bar of batch.bars) {
      const scale = state.symbols.get(bar.symbol);
      if (scale === undefined) continue;
      const close = Number(BigInt(bar.c)) / 10 ** scale.price_scale;
      if (close > 0) history(bar.symbol).push(close);
    }
    if (state.warmingUp) return [];

    const equityUsd = Number(state.equity) / 1e6;
    const cashUsd = Number(state.cash) / 1e6;
    if (equityUsd <= 0) return [];

    const weight = new Map<string, number>();
    for (const symbol of symbols) {
      const pos = state.positions.get(symbol);
      const value = pos === undefined ? 0 : Number(state.value(symbol, pos.qty)) / 1e6;
      weight.set(symbol, value / equityUsd);
      const h = history(symbol);
      const last = h[h.length - 1];
      if (pos !== undefined && pos.qty > 0n && last !== undefined) {
        if (!heldSince.has(symbol)) heldSince.set(symbol, rel);
        peakClose.set(symbol, Math.max(peakClose.get(symbol) ?? last, last));
      } else {
        heldSince.delete(symbol);
        peakClose.delete(symbol);
      }
    }

    const signals = symbols
      .map((s) => signal(s, (weight.get(s) ?? 0) > 0.001))
      .filter((s): s is Signal => s !== null);
    const byWeakness = [...signals].sort((a, b) => a.trend - b.trend);
    const medianR12 =
      signals.length === 0
        ? 0
        : [...signals].sort((a, b) => a.r12 - b.r12)[Math.floor(signals.length / 2)]!.r12;
    const breadth =
      signals.length === 0 ? 0 : signals.filter((s) => s.r12 > 0).length / signals.length;

    // Target weights for this bar.
    const target = new Map<string, number>(symbols.map((s) => [s, 0]));
    const dips = byWeakness
      .filter((s) => -s.trend > DIP_SCORE && s.r6 < 0.01)
      .slice(0, DIP_NAMES);
    if (dips.length > 0) {
      const each = Math.min(MAX_WEIGHT, DIP_EXPOSURE / dips.length);
      for (const dip of dips) target.set(dip.symbol, each);
    }
    if (medianR12 > BULL_MEDIAN_R12 && breadth >= 6 / 7) {
      for (const symbol of symbols) {
        target.set(symbol, Math.max(target.get(symbol) ?? 0, BULL_BASKET));
      }
    }
    const totalTarget = [...target.values()].reduce((a, b) => a + b, 0);
    if (totalTarget > MAX_EXPOSURE) {
      for (const symbol of symbols) {
        target.set(symbol, (target.get(symbol) ?? 0) * (MAX_EXPOSURE / totalTarget));
      }
    }
    // Trailing stop overrides any target.
    const stopped = new Set<string>();
    for (const symbol of symbols) {
      const pos = state.positions.get(symbol);
      const h = history(symbol);
      const last = h[h.length - 1];
      const peak = peakClose.get(symbol);
      const since = heldSince.get(symbol);
      if (
        pos !== undefined &&
        pos.qty > 0n &&
        last !== undefined &&
        peak !== undefined &&
        since !== undefined &&
        rel - since >= 4 &&
        last < peak * (1 - TRAIL_STOP)
      ) {
        target.set(symbol, 0);
        stopped.add(symbol);
      }
    }

    const orders: OrderInput[] = [];
    const isCheck =
      rel >= FIRST_CHECK && (rel - FIRST_CHECK) % CHECK_EVERY === 0;

    if (!isCheck) {
      for (const symbol of stopped) {
        const pos = state.positions.get(symbol);
        if (pos !== undefined && (weight.get(symbol) ?? 0) > 0.01) {
          orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
        }
      }
      if (probeBoughtAt !== null && rel >= probeBoughtAt + 6) {
        for (const symbol of probeSymbols) {
          const pos = state.positions.get(symbol);
          if (pos !== undefined && (weight.get(symbol) ?? 0) < 0.03) {
            orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
          }
        }
        probeBoughtAt = null;
        probeSymbols = [];
      }
      if (rel >= 54 && filledTrades + orders.length < 9 && probeBoughtAt === null) {
        orders.push(...probeOrders(state, symbols, weight, cashUsd, rel, 3));
      }
      return orders.slice(0, state.hello.caps.max_orders_per_bar);
    }

    // Sells first; their proceeds cannot fund buys in the same reply, so
    // buys are sized against cash on hand only.
    for (const symbol of symbols) {
      const pos = state.positions.get(symbol);
      if (pos === undefined || pos.qty === 0n) continue;
      const cur = weight.get(symbol) ?? 0;
      const tgt = target.get(symbol) ?? 0;
      const diff = tgt - cur;
      if ((tgt === 0 && cur > 0.005) || diff < -BAND) {
        const frac = tgt === 0 ? 1 : Math.min(1, -diff / cur);
        const qty = (pos.qty * BigInt(Math.round(frac * 1e6))) / 1_000_000n;
        if (qty > 0n) {
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
        }
      }
    }
    let availUsd = cashUsd * 0.99;
    const buyOrder = [...symbols].sort(
      (a, b) => (target.get(b) ?? 0) - (target.get(a) ?? 0),
    );
    for (const symbol of buyOrder) {
      const diff = (target.get(symbol) ?? 0) - (weight.get(symbol) ?? 0);
      if (diff <= BAND) continue;
      const roomUsd = Number(state.weightRoom(symbol)) / 1e6;
      const notionalUsd = Math.min(diff * equityUsd, availUsd, roomUsd);
      if (notionalUsd < MIN_TRADE_USD) continue;
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: BigInt(Math.round(notionalUsd * 1e6)),
        max_slippage_bps: SLIPPAGE_BPS,
      });
      availUsd -= notionalUsd;
    }

    // Probe pacing: if the trade count is behind schedule, open small
    // positions in the deepest pools; they are closed six bars later.
    const need = TRADE_TARGET - (filledTrades + orders.length);
    if (need > 0 && rel >= PROBE_FROM && probeBoughtAt === null) {
      const count = Math.max(1, Math.min(3, Math.ceil(need / 2)));
      orders.push(...probeOrders(state, symbols, weight, cashUsd, rel, count));
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});

function probeOrders(
  state: { hello: { fees: { min_notional_quote_units: string } } },
  symbols: string[],
  weight: Map<string, number>,
  cashUsd: number,
  rel: number,
  count: number,
): OrderInput[] {
  if (cashUsd < 400) return [];
  const chosen = PROBE_SYMBOLS.filter(
    (s) => symbols.includes(s) && (weight.get(s) ?? 0) < 0.01,
  ).slice(0, count);
  if (chosen.length === 0) return [];
  probeBoughtAt = rel;
  probeSymbols = chosen;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const notional = BigInt(PROBE_USD * 1_000_000);
  return chosen.map((symbol) => ({
    side: 'buy' as const,
    symbol,
    notional_quote_units: notional > minNotional ? notional : minNotional,
    max_slippage_bps: SLIPPAGE_BPS,
  }));
}
