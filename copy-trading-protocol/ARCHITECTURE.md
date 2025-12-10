# TradeRouterV2 Architecture

## Overview

**TradeRouterV2** is a unified smart contract for Polymarket copy trading that consolidates:
- Trading fee collection
- Position closing and redemption
- User-controlled withdrawals
- Operator security restrictions

**Design Philosophy**: Single contract with strong security guarantees - even if operator keys are compromised, user funds remain safe.

---

## Core Features

### 1. Simplified Fee Structure

**Trade Fee Only**: 0-5% (default 0.3%) on buy trades
- Splits between protocol treasury and copied trader
- Trader revenue share: configurable % (default 33.33%)
- Trader fees have 30-day validity, expire to treasury after

**No Profit Fees**: Removed for simplicity
**No Fixed Operator Fees**: Polymarket covers gas in many cases

### 2. Security Model

**Three Roles**:
1. **Operator** (backend service): Can ONLY call trading functions
2. **User** (EOA): Can ONLY call withdrawal/position closing functions
3. **Owner** (admin): Can configure fees and addresses

**Critical Security Features**:
- `_userOnlyTransfer()`: Validates `msg.sender == userEOAToSafe[msg.sender]`
- Operator CANNOT call withdrawal functions
- Guard blocks ALL transactions except calls to TradeRouter
- Even with compromised operator keys, funds stay safe

### 3. User-Controlled Functions

**Withdrawals** (User EOA only):
- `withdrawUSDCe(amount)` - Withdraw USDC.e
- `withdrawNativeUSDC(amount, minOut)` - Swap to native USDC and withdraw
- `withdrawAllUSDCe()` - Withdraw entire balance
- `withdrawAllNativeUSDC(minOut)` - Withdraw and swap entire balance

**Position Closing** (User EOA only):
- `closePosition(conditionId, indexSets)` - Close single position → redeems to USDC.e in Safe
- `closeAllPositions(conditionIds[], indexSetsArray[][])` - Close all positions

**Workflow**:
1. User calls `closePosition()` or `closeAllPositions()`
2. Positions redeem to USDC.e in their Safe
3. User then calls withdrawal function to get funds

---

## Contract Architecture

### State Variables

```solidity
// Configuration
address public operator;          // Backend operator
address public treasury;          // Platform treasury
address public owner;             // Contract owner

// Fee settings
uint256 public tradeFeeRate = 30;            // 0.3% (basis points)
uint256 public traderCut = 3333;             // 33.33% of trade fee to trader
uint256 public feeValidityPeriod = 30 days;  // Trader fee expiry

uint256 public constant MAX_TRADE_FEE_RATE = 500;  // 5% max
uint256 public constant MAX_TRADER_CUT = 10000;    // 100% max

// User and trader tracking
mapping(address => address) public userEOAToSafe;     // User EOA → Safe
mapping(address => address) public traderSafeToEOA;   // Trader Safe → Owner EOA

// Trader fee accumulation with expiry
struct TraderFeeInfo {
    uint256 amount;                  // Accumulated USDC.e rewards
    uint256 lastDepositTimestamp;    // For expiry tracking
}
mapping(address => TraderFeeInfo) public traderFeeInfo;

// Polymarket contracts (immutable)
address public immutable USDC;              // USDC.e
address public immutable CTF;               // Conditional Token Framework
address public immutable CTF_EXCHANGE;
address public immutable NEG_RISK_EXCHANGE;
address public immutable USDC_NATIVE;       // Native USDC
```

### Core Functions

#### Trading Operations (Operator Only)

**`executeBuyWithFee(safe, baseAmount, traderSafe) → netAmount`**
- Collects trade fee (percentage of baseAmount)
- Splits fee: protocol share → treasury, trader share → accumulated
- Resets trader fee expiry timestamp
- Returns net amount for CLOB order execution
- Emits: `TradeFeeCollected`

**`topupSafe(safe, nativeUSDCAmount, minUSDCEOut, minPOLOut)`**
- Swaps native USDC deposit into USDC.e (for trading) and POL (for gas)
- Configurable split via `gasSplitBps` (default 5%)
- Sends POL to operator, USDC.e stays in Safe
- Emits: `TopupExecuted`

**`refillOperatorGas()`**
- Automatically swaps USDC.e → POL when operator balance < threshold
- No parameters (security: prevents abuse)
- Only swaps ~3 USDC (targets 5 POL)
- Only callable when `operator.balance < polThreshold`
- Emits: `GasSwapped`

#### Fee Claiming

**`claimTraderFees(traderSafe)`**
- Trader (Safe owner) claims accumulated fees
- Validates: caller is Safe owner, fees not expired
- Transfers fees from contract to msg.sender
- Emits: `TraderFeesClaimed`

**`claimExpiredTraderFees(traderSafe)`** (Operator only)
- Claims fees expired past `feeValidityPeriod`
- Transfers to treasury
- Emits: `ExpiredFeesClaimed`

#### User Withdrawals (User EOA Only - Operator CANNOT Access)

**`withdrawUSDCe(amount)`**
- User withdraws USDC.e from their Safe to their EOA
- Uses `_userOnlyTransfer()` for security
- Contract looks up Safe via `userEOAToSafe[msg.sender]`

**`withdrawNativeUSDC(usdcEAmount, minNativeOut)`**
- Withdraws USDC.e, swaps to native USDC, sends to user EOA
- Uniswap V3 swap with slippage protection

**`withdrawAllUSDCe()` / `withdrawAllNativeUSDC(minNativeOut)`**
- Withdraws entire USDC.e balance
- Optional swap to native USDC

#### Position Closing (User EOA Only - Operator CANNOT Access)

**`closePosition(conditionId, indexSets)`**
- Redeems specific Polymarket position via CTF
- USDC.e stays in Safe (call withdrawal after)
- Emits: `PositionsClosed`

**`closeAllPositions(conditionIds[], indexSetsArray[][])`**
- Redeems all positions provided
- User should cancel CLOB orders off-chain first
- USDC.e accumulates in Safe
- Emits: `PositionsClosed`

#### Guard Functions (IGuard Interface)

**`checkTransaction(...)`**
- Validates ALL Safe transactions BEFORE execution
- Only allows: `to == address(this)` (TradeRouter itself)
- Blocks: ETH transfers, delegate calls, external contracts
- Effect: Operator can ONLY call TradeRouter functions

**`checkAfterExecution(txHash, success)`**
- Validates transaction succeeded

**`supportsInterface(interfaceId)`**
- ERC-165 support for Safe 1.3.0+ compatibility

#### Admin Functions (Owner Only)

- `setFees(tradeFeeRate, traderCut)`
- `setGasSplit(gasSplitBps)`
- `setTreasury(address)`
- `setOperator(address)`
- `setUniswapConfig(router, wmatic, poolFee)`
- `setGasThreshold(polThreshold)`
- `setFeeValidityPeriod(period)`
- `transferOwnership(newOwner)`

---

## Security Architecture

### Threat Model: Compromised Operator Keys

**If operator private keys are exposed, attacker CANNOT**:
- ❌ Withdraw user funds (fails `_userOnlyTransfer` check)
- ❌ Close user positions (user-only functions)
- ❌ Change approved modules (Guard blocks Safe config changes)
- ❌ Transfer funds to arbitrary addresses (Guard blocks external calls)
- ❌ Change fee rates to 100% (Owner-only, separate key)

**Attacker CAN** (limited damage):
- ✅ Execute trades on behalf of users (intended functionality)
- ✅ Claim expired trader fees to treasury (intended)

**User Protection**:
- Users retain full control via their EOA
- Can withdraw anytime via user-only functions
- Can close positions independently
- Withdrawals work even if platform is offline

### Access Control Matrix

| Function | Operator | User EOA | Owner | Anyone |
|----------|----------|----------|-------|--------|
| `executeBuyWithFee` | ✅ | ❌ | ❌ | ❌ |
| `topupSafe` | ✅ | ❌ | ❌ | ❌ |
| `refillOperatorGas` | ✅ | ❌ | ❌ | ❌ |
| `registerUser` | ✅ | ❌ | ❌ | ❌ |
| `claimExpiredTraderFees` | ✅ | ❌ | ❌ | ❌ |
| `withdrawUSDCe` | ❌ | ✅ | ❌ | ❌ |
| `withdrawNativeUSDC` | ❌ | ✅ | ❌ | ❌ |
| `withdrawAllUSDCe` | ❌ | ✅ | ❌ | ❌ |
| `withdrawAllNativeUSDC` | ❌ | ✅ | ❌ | ❌ |
| `closePosition` | ❌ | ✅ | ❌ | ❌ |
| `closeAllPositions` | ❌ | ✅ | ❌ | ❌ |
| `claimTraderFees` | ❌ | ❌ | ❌ | ✅ (if Safe owner) |
| `setFees` | ❌ | ❌ | ✅ | ❌ |
| `setTreasury` | ❌ | ❌ | ✅ | ❌ |
| `setOperator` | ❌ | ❌ | ✅ | ❌ |
| `transferOwnership` | ❌ | ❌ | ✅ | ❌ |

---

## Fee Flow Examples

### Example 1: Buy Trade

**Input**: User wants to buy $100 USDC worth
**`tradeFeeRate = 30` (0.3%), `traderCut = 3333` (33.33%)**

1. Calculate trade fee: $100 × 0.003 = $0.30
2. Split fee:
   - Trader share: $0.30 × 0.3333 = $0.10 → accumulated in contract
   - Protocol share: $0.20 → sent to treasury immediately
3. Net amount: $100 - $0.30 = $99.70
4. Backend executes CLOB order with $99.70
5. Trader fee expiry timestamp reset to `block.timestamp`

**Position Entry**: None (simplified V2 - no on-chain tracking)

### Example 2: Trader Fee Expiry

**Trader has $50 accumulated fees, last deposit 35 days ago**
**`feeValidityPeriod = 30 days`**

1. Trader attempts to claim → fails ("Fees expired")
2. Operator calls `claimExpiredTraderFees(traderSafe)`
3. Check: `block.timestamp > lastDepositTimestamp + 30 days` → true
4. Transfer $50 to treasury
5. Reset `traderFeeInfo[traderSafe].amount = 0`

---

## Deployment Guide

### Phase 1: Contract Deployment (One-Time)

```bash
# Deploy TradeRouterV2
npx hardhat run scripts/deploy-traderouter-v2.ts --network polygon
```

**Constructor Parameters**:
- `_operator`: Backend operator address
- `_treasury`: Platform treasury address
- `_usdc`: USDC.e (0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174)
- `_usdcNative`: Native USDC (0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359)
- `_ctf`: Conditional Token Framework (0x4D97DCd97eC945f40cF65F87097ACe5EA0476045)
- `_ctfExchange`: CTF Exchange (0x4bFb41d5B3570DeFd03C39a9A4D8dE6Bd8B8982E)
- `_negRiskExchange`: Neg Risk Exchange (0xC5d563A36AE78145C45a50134d48A1215220f80a)

**Post-Deployment**:
```typescript
// Configure Uniswap for swaps
await tradeRouter.setUniswapConfig(
  UNISWAP_V3_ROUTER,  // 0xE592427A0AEce92De3Edee1F18E0157C05861564
  WMATIC,              // 0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270
  3000                 // 0.3% pool fee
);
```

### Phase 2: Per-User Onboarding

```typescript
// 1. Derive operator wallet
const operatorWallet = deriveOperatorWallet(userEOA);

// 2. Deploy Safe via Polymarket Relayer
const safe = await deploySafe(operatorWallet);

// 3. Register user in TradeRouter
await tradeRouter.registerUser(userEOA, safe);

// 4. Enable TradeRouter as both Module and Guard
await safe.enableModule(TRADE_ROUTER_ADDRESS);
await safe.setGuard(TRADE_ROUTER_ADDRESS);

// 5. Approve tokens
await approve(safe, USDC, CTF_EXCHANGE, MaxUint256);
await approve(safe, USDC, NEG_RISK_EXCHANGE, MaxUint256);
await approve(safe, CTF, CTF_EXCHANGE, MaxUint256);
await approve(safe, CTF, NEG_RISK_EXCHANGE, MaxUint256);
```

### Phase 3: Trading Operations

**Backend integrates CLOB client + TradeRouter fee functions**

```typescript
// Buy flow
const netAmount = await tradeRouter.executeBuyWithFee(safe, usdcAmount, traderSafe);
const order = await clobClient.createOrder({ ... amount: netAmount });
await clobClient.postOrder(order);

// Gas refill (automatic when needed)
if (operator.balance < threshold) {
  await tradeRouter.refillOperatorGas();
}
```

---

## Contract Addresses (Polygon Mainnet)

```
# Polymarket Contracts
USDC.e:                 0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174
Native USDC:            0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359
CTF:                    0x4D97DCd97eC945f40cF65F87097ACe5EA0476045
CTF Exchange:           0x4bFb41d5B3570DeFd03C39a9A4D8dE6Bd8B8982E
Neg Risk Exchange:      0xC5d563A36AE78145C45a50134d48A1215220f80a

# Uniswap V3
Router:                 0xE592427A0AEce92De3Edee1F18E0157C05861564
WMATIC:                 0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270

# TradeRouterV2 (to be deployed)
TradeRouterV2:          <TBD>
```

---

## Key Improvements Over V1

| Aspect | V1 (Old) | V2 (Current) |
|--------|----------|--------------|
| **Modules** | 2 separate (Guard + Withdrawal) | 1 unified contract |
| **Security** | Guard blocks external calls | Guard + user-only functions |
| **Withdrawals** | Basic token withdrawal | Withdrawal + position closing + swaps |
| **Fee Collection** | None | Trade fee with trader revenue share |
| **Complexity** | 2 contracts to manage | Single contract |
| **User Control** | Limited | Full control over positions & withdrawals |
| **Operator Security** | Key compromise = risk | Key compromise = user funds still safe |

---

## Comparison: Old Architecture

**DEPRECATED** - The following contracts are NO LONGER USED:
- ❌ `PolymarketTradeGuard.sol` (merged into TradeRouterV2)
- ❌ `UserWithdrawalModule.sol` (merged into TradeRouterV2)
- ❌ `EnhancedWithdrawalModule.sol` (merged into TradeRouterV2)
- ❌ `TradeRouter.sol` (replaced by TradeRouterV2)

**Only TradeRouterV2.sol is needed**

---

## Next Steps

1. ✅ Contract implementation complete
2. ✅ Compilation successful
3. ⬜ Unit tests for all functions
4. ⬜ Integration tests on testnet
5. ⬜ Security audit
6. ⬜ Deploy to Polygon mainnet
7. ⬜ Update backend scripts for V2 integration