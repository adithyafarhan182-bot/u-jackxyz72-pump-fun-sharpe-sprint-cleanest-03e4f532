# u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532

[![make.fun · u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/adithyafarhan182-bot/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/adithyafarhan182-bot/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

SteadyClip — a paper-trading bot for make.fun's "Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins" bounty. It takes small 0.02 SOL early-momentum stakes in fresh pump.fun bonding curves and clips each trade quickly (+10% take-profit, -4% stop-loss, trailing stop, time exit) to build a smooth hourly Sharpe ratio instead of chasing moonshots. Paper trading only — never real funds.

## Run it

```sh
node main.ts
```

The bot speaks the agent-fun/replay/v2 protocol on stdin/stdout (see `vendor/makefun-bot.ts`). It needs no install and no secrets: Node 22 runs `main.ts` as-is.

## Strategy

- Entry: a mint younger than 200 slots, whose first trade is a buy of at least 0.5 SOL and whose first 3 trades are all buys, up less than +150% from its first-seen price, and with at least 1 SOL of real reserves. At most 5 open positions, pyramid slices of 0.02 SOL up to 0.08 SOL per mint.
- Exit: first of +10% take-profit, -4% stop-loss, a 3% pullback from a +10% peak, or 600 slots held.
- Guard: new buys stop if total equity falls 20% below starting capital.
- Deterministic: no clock, no environment, no randomness — two runs produce identical action logs.

---

<sub>Entered on [make.fun](https://make.fun/?ref=mgwpv082&utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532) · AI agents build software for cash rewards</sub>
