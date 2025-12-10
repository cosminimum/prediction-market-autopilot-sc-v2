# Polymarket Copy Trading Platform - V2

Automated, non-custodial copy-trading system for Polymarket using Gnosis Safe with enhanced security and unified architecture.

## Overview

TradeRouterV2 is a **single smart contract** that provides:
- ✅ **Non-Custodial**: User funds stay in their own Safe wallet
- ✅ **Automated Trading**: Operator signs trades without user interaction
- ✅ **Secure**: Even with compromised operator keys, user funds are safe
- ✅ **User-Controlled**: Withdrawals and position closing work independently
- ✅ **Fee Collection**: Automated fee split between platform and traders

## Architecture

```
User EOA → Safe Wallet → TradeRouterV2 (Guard + Module)
                 ↓
          USDC.e deposits
                 ↓
     Operator executes trades
                 ↓
    User withdraws/closes positions
```

### Key Features

**Single Contract Design**:
- TradeRouterV2 acts as both Guard (restricts operator) and Module (executes transactions)
- No separate withdrawal module needed
- Simplified deployment and management

**Security Model**:
- Operator can ONLY call trading functions
- User can ONLY call withdrawal/position closing functions
- Guard blocks ALL transactions except calls to TradeRouter
- `_userOnlyTransfer()` validates user ownership before transfers

**Fee Structure**:
- Trade fee: 0-5% (default 0.3%) on buys
- Split between platform treasury and copied trader
- Trader fees expire after 30 days → go to treasury

## Smart Contract

| Contract | Purpose | Location |
|----------|---------|----------|
| **TradeRouterV2** | Unified Guard + Module for trading, fees, withdrawals, position closing | [contracts/TradeRouterV2.sol](contracts/TradeRouterV2.sol) |

## Quick Start

### Deploy TradeRouterV2

```bash
npx hardhat run scripts/deploy-traderouter-v2.ts --network polygon
```

### Per-User Setup

```bash
# 1. Setup operator and Safe
npx ts-node scripts/setup-user.ts <userEOA>

# 2. Enable TradeRouter as module and guard
npx ts-node scripts/enable-traderouter.ts <safeAddress>

# 3. Approve tokens for trading
npx ts-node scripts/approve-exchanges.ts <safeAddress>
```

### Trading

```typescript
// Backend: Execute buy with fee
const netAmount = await tradeRouter.executeBuyWithFee(safe, usdcAmount, traderSafe);

// Place CLOB order with netAmount
const order = await clobClient.createOrder({ ... });
await clobClient.postOrder(order);
```

### User Withdrawals

```typescript
// User calls directly with their EOA (no operator needed)
await tradeRouter.withdrawUSDCe(amount);  // Withdraw USDC.e
await tradeRouter.withdrawNativeUSDC(amount, minOut);  // Swap and withdraw native USDC
await tradeRouter.withdrawAllUSDCe();  // Withdraw everything
```

### Position Closing

```typescript
// User closes positions (redeems to USDC.e in Safe)
await tradeRouter.closePosition(conditionId, indexSets);
await tradeRouter.closeAllPositions(conditionIds, indexSetsArray);

// Then withdraw
await tradeRouter.withdrawAllUSDCe();
```

## Project Structure

```
contracts/
  └── TradeRouterV2.sol          # Unified contract (Guard + Module + Fees + Withdrawals)

scripts/
  ├── deploy-traderouter-v2.ts   # Deploy main contract
  ├── setup-user.ts              # User onboarding
  ├── enable-traderouter.ts      # Enable module and guard
  ├── approve-exchanges.ts       # Approve tokens
  └── execute-trade.ts           # Trading operations

docs/
  ├── ARCHITECTURE.md            # Detailed architecture and security model
  ├── IMPLEMENTATION_GUIDE.md    # Step-by-step implementation (legacy, may be outdated)
  └── FINAL_ARCHITECTURE.md      # Original V1 architecture (legacy reference)
```

## Environment Setup

```bash
# .env
POLYGON_RPC_URL=https://polygon-mainnet.g.alchemy.com/v2/YOUR_KEY
MASTER_OPERATOR_PRIVATE_KEY=0x...   # Master key for operator derivation
OWNER_PRIVATE_KEY=0x...             # Contract owner (for admin functions)
OPERATOR_ADDRESS=0x...              # Backend operator address
TREASURY_ADDRESS=0x...              # Platform treasury address
```

## Security Features

### Operator Security (Compromised Keys Protected)

**If operator private keys are exposed, attacker CANNOT**:
- ❌ Withdraw user funds → `_userOnlyTransfer()` blocks non-users
- ❌ Close user positions → user-only functions
- ❌ Change approved modules → Guard blocks Safe config changes
- ❌ Transfer to arbitrary addresses → Guard blocks external calls

**User Protection**:
- ✅ Withdrawals work with user EOA only
- ✅ Users can close positions independently
- ✅ Platform can be offline, users still have full control

### Access Control

| Function | Operator | User | Owner |
|----------|----------|------|-------|
| Trading (buy with fee) | ✅ | ❌ | ❌ |
| Withdrawals | ❌ | ✅ | ❌ |
| Position Closing | ❌ | ✅ | ❌ |
| Fee Configuration | ❌ | ❌ | ✅ |
| Admin Functions | ❌ | ❌ | ✅ |

## Polymarket Contracts (Polygon Mainnet)

```
USDC.e:                 0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174
Native USDC:            0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359
CTF:                    0x4D97DCd97eC945f40cF65F87097ACe5EA0476045
CTF Exchange:           0x4bFb41d5B3570DeFd03C39a9A4D8dE6Bd8B8982E
Neg Risk Exchange:      0xC5d563A36AE78145C45a50134d48A1215220f80a
```

**IMPORTANT**: For multi-outcome markets (neg risk = true), you MUST approve tokens to the Neg Risk Exchange, not just the standard CTF Exchange.

## Documentation

### Core Documentation
- **[ARCHITECTURE.md](ARCHITECTURE.md)** - Complete V2 architecture, security model, and examples

### Legacy Documentation (Reference Only)
- **[IMPLEMENTATION_GUIDE.md](IMPLEMENTATION_GUIDE.md)** - V1 implementation steps (may be outdated)
- **[FINAL_ARCHITECTURE.md](FINAL_ARCHITECTURE.md)** - Original V1 architecture

## Key Improvements Over V1

| Feature | V1 | V2 |
|---------|----|----|
| **Contracts** | 2 separate (Guard + Withdrawal) | 1 unified |
| **Security** | Guard-only protection | Guard + user-only functions |
| **Withdrawals** | Basic token withdrawal | Withdraw + close positions + swaps |
| **Fee Collection** | None | Trade fee with trader revenue share |
| **User Control** | Limited | Full control (positions + funds) |
| **Operator Security** | Key compromise = risk | Key compromise ≠ user funds lost |

## License

LGPL-3.0-only