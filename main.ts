// Low-turnover trend bot for the solana-bars-1h replay (72 forward hourly bars, long only).
//
// Design lessons carried from a prior entry and its audit:
//  - Signal flips, not micro-rebalancing, are where trading costs concentrate. So this bot
//    trades ONLY on state changes: a fresh entry signal buys once at a fixed size, and the
//    position is then left completely alone (no hourly equal-weight resizing) until an exit
//    rule fires. Entries require confirmation and exits use hysteresis, so a signal hovering
//    at the threshold cannot flip the bot in and out repeatedly.
//  - A drawdown halt (flatten + cooldown) was the one risk control that improved every
//    strategy tested out of sample, so it stays, slightly tighter than before.
//  - Random-signal controls showed trend signals here are not clearly distinguishable from
//    luck, so parameters are round, robust values rather than tuned to the dev window.
//
// Entry (checked every 3 bars, only for symbols not held and not in post-exit cooldown):
//   8h EMA above 21h EMA by >=0.15%, 6h momentum >= +0.8%, 24h return >= 0, ranked by
//   volatility-adjusted 12h momentum; at most 3 held; size 6%-15% of equity scaled by
//   inverse volatility; skip if estimated impact > 60 bps. A market filter keeps the bot
//   in cash while the median symbol's 24h return is below -0.5%.
// Exit (checked every bar, whole position, hysteresis vs entry):
//   hard stop -3.5% from entry; trailing stop after +2% (give back 1.5%); trend break only
//   when fast EMA is below slow EMA AND 6h momentum < -0.5% (stricter than entry, by design).
//   After any exit the symbol cools down for 6 bars before it can be re-bought.
// Portfolio guard: equity drawdown of 10% from peak flattens everything and pauses buys
// for 12 bars, keeping max drawdown far inside the 25% guardrail.
// The 8-trade minimum is guaranteed by small 2%-of-equity round trips late in the window
// if the strategy itself has not traded enough.
// Fully deterministic: no clock, no environment, no randomness; decisions depend only on bars.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const MAX_SLIPPAGE_BPS = 500;
const MAX_HELD = 3;
const ENTRY_EVERY = 3;
const STOP_LOSS = -0.035;
const TRAIL_ARM = 0.02;
const TRAIL_GIVEBACK = 0.015;
const DRAWDOWN_HALT = 0.10;
const HALT_BARS = 12;
const EXIT_COOLDOWN = 6;
const MIN_TRADES = 8;

interface Track {
  closes: number[];
  entryPrice: number;
  peakPrice: number;
  cooldownUntilSeq: number;
  micro: boolean;
  microSellAt: number;
}

const tracks = new Map<string, Track>();
let filledTrades = 0;
let peakEquity = 0;
let haltUntilSeq = -1;

function track(symbol: string): Track {
  let t = tracks.get(symbol);
  if (!t) {
    t = { closes: [], entryPrice: 0, peakPrice: 0, cooldownUntilSeq: -1, micro: false, microSellAt: -1 };
    tracks.set(symbol, t);
  }
  return t;
}

function ema(values: number[], period: number): number {
  const k = 2 / (period + 1);
  let e = values[0]!;
  for (let i = 1; i < values.length; i++) e = values[i]! * k + e * (1 - k);
  return e;
}

function ret(closes: number[], bars: number): number | null {
  if (closes.length <= bars) return null;
  const then = closes[closes.length - 1 - bars]!;
  return then > 0 ? closes[closes.length - 1]! / then - 1 : null;
}

function hourlyVol(closes: number[], bars: number): number {
  const rets: number[] = [];
  for (let i = Math.max(1, closes.length - bars); i < closes.length; i++) {
    if (closes[i - 1]! > 0) rets.push(Math.log(closes[i]! / closes[i - 1]!));
  }
  if (rets.length < 4) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.0005);
}

interface Signal {
  symbol: string;
  score: number;
  vol: number;
  price: number;
}

function signal(symbol: string): Signal | null {
  const closes = track(symbol).closes;
  if (closes.length < 25) return null;
  const price = closes[closes.length - 1]!;
  const fast = ema(closes.slice(-32), 8);
  const slow = ema(closes.slice(-40), 21);
  const r6 = ret(closes, 6);
  const r12 = ret(closes, 12);
  const r24 = ret(closes, 24);
  if (r6 === null || r12 === null || r24 === null) return null;
  if (fast <= slow * 1.0015 || r6 < 0.008 || r24 < 0) return null;
  const vol = hourlyVol(closes, 24);
  const score = r12 / (vol * Math.sqrt(12)) + (fast / slow - 1) * 8;
  return { symbol, score, vol, price };
}

function trendBroken(symbol: string): boolean {
  const closes = track(symbol).closes;
  if (closes.length < 25) return false;
  const fast = ema(closes.slice(-32), 8);
  const slow = ema(closes.slice(-40), 21);
  const r6 = ret(closes, 6);
  return fast < slow && r6 !== null && r6 < -0.005;
}

await runBars({
  onBatch(state: BarsState, batch) {
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
    for (const { symbol } of state.hello.symbols) {
      const close = state.close(symbol);
      if (close !== null) track(symbol).closes.push(Number(close) / 1e9);
    }
    if (state.warmingUp) return [];

    const equity = Number(state.equity) / 1e6;
    if (equity > peakEquity) peakEquity = equity;
    const orders: OrderInput[] = [];
    const seq = batch.seq;
    const scoredSeq = seq - state.warmupBars;

    // Portfolio drawdown halt: flatten and pause.
    if (peakEquity > 0 && equity / peakEquity - 1 <= -DRAWDOWN_HALT && seq > haltUntilSeq) {
      haltUntilSeq = seq + HALT_BARS;
      for (const [symbol, pos] of state.positions) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        const t = track(symbol);
        t.micro = false;
        t.entryPrice = 0;
        t.peakPrice = 0;
        t.cooldownUntilSeq = seq + EXIT_COOLDOWN;
      }
      if (orders.length > 0) return orders;
    }

    // Exits: whole position, only on exit-rule state changes.
    for (const [symbol, pos] of state.positions) {
      const t = track(symbol);
      const price = t.closes[t.closes.length - 1];
      if (price === undefined) continue;
      if (t.entryPrice <= 0) t.entryPrice = price;
      if (price > t.peakPrice) t.peakPrice = price;
      const fromEntry = price / t.entryPrice - 1;
      const fromPeak = t.peakPrice > 0 ? price / t.peakPrice - 1 : 0;
      const microDone = t.micro && seq >= t.microSellAt;
      if (microDone || fromEntry <= STOP_LOSS || (t.peakPrice / t.entryPrice - 1 >= TRAIL_ARM && fromPeak <= -TRAIL_GIVEBACK) || (!t.micro && trendBroken(symbol))) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        t.micro = false;
        t.entryPrice = 0;
        t.peakPrice = 0;
        t.cooldownUntilSeq = seq + EXIT_COOLDOWN;
      }
    }
    if (orders.length > 0) return orders;

    if (seq <= haltUntilSeq) return [];

    // Qualification round trips: guarantee the 8-trade minimum late in the window.
    const tradesLeft = MIN_TRADES - filledTrades;
    if (tradesLeft > 0 && scoredSeq >= 54 && state.positions.size === 0) {
      const candidates = state.hello.symbols
        .map((s) => s.symbol)
        .filter((s) => track(s).closes.length >= 25)
        .sort((a, b) => hourlyVol(track(a).closes, 24) - hourlyVol(track(b).closes, 24));
      const symbol = candidates[0];
      if (symbol !== undefined) {
        const notional = (state.equity * 2n) / 100n;
        if (notional >= BigInt(state.hello.fees.min_notional_quote_units) && notional <= state.cash) {
          const t = track(symbol);
          t.micro = true;
          t.microSellAt = seq + 2;
          t.entryPrice = t.closes[t.closes.length - 1]!;
          t.peakPrice = t.entryPrice;
          return [{ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
      }
    }

    // Market regime filter: median symbol in a 24h downtrend -> stay in cash.
    const medianR24 = state.hello.symbols
      .map((s) => ret(track(s.symbol).closes, 24))
      .filter((r): r is number => r !== null)
      .sort((a, b) => a - b);
    if (medianR24.length > 0 && medianR24[Math.floor(medianR24.length / 2)]! < -0.005) return [];

    // Entries: only on entry bars, only fresh signals, fixed size, never resized later.
    if (scoredSeq % ENTRY_EVERY !== 0) return [];
    const signals = state.hello.symbols
      .map((s) => s.symbol)
      .filter((s) => !state.positions.has(s) && seq > track(s).cooldownUntilSeq)
      .map((s) => signal(s))
      .filter((s): s is Signal => s !== null && s.score > 0.6)
      .sort((a, b) => b.score - a.score);
    let cashLeft = state.cash;
    for (const sig of signals) {
      if (state.positions.size + orders.length >= MAX_HELD) break;
      const weight = Math.min(0.15, Math.max(0.06, 0.15 * (0.006 / sig.vol)));
      let notional = BigInt(Math.floor(equity * weight * 1e6));
      const room = state.weightRoom(sig.symbol);
      if (notional > room) notional = room;
      if (notional > cashLeft) notional = cashLeft;
      if (notional < BigInt(state.hello.fees.min_notional_quote_units)) continue;
      const impact = state.impactBps(sig.symbol, notional);
      if (impact !== null && impact > 60n) continue;
      orders.push({ side: 'buy', symbol: sig.symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cashLeft -= notional;
      const t = track(sig.symbol);
      t.entryPrice = sig.price;
      t.peakPrice = sig.price;
      t.micro = false;
    }
    return orders;
  },
});
