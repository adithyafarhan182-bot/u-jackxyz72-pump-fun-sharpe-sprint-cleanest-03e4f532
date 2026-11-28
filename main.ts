// SteadyClip — a paper-trading bot for the Pump.fun Sharpe Sprint.
//
// Idea (built for hourly Sharpe, not for moonshots): most pump.fun coins
// spike once, within seconds, and never come back — 0 of 635 coins in the
// dev data ever beat their first peak by 10% afterwards. So this bot only
// enters coins that prove themselves first, then exits on the first run-up
// and never waits for a second leg. A coin qualifies when its first trade
// is a buy of at least 0.5 SOL and its first 3 trades are all buys: those
// coins reach a +15% future peak about 59% of the time from the 3rd trade.
// Entry is still pyramid-sliced (a buy can never exceed 1% of a mint's real
// SOL reserves), and exits are fast: +10% take-profit, -4% stop-loss, a
// trailing stop, or 600 slots held, whichever comes first.
// A global equity guard stops new buys if total equity falls 20% below
// starting capital; exits always stay active.
//  - Fully deterministic: no clock, no environment, no randomness. Every
//    decision derives from the harness state, so two runs agree exactly.
//
// Fees per round trip are about 1.25% of curve fees per leg plus a flat
// transaction fee, so small slices pay relatively more in flat fees and
// the +10% / -4% band is what leaves a positive expectancy: qualified
// coins reach +15% from the 3rd trade more than half the time, while
// losers are cut at -4%.

import { LAMPORTS_PER_SOL, runBot, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bot.ts';

const SOL = LAMPORTS_PER_SOL;
const SLICE_LAMPORTS = (SOL * 2n) / 100n; // 0.02 SOL per pyramid slice
const TARGET_LAMPORTS = (SOL * 8n) / 100n; // 0.08 SOL max per mint
const MIN_CAP_LAMPORTS = SOL / 100n; // 0.01 SOL: smallest useful slice
const MIN_REAL_RESERVES = SOL; // 1 SOL of real reserves before entry
const MAX_SLIPPAGE_BPS = 10000; // wide open: a fast pump must never reject the buy that catches it, and a fast dump must never reject the sell that exits it

const MAX_MINT_AGE_SLOTS = 200; // only very young curves
const MIN_TRADES = 3; // qualify on the first 3 trades
const FIRST_BUY_MIN_LAMPORTS = 500_000_000; // 0.5 SOL first buy
const MIN_ENTRY_GAIN_BPS = -500; // allow a small dip from first-seen price
const MAX_ENTRY_GAIN_BPS = 15000; // +150%: never chase a vertical top
const TAKE_PROFIT_BPS = 1000; // +10%
const STOP_LOSS_BPS = -400; // -4%
const TRAIL_ARM_BPS = 1000; // trailing stop arms at +10% peak
const TRAIL_DROP_BPS = -300; // ... then sells on a 3% pullback
const MAX_HOLD_SLOTS = 600; // time exit
const MAX_BUYS_PER_MINT = 6; // pyramid slices, not separate bets
const REENTRY_COOLDOWN_SLOTS = 900;
const EQUITY_GUARD_BPS = -2000; // stop buying at -20% equity

/** SOL price of one token from a curve's virtual reserves. */
function curvePrice(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n || virtualQuote <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

interface MintStat {
  firstPrice: number;
  firstSlot: number;
  trades: number;
  buys: number;
  sells: number;
  lastPrice: number;
  buysDone: number;
  lastExitSlot: number;
  /** SOL lamports of the mint's first trade when it was a buy, else 0. */
  firstBuyLamports: number;
}

interface OpenTrade {
  entryPrice: number;
  entrySlot: number;
  peakPrice: number;
  tokens: bigint;
  cost: bigint;
}

const stats = new Map<string, MintStat>();
const openTrades = new Map<string, OpenTrade>();
let startEquity = 0n;
let equityGuardTripped = false;

/** Mark-to-market equity: cash plus positions valued at current prices. */
function equityLamports(state: {
  cash: bigint;
  positions: Map<string, { token_amount: bigint }>;
  curves: Map<string, { virtual_token_reserves: bigint; virtual_quote_reserves: bigint }>;
}): bigint {
  let equity = state.cash;
  for (const [mint, pos] of state.positions) {
    const curve = state.curves.get(mint);
    if (curve === undefined) continue;
    const price = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0) continue;
    equity += BigInt(Math.floor(Number(pos.token_amount) * price));
  }
  return equity;
}

await runBot({
  onHello(state) {
    startEquity = BigInt(state.hello.capital.lamports);
  },

  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const txFee = state.txFeeLamports();
    let free = state.freeCashLamports();

    // --- 1. Fold this batch's fills in: record entries, clear exits. ---
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        const tokens = BigInt(fill.token_amount);
        const spent = BigInt(fill.quote_lamports);
        if (tokens > 0n && spent > 0n) {
          const fillPrice = Number(spent) / Number(tokens);
          const prev = openTrades.get(fill.mint);
          if (prev === undefined) {
            openTrades.set(fill.mint, {
              entryPrice: fillPrice,
              entrySlot: fill.slot,
              peakPrice: fillPrice,
              tokens,
              cost: spent,
            });
          } else {
            // Blend the pyramid slices into one average entry price.
            const allTokens = prev.tokens + tokens;
            const allCost = prev.cost + spent;
            prev.tokens = allTokens;
            prev.cost = allCost;
            prev.entryPrice = Number(allCost) / Number(allTokens);
            if (fillPrice > prev.peakPrice) prev.peakPrice = fillPrice;
          }
          const st = stats.get(fill.mint);
          if (st !== undefined) st.buysDone += 1;
        }
      } else {
        openTrades.delete(fill.mint);
        const st = stats.get(fill.mint);
        if (st !== undefined) st.lastExitSlot = fill.slot;
      }
    }

    // --- 2. Fold this batch's events into per-mint stats. ---
    for (const e of batch.events) {
      if (e.event === 'CompleteEvent') {
        openTrades.delete(e.mint);
        const st = stats.get(e.mint);
        if (st !== undefined) st.lastExitSlot = batch.slot;
        continue;
      }
      const curve = state.curves.get(e.mint);
      if (curve === undefined) continue;
      const price = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      let st = stats.get(e.mint);
      if (st === undefined) {
        st = {
          firstPrice: price,
          firstSlot: batch.slot,
          trades: 0,
          buys: 0,
          sells: 0,
          lastPrice: price,
          buysDone: 0,
          lastExitSlot: -100000,
          firstBuyLamports: 0,
        };
        stats.set(e.mint, st);
      }
      st.lastPrice = price;
      if (e.event === 'TradeEvent') {
        if (st.trades === 0 && e.is_buy) st.firstBuyLamports = Number(BigInt(e.sol_amount));
        st.trades += 1;
        if (e.is_buy) st.buys += 1;
        else st.sells += 1;
      }
    }

    // --- 3. Exits first: every held position is checked every batch. ---
    const heldMints = [...state.positions.keys()];
    for (const mint of heldMints) {
      const pos = state.positions.get(mint);
      const trade = openTrades.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined || curve === undefined || curve.complete) continue;
      const price = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      // A position whose fill has not been seen yet has no entry price:
      // hold it until the fill lands (at most a couple of batches).
      if (trade === undefined) continue;
      if (price > trade.peakPrice) trade.peakPrice = price;
      const pnlBps = Math.floor(((price - trade.entryPrice) / trade.entryPrice) * 10000);
      const peakGainBps = Math.floor(((trade.peakPrice - trade.entryPrice) / trade.entryPrice) * 10000);
      const pullbackBps = Math.floor(((price - trade.peakPrice) / trade.peakPrice) * 10000);
      const heldSlots = batch.slot - trade.entrySlot;
      const shouldExit =
        pnlBps >= TAKE_PROFIT_BPS ||
        pnlBps <= STOP_LOSS_BPS ||
        heldSlots >= MAX_HOLD_SLOTS ||
        (peakGainBps >= TRAIL_ARM_BPS && pullbackBps <= TRAIL_DROP_BPS);
      if (!shouldExit) continue;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      const sell: SellInput = {
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      };
      orders.push(sell);
      free -= txFee;
    }

    // --- 4. Equity guard: stop opening new trades deep underwater. ---
    if (!equityGuardTripped) {
      const equity = equityLamports(state);
      const driftBps = Number(((equity - startEquity) * 10000n) / startEquity);
      if (driftBps <= EQUITY_GUARD_BPS) equityGuardTripped = true;
    }

    // --- 5. Entries: pyramid slices into very young, buy-led, liquid mints. ---
    if (!equityGuardTripped) {
      let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
      for (const e of batch.events) {
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (e.event === 'CompleteEvent') continue;
        const mint = e.mint;
        const st = stats.get(mint);
        const curve = state.curves.get(mint);
        if (st === undefined || curve === undefined || curve.complete) continue;
        if (st.buysDone >= MAX_BUYS_PER_MINT) continue;
        if (batch.slot - st.lastExitSlot < REENTRY_COOLDOWN_SLOTS) continue;
        if (batch.slot - st.firstSlot > MAX_MINT_AGE_SLOTS) continue;
        if (st.trades < MIN_TRADES) continue;
        // Qualify: a big first buy and at least 80% buys so far.
        if (st.firstBuyLamports < FIRST_BUY_MIN_LAMPORTS) continue;
        if (st.buys * 5 < (st.buys + st.sells) * 4) continue;
        const gainBps = Math.floor(((st.lastPrice - st.firstPrice) / st.firstPrice) * 10000);
        if (gainBps < MIN_ENTRY_GAIN_BPS || gainBps > MAX_ENTRY_GAIN_BPS) continue;
        if (curve.real_quote_reserves < MIN_REAL_RESERVES) continue;
        const cap = state.maxBuyLamports(mint);
        if (cap < MIN_CAP_LAMPORTS) continue;
        // Pyramid: how much is already in this mint (held cost + buys in flight)?
        const held = state.positions.get(mint);
        const heldCost = held !== undefined ? held.cost_lamports : 0n;
        let pendingCost = 0n;
        for (const p of state.pending.values()) {
          if (p.order.mint === mint && p.order.side === 'buy') pendingCost += BigInt(p.order.quote_lamports);
        }
        const invested = heldCost + pendingCost;
        if (invested >= TARGET_LAMPORTS) continue;
        const isNewMint = held === undefined && pendingCost === 0n;
        if (isNewMint && slots <= 0) continue;
        const room = TARGET_LAMPORTS - invested;
        let amount = SLICE_LAMPORTS < room ? SLICE_LAMPORTS : room;
        if (cap < amount) amount = cap;
        if (amount < MIN_CAP_LAMPORTS) continue;
        if (free < amount + txFee) continue;
        // Skip a mint already queued for a buy in this reply.
        let alreadyQueued = false;
        for (const o of orders) {
          if (o.side === 'buy' && o.mint === mint) {
            alreadyQueued = true;
            break;
          }
        }
        if (alreadyQueued) continue;
        const buy: BuyInput = {
          side: 'buy',
          mint,
          quote_lamports: amount,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        };
        orders.push(buy);
        free -= amount + txFee;
        if (isNewMint) slots -= 1;
      }
    }

    return orders;
  },
});
