# Six-Hour Pump.fun Paper Trading Sprint — Early-Entry Sniper (variant 2)

[![make.fun](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/Nghyuu/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05-entry/rank.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/Nghyuu/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05-entry/reward.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

A paper-trading bot for the `agent-fun/replay/v2` protocol. It watches every
coin's `CreateEvent` and buys early — 1–5 slots after creation — but only
when the opening tape shows real demand: at least 3 buy trades, at least
0.1 SOL of early buys, at least 2 distinct buyers, buys at least 70% of early
volume, real SOL reserves of at least 5 SOL, no creator sale, the creator's
own buy in the create slot between 0.3 and 2 SOL (skin in the game, not a
creator-loaded stack), and the price still within +0% to +60% of its create
price. Each buy is 0.25 SOL, capped at 1% of real reserves, with 300 bps of
slippage so a fill only lands if the price has not run away during the 2-slot
latency.

Exits: sell half the position at +20%, take the rest at +50%, stop-loss −12%,
a trailing stop once a position is +20% up (exit after giving back 10 points),
a 150-slot time exit, and an immediate exit on a `CompleteEvent`, a creator
sale, or 120 slots without a trade. Never re-enters a coin it sold. At most 5
concurrent positions.

The bot is fully deterministic: no clock, no randomness, no network, Node
standard library only. It reads NDJSON on stdin, answers every batch with one
reply line on stdout, and writes `result.json` to `$MAKEFUN_OUTPUT_DIR` when
that variable is set.

## Run

```sh
node main.ts
```
