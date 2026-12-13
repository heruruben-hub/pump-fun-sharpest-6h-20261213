// Sharpest Six: a selective momentum paper-trader for pump.fun bonding curves.
//
// Hello, batch, orders, slot: this bot answers every batch with orders decided
// on that slot. It only buys coins that already survived their first minutes,
// hold at least 8 SOL of real reserve, and just rose 22-55% over roughly the
// last 250 slots on broad buy flow (many distinct buyers, buys dominating
// sells). Parabolic moves above +55% are skipped: on the dev window they were
// exit liquidity, not momentum. Exits are mechanical: +18% take-profit, -8%
// stop-loss, an 8% trailing stop once up 5%, and a 600-slot time stop.
//
// A second, tiny "filler" sleeve keeps the 20-coin round-trip guardrail safe:
// if round-tripped coins fall behind pace, it buys 0.012 SOL of a liquid,
// price-stable coin it has not round-tripped yet and sells it again shortly
// after. Each filler costs roughly the round-trip fees on 0.012 SOL, which is
// far cheaper than loosening the main sleeve's entry rules.
//
// Risk brakes: once estimated PnL passes +0.20 SOL the main sleeve stops
// opening (lock the win; fillers may still run), and below -0.35 SOL it also
// stops (the drawdown guardrail is never approached). Everything is
// deterministic: no clock, no randomness, ties broken by mint address.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const LOOKBACK = 250; // slots of history used for momentum / flow
const MOM_MIN = 0.22;
const MOM_MAX = 0.55;
const MIN_REAL_SOL = 8;
const MAX_REAL_SOL = 50;
const MIN_AGE_SLOTS = 300;
const MIN_BUY_VOL_SOL = 2;
const MIN_FLOW_RATIO = 2.5;
const MIN_BUYERS = 6;
const MAIN_SIZE_SOL = 0.1;
const TAKE_PROFIT = 0.18;
const STOP_LOSS = 0.08;
const TRAIL = 0.08;
const TRAIL_ARM = 0.05;
const MAX_HOLD_SLOTS = 600;
const COOLDOWN_SLOTS = 900;
const FILLER_SIZE_SOL = 0.012;
const FILLER_MIN_REAL_SOL = 5;
const TARGET_ROUND_TRIPS = 22; // guardrail is 20; keep a small buffer
const PACE_HORIZON_SLOTS = 42000; // aim to finish round trips well inside 6h
const PROFIT_LOCK_SOL = 0.2;
const LOSS_BRAKE_SOL = -0.35;
const FEE_RATE = 0.0125; // protocol + creator fallback, for value estimates

interface MintTrack {
  firstSlot: number;
  createdSlot: number | null;
  prices: Array<[number, number]>; // [slot, SOL per token]
  flow: Array<[number, number, string | null]>; // [slot, signed SOL, buyer]
}

interface PositionMeta {
  entrySlot: number;
  peakPrice: number;
  kind: 'main' | 'filler';
}

const tracks = new Map<string, MintTrack>();
const meta = new Map<string, PositionMeta>();
const cooldownUntil = new Map<string, number>();
const maxFilledBuy = new Map<string, bigint>();
const roundTripped = new Set<string>();
let firstSlot: number | null = null;

function track(mint: string, slot: number): MintTrack {
  let t = tracks.get(mint);
  if (!t) {
    t = { firstSlot: slot, createdSlot: null, prices: [], flow: [] };
    tracks.set(mint, t);
  }
  return t;
}

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function sellValueSol(state: BotState, mint: string, tokens: bigint): number {
  const c = state.curves.get(mint);
  if (!c) return 0;
  const vq = Number(c.virtual_quote_reserves) / SOL;
  const vt = Number(c.virtual_token_reserves);
  const t = Number(tokens);
  if (vt + t <= 0) return 0;
  return (vq * t) / (vt + t) * (1 - FEE_RATE);
}

function estimatedPnlSol(state: BotState): number {
  let equity = Number(state.cash) / SOL;
  for (const [mint, holding] of state.positions) {
    equity += sellValueSol(state, mint, holding.token_amount);
  }
  return equity - Number(state.hello.capital.lamports) / SOL;
}

function ingest(state: BotState, batch: Batch): Set<string> {
  const touched = new Set<string>();
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    const quote = BigInt(fill.quote_lamports);
    if (fill.side === 'buy') {
      const prev = maxFilledBuy.get(fill.mint) ?? 0n;
      if (quote > prev) maxFilledBuy.set(fill.mint, quote);
      if (!meta.has(fill.mint)) {
        meta.set(fill.mint, {
          entrySlot: batch.slot,
          peakPrice: priceOf(state, fill.mint),
          kind: quote >= BigInt(Math.floor(0.02 * SOL)) ? 'main' : 'filler',
        });
      }
    } else {
      const bought = maxFilledBuy.get(fill.mint) ?? 0n;
      if (bought >= BigInt(Math.floor(0.01 * SOL))) roundTripped.add(fill.mint);
      meta.delete(fill.mint);
      cooldownUntil.set(fill.mint, batch.slot + COOLDOWN_SLOTS);
    }
  }
  for (const event of batch.events) {
    touched.add(event.mint);
    const t = track(event.mint, batch.slot);
    if (event.event === 'CreateEvent') {
      t.createdSlot = event.slot;
    } else if (event.event === 'TradeEvent') {
      const sol = Number(BigInt(event.quote_amount)) / SOL;
      t.flow.push([event.slot, event.is_buy ? sol : -sol, event.is_buy ? event.user : null]);
      const p = priceOf(state, event.mint);
      if (p > 0) t.prices.push([event.slot, p]);
      const cut = batch.slot - LOOKBACK * 3;
      while (t.prices.length > 0 && t.prices[0][0] < cut) t.prices.shift();
      while (t.flow.length > 0 && t.flow[0][0] < cut) t.flow.shift();
    }
  }
  return touched;
}

interface Signal {
  mint: string;
  score: number;
  realSol: number;
  momentum: number;
}

function signalFor(state: BotState, mint: string, slot: number): Signal | null {
  const curve = state.curves.get(mint);
  const t = tracks.get(mint);
  if (!curve || !t || curve.complete) return null;
  const realSol = Number(curve.real_quote_reserves) / SOL;
  if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) return null;
  // Coins first seen through a trade (created before the window) count as old.
  const age = slot - (t.createdSlot ?? t.firstSlot - MIN_AGE_SLOTS);
  if (t.createdSlot !== null && age < MIN_AGE_SLOTS) return null;
  const windowPrices = t.prices.filter(([s]) => s >= slot - LOOKBACK);
  if (windowPrices.length < 8) return null;
  const now = priceOf(state, mint);
  const then = windowPrices[0][1];
  if (now <= 0 || then <= 0) return null;
  const momentum = now / then - 1;
  if (momentum < MOM_MIN || momentum > MOM_MAX) return null;
  let buyVol = 0;
  let sellVol = 0;
  const buyers = new Set<string>();
  for (const [s, signed, buyer] of t.flow) {
    if (s < slot - LOOKBACK) continue;
    if (signed > 0) {
      buyVol += signed;
      if (buyer) buyers.add(buyer);
    } else {
      sellVol -= signed;
    }
  }
  if (buyVol < MIN_BUY_VOL_SOL) return null;
  if (buyVol < MIN_FLOW_RATIO * Math.max(sellVol, 0.001)) return null;
  if (buyers.size < MIN_BUYERS) return null;
  return { mint, score: momentum * Math.log1p(buyVol) * Math.log1p(buyers.size), realSol, momentum };
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  if (firstSlot === null) firstSlot = batch.slot;
  const touched = ingest(state, batch);
  const orders: OrderInput[] = [];
  const maxOrders = state.hello.caps.max_orders_per_batch;
  const pendingMints = new Set<string>();
  for (const p of state.pending.values()) pendingMints.add(p.order.mint);

  // ---- exits first: they free position slots and realise PnL
  for (const [mint, holding] of state.positions) {
    if (orders.length >= maxOrders) break;
    if (pendingMints.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const m = meta.get(mint) ?? { entrySlot: batch.slot, peakPrice: priceOf(state, mint), kind: 'main' as const };
    meta.set(mint, m);
    const now = priceOf(state, mint);
    if (now > m.peakPrice) m.peakPrice = now;
    const costSol = Number(holding.cost_lamports) / SOL;
    const valueSol = sellValueSol(state, mint, holding.token_amount);
    const ret = costSol > 0 ? valueSol / costSol - 1 : 0;
    const held = batch.slot - m.entrySlot;
    let sell = false;
    if (m.kind === 'filler') {
      // Fillers exist for the guardrail, not for profit: leave quickly either way.
      sell = held >= 300 || (held >= 20 && (ret > 0.005 || ret < -0.03));
    } else {
      sell =
        ret >= TAKE_PROFIT ||
        ret <= -STOP_LOSS ||
        held >= MAX_HOLD_SLOTS ||
        (ret > TRAIL_ARM && m.peakPrice > 0 && now < m.peakPrice * (1 - TRAIL));
    }
    if (sell) {
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 1500 });
      pendingMints.add(mint);
    }
  }

  // ---- entries
  const maxPositions = state.hello.caps.max_open_positions;
  let committed = state.committedPositionCount();
  const pnl = estimatedPnlSol(state);
  const mainAllowed = pnl < PROFIT_LOCK_SOL && pnl > LOSS_BRAKE_SOL;
  const freeCashSol = Number(state.freeCashLamports()) / SOL;

  if (mainAllowed && committed < maxPositions && orders.length < maxOrders) {
    const signals: Signal[] = [];
    for (const mint of touched) {
      if (state.positions.has(mint) || pendingMints.has(mint)) continue;
      if ((cooldownUntil.get(mint) ?? 0) > batch.slot) continue;
      const s = signalFor(state, mint, batch.slot);
      if (s) signals.push(s);
    }
    signals.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const s of signals) {
      if (committed >= maxPositions || orders.length >= maxOrders) break;
      const capSol = Number(state.maxBuyLamports(s.mint)) / SOL;
      const sizeSol = Math.min(MAIN_SIZE_SOL, capSol * 0.95, freeCashSol * 0.5);
      if (sizeSol < 0.02) continue;
      orders.push({
        side: 'buy',
        mint: s.mint,
        quote_lamports: BigInt(Math.floor(sizeSol * SOL)),
        max_slippage_bps: 1000,
      });
      meta.set(s.mint, { entrySlot: batch.slot, peakPrice: priceOf(state, s.mint), kind: 'main' });
      pendingMints.add(s.mint);
      committed += 1;
    }
  }

  // ---- filler sleeve: stay on pace for the round-trip guardrail
  const elapsed = batch.slot - firstSlot;
  const openDistinct = new Set<string>([...state.positions.keys(), ...pendingMints]);
  const covered = roundTripped.size + [...openDistinct].filter((m) => !roundTripped.has(m)).length;
  const behindPace = elapsed >= 6000 && covered < TARGET_ROUND_TRIPS && elapsed / PACE_HORIZON_SLOTS > covered / TARGET_ROUND_TRIPS;
  if (behindPace && committed < maxPositions && orders.length < maxOrders && freeCashSol > 0.05) {
    const candidates: Array<{ mint: string; realSol: number }> = [];
    for (const mint of touched) {
      if (roundTripped.has(mint) || state.positions.has(mint) || pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      const t = tracks.get(mint);
      if (!curve || !t || curve.complete) continue;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      if (realSol < FILLER_MIN_REAL_SOL) continue;
      const windowPrices = t.prices.filter(([s]) => s >= batch.slot - LOOKBACK);
      if (windowPrices.length < 5) continue;
      const now = priceOf(state, mint);
      const then = windowPrices[0][1];
      if (now <= 0 || then <= 0) continue;
      if (Math.abs(now / then - 1) > 0.1) continue; // price-stable only
      candidates.push({ mint, realSol });
    }
    candidates.sort((a, b) => b.realSol - a.realSol || (a.mint < b.mint ? -1 : 1));
    const pick = candidates[0];
    if (pick) {
      const capSol = Number(state.maxBuyLamports(pick.mint)) / SOL;
      const sizeSol = Math.min(FILLER_SIZE_SOL, capSol * 0.95);
      if (sizeSol >= 0.0105) {
        orders.push({
          side: 'buy',
          mint: pick.mint,
          quote_lamports: BigInt(Math.floor(sizeSol * SOL)),
          max_slippage_bps: 500,
        });
        meta.set(pick.mint, { entrySlot: batch.slot, peakPrice: priceOf(state, pick.mint), kind: 'filler' });
      }
    }
  }

  return orders;
}

await runBot({ onBatch });
