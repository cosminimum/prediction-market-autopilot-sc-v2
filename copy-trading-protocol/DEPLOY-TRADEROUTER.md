# TradeRouterV2 Deployment Procedure

## Prerequisites

1. **Master Operator Account**: The contract must be deployed from the master operator account
2. **POL Balance**: Ensure the deployer has at least 5 POL for gas (deployment costs ~1-2 POL at 100-150 gwei)
3. **Environment Variables**: Set up `.env` file with:

```env
POLYGON_RPC_URL=https://polygon-mainnet.g.alchemy.com/v2/YOUR_API_KEY
PRIVATE_KEY=<master_operator_private_key>
MICROSERVICE_OPERATOR_ADDRESS=<operator_address_that_will_execute_trades>
PLATFORM_TREASURY_ADDRESS=<treasury_address_for_fees>
```

## Gas Requirements

**IMPORTANT**: Polygon mainnet requires high gas prices for contract deployment:
- **Minimum**: 50 gwei (may fail during network congestion)
- **Recommended**: 100-150 gwei for reliable deployment
- **Large contracts**: TradeRouterV2 is ~24KB bytecode, needs higher gas

Current settings in `hardhat.config.ts`:
```typescript
polygon: {
  gasPrice: 150000000000, // 150 gwei
  timeout: 180000,        // 3 minutes timeout
}
```

## Deployment Steps

### 1. Navigate to contract directory

```bash
cd copy-trading-protocol
```

### 2. Install dependencies

```bash
npm install
```

### 3. Compile contracts

```bash
npx hardhat compile
```

### 4. Deploy TradeRouterV2

```bash
npx hardhat run scripts/deploy-traderouter-v2.ts --network polygon
```

Expected output:
```
=== Deploying TradeRouterV2 ===

Deployer address: 0x...
Deployer balance: X.XX POL

Configuration:
  Operator: 0x...
  Treasury: 0x...
  USDC.e: 0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174
  ...

Deploying TradeRouterV2...
✅ TradeRouterV2 deployed at: 0x...

Verifying deployment...
  Operator: 0x...
  Treasury: 0x...
  Trade Fee Rate: 0.3%
  Trader Cut: 33.33%

...

✅ Deployment info saved to: .deployments/traderouter-v2-XXXX.json
```

### 5. Verify on PolygonScan (optional but recommended)

```bash
npx hardhat verify --network polygon <CONTRACT_ADDRESS> \
  "<OPERATOR>" "<TREASURY>" "<USDC>" "<USDC_NATIVE>" \
  "<CTF>" "<CTF_EXCHANGE>" "<NEG_RISK_EXCHANGE>" "<NEG_RISK_ADAPTER>"
```

## Post-Deployment: Safe Configuration

After deployment, you need to update the Safe wallet:

### 1. Disable old TradeRouter module (if exists)

Call `disableModule` on the Safe with the old module address.

### 2. Enable new TradeRouterV2 as module

Call `enableModule` on the Safe with the new TradeRouterV2 address.

### 3. Set TradeRouterV2 as Guard

Call `setGuard` on the Safe with the new TradeRouterV2 address.

### 4. Register User in TradeRouterV2

Call `registerUser` on TradeRouterV2:
```solidity
tradeRouter.registerUser(userEOA, safeAddress)
```

## Contract Addresses (Polygon Mainnet)

| Contract | Address |
|----------|---------|
| USDC.e | `0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174` |
| Native USDC | `0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359` |
| CTF | `0x4D97DCd97eC945f40cF65F87097ACe5EA0476045` |
| CTF Exchange | `0x4bFb41d5B3570DeFd03C39a9A4D8dE6Bd8B8982E` |
| Neg Risk Exchange | `0xC5d563A36AE78145C45a50134d48A1215220f80a` |
| Neg Risk Adapter | `0xd91E80cF2E7be2e162c6513ceD06f1dD0dA35296` |

## Estimated Gas Costs

| Operation | Gas Estimate | Cost at 100 gwei |
|-----------|--------------|------------------|
| Deploy TradeRouterV2 | ~8,000,000 | ~0.8 POL |
| Enable Module | ~100,000 | ~0.01 POL |
| Set Guard | ~100,000 | ~0.01 POL |
| Register User | ~150,000 | ~0.015 POL |

**Total estimated**: ~1-2 POL (depending on network conditions)

## Troubleshooting

### Deployment hangs at "Deploying TradeRouterV2..."

1. Check gas price is high enough (100+ gwei)
2. Check RPC endpoint is responsive
3. Check deployer has sufficient POL balance
4. Try increasing timeout in hardhat.config.ts

### Transaction reverts

1. Check all constructor parameters are correct
2. Verify PRIVATE_KEY corresponds to the intended deployer
3. Check network congestion on polygonscan.com
