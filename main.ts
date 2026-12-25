// Pump Alpha Dec25 — a deterministic momentum bot for the pumpfun-replay
// harness (agent-fun/replay/v2). The hello message sets the caps and fees,
// each batch carries that slot's chain events, and the reply is the orders
// decided on that slot: buys sized under the per-mint cap, sells that close
// a position outright. No clock, no randomness, no network: the same batch
// stream always produces the same orders.
//
// Idea: pump.fun curves that keep attracting net buying after their first
// minutes tend to keep rising for a while, while brand-new curves and
// vertical spikes mostly dump. So the bot only buys a coin that already has
// a real SOL reserve, a run of trades dominated by buys, and a price that
// climbed steadily rather than in one jump. Positions are small (the cap is
// 1% of the real reserve anyway), at most five at once, and every position
// has a take-profit, a stop-loss, a trailing give-back exit and a time stop,
// so capital recycles into fresh coins and the round-trip guardrail
// (at least 0.01 SOL on at least 20 coins) is met by turnover, not by size.

import { runBot, type BotState, type Batch, type OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// --- entry filters -----------------------------------------------------------
const MIN_REAL_SOL = 2.5; // cap (1% of real reserve) must clear the 0.01 SOL round-trip floor
const MAX_REAL_SOL = 50; // past this the curve is late; the easy multiple is gone
const MIN_AGE_SLOTS = 60; // let the launch snipe dump happen without us
const MAX_AGE_SLOTS = 26_000; // ~3 hours at 0.4s per slot; stale coins rarely restart
const MIN_TRADES = 20;
const MIN_BUY_SHARE = 0.72; // share of recent traded SOL that was buys
const MIN_RECENT_BUY_SOL = 1.4;
const MIN_MOMENTUM = 0.12; // price gain over the lookback window
const MAX_MOMENTUM = 0.7; // a vertical move is a dump waiting to happen
const TARGET_BUY_SOL = 0.18;
const MIN_BUY_SOL = 0.0115;
const MAX_ENTRIES_PER_MINT = 2;
const REENTRY_COOLDOWN_SLOTS = 3_000;

// --- exit rules --------------------------------------------------------------
const TAKE_PROFIT = 0.28;
const STOP_LOSS = -0.09;
const TRAIL_ARM = 0.22; // peak gain that arms the trailing exit
const TRAIL_KEEP = 0.5; // sell when the gain falls under this share of the peak
const MAX_HOLD_SLOTS = 5_500; // ~73 minutes
const QUIET_SLOTS = 1_600; // no trades for this long and not winning: leave

interface CoinStats {
  firstSlot: number;
  trades: number;
  lastTradeSlot: number;
  // ring of recent trade flow, oldest first: [slot, signed SOL] (buy +, sell -)
  flow: Array<[number, number]>;
  // price samples [slot, price], thinned to one per SAMPLE_GAP slots
  samples: Array<[number, number]>;
  entries: number;
  lastExitSlot: number;
}

const SAMPLE_GAP = 25;
const FLOW_KEEP = 48;
const SAMPLE_KEEP = 160;

const coins = new Map<string, CoinStats>();
const entrySlot = new Map<string, number>();
const peakGain = new Map<string, number>();
const boughtMints = new Set<string>();
let firstBatchSlot = -1;

function priceOf(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function statsFor(mint: string, slot: number): CoinStats {
  let s = coins.get(mint);
  if (!s) {
    s = { firstSlot: slot, trades: 0, lastTradeSlot: slot, flow: [], samples: [], entries: 0, lastExitSlot: -1_000_000 };
    coins.set(mint, s);
  }
  return s;
}

function observeBatch(state: BotState, batch: Batch): Set<string> {
  const touched = new Set<string>();
  for (const event of batch.events) {
    if (event.event === 'CreateEvent') {
      statsFor(event.mint, event.slot);
      continue;
    }
    if (event.event !== 'TradeEvent') continue;
    const s = statsFor(event.mint, event.slot);
    s.trades += 1;
    s.lastTradeSlot = event.slot;
    const sol = Number(BigInt(event.quote_amount)) / LAMPORTS;
    s.flow.push([event.slot, event.is_buy ? sol : -sol]);
    if (s.flow.length > FLOW_KEEP) s.flow.splice(0, s.flow.length - FLOW_KEEP);
    touched.add(event.mint);
  }
  for (const mint of touched) {
    const s = coins.get(mint)!;
    const last = s.samples[s.samples.length - 1];
    if (!last || batch.slot - last[0] >= SAMPLE_GAP) {
      const p = priceOf(state, mint);
      if (p > 0) {
        s.samples.push([batch.slot, p]);
        if (s.samples.length > SAMPLE_KEEP) s.samples.splice(0, s.samples.length - SAMPLE_KEEP);
      }
    }
  }
  return touched;
}

function recentFlow(s: CoinStats): { buySol: number; sellSol: number } {
  let buySol = 0;
  let sellSol = 0;
  for (const [, signed] of s.flow) {
    if (signed >= 0) buySol += signed;
    else sellSol -= signed;
  }
  return { buySol, sellSol };
}

function momentum(s: CoinStats, nowPrice: number, slot: number): number | null {
  // Compare with the sample closest to ~700 slots ago; need some history.
  let base: number | null = null;
  for (const [sampleSlot, samplePrice] of s.samples) {
    if (sampleSlot <= slot - 350) base = samplePrice;
    else break;
  }
  if (base === null || base <= 0) return null;
  return nowPrice / base - 1;
}

function exitOrders(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    if (!curve || curve.complete || holding.token_amount === 0n) continue;
    if ([...state.pending.values()].some((p) => p.order.mint === mint)) continue;
    const nowPrice = priceOf(state, mint);
    const entryPrice = Number(holding.cost_lamports) / Number(holding.token_amount);
    if (nowPrice <= 0 || entryPrice <= 0) continue;
    const gain = nowPrice / entryPrice - 1;
    const peak = Math.max(peakGain.get(mint) ?? gain, gain);
    peakGain.set(mint, peak);
    const heldSlots = batch.slot - (entrySlot.get(mint) ?? batch.slot);
    const s = coins.get(mint);
    const quiet = s !== undefined && batch.slot - s.lastTradeSlot > QUIET_SLOTS;
    const shouldSell =
      gain >= TAKE_PROFIT ||
      gain <= STOP_LOSS ||
      (peak >= TRAIL_ARM && gain < peak * TRAIL_KEEP) ||
      heldSlots > MAX_HOLD_SLOTS ||
      (quiet && gain < 0.04);
    if (!shouldSell) continue;
    orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 2500 });
    const stats = statsFor(mint, batch.slot);
    stats.lastExitSlot = batch.slot;
    peakGain.delete(mint);
    entrySlot.delete(mint);
  }
  return orders;
}

function entryOrders(state: BotState, batch: Batch, touched: Set<string>, slotsLeftForOrders: number): OrderInput[] {
  const orders: OrderInput[] = [];
  if (slotsLeftForOrders <= 0) return orders;
  const maxPositions = state.hello.caps.max_open_positions;
  let committed = state.committedPositionCount();
  if (committed >= maxPositions) return orders;

  // The guardrail wants round trips on at least 20 coins inside a 6-hour
  // final window (~54k slots), so the bot must average a new coin roughly
  // every 2,700 slots. When it falls behind that pace, a second tier opens:
  // looser flow filters, but only a small ticket, so filling the coin count
  // cannot do much damage if those entries are wrong.
  const elapsed = firstBatchSlot < 0 ? 0 : batch.slot - firstBatchSlot;
  const behindPace = boughtMints.size < 20 && elapsed > 16_000 + boughtMints.size * 2_700;
  const minBuyShare = behindPace ? 0.58 : MIN_BUY_SHARE;
  const minTrades = behindPace ? 10 : MIN_TRADES;
  const minMomentum = behindPace ? 0.03 : MIN_MOMENTUM;
  const minRecentBuy = behindPace ? 0.6 : MIN_RECENT_BUY_SOL;
  const targetBuy = behindPace ? 0.035 : TARGET_BUY_SOL;

  interface Candidate { mint: string; score: number; sizeSol: number }
  const candidates: Candidate[] = [];
  for (const mint of touched) {
    if (state.positions.has(mint)) continue;
    if ([...state.pending.values()].some((p) => p.order.mint === mint)) continue;
    const curve = state.curves.get(mint);
    const s = coins.get(mint);
    if (!curve || !s || curve.complete) continue;
    const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
    if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;
    const age = batch.slot - (curve.created_slot ?? s.firstSlot);
    if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) continue;
    if (s.trades < minTrades) continue;
    if (s.entries >= MAX_ENTRIES_PER_MINT) continue;
    if (batch.slot - s.lastExitSlot < REENTRY_COOLDOWN_SLOTS) continue;
    const { buySol, sellSol } = recentFlow(s);
    const total = buySol + sellSol;
    if (total <= 0 || buySol < minRecentBuy) continue;
    const buyShare = buySol / total;
    if (buyShare < minBuyShare) continue;
    const nowPrice = priceOf(state, mint);
    const mom = momentum(s, nowPrice, batch.slot);
    if (mom === null || mom < minMomentum || mom > MAX_MOMENTUM) continue;
    const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
    const sizeSol = Math.min(targetBuy, capSol * 0.92);
    if (sizeSol < MIN_BUY_SOL) continue;
    // Rank by flow dominance first, then by how much real money is behind it.
    const score = buyShare * 2 + Math.min(mom, 0.8) + Math.min(buySol, 6) / 12;
    candidates.push({ mint, score, sizeSol });
  }
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  let freeCash = Number(state.freeCashLamports()) / LAMPORTS;
  for (const candidate of candidates) {
    if (committed >= maxPositions || orders.length >= slotsLeftForOrders) break;
    if (freeCash < candidate.sizeSol + 0.02) break;
    orders.push({
      side: 'buy',
      mint: candidate.mint,
      quote_lamports: BigInt(Math.floor(candidate.sizeSol * LAMPORTS)),
      max_slippage_bps: 900,
    });
    committed += 1;
    freeCash -= candidate.sizeSol + 0.001;
    const s = coins.get(candidate.mint)!;
    s.entries += 1;
    entrySlot.set(candidate.mint, batch.slot);
    boughtMints.add(candidate.mint);
  }
  return orders;
}

await runBot({
  onBatch(state, batch) {
    if (firstBatchSlot < 0) firstBatchSlot = batch.slot;
    // Fills tell us a buy actually landed; stamp the entry slot then, so the
    // time stop measures the holding period, not the decision slot.
    for (const fill of batch.fills) {
      if (fill.side === 'buy' && fill.status === 'filled') {
        entrySlot.set(fill.mint, fill.slot);
        boughtMints.add(fill.mint);
      }
    }
    const touched = observeBatch(state, batch);
    const sells = exitOrders(state, batch);
    const room = state.hello.caps.max_orders_per_batch - sells.length;
    const buys = entryOrders(state, batch, touched, room);
    return [...sells, ...buys];
  },
});
