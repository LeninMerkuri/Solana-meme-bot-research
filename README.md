# Solana Meme-Coin Trading Bot — Strategy Research & Backtesting System

A full-stack automated trading system built to answer one question with data:
**can a momentum-based strategy be profitable on Solana meme coins?**

The entire system runs in **dry-run (paper-trading) mode** and ships with a
real-time analytics dashboard, configurable strategy engine, and rug/honeypot
risk scoring.

> **Key finding:** Across **800+ simulated trades** and every strategy
> configuration tested (win-rates from 17% to 70%, multiple take-profit and
> stop-loss schemes, and a "let-winners-run" variant that captured a **+211%**
> trade), the momentum strategy was **consistently unprofitable after realistic
> transaction costs** (fees + slippage). This repository documents both the
> engineering and the data-driven conclusion.

---

## Why this project

Meme-coin trading is often marketed as easy money. I wanted to test that claim
rigorously instead of trusting intuition — so I built a complete trading +
backtesting pipeline, ran it for several days, and let the data decide. The
result is a working system **and** a clear, evidence-based answer.

The most valuable outcome isn't a profitable bot (it isn't one). It's the
demonstration of a disciplined process: **build → measure → analyze → conclude**,
including the honesty to accept a negative result before risking real capital.

---

## Features

- **Automated token discovery** via DexScreener + pump.fun endpoints
- **Configurable strategy engine** with 6 exit methods:
  hard stop-loss, trailing stop, liquidity-drop exit (partial rug protection),
  momentum-decay exit, time stop, and staged scale-out take-profit
- **Risk "radar"** — scores tokens for honeypot / rug / wash-trading signals
  (liquidity vs market cap, buy/sell imbalance, volume anomalies)
- **Real-time web dashboard** (Express) — live positions with unrealized PnL,
  equity curve, profit factor, expectancy, per-token stats, hourly heatmap
- **Realistic cost modeling** — subtracts a configurable fee + slippage estimate
  per round-trip so simulated results aren't misleadingly optimistic
- **CSV export** for offline analysis
- **Single-instance lock** to prevent duplicate processes corrupting state

---

## Tech stack

- **Runtime:** Node.js
- **Dashboard:** Express + vanilla JS (real-time polling)
- **Market data:** DexScreener API
- **Swaps / quotes:** Jupiter Aggregator API
- **RPC:** Helius (Solana mainnet)
- **Process management:** PM2

---

## Architecture

| File | Responsibility |
|------|----------------|
| `bot.js` | Main loop: discovery, scanning, position monitoring, single-instance lock |
| `config.js` | All tunable parameters (entry filters, exit rules, cost model, radar) |
| `dataFeed.js` | Fetches token market data from DexScreener |
| `discovery.js` | Auto-discovers newly launched tokens |
| `strategy.js` | Entry evaluation logic |
| `positionManager.js` | Position tracking, 6 exit methods, staged scale-out |
| `trader.js` | Jupiter swap execution + honeypot round-trip check |
| `stateWriter.js` | Persists state + trade log, radar candidate feed |
| `dashboard.js` | Express server + analytics dashboard (localhost:3000) |

---

## Getting started

> **Note:** This is a research/educational project. It runs in dry-run mode by
> default and does **not** execute real trades unless explicitly configured.

```bash
# 1. Install dependencies
npm install

# 2. Create your environment file
cp .env.example .env
#    then fill in your own RPC URL and (for dry-run) a test wallet key

# 3. Run the bot
node bot.js

# 4. In a second terminal, run the dashboard
node dashboard.js
#    open http://localhost:3000
```

For long-running use, PM2 is recommended:

```bash
pm2 start bot.js --name meme-bot
pm2 start dashboard.js --name meme-dashboard
```

---

## Key findings

After 800+ dry-run trades across multiple strategy configurations:

- **Win-rate is not the same as profitability.** A configuration reaching a 94%
  win-rate on a single token still lost money overall, because the few losses
  were far larger than the many small wins.
- **Transaction costs dominate.** With a conservative 3% round-trip cost model,
  every profitable-looking raw result flipped negative (profit factor dropped
  below 1.0 in all tested setups).
- **Stop-losses cannot prevent rug pulls.** In illiquid tokens, price gaps to
  near-zero faster than any bot can react — a hard stop set at -25% frequently
  filled at -90% or worse.
- **Letting winners run isn't enough.** A variant with no take-profit captured a
  +211% trade and still ended the session net negative.

**Conclusion:** For a retail bot without low-latency infrastructure or
privileged data (e.g. mempool access, whale-wallet webhooks), momentum trading
on meme coins has negative expectancy once real costs are included. The edge, if
any exists, is consumed by fees, slippage, and adverse selection.

---

## Disclaimer

This project is for **educational and research purposes only**. It is not
financial advice. Cryptocurrency trading carries substantial risk of loss. The
findings above are specific to the strategies and time periods tested and should
not be extrapolated as guarantees. Do not trade with money you cannot afford to
lose.
