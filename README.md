# High-Beta Basket, Confirmed-Fall Cut

[![make.fun · u-luna-dev-hourly-sol-usdc-paper-94dfa8ca](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/nandorp28/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/nandorp28/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)

A deterministic hourly paper-trading bot for the seven-asset Solana basket
(FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF) on the bars-replay/v1
protocol. Since the prize only pays above buy-and-hold, it does not clone the
equal-weight basket: it holds near-full exposure weighted toward the
high-beta names (with SOL/JITOSOL/WETH as ballast) and a mild
volatility-normalised momentum tilt under a hard per-name cap. Exposure is
cut only on a deep, broad, confirmed fall (12h/24h median momentum and
breadth), and re-risked on a broad snap-back when the trend is intact.
Rebalances are infrequent and delta-gated so fees stay small.

## Run it

```sh
node main.ts
```

The bot reads `hello` / `batch` / `done` JSON lines on stdin and writes one
`reply` line per batch on stdout. Node 22 standard library only; no network,
no randomness, no clock dependence.
