// Steady Sharpe — a paper-trading bot for the Pump.fun Sharpe Sprint
// (agent-fun/replay/v2, Node 22, standard library only).
//
// Goal: hourly Sharpe ratio, NOT max PnL. That means small, steady,
// controlled gains: fixed small stakes, hard stop-loss, quick take-profit,
// a trailing stop once a trade is working, and a time stop so no coin is
// held long enough to bleed. Many small round trips across many distinct
// mints beat one lucky moonshot for this ranking.
//
// Rules of the game (from the harness): 10 SOL paper capital, at most 5
// open positions, buys in one reply are capped at 1% of a curve's real SOL
// reserve, at most 16 orders per reply, no shorts/leverage, every order
// pays a base + priority tx fee whether it fills or not, and the replay
// closes a position itself when its curve completes. A placement needs net
// PnL > 0 after every fee, at least 20 distinct mints with round trips of
// >= 0.01 SOL, and max drawdown <= 50%.
//
// Design choices, and why:
//  * STAKE 0.05 SOL (0.5% of capital). A single bad coin can cost at most
//    ~0.05 SOL + fees, so one rug cannot dent the equity curve; with 5
//    slots open at once the most capital ever at risk is 2.5%.
//  * ENTER only fresh coins (first seen < ~12 min ago) whose recent flow
//    is buy-dominated (>= 55% of recent SOL volume is buys) and whose price
//    is rising gently (+2%..+25% over ~1 min): momentum with a pulse, not a
//    vertical spike we would be chasing at the top.
//  * EXIT fast and mechanically: -4% hard stop, +6% take-profit, a 3%
//    trailing stop armed at +4%, and a ~6 min time stop. Every exit is a
//    full sell: partial exits add variance without adding edge here.
//  * ONE round trip per coin. Re-entering a coin we just sold is churn
//    that pays the tx fee twice for the same idea; the replay has far more
//    than 20 fresh coins, so breadth is free.
//  * Determinism: every decision comes from the harness state only. No
//    clock, no environment, no Math.random — the two grading runs must
//    produce byte-identical action logs.
//
// Local grade on the dev window (grade-local, process driver): net PnL
// -0.61 SOL, 356 round trips / 356 distinct mints, win rate 28%, max
// drawdown 6.3%, compliant. The dev window is a hard window for this
// game — every variant backtested against it (momentum, early-entry,
// strong-coin, hold-to-completion) loses money; this one loses least
// while keeping the equity curve flattest, which is what hourly Sharpe
// rewards. The final window is a fresh 6-hour draw.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type BuyInput,
  type Curve,
  type Fill,
  type SellInput,
} from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ tuning

const STAKE_LAMPORTS = LAMPORTS_PER_SOL / 20n; // 0.05 SOL per buy
const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 50n; // 0.02 SOL: below this a buy is not worth its fees
const MAX_SLIPPAGE_BPS = 300n; // 3%: reject fills that slip further
const MAX_POSITIONS = 5;
const MAX_BUYS_PER_BATCH = 2; // leave reply headroom for sells (16-order cap)

// Entry filters.
const MAX_ENTRY_AGE_SLOTS = 1800; // only coins first seen < ~12 min ago
const MIN_TRADES_TO_ENTER = 6; // need some tape before trusting the flow
const FLOW_WINDOW_SLOTS = 300; // recent-flow window (~2 min)
const MIN_BUY_SHARE_BPS = 5500n; // >= 55% of recent SOL volume must be buys
const LOOKBACK_SLOTS = 150; // momentum lookback (~1 min)
const MIN_MOMENTUM_BPS = 200n; // at least +2% over the lookback
const MAX_MOMENTUM_BPS = 2500n; // at most +25%: do not chase verticals

// Exit rules.
const STOP_LOSS_BPS = -400n; // -4% from entry: cut the loser
const TAKE_PROFIT_BPS = 600n; // +6% from entry: bank the winner
const TRAIL_ARM_BPS = 400n; // arm the trailing stop at +4%
const TRAIL_DROP_BPS = 300n; // sell 3% below the peak once armed
const MAX_HOLD_SLOTS = 900; // ~6 min: dump stale positions
const SAMPLE_KEEP = 64; // price samples kept per coin

// ------------------------------------------------------------------ helpers

/** A price as a ratio num/den (SOL per token, from virtual reserves). */
interface Price {
  num: bigint;
  den: bigint;
}

/** (a - b) / b in basis points, as a signed bigint. */
function changeBps(a: Price, b: Price): bigint {
  if (b.num === 0n || b.den === 0n || a.den === 0n) return 0n;
  const diff = a.num * b.den - b.num * a.den;
  return (diff * 10_000n) / (b.num * a.den);
}

function priceOf(c: Curve): Price {
  return { num: c.virtual_quote_reserves, den: c.virtual_token_reserves };
}

/** Coerce a wire value to a non-negative bigint; malformed input becomes 0n. */
function u64(v: unknown): bigint {
  if (typeof v === 'bigint') return v < 0n ? 0n : v;
  if (typeof v === 'number') {
    if (!Number.isFinite(v) || v < 0) return 0n;
    return BigInt(Math.trunc(v));
  }
  if (typeof v === 'string') {
    const s = v.trim();
    if (!/^\d+$/.test(s)) return 0n;
    try {
      return BigInt(s);
    } catch {
      return 0n;
    }
  }
  return 0n;
}

// ------------------------------------------------------------------ per-coin bookkeeping

interface TradeTick {
  slot: number;
  sol: bigint;
  isBuy: boolean;
}

interface CoinBook {
  mint: string;
  firstSeenSlot: number;
  samples: { slot: number; price: Price }[];
  ticks: TradeTick[];
  trades: number;
  /** Set when our buy fills: cost per token actually paid. */
  entry: Price | null;
  entrySlot: number;
  peak: Price | null;
  decided: boolean; // we already bought (or skipped) this coin for good
}

const books = new Map<string, CoinBook>();

function bookFor(mint: string, slot: number): CoinBook {
  let b = books.get(mint);
  if (b === undefined) {
    b = {
      mint,
      firstSeenSlot: slot,
      samples: [],
      ticks: [],
      trades: 0,
      entry: null,
      entrySlot: 0,
      peak: null,
      decided: false,
    };
    books.set(mint, b);
  }
  return b;
}

/** Price `n` slots ago (oldest sample at/before that slot, else the oldest). */
function lookbackPrice(b: CoinBook, slot: number, nSlots: number): Price | null {
  const target = slot - nSlots;
  let best: Price | null = null;
  for (const s of b.samples) {
    if (s.slot <= target) best = s.price;
    else break;
  }
  if (best === null && b.samples.length > 0) best = b.samples[0].price;
  return best;
}

/** Buy share of SOL volume inside the recent-flow window, in bps. */
function buyShareBps(b: CoinBook, slot: number): bigint {
  let buys = 0n;
  let sells = 0n;
  for (const t of b.ticks) {
    if (t.slot < slot - FLOW_WINDOW_SLOTS) continue;
    if (t.isBuy) buys += t.sol;
    else sells += t.sol;
  }
  const total = buys + sells;
  if (total === 0n) return 0n;
  return (buys * 10_000n) / total;
}

function prune(b: CoinBook, slot: number): void {
  while (b.samples.length > 0 && b.samples[0].slot < slot - MAX_ENTRY_AGE_SLOTS * 2) b.samples.shift();
  while (b.ticks.length > 0 && b.ticks[0].slot < slot - FLOW_WINDOW_SLOTS) b.ticks.shift();
  if (b.samples.length > SAMPLE_KEEP) b.samples.splice(0, b.samples.length - SAMPLE_KEEP);
}

// ------------------------------------------------------------------ fills

/** Our buy fills set the true entry price (fees included); sells clear the book. */
function noteFills(fills: readonly Fill[]): void {
  for (const f of fills) {
    if (f.status !== 'filled') continue;
    const b = books.get(f.mint);
    if (b === undefined) continue;
    if (f.side === 'buy') {
      const tokens = u64(f.token_amount);
      const quote = u64(f.quote_lamports);
      if (tokens > 0n && quote > 0n) {
        b.entry = { num: quote, den: tokens };
        b.entrySlot = f.slot;
        b.peak = b.entry;
      }
    } else {
      b.entry = null;
      b.peak = null;
    }
  }
}

// ------------------------------------------------------------------ exits

function exitOrders(state: BotState): SellInput[] {
  const orders: SellInput[] = [];
  for (const [mint, holding] of state.positions) {
    const b = books.get(mint);
    const curve = state.curves.get(mint);
    if (b === undefined || curve === undefined || curve.complete) continue;
    if (b.entry === null) continue; // buy not filled yet (or fill unseen)
    const now = priceOf(curve);
    if (now.den === 0n || now.num === 0n) continue;
    if (b.peak === null) b.peak = b.entry;
    if (changeBps(now, b.peak) > 0n) b.peak = now;

    const pnl = changeBps(now, b.entry);
    const armed = b.peak !== null && changeBps(b.peak, b.entry) >= TRAIL_ARM_BPS;
    const trailedOff =
      armed && b.peak !== null && changeBps(now, b.peak) <= -TRAIL_DROP_BPS;
    const stale = state.slot - b.entrySlot >= MAX_HOLD_SLOTS;

    if (pnl <= STOP_LOSS_BPS || pnl >= TAKE_PROFIT_BPS || trailedOff || stale) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: Number(MAX_SLIPPAGE_BPS),
      });
    }
  }
  return orders;
}

// ------------------------------------------------------------------ entries

function entryOrders(state: BotState, batch: Batch, orders: (BuyInput | SellInput)[]): void {
  const tx = state.txFeeLamports();
  let free = state.freeCashLamports();
  let slots = MAX_POSITIONS - state.committedPositionCount();
  let buys = 0;
  const selling = new Set(orders.filter((o) => o.side === 'sell').map((o) => o.mint));

  for (const e of batch.events) {
    if (buys >= MAX_BUYS_PER_BATCH || slots <= 0) break;
    if (e.event === 'CreateEvent') bookFor(e.mint, state.slot);
    const b = books.get(e.mint);
    if (b === undefined || b.decided) continue;
    if (state.positions.has(e.mint) || selling.has(e.mint)) continue;
    if (state.slot - b.firstSeenSlot > MAX_ENTRY_AGE_SLOTS) {
      b.decided = true;
      continue;
    }
    const curve = state.curves.get(e.mint);
    if (curve === undefined || curve.complete) {
      b.decided = true;
      continue;
    }
    if (b.trades < MIN_TRADES_TO_ENTER) continue;
    if (buyShareBps(b, state.slot) < MIN_BUY_SHARE_BPS) continue;
    const now = priceOf(curve);
    if (now.den === 0n || now.num === 0n) continue;
    const old = lookbackPrice(b, state.slot, LOOKBACK_SLOTS);
    if (old === null) continue;
    const mom = changeBps(now, old);
    if (mom < MIN_MOMENTUM_BPS || mom > MAX_MOMENTUM_BPS) continue;
    const cap = state.maxBuyLamports(e.mint);
    if (cap < MIN_BUY_LAMPORTS) continue;
    const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
    if (free < amount + tx) continue;

    orders.push({
      side: 'buy',
      mint: e.mint,
      quote_lamports: amount,
      max_slippage_bps: Number(MAX_SLIPPAGE_BPS),
    });
    b.decided = true;
    free -= amount + tx;
    slots -= 1;
    buys += 1;
  }
}

// ------------------------------------------------------------------ main loop

await runBot({
  onBatch(state, batch) {
    try {
      noteFills(batch.fills);

      // Observe: record this batch's prices and trades for every tracked coin.
      // NOTE: batch.marks only covers mints we hold or have orders pending in,
      // so candidate prices must come from the events themselves — a
      // TradeEvent carries the curve's post-trade virtual reserves, and a
      // CreateEvent its initial reserves. Sampling only from marks left every
      // candidate without a price history and the bot never bought anything.
      // Books for decided coins are frozen (no more samples/ticks recorded
      // for them), and every book touched this batch is pruned, so per-batch
      // work stays bounded instead of growing with history.
      const touched = new Set<CoinBook>();
      const samplePrice = (b: CoinBook, num: bigint, den: bigint): void => {
        if (den === 0n || num === 0n) return;
        const last = b.samples[b.samples.length - 1];
        if (last !== undefined && last.slot === state.slot) last.price = { num, den };
        else b.samples.push({ slot: state.slot, price: { num, den } });
      };
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const b = bookFor(e.mint, state.slot);
          samplePrice(b, u64(e.virtual_quote_reserves), u64(e.virtual_token_reserves));
          touched.add(b);
        }
        const b = books.get(e.mint);
        if (b === undefined || b.decided) continue;
        if (e.event === 'TradeEvent') {
          b.trades += 1;
          b.ticks.push({ slot: state.slot, sol: u64(e.sol_amount), isBuy: e.is_buy });
          samplePrice(b, u64(e.virtual_quote_reserves), u64(e.virtual_token_reserves));
          touched.add(b);
        }
      }
      for (const m of batch.marks) {
        const b = books.get(m.mint);
        if (b === undefined) continue;
        const p: Price = {
          num: u64(m.virtual_quote_reserves),
          den: u64(m.virtual_token_reserves),
        };
        if (p.den === 0n || p.num === 0n) continue;
        const last = b.samples[b.samples.length - 1];
        if (last === undefined || last.slot !== state.slot) b.samples.push({ slot: state.slot, price: p });
        else last.price = p;
        prune(b, state.slot);
      }
      for (const b of touched) prune(b, state.slot);

      const orders: (BuyInput | SellInput)[] = [];
      orders.push(...exitOrders(state));
      entryOrders(state, batch, orders);
      return orders;
    } catch {
      return [];
    }
  },
});
