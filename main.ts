// Early-entry sniper for agent-fun/replay/v2 (pump.fun bonding curves).
//
// Idea: v1 of this bot waited 8-30 slots after a coin's CreateEvent and the
// move was already over by the time it bought. This variant buys fast, 1-5
// slots after creation, but only when the opening tape looks like real demand:
// mostly buys, several distinct buyers, real SOL in the curve, and the price
// still within +60% of its create price. One more filter matters most: the
// creator's own buy in the create slot must sit in a 0.3-2 SOL band —
// skin in the game, but not a creator-loaded stack waiting to dump.
// Exits bank half the position at +20%, take the rest at +50%, cut at −12%,
// trail after +20%, and close after 150 slots, on a CompleteEvent, on a
// creator sale, or when the coin goes quiet. Never re-enters a coin it sold.
//
// Protocol: the harness sends NDJSON on stdin. First a hello message with the
// protocol name, a seed, capital in lamports, caps, latency in slots and the
// fee schedule. Then one batch message per step, each with a seq, the current
// slot, events (CreateEvent / TradeEvent / CompleteEvent), marks (current
// reserves per mint), fills for orders we sent earlier, and the account
// (cash plus open positions). We must answer EVERY batch with exactly one
// reply line on stdout carrying the same seq and our orders for that step.
// A done message ends the run. Nothing but replies may go to stdout;
// diagnostics go to stderr. Fully deterministic: no clock, no randomness,
// no network, Node standard library only.

import { readFileSync, writeFileSync, mkdirSync, chmodSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const LAMPORTS_PER_SOL = 1_000_000_000n;
const BPS = 10_000n;

// ---- Tunable strategy knobs (v2-a) ---------------------------------------
// Entry window: slots after the CreateEvent during which a first buy may
// still be decided. 1 slot minimum so at least one trade can be observed.
const MIN_AGE = 1;
const MAX_AGE = 5;
// Size per coin, in lamports (0.25 SOL), capped by the harness caps and by
// 1% of the coin's real SOL reserves, floored at 0.01 SOL (the guardrail's
// round-trip minimum). NOTE: the 1% cap is binding early — at 5 SOL of real
// reserves a buy is at most 0.05 SOL, so most early buys are small.
const STAKE_LAMPORTS = 250_000_000n;
const MIN_BUY_LAMPORTS = 10_000_000n;
// Opening-tape filter: at least this many buy trades, this much SOL bought,
// this many distinct non-creator buyers, and buys must be at least this
// share of all early SOL volume.
const MIN_BUY_TRADES = 3;
const MIN_BUY_SOL = 100_000_000n;
const MIN_BUYERS = 2;
const MIN_BUY_SHARE_BPS = 7000n;
// Liquidity floor: real SOL reserves in the curve at decision time.
const MIN_REAL_SOL = 5_000_000_000n;
// Creator's own buy in the create slot, in lamports: skin in the game, but
// not so much that the launch is the creator's own stack waiting to dump.
// Calibrated on the dev data: 0.3-2 SOL is the only band that stayed
// positive; above 2 SOL the win rate collapses, below 0.3 it is noise.
const MIN_DEV_BUY = 300_000_000n;
const MAX_DEV_BUY = 2_000_000_000n;
// Price run-up since creation, in bps: never chase a coin that already ran.
// Calibrated on the dev data: a coin with enough early buys to pass the tape
// filter has typically already run ~+20%, so the cap sits at +60%.
const MIN_RUNUP_BPS = 0n;
const MAX_RUNUP_BPS = 6000n;
// Slippage guards. Buys only fill if the price has not run away during the
// 2-slot latency; sells get the full band so exits actually land instead of
// being rejected and re-queued into a deeper dump.
const BUY_SLIPPAGE_BPS = 300;
const SELL_SLIPPAGE_BPS = 10000;
// Exits, in bps against cost: take-profit, stop-loss, trailing arm and give-back.
// The take-profit is far (+50%) with a 50% partial sale at +20%, so runners
// bank something early and the rest can ride; the trailing stop arms at +20%.
const TP_BPS = 5000n;
const TP1_BPS = 2000n;
const TP1_PART_BPS = 5000n;
const SL_BPS = 1200n;
const TRAIL_ARM_BPS = 2000n;
const TRAIL_GIVEBACK_BPS = 1000n;
// Time exit: slots after the fill after which the position is closed.
const MAX_HOLD_SLOTS = 150;
// No trade for this many slots while holding: the coin is dead, leave.
const STALE_SLOTS = 120;
// At most this many concurrent positions (also bounded by hello caps;
// the hello caps allow 5).
const MAX_POSITIONS = 5;

// ---- Small helpers ---------------------------------------------------------

function lamports(value) {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") return BigInt(value);
  return BigInt(value ?? "0");
}

// Price of a coin as a fraction: virtual SOL reserves over virtual token
// reserves. We never divide; comparisons cross-multiply instead, so the
// price ratio between two reserve pairs stays exact in bigint math.
function priceRatioBps(nowVq, nowVt, baseVq, baseVt) {
  if (nowVt <= 0n || baseVq <= 0n || baseVt <= 0n) return 0n;
  return (nowVq * baseVt * BPS) / (nowVt * baseVq);
}

// What selling `tokens` against reserves (vq, vt) pays after the curve
// fees (protocol 95 bps + creator 30 bps = 125 bps on the sell side).
function sellValue(tokens, vq, vt) {
  if (tokens <= 0n || vt <= 0n || vq <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  return gross - (gross * 125n + BPS - 1n) / BPS;
}

// ---- Per-coin tape ---------------------------------------------------------

function newCoin(ev) {
  return {
    mint: ev.mint,
    createSlot: ev.slot,
    creator: ev.creator,
    vq0: lamports(ev.virtual_quote_reserves),
    vt0: lamports(ev.virtual_token_reserves),
    vq: lamports(ev.virtual_quote_reserves),
    vt: lamports(ev.virtual_token_reserves),
    realSol: 0n,
    buyTrades: 0,
    sellTrades: 0,
    buySol: 0n,
    sellSol: 0n,
    buyers: new Set(),
    devSold: false,
    devBuy: 0n,
    complete: false,
    done: false,
    lastTradeSlot: ev.slot,
    biggestSellBps: 0n,
  };
}

// ---- Bot state ---------------------------------------------------------------

const coins = new Map();
const held = new Map();
const selling = new Set();
const seenMints = new Set();
let orderCounter = 0;
let capitalLamports = 10_000_000_000n;
let maxOpenPositions = MAX_POSITIONS;
let maxOrderBpsOfRealReserve = 100n;
let maxOrdersPerBatch = 10;
let txFeeLamports = 57174n;
let trades = 0;
let buysSent = 0;
let sellsSent = 0;
let lastSlot = 0;

function nextClientId(prefix) {
  orderCounter += 1;
  return prefix + "-" + String(orderCounter);
}

function applyHello(msg) {
  capitalLamports = lamports(msg.capital?.lamports ?? "10000000000");
  const caps = msg.caps ?? {};
  maxOpenPositions = Math.min(
    MAX_POSITIONS,
    Number(caps.max_open_positions ?? MAX_POSITIONS),
  );
  maxOrderBpsOfRealReserve = Number(caps.max_order_bps_of_real_reserve ?? 100);
  maxOrdersPerBatch = Number(caps.max_orders_per_batch ?? 10);
  const fees = msg.fees ?? {};
  txFeeLamports =
    lamports(fees.base_fee_lamports ?? "5000") +
    lamports(fees.priority_fee_lamports ?? "52174");
}

function readEvents(batch) {
  for (const ev of batch.events ?? []) {
    if (ev.event === "CreateEvent") {
      if (!coins.has(ev.mint)) coins.set(ev.mint, newCoin(ev));
      continue;
    }
    const coin = coins.get(ev.mint);
    if (coin === undefined) continue;
    if (ev.event === "CompleteEvent") {
      coin.complete = true;
      coin.done = true;
      continue;
    }
    if (ev.event !== "TradeEvent") continue;
    const sol = lamports(ev.sol_amount);
    coin.lastTradeSlot = ev.slot;
    coin.vq = lamports(ev.virtual_sol_reserves);
    coin.vt = lamports(ev.virtual_token_reserves);
    coin.realSol = lamports(ev.real_sol_reserves);
    const isDev = ev.user === coin.creator;
    if (ev.is_buy) {
      coin.buyTrades += 1;
      coin.buySol += sol;
      if (!isDev) coin.buyers.add(ev.user);
      else if (ev.slot === coin.createSlot) coin.devBuy += sol;
    } else {
      coin.sellTrades += 1;
      coin.sellSol += sol;
      if (isDev) {
        coin.devSold = true;
      } else {
        const before = lamports(ev.real_sol_reserves) + sol;
        if (before > 0n) {
          const bps = (sol * BPS) / before;
          if (bps > coin.biggestSellBps) coin.biggestSellBps = bps;
        }
      }
    }
  }
}

function readMarks(batch) {
  for (const mark of batch.marks ?? []) {
    const coin = coins.get(mark.mint);
    if (coin === undefined) continue;
    coin.vq = lamports(mark.virtual_quote_reserves);
    coin.vt = lamports(mark.virtual_token_reserves);
    coin.realSol = lamports(mark.real_quote_reserves);
  }
}

function tapeQualifies(coin) {
  if (coin.buyTrades < MIN_BUY_TRADES) return false;
  if (coin.buySol < MIN_BUY_SOL) return false;
  if (coin.buyers.size < MIN_BUYERS) return false;
  const total = coin.buySol + coin.sellSol;
  if (total <= 0n) return false;
  if ((coin.buySol * BPS) / total < MIN_BUY_SHARE_BPS) return false;
  // One large early dump outweighs a buy-heavy tape.
  if (coin.biggestSellBps > 2000n) return false;
  return true;
}

function decideOrders(batch) {
  const orders = [];
  const cap = Math.max(0, maxOrdersPerBatch);
  const positions = new Map();
  for (const pos of batch.account?.positions ?? []) {
    positions.set(pos.mint, {
      tokens: lamports(pos.token_amount),
      cost: lamports(pos.cost_lamports),
    });
  }
  let cash = lamports(batch.account?.cash_lamports ?? "0");

  // Reconcile fills: a filled buy opens tracking, a filled sell closes it.
  // A partial sell scales the tracked tx fees with the tokens that remain,
  // since the harness scales the position's cost the same way.
  for (const fill of batch.fills ?? []) {
    if (fill.status !== "filled") continue;
    if (fill.side === "buy") {
      if (!held.has(fill.mint)) {
        held.set(fill.mint, {
          openedSlot: fill.slot,
          peak: 0n,
          txPaid: lamports(fill.tx_fee_lamports),
          tookTp1: false,
          lastTokens: lamports(fill.token_amount),
        });
      }
    } else if (fill.side === "sell") {
      selling.delete(fill.mint);
      const track = held.get(fill.mint);
      const pos = positions.get(fill.mint);
      if (track !== undefined && pos !== undefined) {
        const before = pos.tokens + lamports(fill.token_amount);
        if (before > 0n && pos.tokens > 0n) {
          track.txPaid = (track.txPaid * pos.tokens) / before;
          track.peak = 0n;
        }
        track.lastTokens = pos.tokens;
      }
    }
  }
  // Drop tracking for positions that are gone and not mid-sell.
  for (const mint of [...held.keys()]) {
    if (!positions.has(mint) && !selling.has(mint)) held.delete(mint);
  }
  for (const mint of [...selling]) {
    if (!positions.has(mint)) selling.delete(mint);
  }

  // ---- Exits first: never let a new buy crowd out an exit in one reply.
  for (const [mint, pos] of positions) {
    if (orders.length >= cap) break;
    if (selling.has(mint)) continue;
    const coin = coins.get(mint);
    if (coin === undefined || coin.vt <= 0n) continue;
    let track = held.get(mint);
    if (track === undefined) {
      track = { openedSlot: batch.slot, peak: 0n, txPaid: txFeeLamports, tookTp1: false, lastTokens: pos.tokens };
      held.set(mint, track);
    }
    track.lastTokens = pos.tokens;
    const value = sellValue(pos.tokens, coin.vq, coin.vt) - txFeeLamports;
    const basis = pos.cost + track.txPaid;
    if (basis <= 0n) continue;
    if (value > track.peak) track.peak = value;
    // Partial take-profit: bank half the position at +20%, let the rest ride.
    if (!track.tookTp1 && value * BPS >= basis * (BPS + TP1_BPS)) {
      const part = (pos.tokens * TP1_PART_BPS) / BPS;
      if (part > 0n && part < pos.tokens) {
        orders.push({
          side: "sell",
          client_id: nextClientId("s"),
          mint,
          token_amount: part.toString(),
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        selling.add(mint);
        sellsSent += 1;
        track.tookTp1 = true;
        process.stderr.write("exit " + mint.slice(0, 8) + " tp1 slot " + batch.slot + "\n");
        continue;
      }
    }
    let exit = false;
    let reason = "";
    if (value * BPS >= basis * (BPS + TP_BPS)) {
      exit = true;
      reason = "tp";
    } else if (value * BPS <= basis * (BPS - SL_BPS)) {
      exit = true;
      reason = "sl";
    } else if (
      track.peak * BPS >= basis * (BPS + TRAIL_ARM_BPS) &&
      value * BPS <= track.peak * (BPS - TRAIL_GIVEBACK_BPS)
    ) {
      exit = true;
      reason = "trail";
    }
    if (batch.slot - track.openedSlot >= MAX_HOLD_SLOTS) {
      exit = true;
      reason = "time";
    }
    if (coin.complete) {
      exit = true;
      reason = "complete";
    }
    if (coin.devSold) {
      exit = true;
      reason = "dev-sold";
    }
    if (batch.slot - coin.lastTradeSlot >= STALE_SLOTS) {
      exit = true;
      reason = "stale";
    }
    if (!exit) continue;
    orders.push({
      side: "sell",
      client_id: nextClientId("s"),
      mint,
      token_amount: pos.tokens.toString(),
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
    selling.add(mint);
    sellsSent += 1;
    coin.done = true;
    process.stderr.write("exit " + mint.slice(0, 8) + " " + reason + " slot " + batch.slot + "\n");
  }

  // ---- Entries: only inside the 1-5 slot window, tape must qualify.
  let openCount = positions.size;
  for (const coin of coins.values()) {
    if (orders.length >= cap) break;
    if (coin.done || coin.complete) continue;
    const age = batch.slot - coin.createSlot;
    if (age < MIN_AGE) continue;
    if (age > MAX_AGE) {
      coin.done = true;
      continue;
    }
    if (coin.devSold) {
      coin.done = true;
      continue;
    }
    if (openCount >= maxOpenPositions) continue;
    if (seenMints.has(coin.mint)) continue;
    if (coin.realSol < MIN_REAL_SOL) continue;
    if (!tapeQualifies(coin)) continue;
    // Creator skin in the game: 0.3-2 SOL in the create slot. Above 2 SOL
    // the launch is usually the creator's own stack waiting to dump.
    if (coin.devBuy < MIN_DEV_BUY || coin.devBuy > MAX_DEV_BUY) continue;
    if (coin.vq <= 0n || coin.vt <= 0n || coin.vq0 <= 0n || coin.vt0 <= 0n) continue;
    const runup = priceRatioBps(coin.vq, coin.vt, coin.vq0, coin.vt0);
    if (runup < BPS + MIN_RUNUP_BPS || runup > BPS + MAX_RUNUP_BPS) continue;
    // Size: 0.25 SOL, capped at 1% of real reserves and at the harness cap.
    const capByReserve = (coin.realSol * BigInt(maxOrderBpsOfRealReserve)) / BPS;
    const capByOnePct = coin.realSol / 100n;
    let amount = STAKE_LAMPORTS;
    if (amount > capByReserve) amount = capByReserve;
    if (amount > capByOnePct) amount = capByOnePct;
    if (amount < MIN_BUY_LAMPORTS) continue;
    if (cash < amount + txFeeLamports) continue;
    orders.push({
      side: "buy",
      client_id: nextClientId("b"),
      mint: coin.mint,
      quote_lamports: amount.toString(),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    seenMints.add(coin.mint);
    buysSent += 1;
    cash -= amount + txFeeLamports;
    openCount += 1;
    process.stderr.write("buy " + coin.mint.slice(0, 8) + " age " + age + " runup " + runup + " amt " + amount + "\n");
  }
  return orders;
}

// ---- Main loop: read NDJSON, answer every batch with its seq. -------------

function writeResult(finalAccount) {
  const outDir = process.env.MAKEFUN_OUTPUT_DIR;
  if (outDir === undefined || outDir === "") return;
  try {
    mkdirSync(outDir, { recursive: true });
    const result = {
      capital_lamports: capitalLamports.toString(),
      final_cash_lamports: (finalAccount?.cash_lamports ?? "0").toString(),
      open_positions: (finalAccount?.positions ?? []).length,
      buys_sent: buysSent,
      sells_sent: sellsSent,
      last_slot: lastSlot,
    };
    const path = join(outDir, "result.json");
    writeFileSync(path, JSON.stringify(result, null, 2) + "\n", "utf8");
    try {
      chmodSync(path, 0o644);
    } catch {
      // The grader may own the directory; a failed chmod must not fail us.
    }
  } catch (err) {
    process.stderr.write("result write failed: " + String(err) + "\n");
  }
}

function main() {
  // Resolve data relative to this file, never the working directory.
  const here = dirname(fileURLToPath(import.meta.url));
  void here;
  void readFileSync;
  let buffer = "";
  let started = false;
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    let idx = buffer.indexOf("\n");
    while (idx >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      idx = buffer.indexOf("\n");
      if (line === "") continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        process.stderr.write("bad json line skipped\n");
        continue;
      }
      if (msg.type === "hello") {
        applyHello(msg);
        started = true;
      } else if (msg.type === "batch") {
        if (!started) started = true;
        lastSlot = msg.slot;
        readEvents(msg);
        readMarks(msg);
        const orders = decideOrders(msg);
        trades += orders.length;
        process.stdout.write(
          JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n",
        );
      } else if (msg.type === "done") {
        writeResult(msg.account);
        process.exit(0);
      }
    }
  });
  process.stdin.on("end", () => {
    writeResult(undefined);
    process.exit(0);
  });
}

main();
