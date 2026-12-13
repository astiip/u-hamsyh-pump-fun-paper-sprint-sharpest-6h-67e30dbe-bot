// Sprint scalper: buy early momentum only when many distinct buyers
// are pushing a fresh curve up, then leave fast on strength or weakness.
// Cash is a position too: most coins are skipped, never chased late.
import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const STAKE = LAMPORTS_PER_SOL / 10n; // 0.10 SOL per idea, 10 SOL bank
const MIN_CAP = LAMPORTS_PER_SOL / 50n; // curve must absorb 0.02 SOL
const TAKE_PROFIT = 2.60; // let a real runner run to +160%
const STOP_LOSS = 0.55; // cut a 45% slide, no hoping
const TRAIL_ARM = 1.60; // after +60%, trail the peak
const TRAIL_GIVEBACK = 0.70; // exit if price gives back 30% from peak
const MAX_HOLD_SLOTS = 3000; // about twenty minutes, then move on
const MAX_BUYS = 64; // sprint budget: quality over spraying the bank
let buysMade = 0;

type Coin = {
  born: number;
  trades: number;
  buys: number;
  buyers: Set<string>;
  buySol: number;
  first: number;
  peak: number;
  last: number;
  decided: boolean;
};
const coins = new Map<string, Coin>();
const heldSince = new Map<string, number>();
const entryPrice = new Map<string, number>();
const peakHeld = new Map<string, number>();
const selling = new Set<string>();

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const caps = state.hello.caps;
    // First learn from every event in this batch.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          born: batch.slot, trades: 0, buys: 0, buyers: new Set(),
          buySol: 0, first: 0, peak: 0, last: 0, decided: false,
        });
      } else if (e.event === 'TradeEvent') {
        let c = coins.get(e.mint);
        if (!c) {
          c = { born: batch.slot, trades: 0, buys: 0, buyers: new Set(), buySol: 0, first: 0, peak: 0, last: 0, decided: true };
          coins.set(e.mint, c);
        }
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (c.first === 0 && p > 0) c.first = p;
        c.last = p;
        if (p > c.peak) c.peak = p;
        c.trades += 1;
        if (e.is_buy) {
          c.buys += 1;
          c.buyers.add(e.user);
          c.buySol += Number(BigInt(e.quote_amount)) / 1e9;
        }
      }
    }
    // Exits first: they free slots and lock the sprint's gains.
    for (const [mint, hold] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || selling.has(mint)) continue;
      const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (!entryPrice.has(mint) && p > 0) {
        entryPrice.set(mint, Number(hold.cost_lamports) / Math.max(1, Number(hold.token_amount)));
        heldSince.set(mint, batch.slot);
        peakHeld.set(mint, p);
      }
      const entry = entryPrice.get(mint) ?? p;
      const peak = Math.max(peakHeld.get(mint) ?? p, p);
      peakHeld.set(mint, peak);
      const age = batch.slot - (heldSince.get(mint) ?? batch.slot);
      const ratio = entry > 0 ? p / entry : 1;
      const trailHit = peak > entry * TRAIL_ARM && p < peak * TRAIL_GIVEBACK;
      if (ratio >= TAKE_PROFIT || ratio <= STOP_LOSS || trailHit || age > MAX_HOLD_SLOTS) {
        if (orders.length < caps.max_orders_per_batch) {
          orders.push({ side: 'sell', mint, token_amount: hold.token_amount, max_slippage_bps: 3000 });
          selling.add(mint);
        }
      }
    }
    // Entries: fresh, crowded, rising, but not already vertical.
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    let slots = caps.max_open_positions - state.committedPositionCount();
    for (const [mint, c] of coins) {
      if (orders.length >= caps.max_orders_per_batch || slots <= 0) break;
      if (c.decided || state.positions.has(mint)) continue;
      const age = batch.slot - c.born;
      if (buysMade >= MAX_BUYS) break;
      if (age > 240) { c.decided = true; continue; }
      if (c.trades < 6 || c.first === 0) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) { c.decided = true; continue; }
      const rise = c.last / c.first;
      const buyShare = c.buys / Math.max(1, c.trades);
      const crowded = c.buyers.size >= 4 && buyShare >= 0.66;
      const rising = rise >= 1.05 && rise <= 1.75;
      const funded = c.buySol >= 0.9;
      if (!crowded || !rising || !funded) {
        if (age > 160) c.decided = true;
        continue;
      }
      const cap = state.maxBuyLamports(mint);
      if (cap < MIN_CAP) continue;
      const amount = cap < STAKE ? cap : STAKE;
      if (free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: 2500 });
      c.decided = true;
      buysMade += 1;
      free -= amount + tx;
      slots -= 1;
    }
    return orders;
  },
});
