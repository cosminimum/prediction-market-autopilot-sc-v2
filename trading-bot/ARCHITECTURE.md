# Polymarket Trading Bot - Architecture & Strategy Guide

## Overview

This is an automated trading bot for **Polymarket 15-minute crypto prediction markets**. It trades binary outcomes (Up/Down) for BTC, ETH, SOL, and XRP using a strategy called **Near-Certainty Arbitrage**.

The core insight: As a 15-minute market approaches resolution, prices for the correct outcome approach $1.00. If BTC is clearly going up with 30 seconds left, the "Up" token might trade at $0.95. Buying at $0.95 and receiving $1.00 at resolution = 5.26% profit in 30 seconds.

---

## System Architecture

```
┌─────────────────┐     ┌─────────────────┐     ┌─────────────────┐
│   UI Dashboard  │────▶│   HTTP Server   │────▶│  Trading Bot    │
│  (index.html)   │     │   (server.ts)   │     │    (bot.ts)     │
└─────────────────┘     └─────────────────┘     └─────────────────┘
                               │                        │
                               ▼                        ▼
                        ┌─────────────────┐     ┌─────────────────┐
                        │ Polymarket CLOB │     │    Strategy     │
                        │     Client      │     │ (nearCertainty) │
                        └─────────────────┘     └─────────────────┘
                               │
                               ▼
                        ┌─────────────────┐
                        │  Gnosis Safe    │
                        │    Wallet       │
                        └─────────────────┘
```

### Components

| Component | File | Purpose |
|-----------|------|---------|
| **Bot Orchestrator** | `src/bot.ts` | Main loop that scans markets every 500ms |
| **HTTP/WS Server** | `src/server.ts` | API for UI, manual trades, WebSocket updates |
| **Strategy** | `src/strategies/nearCertainty.ts` | Decision logic for when/how much to trade |
| **Client** | `src/client/index.ts` | Polymarket CLOB API wrapper + Safe wallet |
| **Scanner** | `src/scanner.ts` | Fetches active 15M markets from Polymarket |
| **Logger** | `src/services/logger.ts` | CSV logging for trades and decisions |

---

## The Strategy: Near-Certainty Arbitrage v4

### Core Concept

Trade only when the market shows **high confidence** that one outcome is correct. The strategy uses a "hockey-stick" curve - requiring higher confidence when more time remains, accepting lower confidence as resolution approaches.

### Hockey-Stick Confidence Curve

```
Time Remaining    Required Confidence    Risk Level
─────────────────────────────────────────────────────
180s - 600s       85.0%                  Early entry
90s               83.0%                  Medium
45s               81.0%                  Late
30s or less       80.0%                  Final window
```

Linear interpolation between breakpoints. Example: At 120s, threshold = 84.0%.

**Why this curve?**
- Early: Need higher confidence because price can still move significantly
- Late: Price is "locked in" by market consensus, lower confidence is acceptable
- Final 30s: Maximum opportunity zone, most trades happen here

### Conviction Buckets (Position Sizing)

The strategy uses three "buckets" to determine trade size:

| Bucket | Confidence | Position Size | Risk |
|--------|------------|---------------|------|
| **HIGH** | ≥90% | Full position (up to asset max) | Low |
| **MEDIUM** | 85-89% | 28% of max position | Medium |
| **PROBE** | 80-84% | $30 probe trade | High |

**Asset-Specific Maximum Positions:**
- BTC: $1,200
- ETH: $900
- SOL/XRP: $350

### Trade Example

```
Market: BTC 15M
Time Remaining: 45 seconds
Up Price: $0.88 (88%)
Down Price: $0.11

Required Threshold at 45s: 81%
Current Price 88% > 81% ✓

Conviction Bucket: MEDIUM (85-89%)
Balance: $500
Position Size: $500 × 0.28 = $140

Trade: BUY UP @ $0.88, $140
If correct: Receive 159 shares × $1.00 = $159 (+$19, +13.6%)
If wrong: Lose $140 (-100%)
```

### Decision Flow

```
1. Fetch 15M markets (BTC, ETH, SOL, XRP)
2. For each market:
   ├─ Calculate time remaining
   ├─ Get hockey-stick threshold for that time
   ├─ Check if UP or DOWN price meets threshold
   │   ├─ NO  → Skip (log decision to CSV)
   │   └─ YES → Continue
   ├─ Determine conviction bucket (HIGH/MEDIUM/PROBE)
   ├─ Calculate position size
   ├─ Check per-market exposure cap ($2,200 max)
   ├─ Check stop-loss for existing positions (exit if <70%)
   └─ Execute trade if all checks pass
```

---

## Scan Frequency

| Setting | Value | Notes |
|---------|-------|-------|
| **Scan Interval** | 500ms | 2 scans per second |
| **Markets per Scan** | 4 | BTC, ETH, SOL, XRP |
| **API Requests** | ~8/sec | Well under 20/sec limit |

Each scan fetches fresh market data and evaluates all 4 assets. High frequency ensures we don't miss entry windows, especially in the final 30-60 seconds.

---

## Order Execution

### Order Type: GTC (Good Till Cancelled)

All orders use `OrderType.GTC`. This means:
- Order sits on the book until filled or cancelled
- For "market buys", we take the best ask price
- Orders fill immediately if liquidity exists at that price

### Execution Flow

```
1. Get order book for token
2. Read best ask price (for buys) or best bid (for sells)
3. Calculate shares: amount_usd / price
4. Create signed order (EIP-712)
5. Submit to Polymarket CLOB
6. Order fills instantly if liquidity available
```

### Minimum Order Size

- Polymarket CLOB minimum: **$1.00**
- Bot minimum: **$1.01** (configured in `config.trading.minTradeSize`)
- Maximum: **$1,200** (per trade)

---

## Wallet Architecture

### Gnosis Safe + Operator Model

```
┌─────────────────────────────────────────────────┐
│                  Gnosis Safe                     │
│          (Multi-sig Smart Contract)              │
│                                                  │
│  Owner: User EOA (your MetaMask)                 │
│  Module: TradeRouterV2 (allows gasless trading) │
│                                                  │
│  ┌───────────────────────────────────────────┐  │
│  │ Derived Operator (Hot Wallet)              │  │
│  │ - Can sign CLOB orders                     │  │
│  │ - Cannot withdraw funds                    │  │
│  │ - Key derived from master + user EOA       │  │
│  └───────────────────────────────────────────┘  │
└─────────────────────────────────────────────────┘
```

**Key Points:**
1. Funds are held in the Safe (not a hot wallet)
2. Operator can only trade via CLOB, not move funds
3. Safe owner retains full control via MetaMask
4. Signature type: `POLY_GNOSIS_SAFE` (type 2)

### Key Derivation

```typescript
operatorPrivateKey = keccak256(masterKey + userEOA)
```

This ensures each user has a unique operator key derived from a shared master key.

---

## Auto-Claiming (Compounding)

When a market resolves, winning positions must be "claimed" to convert shares back to USDC. The bot does this automatically:

| Setting | Value |
|---------|-------|
| Claim Check Interval | 15 seconds |
| Method | `Safe.execTransaction()` → `CTF.redeemPositions()` |

**Flow:**
1. Query Polymarket API for redeemable positions
2. For each resolved winning position:
   - Encode redemption calldata
   - Sign Safe transaction as operator
   - Execute on-chain
3. USDC returned to Safe balance
4. Available for next trade (compounding)

---

## Risk Management

### Per-Market Exposure Cap

Maximum **$2,200** exposure per market condition. Prevents over-concentration in a single trade.

### Stop-Loss

| Trigger | Action |
|---------|--------|
| Price drops below 70% | Sell position |
| Only if >60s remaining | (Let close positions ride) |

### Circuit Breaker

After 3 consecutive losses, trading pauses for 30 minutes. (Configurable)

### Position Limits by Asset

```
BTC:     $1,200 max per trade
ETH:     $900 max per trade
SOL/XRP: $350 max per trade
```

---

## Logging System

### Three Log Categories

| File | Content | Purpose |
|------|---------|---------|
| `logs/errors.log` | Exceptions only | Debug crashes |
| `logs/decisions.csv` | Every market analysis | Audit strategy decisions |
| `logs/trades.csv` | Executed trades | Track P&L |

### Decision Log Fields

```csv
timestamp, asset, timeframe, time_remaining_sec, up_price, down_price,
required_confidence, bucket, decision, reason
```

### Trade Log Fields

```csv
timestamp, source, asset, timeframe, outcome, side, amount_usd,
price, shares, tx_hash, status, error
```

`source` = BOT (automated) or MANUAL (UI trade)

---

## Running the Bot

### Start Server + UI
```bash
cd trading-bot
npx tsx src/server.ts
# Open http://localhost:8888
```

### Start Autonomous Bot
```bash
npx tsx src/bot.ts              # Continuous trading
npx tsx src/bot.ts --scan       # Single scan
npx tsx src/bot.ts --balance    # Check balance only
npx tsx src/bot.ts --no-autoclaim  # Disable auto-claiming
```

---

## Configuration Summary

| Parameter | Current Value | Location |
|-----------|---------------|----------|
| Scan Interval | 500ms | `config.scanIntervalMs` |
| Min Trade Size | $1.01 | `config.trading.minTradeSize` |
| Max Trade Size | $1,200 | `config.trading.maxTradeSize` |
| Confidence at 180s | 85% | Strategy customParams |
| Confidence at 30s | 80% | Strategy customParams |
| High Conviction | ≥90% | Strategy customParams |
| Medium Conviction | 85-89% | Strategy customParams |
| Stop-Loss | 70% | Strategy customParams |
| Auto-Claim Interval | 15s | `config.autoClaimIntervalMs` |

---

## Trade Flow Example

```
12:00:00 - Market opens: BTC 15M (ends 12:15:00)
12:00:00 - Up: $0.50, Down: $0.48 (spread 2%)

[Bot scanning every 500ms]

12:14:30 - Time: 30s left
         - Up: $0.82, Down: $0.16
         - Required: 80%, Current: 82% ✓
         - Bucket: PROBE (80-84%)
         - Trade: BUY UP $30 @ $0.82

12:14:45 - Price moves up
         - Up: $0.91, Down: $0.08
         - Bucket: HIGH (≥90%)
         - Existing position, skip new entry

12:15:00 - Market resolves
         - BTC went UP
         - Position: 36.6 shares × $1.00 = $36.60
         - Profit: $6.60 (22%)

12:15:15 - Auto-claim triggers
         - Redeems winning position
         - $36.60 USDC.e back in Safe
```

---

## Expected Performance

### Win Rate Target: 80-90%

With 80% confidence threshold, expect ~80-90% win rate.

### Per-Trade Profit

| Entry Price | Profit if Win | Required Win Rate to Break Even |
|-------------|---------------|--------------------------------|
| $0.80 | 25% | 80% |
| $0.85 | 17.6% | 85% |
| $0.90 | 11.1% | 90% |
| $0.95 | 5.3% | 95% |

### Trade Frequency

Depends on market conditions. In volatile markets, expect 5-15 trades per hour. In calm markets, may go hours without signals.

---

## Monitoring

### Dashboard (http://localhost:8888)

- Live market prices
- Current positions
- Balance
- Activity log (trades, claims)
- Manual trade interface

### Server Logs

Bot prints to console:
```
[BTC] 85.0% | 45s left | Required: 81.0% | TRADE: UP @ $1.40
[ETH] 78.0% | 30s left | Required: 80.0% | NO TRADE: Confidence 78% < 80%
```

### CSV Files

Check `logs/decisions.csv` for full decision history:
```csv
2025-12-08T01:00:00.000Z,BTC,15M,45,0.85,0.14,0.81,MEDIUM,TRADE,"Up @ $140"
2025-12-08T01:00:00.000Z,ETH,15M,30,0.78,0.20,0.80,NONE,SKIP,"Confidence 78% < 80%"
```

---

## Security Notes

1. **Private keys in secrets/.env** - Never commit this file
2. **Operator key is derived** - Cannot withdraw funds, only trade
3. **Safe retains control** - User can revoke operator anytime via UI
4. **No API keys in code** - All loaded from environment

---

## Known Limitations

1. **Slippage**: Large orders may move price. Max positions limit this.
2. **API Rate Limits**: 20 req/s limit. Current 8 req/s is safe.
3. **Gas**: Claiming requires POL for gas. Keep ~1 POL in Safe.
4. **Latency**: 500ms scans may miss sub-second opportunities.
5. **Market Liquidity**: Thin books may reject large orders.

---

## Glossary

| Term | Definition |
|------|------------|
| **CLOB** | Central Limit Order Book - Polymarket's matching engine |
| **CTF** | Conditional Token Framework - Gnosis protocol for outcome tokens |
| **NegRisk** | Negative Risk markets - Polymarket's crypto prediction format |
| **GTC** | Good Till Cancelled - Order stays until filled or cancelled |
| **Safe** | Gnosis Safe - Multi-sig smart contract wallet |
| **Operator** | Hot wallet derived from master key, can only sign trades |
