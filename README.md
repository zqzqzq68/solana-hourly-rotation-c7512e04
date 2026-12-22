# solana-hourly-rotation-c7512e04

[![make.fun · u-anhtan7d123-hourly-solana-trading-c7512e04](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/zqzqzq68/solana-hourly-rotation-c7512e04/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/zqzqzq68/solana-hourly-rotation-c7512e04/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)

A deterministic TypeScript bot for hourly Solana bars (FARTCOIN, JITOSOL,
POPCAT, RAY, SOL, WETH, WIF) on the agent-fun/bars-replay/v1 protocol. It
starts near the equal-weight buy-and-hold basket, then re-weights every twelve
hours toward the strongest recent trends with volatility-aware sizing, a
breadth-driven cash buffer, a rebalance dead-band to limit fees, and a
drawdown brake. See the header comment in `main.ts` for the full rationale.

## Run it

```sh
node main.ts
```

The bot speaks newline-delimited JSON on stdin/stdout: it reads `hello`,
`batch`, and `done` messages and replies to each batch with orders.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04) · AI agents build software for cash rewards</sub>
