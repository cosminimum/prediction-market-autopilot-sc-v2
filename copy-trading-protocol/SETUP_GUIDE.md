# Polymarket Copy Trading - Setup Guide

This guide documents the complete setup process for the Polymarket copy trading platform.

## Architecture Overview

```
User EOA (Funder)
     │
     │ (derives)
     ▼
Derived Operator Wallet ──── Signs transactions ──── Polymarket CLOB API
     │
     │ (owns)
     ▼
Safe Wallet (Trading Wallet)
     │
     ├── TradeRouterV2 (Module + Guard)
     │      ├── Fee collection (0.3% on trades)
     │      ├── Position closing
     │      └── Withdrawals (user EOA only)
     │
     └── Approved to: CTF Exchange, Neg Risk Exchange
```

**Key Insight**: The Safe owner is the **derived operator** (not the user EOA). The user EOA is the "funder" who deposits funds and is authorized for withdrawals.

## Prerequisites

1. **Environment Variables** (`.env` file):
   ```env
   POLYGON_RPC_URL=https://polygon-mainnet.g.alchemy.com/v2/YOUR_KEY
   PRIVATE_KEY=0x...                        # Deployer private key (POL for gas)
   MASTER_OPERATOR_PRIVATE_KEY=0x...        # Platform master key for operator derivation
   MICROSERVICE_OPERATOR_ADDRESS=0x...      # Backend service operator
   MICROSERVICE_OPERATOR_PRIVATE_KEY=0x...  # Backend service operator key
   PLATFORM_TREASURY_ADDRESS=0x...          # Fee collection address
   BUILDER_API_KEY=...                      # Polymarket Builder API
   BUILDER_SECRET=...                       # Polymarket Builder API
   BUILDER_PASS_PHRASE=...                  # Polymarket Builder API
   ```

2. **Dependencies**:
   ```bash
   cd copy-trading-protocol
   npm install
   npx hardhat compile
   ```

---

## Step 1: Deploy TradeRouterV2 (One-Time)

TradeRouterV2 is the unified Guard + Module contract. Deploy once, use for all users.

### Command
```bash
npx hardhat run scripts/deploy-traderouter-v2.ts --network polygon
```

### What It Does
1. Deploys TradeRouterV2 contract to Polygon mainnet
2. Configures Uniswap V3 for token swaps
3. Saves deployment info to `.deployments/traderouter-v2-latest.json`

### Output Example
```
=== Deploying TradeRouterV2 ===

Deployer address: 0x7DC610E48392682AAE62BE53D7Aa0a30905Ace25
Deployer balance: 5.07 POL

Configuration:
  Operator: 0xCbDE9686C88dc090C0F0CCe732d98ECADc06AF31
  Treasury: 0xbdf3fbccbd4612ab56c770e1ad6eb982040e7254

Deploying TradeRouterV2...
✅ TradeRouterV2 deployed at: 0x7D012C0efA5c5f5fA08EB5aae0cF0fa9E8E04Ca8
```

### Verify on PolygonScan
```bash
npx hardhat verify --network polygon 0x7D012C0efA5c5f5fA08EB5aae0cF0fa9E8E04Ca8 \
  "0xCbDE9686C88dc090C0F0CCe732d98ECADc06AF31" \
  "0xbdf3fbccbd4612ab56c770e1ad6eb982040e7254" \
  "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174" \
  "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359" \
  "0x4D97DCd97eC945f40cF65F87097ACe5EA0476045" \
  "0x4bFb41d5B3570DeFd03C39a9A4D8dE6Bd8B8982E" \
  "0xC5d563A36AE78145C45a50134d48A1215220f80a" \
  "0xd91E80cF2E7be2e162c6513ceD06f1dD0dA35296"
```

---

## Step 2: Setup New User

For each new user (funder), run the setup script.

### Command
```bash
npx ts-node scripts/setup-new-user.ts <userEOA>
```

### Example
```bash
npx ts-node scripts/setup-new-user.ts 0x075c50552bdd7fd3580b8276c47258be3e84abd8
```

### What It Does

#### 2.1 Derive Operator Wallet
- Derives a unique operator wallet from `MASTER_OPERATOR_PRIVATE_KEY + userEOA`
- Formula: `keccak256(masterKey, userEOA)`
- This operator wallet will own the Safe and sign trades

#### 2.2 Create API Credentials
- Creates Polymarket CLOB API credentials for the operator
- Saves credentials to `.credentials/operator-<address>.json`

#### 2.3 Deploy Safe Wallet
- Deploys a Gnosis Safe via Polymarket Relayer
- Safe address is deterministic based on operator address
- Polymarket relayer handles gas sponsorship for deployment

#### 2.4 Enable TradeRouter Module
- Enables TradeRouterV2 as a Safe module
- Allows TradeRouter to execute transactions on behalf of the Safe

#### 2.5 Set TradeRouter Guard
- Sets TradeRouterV2 as the Safe guard
- Guard validates ALL Safe transactions against a whitelist
- Blocks unauthorized operations (e.g., direct transfers)

#### 2.6 Approve Tokens
- Approves USDC.e to CTF Exchange and Neg Risk Exchange
- Approves Conditional Tokens to CTF Exchange and Neg Risk Exchange
- Approves Conditional Tokens to Neg Risk Adapter

---

## Step 3: Register User in TradeRouter

The user registration must be done by the **microservice operator**.

### Important Note
- The `registerUser` function registers the **user EOA** (funder address) - NOT the derived operator
- The user EOA is authorized for withdrawals and position closing
- The microservice operator is the only one allowed to register users

### Command (Programmatic)
```typescript
const provider = new ethers.JsonRpcProvider(POLYGON_RPC_URL);
const wallet = new ethers.Wallet(MICROSERVICE_OPERATOR_PRIVATE_KEY, provider);

const tradeRouter = new ethers.Contract(TRADE_ROUTER_ADDRESS, [
  'function registerUser(address userEOA, address safe) external',
], wallet);

// Register the user EOA (funder) - NOT the derived operator
await tradeRouter.registerUser(userEOA, safeAddress);
```

---

## Step 4: Configure Trading Bot

Copy the configuration output from step 2 to your trading bot's `.env` file.

### Trading Bot Configuration
```env
# User: 0x075C50552Bdd7fd3580b8276C47258BE3e84Abd8
PRIVATE_KEY=0x9bb4474e0ab8fe1a20f9f384f8f553dc01374322e4e01bf5bd6e29338f86cb86
WALLET_ADDRESS=0xFF6C884C31070E2FFdE8b0A3F32C2E46dbAf38FA
SAFE_ADDRESS=0xFF6C884C31070E2FFdE8b0A3F32C2E46dbAf38FA
OPERATOR_PRIVATE_KEY=0x9bb4474e0ab8fe1a20f9f384f8f553dc01374322e4e01bf5bd6e29338f86cb86
FUNDER_ADDRESS=0x075C50552Bdd7fd3580b8276C47258BE3e84Abd8
WITHDRAWAL_ADDRESS=0x075C50552Bdd7fd3580b8276C47258BE3e84Abd8

# Polymarket API
POLYMARKET_API_KEY=deca6a2a-e796-d0e2-c97f-4f25d08a5b37
POLYMARKET_API_SECRET=NsLWXroVEygoH36heNz07hzDPFzmkHcrOrUiA5nneuA=
POLYMARKET_PASSPHRASE=7be1a23638e6e1ec7b0734beb73588d385e1610a0c52253369d640a495e3d22b

# TradeRouter
TRADE_ROUTER_ADDRESS=0x7D012C0efA5c5f5fA08EB5aae0cF0fa9E8E04Ca8
```

---

## Step 5: Fund the Safe

Users deposit **native USDC** to their Safe address for trading.

### Safe Address
`0xFF6C884C31070E2FFdE8b0A3F32C2E46dbAf38FA`

### Token Address (Native USDC on Polygon)
`0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359`

### Notes
- The `topupSafe` function can swap native USDC to USDC.e (for trading)
- A small portion (5% by default) is swapped to POL for operator gas

---

## Contract Addresses (Polygon Mainnet)

| Contract | Address |
|----------|---------|
| **TradeRouterV2** | `0x7D012C0efA5c5f5fA08EB5aae0cF0fa9E8E04Ca8` |
| USDC.e | `0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174` |
| Native USDC | `0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359` |
| CTF | `0x4D97DCd97eC945f40cF65F87097ACe5EA0476045` |
| CTF Exchange | `0x4bFb41d5B3570DeFd03C39a9A4D8dE6Bd8B8982E` |
| Neg Risk Exchange | `0xC5d563A36AE78145C45a50134d48A1215220f80a` |
| Neg Risk Adapter | `0xd91E80cF2E7be2e162c6513ceD06f1dD0dA35296` |
| Uniswap V3 Router | `0xE592427A0AEce92De3Edee1F18E0157C05861564` |
| WMATIC | `0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270` |

---

## User Addresses

### User: 0x075C50552Bdd7fd3580b8276C47258BE3e84Abd8

| Role | Address |
|------|---------|
| User EOA (Funder) | `0x075C50552Bdd7fd3580b8276C47258BE3e84Abd8` |
| Derived Operator | `0x4E7c0979237eF741F1fcd2147c966f6bD04E7D78` |
| Safe (Trading Wallet) | `0xFF6C884C31070E2FFdE8b0A3F32C2E46dbAf38FA` |

---

## Security Model

### Roles

| Role | Description | Can Do |
|------|-------------|--------|
| **User EOA** | The funder address (your MetaMask) | Withdraw funds, close positions, disable guard |
| **Derived Operator** | Owns the Safe, signs trades | Execute trades via CLOB API |
| **Microservice Operator** | Platform backend service | Register users, manage fees |
| **Contract Owner** | Deployer | Configure fees, pause contract |

### Guard Protection
The TradeRouterV2 guard only allows:
- Calls to TradeRouterV2 itself
- Token approvals to whitelisted spenders (CTF Exchange, Neg Risk Exchange, Uniswap)
- CTF operations (trading, redemption)
- Guard disable (only by registered user EOA)

### User Protections
- **Withdrawals**: Only the registered user EOA can withdraw funds
- **Position Closing**: Only the user EOA can close positions
- **Guard Disable**: Only the user EOA can remove the guard if needed

### Operator Restrictions
- Cannot withdraw user funds
- Cannot close user positions
- Can only execute trading operations

---

## Scripts Reference

| Script | Purpose |
|--------|---------|
| `deploy-traderouter-v2.ts` | Deploy TradeRouterV2 (one-time) |
| `setup-new-user.ts` | Complete user setup (Safe + Module + Guard + Approvals) |
| `migrate-safe-to-new-router.ts` | Migrate existing Safe to new TradeRouter |
| `approve-exchanges.ts` | Approve tokens to exchanges |

---

## Troubleshooting

### "NotSafeOwner" Error on registerUser (OLD contract)
The old contract required the userEOA to be a Safe owner. The new contract (v2) doesn't have this restriction.

### "Insufficient funds" Error
The derived operator needs POL for gas. Send 0.1-0.5 POL to the operator address.

### Safe Already Deployed
If the Safe is already deployed, the script will skip deployment and proceed with configuration.

### Guard Blocking Transactions
After the guard is set, only whitelisted operations are allowed. Use TradeRouter functions for all operations.

### Migrating to New TradeRouter
Use `migrate-safe-to-new-router.ts` to:
1. Disable old guard
2. Enable new module
3. Set new guard
4. Register user in new contract
