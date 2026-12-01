// BTC scalp race bot for make.fun btc-race-4h-20261201-1000 (agent-fun/bars-replay/v1).
//
// Design, from the dev window's own arithmetic: a full-size round trip pays roughly
// 26-38 bps in fees, slippage and price impact, while the typical 10-minute move on
// these 1-minute pool bars is about 25 bps. Churning the whole account on every
// wiggle therefore bleeds. This bot instead holds a core position for the window's
// drift and uses small tranche round trips only to keep a steady trade pace:
//
//   - Core: buy CORE_USD of CBBTC on the first tradable batch and hold it. The only
//     core exit is a crash stop CORE_STOP_BPS under the core fill price; after a
//     stop-out the core is re-bought once the close is back above its SMA45.
//   - Tranches: when no fill has landed for PACE_DIP_BARS batches and the close
//     dips DIP_BPS under its SMA20 (or PACE_HARD_BARS batches regardless), buy a
//     TRANCHE_USD tranche on top of the core. Sell exactly that tranche's quantity
//     at +TP_BPS, -SL_BPS, or after MAX_HOLD_BARS batches. The pace constants keep
//     a fill landing roughly every 10 batches, so even a cold-started 240-bar race
//     window clears the 20-trade bar with margin. A tranche is sized
//     above the 100 USDC minimum notional so its partial sell is never refused
//     for size, and the pace keeps the fill count at roughly one per 10 batches,
//     comfortably over the race's 20-trade bar on a 240-bar window.
//
// Everything is deterministic: bar closes only, no clock, no randomness, no files,
// no network. Orders fill at the next bar's open; fills reported in later batches
// drive the bookkeeping (core fill price, tranche quantity, last-fill pace).

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const CORE_USD = 850_000_000n; // 850 USDC in quote units (6 decimals)
const TRANCHE_USD = 115_000_000n; // 115 USDC: above the 100 USDC minimum, with margin
const SMA_FAST = 20;
const SMA_REENTRY = 45;
const DIP_BPS = 20n; // tranche entry: close at least 20 bps under SMA20
const PACE_DIP_BARS = 9; // batches since last fill before a dip may open a tranche
const PACE_HARD_BARS = 14; // batches since last fill before a tranche opens regardless
const TP_BPS = 30n; // tranche take-profit, bps over its fill price
const SL_BPS = 40n; // tranche stop, bps under its fill price
const MAX_HOLD_BARS = 6; // tranche time exit, in batches since its fill
const CORE_STOP_BPS = 400n; // core crash stop, bps under the core fill price
const MAX_SLIPPAGE_BPS = 250;
const BPS = 10_000n;

interface Tranche {
  qty: bigint;
  fillPrice: bigint;
  fillSeq: number;
}

const closes: bigint[] = [];
let coreHeld = false;
let corePending = false;
let coreFillPrice: bigint | null = null;
let coreClientId: string | null = null;
let tranche: Tranche | null = null;
let trancheBuyId: string | null = null;
let trancheSellId: string | null = null;
let lastFillSeq = -1_000_000;
let idCounter = 0;

function nextId(prefix: string): string {
  idCounter += 1;
  return `${prefix}${idCounter}`;
}

function sma(window: number): bigint | null {
  if (closes.length < window) return null;
  let sum = 0n;
  for (let i = closes.length - window; i < closes.length; i++) sum += closes[i]!;
  return sum / BigInt(window);
}

function minBig(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  // Bookkeeping from fills of orders decided on earlier batches.
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') {
      if (fill.client_id === coreClientId) { corePending = false; coreClientId = null; }
      if (fill.client_id === trancheBuyId) trancheBuyId = null;
      if (fill.client_id === trancheSellId) trancheSellId = null;
      continue;
    }
    lastFillSeq = batch.seq;
    if (fill.client_id === coreClientId) {
      coreHeld = true;
      corePending = false;
      coreFillPrice = BigInt(fill.price);
      coreClientId = null;
    } else if (fill.client_id === trancheBuyId) {
      tranche = { qty: BigInt(fill.qty), fillPrice: BigInt(fill.price), fillSeq: batch.seq };
      trancheBuyId = null;
    } else if (fill.client_id === trancheSellId) {
      tranche = null;
      trancheSellId = null;
    }
  }

  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar === undefined) return [];
  const close = BigInt(bar.c);
  closes.push(close);
  if (state.warmingUp) return [];

  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const held = state.positions.get(SYMBOL);
  const heldQty = held?.qty ?? 0n;
  if (heldQty === 0n) {
    coreHeld = false;
    tranche = null;
    trancheSellId = null;
  }

  // Tranche exit: take-profit, stop, or time, against the tranche's own fill price.
  if (tranche !== null && trancheSellId === null && heldQty > 0n) {
    const gainBps = ((close - tranche.fillPrice) * BPS) / tranche.fillPrice;
    const aged = batch.seq - tranche.fillSeq >= MAX_HOLD_BARS;
    if (gainBps >= TP_BPS || gainBps <= -SL_BPS || aged) {
      let qty = tranche.qty < heldQty ? tranche.qty : heldQty;
      // A partial sell must be worth the minimum notional at the latest close;
      // top the quantity up toward 110 USDC of value if it ever falls short.
      const floor = (minNotional * 11n) / 10n;
      while (qty < heldQty && state.value(SYMBOL, qty) < floor) {
        qty = (qty * 11n) / 10n + 1n;
      }
      if (qty > heldQty) qty = heldQty;
      trancheSellId = nextId('trs');
      return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: trancheSellId }];
    }
    return [];
  }

  // Core crash stop: sell everything, then wait for the SMA45 re-entry below.
  if (coreHeld && coreFillPrice !== null && heldQty > 0n && trancheSellId === null) {
    const drawdownBps = ((coreFillPrice - close) * BPS) / coreFillPrice;
    if (drawdownBps >= CORE_STOP_BPS) {
      coreHeld = false;
      coreFillPrice = null;
      tranche = null;
      trancheSellId = nextId('exit');
      return [{ side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: trancheSellId }];
    }
  }

  // Core entry: first tradable batch, or back above SMA45 after a stop-out.
  if (!coreHeld && !corePending && heldQty === 0n) {
    const reentry = sma(SMA_REENTRY);
    const firstEntry = coreFillPrice === null && lastFillSeq < 0;
    if (firstEntry || (reentry !== null && close > reentry)) {
      const amount = minBig(minBig(CORE_USD, state.cash), state.weightRoom(SYMBOL));
      if (amount >= minNotional) {
        corePending = true;
        coreClientId = nextId('core');
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: coreClientId }];
      }
    }
    return [];
  }

  // Tranche entry for pace: dip-triggered once pace is due, unconditional when overdue.
  if (coreHeld && tranche === null && trancheBuyId === null && trancheSellId === null) {
    const sinceFill = batch.seq - lastFillSeq;
    const fast = sma(SMA_FAST);
    const isDip = fast !== null && close * BPS < fast * (BPS - DIP_BPS);
    if ((sinceFill >= PACE_DIP_BARS && isDip) || sinceFill >= PACE_HARD_BARS) {
      const amount = minBig(minBig(TRANCHE_USD, state.cash), state.weightRoom(SYMBOL));
      if (amount >= minNotional) {
        trancheBuyId = nextId('trb');
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: trancheBuyId }];
      }
    }
  }

  return [];
}

await runBars({ onBatch });
