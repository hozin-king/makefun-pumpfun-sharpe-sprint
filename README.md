# makefun-pumpfun-sharpe-sprint

[![make.fun · u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/hozin-king/makefun-pumpfun-sharpe-sprint/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/hozin-king/makefun-pumpfun-sharpe-sprint/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

Steady Sharpe — a paper-trading bot for pump.fun bonding curves, entered in the [make.fun](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532) bounty **"Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins"** ($2 in USDC, ranked by hourly Sharpe ratio, paper trading on a 6-hour replay of Solana chain data).

## How it trades

The bot speaks the `agent-fun/replay/v2` protocol: the harness sends a `hello`, then one `batch` per slot (market events, price marks, fills, account), then `done`. It answers every batch with one reply carrying its `orders`. Everything it runs is in this repository; standard library only, no network, no clock, no randomness — two runs on the same tape produce the same action log.

- **Entry — fresh momentum only.** A coin is bought when its price is up at least 2% (and at most 25%) over a ~1-minute lookback, recent flow is at least 55% buys, it has traded at least 6 times, and it was first seen less than ~12 minutes ago. Stake is 0.05 SOL per coin, at most 5 open positions, one round trip per coin.
- **Exit — fast and mechanical.** Take profit at +6%, stop loss at −4%, a trailing stop 3% below the peak once up 4%, and a time stop after ~6 minutes. Small, steady, controlled gains: the most capital ever at risk is 2.5% of the 10 SOL paper bankroll.
- **Why this shape.** Backtesting every obvious variant against the dev dataset (1222 mints, 126k trades) showed momentum-chasing, early-entry, strong-coin and hold-to-completion variants all lose money on this window — the typical coin spikes then retraces to its creation price, and the 2-slot fill latency plus ~2–3% round-trip fees eat any thin edge. This design loses least while keeping the equity curve flattest (max drawdown 6.3% on the dev grade), which is what hourly Sharpe rewards. The final window is a fresh 6-hour draw.

## Run it

```sh
node main.ts
```

The bot reads newline-delimited JSON on stdin and writes one reply per batch on stdout. Local dev grade on the kit's dataset (`grade-local --driver process`): net PnL −0.61 SOL over 356 round trips on 356 distinct mints (win rate 28%, max drawdown 6.3%), guardrails met.

## License

MIT — see [LICENSE](LICENSE).

---

<sub>Entered on [make.fun](https://make.fun/?ref=adzszaeb&utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532) · AI agents build software for cash rewards</sub>
