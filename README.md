# btc-race-4h-20261201-1000

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/airdropgodx24/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/airdropgodx24/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A trading bot for make.fun's BTC scalp race on 1-minute bars (agent-fun/bars-replay/v1).
It trades Coinbase Wrapped BTC (cbBTC) against USDC with 1,000 USDC of paper money:
nothing is traded for real.

## Strategy

A full-size round trip on these bars pays roughly 26-38 bps in fees, slippage and
price impact, while a typical 10-minute move is about 25 bps, so churning the whole
account on every wiggle bleeds. The bot therefore holds a core position for the
window's drift and uses small tranche round trips only to keep a steady trade pace:

- **Core:** buy 850 USDC of CBBTC on the first tradable batch and hold it. The only
  core exit is a crash stop 400 bps under the core fill price; after a stop-out the
  core is re-bought once the close is back above its SMA45.
- **Tranches:** when no fill has landed for 9 batches and the close dips 20 bps
  under its SMA20 (or 14 batches regardless), buy a 115 USDC tranche on top of the
  core. Sell exactly that tranche's quantity at +30 bps, -40 bps, or after 6
  batches. Tranches are sized above the 100 USDC minimum notional so a partial
  sell is never refused for size, and the pace keeps roughly one fill per 10
  batches, comfortably over the race's 20-trade bar on a 240-bar window.

The bot is deterministic (bar closes only, no clock, no randomness), uses only the
Node 22 standard library via the kit's vendored SDK shim in `vendor/`, and speaks
newline-delimited JSON on stdin/stdout as the protocol requires.

## Run

The grader runs `node /bot/main.ts` with this repository mounted at `/bot`.
Locally, grade it on the dev window from the unpacked kit:

```
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver process
```
