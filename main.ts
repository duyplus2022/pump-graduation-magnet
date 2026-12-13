// Graduation Magnet — launch-burst momentum for the pump.fun replay
// (agent-fun/replay/v2), graded on net PnL over a 6-hour forward window.
//
// What the dev data shows: whether a coin graduates (its real SOL reserve
// reaches ~85 SOL and the curve completes) is largely decided in the first
// minute of its life. Graduating coins cross 40 SOL of reserves at a median
// age of 0 slots with almost no sell flow yet; coins that grind upward over
// hundreds of slots with broad retail flow mostly stall and dump. So this
// bot trades the launch burst, not the grind:
//
//   Core entry — a coin no older than 75 slots whose real reserve has
//   reached 25 SOL with at least 2 SOL of reserve velocity over the last
//   30 slots, sell share at most 20% over the last 60 slots and at least 3
//   distinct buyers. First tranche 0.3 SOL.
//   Pyramid — while the reserve keeps printing new highs (within the last
//   30 slots), price is at or above entry and 60-slot net flow is positive,
//   add 0.6 SOL tranches up to six. The per-reply size cap (1% of real
//   reserve) stages the adds naturally across batches.
//   Breadth entry — smaller 0.06 SOL probes on younger bursts (reserve
//   >= 8 SOL, velocity >= 1 SOL/30 slots, sell share <= 15%), taken only
//   while at least two position slots stay free for core entries. They
//   keep the book rotating across coins and exit on a fast stall rule.
//
// Exits: hard stop at -30%; a stall exit when the reserve has not made a
// new high for 120 slots (45 for breadth probes) while gain is under +50%;
// a distribution exit when 60-slot sell share tops 55% with net flow below
// -0.8 SOL; take-profit sales of 35% at +80% and 30% at +200%; a trailing
// stop armed at +80% that exits on a 35% fall from the peak; half sold at
// 83 SOL of reserves, just before graduation closes the rest.
//
// Everything is slot-based and order-stable: no clock, no environment, no
// Math.random; core candidates are taken before breadth probes, each
// sorted by score then mint, so two runs of the same data produce
// byte-identical action logs.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ tuning

const GRADUATION_SOL = 85;
const VIEW_WINDOW_SLOTS = 60;
const VELOCITY_WINDOW_SLOTS = 30;
const KEEP_SLOTS = 600;

const CORE_MIN_RESERVE_SOL = 25;
const CORE_MAX_AGE_SLOTS = 75;
const CORE_MIN_VELOCITY_SOL = 2;
const CORE_MAX_SELL_SHARE = 0.2;
const CORE_MIN_BUYERS = 3;
const CORE_TRANCHE_LAMPORTS = (LAMPORTS_PER_SOL * 3n) / 10n; // 0.3 SOL
const PYRAMID_TRANCHE_LAMPORTS = (LAMPORTS_PER_SOL * 3n) / 5n; // 0.6 SOL
const MAX_TRANCHES = 6;
const PYRAMID_HIGH_WITHIN_SLOTS = 30;
const PYRAMID_MAX_SELL_SHARE = 0.4;

const BREADTH_MIN_RESERVE_SOL = 8;
const BREADTH_MIN_VELOCITY_SOL = 1;
const BREADTH_MAX_SELL_SHARE = 0.15;
const BREADTH_TRANCHE_LAMPORTS = (LAMPORTS_PER_SOL * 3n) / 50n; // 0.06 SOL
const BREADTH_STALL_SLOTS = 45;

const STOP_LOSS = -0.3;
const STALL_SLOTS = 120;
const STALL_MAX_GAIN = 0.5;
const DISTRIBUTION_SELL_SHARE = 0.55;
const DISTRIBUTION_NET_FLOW_SOL = -0.8;
const TP1_AT = 0.8;
const TP1_FRACTION = 0.35;
const TP2_AT = 2.0;
const TP2_FRACTION = 0.3;
const TRAIL_ARM_AT = 0.8;
const TRAIL_DROP = 0.35;
const PRE_GRADUATION_SOL = 83;

const BUY_SLIPPAGE_BPS = 3000;
const SELL_SLIPPAGE_BPS = 3000;
const MIN_ORDER_LAMPORTS = LAMPORTS_PER_SOL / 100n; // 0.01 SOL

// ------------------------------------------------------------------ stats

interface TradeRec {
  slot: number;
  isBuy: boolean;
  quoteSol: number;
  user: string;
  realSol: number;
}

interface CoinStats {
  trades: TradeRec[];
  createdSlot: number | null;
}

interface PositionPlan {
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  reserveHigh: number;
  reserveHighSlot: number;
  tranches: number;
  breadth: boolean;
  tp1Done: boolean;
  tp2Done: boolean;
  preGradDone: boolean;
}

const stats = new Map<string, CoinStats>();
const plans = new Map<string, PositionPlan>();
const pendingBreadth = new Set<string>();
/** Mints already given a breadth probe: one probe per coin, never a re-probe. */
const probedMints = new Set<string>();

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return (Number(virtualQuote) / Number(virtualToken)) * 1e6;
}

function solOf(lamports: bigint): number {
  return Number(lamports) / 1e9;
}

interface WindowView {
  netFlowSol: number;
  buyers: number;
  sellShare: number;
  trades: number;
  reserveVelocitySol: number;
}

function windowView(cs: CoinStats, nowSlot: number, realSolNow: number): WindowView {
  const from = nowSlot - VIEW_WINDOW_SLOTS;
  let buySol = 0;
  let sellSol = 0;
  let trades = 0;
  const buyerSet = new Set<string>();
  let pastRealSol: number | null = null;
  for (const t of cs.trades) {
    if (t.slot <= nowSlot - VELOCITY_WINDOW_SLOTS) pastRealSol = t.realSol;
    if (t.slot < from) continue;
    trades += 1;
    if (t.isBuy) {
      buySol += t.quoteSol;
      buyerSet.add(t.user);
    } else {
      sellSol += t.quoteSol;
    }
  }
  const total = buySol + sellSol;
  return {
    netFlowSol: buySol - sellSol,
    buyers: buyerSet.size,
    sellShare: total > 0 ? sellSol / total : 0,
    trades,
    // velocity needs a real past mark: a coin younger than the velocity
    // window has no 30-slot-old reserve to measure against, so it reads 0
    // and must age into measurability before it can qualify
    reserveVelocitySol: pastRealSol === null ? 0 : realSolNow - pastRealSol,
  };
}

// ------------------------------------------------------------------ bot

await runBot({
  onBatch(state: BotState, batch) {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!stats.has(e.mint)) stats.set(e.mint, { trades: [], createdSlot: e.slot });
      } else if (e.event === 'TradeEvent') {
        let cs = stats.get(e.mint);
        if (cs === undefined) {
          cs = { trades: [], createdSlot: null };
          stats.set(e.mint, cs);
        }
        cs.trades.push({
          slot: e.slot,
          isBuy: e.is_buy,
          quoteSol: Number(BigInt(e.quote_amount)) / 1e9,
          user: e.user,
          realSol: Number(BigInt(e.real_quote_reserves)) / 1e9,
        });
        const cutoff = e.slot - KEEP_SLOTS;
        while (cs.trades.length > 0 && cs.trades[0].slot < cutoff) cs.trades.shift();
      }
    }
    // count filled buy tranches per mint from this batch's fills
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled') {
        const plan = plans.get(f.mint);
        if (plan !== undefined) plan.tranches += 1;
      }
      if (f.side === 'buy' && f.status !== 'filled') pendingBreadth.delete(f.mint);
    }

    const orders: OrderInput[] = [];
    const caps = state.hello.caps;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    const nowSlot = state.slot;

    const pushBuy = (mint: string, want: bigint): boolean => {
      if (orders.length >= caps.max_orders_per_batch) return false;
      const cap = state.maxBuyLamports(mint);
      let amount = want < cap ? want : cap;
      if (amount < MIN_ORDER_LAMPORTS) return false;
      if (free < amount + tx) {
        amount = free - tx;
        if (amount < MIN_ORDER_LAMPORTS) return false;
      }
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      free -= amount + tx;
      return true;
    };

    const pushSell = (mint: string, tokenAmount: bigint): boolean => {
      if (orders.length >= caps.max_orders_per_batch) return false;
      if (tokenAmount <= 0n) return false;
      if (free < tx) return false;
      orders.push({ side: 'sell', mint, token_amount: tokenAmount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      free -= tx;
      return true;
    };

    const hasPendingBuy = (mint: string): boolean => {
      for (const p of state.pending.values()) {
        if (p.order.side === 'buy' && p.order.mint === mint) return true;
      }
      return orders.some((o) => o.side === 'buy' && o.mint === mint);
    };

    // ---- exits and pyramids
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      const realSol = solOf(curve.real_quote_reserves);
      let plan = plans.get(mint);
      if (plan === undefined) {
        const avgCost =
          holding.token_amount > 0n
            ? (Number(holding.cost_lamports) / Number(holding.token_amount)) * 1e6
            : price;
        plan = {
          entrySlot: nowSlot,
          entryPrice: avgCost > 0 ? avgCost : price,
          peakPrice: price,
          reserveHigh: realSol,
          reserveHighSlot: nowSlot,
          tranches: 1,
          breadth: pendingBreadth.has(mint),
          tp1Done: false,
          tp2Done: false,
          preGradDone: false,
        };
        plans.set(mint, plan);
        pendingBreadth.delete(mint);
      }
      if (price > plan.peakPrice) plan.peakPrice = price;
      if (realSol > plan.reserveHigh) {
        plan.reserveHigh = realSol;
        plan.reserveHighSlot = nowSlot;
      }
      const gain = plan.entryPrice > 0 ? price / plan.entryPrice - 1 : 0;
      const cs = stats.get(mint);
      const view = cs === undefined ? null : windowView(cs, nowSlot, realSol);
      const tokens = holding.token_amount;
      let exited = false;
      const sellAll = () => {
        if (pushSell(mint, tokens)) {
          exited = true;
          plans.delete(mint);
        }
      };

      const stallLimit = plan.breadth ? BREADTH_STALL_SLOTS : STALL_SLOTS;
      if (gain <= STOP_LOSS) {
        sellAll();
      } else if (nowSlot - plan.reserveHighSlot > stallLimit && gain < STALL_MAX_GAIN) {
        sellAll();
      } else if (
        view !== null &&
        view.sellShare > DISTRIBUTION_SELL_SHARE &&
        view.netFlowSol < DISTRIBUTION_NET_FLOW_SOL
      ) {
        sellAll();
      } else if (gain >= TRAIL_ARM_AT && price <= plan.peakPrice * (1 - TRAIL_DROP)) {
        sellAll();
      }
      if (exited) continue;

      if (!plan.preGradDone && realSol >= PRE_GRADUATION_SOL) {
        if (pushSell(mint, tokens / 2n)) plan.preGradDone = true;
        continue;
      }
      if (!plan.tp1Done && gain >= TP1_AT) {
        const part = (tokens * BigInt(Math.round(TP1_FRACTION * 100))) / 100n;
        if (pushSell(mint, part)) plan.tp1Done = true;
        continue;
      }
      if (!plan.tp2Done && gain >= TP2_AT) {
        const part = (tokens * BigInt(Math.round(TP2_FRACTION * 100))) / 100n;
        if (pushSell(mint, part)) plan.tp2Done = true;
        continue;
      }

      if (
        !plan.breadth &&
        plan.tranches < MAX_TRANCHES &&
        !hasPendingBuy(mint) &&
        gain >= 0 &&
        view !== null &&
        view.netFlowSol > 0 &&
        view.sellShare <= PYRAMID_MAX_SELL_SHARE &&
        nowSlot - plan.reserveHighSlot <= PYRAMID_HIGH_WITHIN_SLOTS &&
        realSol < GRADUATION_SOL
      ) {
        pushBuy(mint, PYRAMID_TRANCHE_LAMPORTS);
      }
    }

    // ---- new entries: core bursts first, breadth probes while slots allow
    let slotsFree = caps.max_open_positions - state.committedPositionCount();
    if (slotsFree > 0 && orders.length < caps.max_orders_per_batch) {
      interface Candidate {
        mint: string;
        score: number;
        breadth: boolean;
      }
      const candidates: Candidate[] = [];
      for (const [mint, curve] of state.curves) {
        if (curve.complete) continue;
        if (state.positions.has(mint) || hasPendingBuy(mint)) continue;
        const realSol = solOf(curve.real_quote_reserves);
        if (realSol < BREADTH_MIN_RESERVE_SOL || realSol >= GRADUATION_SOL) continue;
        const cs = stats.get(mint);
        if (cs === undefined || cs.createdSlot === null) continue;
        const age = nowSlot - cs.createdSlot;
        if (age > CORE_MAX_AGE_SLOTS) continue;
        if (cs.trades.length < 5) continue;
        const view = windowView(cs, nowSlot, realSol);
        if (view.trades < 5) continue;

        let breadth: boolean | null = null;
        if (
          realSol >= CORE_MIN_RESERVE_SOL &&
          view.reserveVelocitySol >= CORE_MIN_VELOCITY_SOL &&
          view.sellShare <= CORE_MAX_SELL_SHARE &&
          view.buyers >= CORE_MIN_BUYERS
        ) {
          breadth = false;
        } else if (
          !probedMints.has(mint) &&
          view.trades >= 8 &&
          view.reserveVelocitySol >= BREADTH_MIN_VELOCITY_SOL &&
          view.sellShare <= BREADTH_MAX_SELL_SHARE &&
          view.buyers >= 3
        ) {
          breadth = true;
        }
        if (breadth === null) continue;
        const score =
          view.reserveVelocitySol * 2 + view.netFlowSol + view.buyers * 0.05 - view.sellShare * 2;
        candidates.push({ mint, score, breadth });
      }
      candidates.sort((a, b) => {
        if (a.breadth !== b.breadth) return a.breadth ? 1 : -1;
        if (b.score - a.score !== 0) return b.score - a.score;
        return a.mint < b.mint ? -1 : 1;
      });
      for (const c of candidates) {
        if (slotsFree <= 0 || orders.length >= caps.max_orders_per_batch) break;
        if (c.breadth && slotsFree < 2) continue;
        const tranche = c.breadth ? BREADTH_TRANCHE_LAMPORTS : CORE_TRANCHE_LAMPORTS;
        if (pushBuy(c.mint, tranche)) {
          slotsFree -= 1;
          if (c.breadth) {
            pendingBreadth.add(c.mint);
            probedMints.add(c.mint);
          }
        }
      }
    }

    return orders;
  },
});
