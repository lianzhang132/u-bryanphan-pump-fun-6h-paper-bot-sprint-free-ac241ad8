// Pump.fun 6H Paper Bot Sprint — agent-fun/replay/v2 bot (main.ts).
// Talks the replay protocol over stdio: the harness sends NDJSON lines
// (hello, then batch {seq, slot, events}, then done); this bot answers
// every batch with one reply line echoing its seq and its orders.
// Paper money only: no real funds, no wallet, no network — every decision
// comes from the replayed events the harness hands over.
// Strategy: fresh-coin momentum. Buy a coin only in its first 15 minutes,
// once its price is up >=15% from creation on real buy pressure, and
// never chase a coin already up >200%. Size is 1% of starting capital per
// trade, capped by the harness order-size limit. Exits are strict:
// take profit +25%, stop loss -10%, trailing -15% from the peak, a 2h
// max hold, and an immediate exit when the bonding curve completes.
import * as readline from "node:readline";

const LAMPORTS_PER_SOL = 1_000_000_000n;
const FEE_BPS = 125; // protocol 95 + creator 30 fallback, per the hello fees
const SLIPPAGE_BPS = 200;

// Entry rules.
const BUY_FRACTION_BPS = 100; // 1% of starting capital per buy
const MAX_POSITIONS = 8;
const MIN_GAIN = 0.15; // price up 15% from creation
const MAX_GAIN = 2.0; // never chase a coin already up 200%
const MIN_BUY_VOL_SOL = 2; // at least 2 SOL of buy volume behind the move
const MIN_BUYS = 5; // at least 5 buys since creation
const MAX_AGE_SEC = 900; // only coins younger than 15 minutes
// Exit rules.
const TAKE_PROFIT = 0.25;
const STOP_LOSS = -0.1;
const TRAILING_DROP = 0.15;
const MAX_HOLD_SEC = 7200; // 2 hours, then out whatever the price

type Coin = {
  mint: string;
  firstPrice: number;
  firstTime: number;
  lastPrice: number;
  buyVolLamports: bigint;
  buyCount: number;
  completed: boolean;
  bought: boolean;
  lastRealSol: bigint;
};

type Position = {
  mint: string;
  tokens: bigint;
  entryPrice: number;
  peak: number;
  entryTime: number;
};

type Order =
  | {
      side: "buy";
      client_id: string;
      mint: string;
      quote_lamports: string;
      max_slippage_bps: number;
    }
  | {
      side: "sell";
      client_id: string;
      mint: string;
      token_amount: string;
      max_slippage_bps: number;
    };

let capital = 10n * LAMPORTS_PER_SOL;
let cash = capital;
let maxOpenPositions = MAX_POSITIONS;
let maxOrderBps = 10000;
let maxOrdersPerBatch = 10;

const coins = new Map<string, Coin>();
const positions = new Map<string, Position>();
let orderCounter = 0;

function priceOf(virtualSol: string, virtualTokens: string): number {
  const sol = Number(virtualSol);
  const tok = Number(virtualTokens);
  if (tok <= 0) return 0;
  return sol / tok;
}

// Tokens a buy of quoteLamports would receive at price, after fees.
function tokensForBuy(quoteLamports: bigint, price: number): bigint {
  if (price <= 0) return 0n;
  // tokens = quote * (1 - fee) / price; price = solPerToken, so
  // tokens = quoteLamports * (10000 - FEE_BPS) / (price * 10000).
  const scaled = Number(quoteLamports) * (10000 - FEE_BPS);
  return BigInt(Math.floor(scaled / (price * 10000)));
}

function onCreate(ev: any): void {
  if (coins.has(ev.mint)) return;
  const price = priceOf(ev.virtual_sol_reserves, ev.virtual_token_reserves);
  if (price <= 0) return;
  coins.set(ev.mint, {
    mint: ev.mint,
    firstPrice: price,
    firstTime: Number(ev.timestamp),
    lastPrice: price,
    buyVolLamports: 0n,
    buyCount: 0,
    completed: false,
    bought: false,
    lastRealSol: 0n,
  });
}

function onTrade(ev: any): void {
  let coin = coins.get(ev.mint);
  const price = priceOf(ev.virtual_sol_reserves, ev.virtual_token_reserves);
  if (price <= 0) return;
  if (!coin) {
    // A coin whose creation we missed: seed it from its first trade.
    coin = {
      mint: ev.mint,
      firstPrice: price,
      firstTime: Number(ev.timestamp),
      lastPrice: price,
      buyVolLamports: 0n,
      buyCount: 0,
      completed: false,
      bought: false,
      lastRealSol: 0n,
    };
    coins.set(ev.mint, coin);
  }
  coin.lastPrice = price;
  coin.lastRealSol = BigInt(ev.real_sol_reserves);
  if (ev.is_buy) {
    coin.buyVolLamports += BigInt(ev.sol_amount);
    coin.buyCount += 1;
  }
  const pos = positions.get(ev.mint);
  if (pos && price > pos.peak) pos.peak = price;
}

function onComplete(ev: any): void {
  const coin = coins.get(ev.mint);
  if (coin) coin.completed = true;
}

function evaluateExits(nowSec: number, orders: Order[], touched: Set<string>): void {
  for (const [mint, pos] of positions) {
    const coin = coins.get(mint);
    const price = coin ? coin.lastPrice : pos.entryPrice;
    const gain = price / pos.entryPrice - 1;
    const peakDrop = price / pos.peak - 1;
    const age = nowSec - pos.entryTime;
    const completed = coin ? coin.completed : false;
    const shouldExit =
      gain >= TAKE_PROFIT ||
      gain <= STOP_LOSS ||
      peakDrop <= -TRAILING_DROP ||
      age >= MAX_HOLD_SEC ||
      completed;
    if (!shouldExit) continue;
    if (pos.tokens <= 0n) {
      positions.delete(mint);
      continue;
    }
    orders.push({
      side: "sell",
      client_id: `s${orderCounter++}`,
      mint,
      token_amount: pos.tokens.toString(),
      max_slippage_bps: SLIPPAGE_BPS,
    });
    // Assume the sell fills near the last price; free the estimated cash.
    cash += tokensToLamports(pos.tokens, price);
    positions.delete(mint);
    touched.delete(mint);
    if (orders.length >= maxOrdersPerBatch) return;
  }
}

function tokensToLamports(tokens: bigint, price: number): bigint {
  if (price <= 0) return 0n;
  const scaled = Number(tokens) * price * (10000 - FEE_BPS);
  return BigInt(Math.max(0, Math.floor(scaled / 10000)));
}

function evaluateEntries(nowSec: number, orders: Order[], candidates: Set<string>): void {
  if (positions.size >= maxOpenPositions) return;
  for (const mint of candidates) {
    if (orders.length >= maxOrdersPerBatch) return;
    if (positions.size >= maxOpenPositions) return;
    const coin = coins.get(mint);
    if (!coin || coin.bought || coin.completed) continue;
    if (positions.has(mint)) continue;
    const age = nowSec - coin.firstTime;
    if (age < 0 || age > MAX_AGE_SEC) continue;
    const gain = coin.lastPrice / coin.firstPrice - 1;
    if (gain < MIN_GAIN || gain > MAX_GAIN) continue;
    if (coin.buyCount < MIN_BUYS) continue;
    if (coin.buyVolLamports < BigInt(MIN_BUY_VOL_SOL) * LAMPORTS_PER_SOL) continue;
    // Size: 1% of starting capital, capped by the harness order-size limit
    // (a share of the coin's real SOL reserves) and by the cash left.
    let quote = (capital * BigInt(BUY_FRACTION_BPS)) / 10000n;
    if (maxOrderBps < 10000 && coin.lastRealSol > 0n) {
      const cap = (coin.lastRealSol * BigInt(maxOrderBps) * 80n) / 10000n / 100n;
      if (cap < quote) quote = cap;
    }
    if (quote > cash) quote = cash;
    if (quote <= 0n) continue;
    const tokens = tokensForBuy(quote, coin.lastPrice);
    if (tokens <= 0n) continue;
    orders.push({
      side: "buy",
      client_id: `b${orderCounter++}`,
      mint,
      quote_lamports: quote.toString(),
      max_slippage_bps: SLIPPAGE_BPS,
    });
    coin.bought = true;
    cash -= quote;
    positions.set(mint, {
      mint,
      tokens,
      entryPrice: coin.lastPrice,
      peak: coin.lastPrice,
      entryTime: nowSec,
    });
  }
}

function handleBatch(msg: any): void {
  const orders: Order[] = [];
  const candidates = new Set<string>();
  let nowSec = 0;
  for (const ev of msg.events ?? []) {
    if (ev.event === "CreateEvent") onCreate(ev);
    else if (ev.event === "TradeEvent") onTrade(ev);
    else if (ev.event === "CompleteEvent") onComplete(ev);
    if (typeof ev.timestamp === "string") {
      const t = Number(ev.timestamp);
      if (t > nowSec) nowSec = t;
    }
    if (typeof ev.mint === "string") candidates.add(ev.mint);
  }
  // Exits first (they free slots and cash), then entries.
  evaluateExits(nowSec, orders, candidates);
  evaluateEntries(nowSec, orders, candidates);
  process.stdout.write(
    JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n",
  );
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line: string) => {
  if (!line.trim()) return;
  let msg: any;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.type === "hello") {
    if (msg.capital?.lamports) {
      capital = BigInt(msg.capital.lamports);
      cash = capital;
    }
    if (msg.caps) {
      if (typeof msg.caps.max_open_positions === "number") {
        maxOpenPositions = Math.min(MAX_POSITIONS, msg.caps.max_open_positions);
      }
      if (typeof msg.caps.max_order_bps_of_real_reserve === "number") {
        maxOrderBps = msg.caps.max_order_bps_of_real_reserve;
      }
      if (typeof msg.caps.max_orders_per_batch === "number") {
        maxOrdersPerBatch = msg.caps.max_orders_per_batch;
      }
    }
    return;
  }
  if (msg.type === "batch") {
    handleBatch(msg);
    return;
  }
  if (msg.type === "done") {
    rl.close();
    process.exit(0);
  }
});
