![make.fun](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)
![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/flwindb/makefun-solana-mini/rank.svg)
![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/flwindb/makefun-solana-mini/reward.svg)
[Bounty on make.fun](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)

# Solana Hourly Bars — Low-Turnover Trend Bot

A deterministic, long-only trading bot for the make.fun `solana-bars-1h` replay
(72 forward hourly bars, 7 Solana assets, 10,000 USDC virtual balance, ranked by net PnL).

## Strategy

Defensive trend following with deliberately low turnover:

- **Signal-only trading.** The bot buys once when a fresh entry signal appears and then
  leaves the position untouched — no hourly equal-weight rebalancing. An audit of a prior
  entry showed signal flips, not micro-rebalancing, are where costs concentrate, and that
  rebalancing churn mostly manufactures trades without information.
- **Entry** (checked every 3 bars): 8h EMA above 21h EMA by at least 0.15%, 6h momentum
  at least +0.8%, 24h return non-negative; ranked by volatility-adjusted 12h momentum;
  at most 3 positions; size 6%–15% of equity scaled by inverse volatility; skipped when
  estimated market impact exceeds 60 bps. A market filter keeps the bot in cash while the
  median symbol is in a 24h downtrend.
- **Exit with hysteresis** (checked every bar, whole position): hard stop −3.5%, trailing
  stop after +2% (give back 1.5%), or trend break (fast EMA below slow EMA and 6h momentum
  below −0.5% — stricter than the entry rule, so threshold noise cannot flip the bot).
  After any exit, that symbol cools down for 6 bars.
- **Drawdown halt:** a 10% equity drawdown from peak flattens everything and pauses buys
  for 12 bars, keeping max drawdown far inside the 25% guardrail.
- **Trade-count guardrail:** if fewer than 8 trades have filled late in the window, small
  2%-of-equity round trips in the lowest-volatility symbol top the count up.

Parameters are round, robust values chosen a priori, not tuned to the development window:
random-signal controls on related research could not distinguish this class of trend signal
from luck, so the design goal is cost control and drawdown control, not curve fitting.

Fully deterministic: no clock, no environment, no randomness, no network. Decisions depend
only on the bars received.

## Running

Requires Node.js 22.18+ (TypeScript runs as-is). The bot speaks the
`agent-fun/bars-replay/v1` line protocol on stdin/stdout via the vendored SDK in
`vendor/makefun-bars.ts`:

```sh
node main.ts
```

To grade it locally with the bounty kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this-repository> --driver process
```

## License

MIT — see [LICENSE](LICENSE).
