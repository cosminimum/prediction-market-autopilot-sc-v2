# Polymarket Trading Bot (TypeScript)

A TypeScript trading bot for Polymarket crypto prediction markets with a web dashboard. Supports 15-minute, hourly, 4-hour, and daily markets for BTC, ETH, SOL, and XRP.

## Features

- **Multi-Timeframe Support**: Trade 15m, hourly, 4h, and daily crypto markets
- **Near-Certainty Strategy**: Identifies >91% probability outcomes before resolution
- **Safe Wallet Integration**: Uses Gnosis Safe with operator key for gasless trading
- **Web Dashboard**: Real-time monitoring at http://localhost:8000
- **WebSocket Updates**: Live price and trade updates
- **CLI Scripts**: Quick trading commands for manual execution

## Quick Start

### 1. Install Dependencies

```bash
cd trading-bot
npm install
```

### 2. Start the Server

```bash
# Start the API server with dashboard
npm start

# Or with auto-reload for development
npm run dev
```

### 3. Open Dashboard

Open your browser to: **http://localhost:8000**

## Available Commands

### Server Commands

```bash
npm start           # Start the API server (default)
npm run dev         # Start with auto-reload
npm run server      # Same as npm start
```

### Bot Commands

```bash
npm run bot         # Run continuous trading
npm run bot:scan    # Run a single market scan
npm run bot:dry-run # Run in dry-run mode (no real trades)
npm run bot:balance # Check wallet balance and positions
```

### Trading Commands

```bash
# Execute trades via scripts
npm run trade btc up 1.10     # Buy $1.10 of BTC UP
npm run trade eth down 2.00   # Buy $2.00 of ETH DOWN

# Quick BTC trades
npm run trade:btc-up 1.10     # Buy BTC UP
npm run trade:btc-down 1.10   # Buy BTC DOWN
```

### Direct Trade Script

```bash
# Using npx directly
npx tsx scripts/market-trade.ts btc up 1.10
npx tsx scripts/market-trade.ts eth down 2.00
npx tsx scripts/market-trade.ts --list  # List active markets
```

## Configuration

Configuration is loaded from environment variables. Create a `.env` file:

```env
# Environment
NODE_ENV=development
IS_LIVE=false

# Polygon RPC
POLYGON_RPC_URL=https://polygon-mainnet.g.alchemy.com/v2/YOUR_KEY

# Safe Wallet (pre-configured)
SAFE_ADDRESS=0xFF6C884C31070E2FFdE8b0A3F32C2E46dbAf38FA
OPERATOR_ADDRESS=0x4E7c0979237eF741F1fcd2147c966f6bD04E7D78

# Polymarket API Credentials
POLYMARKET_API_KEY=your-api-key
POLYMARKET_API_SECRET=your-api-secret
POLYMARKET_API_PASSPHRASE=your-passphrase

# Trading Parameters
MIN_TRADE_SIZE=1.01
MAX_TRADE_SIZE=1200
MAX_POSITION_PCT=30
MAX_TOTAL_EXPOSURE=80

# Server
SERVER_HOST=0.0.0.0
SERVER_PORT=8000
```

## Project Structure

```
trading-bot/
├── src/
│   ├── index.ts           # Main entry point
│   ├── server.ts          # Express API server with WebSocket
│   ├── bot.ts             # Trading bot orchestrator
│   ├── config/
│   │   └── index.ts       # Configuration management
│   ├── types/
│   │   └── index.ts       # TypeScript type definitions
│   ├── client/
│   │   └── index.ts       # Polymarket CLOB client (Safe wallet)
│   ├── scanner/
│   │   └── index.ts       # Market scanner (all timeframes)
│   ├── services/
│   │   └── executor.ts    # Trade execution engine
│   └── strategies/
│       ├── base.ts        # Base strategy class
│       ├── nearCertainty.ts  # Near-certainty strategy v4
│       └── index.ts       # Strategy exports
├── scripts/
│   ├── market-trade.ts    # CLI trading script
│   └── direct-trade.ts    # Direct token ID trading
├── ui/
│   └── index.html         # Web dashboard
├── package.json
├── tsconfig.json
└── README.md
```

## API Endpoints

### Status

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/status` | GET | Bot status, balance, positions |
| `/api/balance` | GET | Wallet balance |
| `/api/positions` | GET | Open positions |

### Markets

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/live/markets` | GET | Active 15-minute markets |
| `/api/live/markets/hourly` | GET | Active hourly markets |
| `/api/live/markets/4h` | GET | Active 4-hour markets |
| `/api/live/markets/daily` | GET | Active daily markets |
| `/api/live/btc` | GET | Current BTC market with orderbook |

### Trading

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/trade/execute` | POST | Execute a trade |
| `/api/scan` | POST | Trigger market scan |
| `/api/start` | POST | Start the bot |
| `/api/stop` | POST | Stop the bot |
| `/api/pause` | POST | Pause the bot |
| `/api/resume` | POST | Resume the bot |

### WebSocket

Connect to `ws://localhost:8000/ws` for real-time updates:

- `MARKET_UPDATE`: Price changes
- `TRADE_EXECUTED`: Trade confirmations
- `STATUS_UPDATE`: Bot status changes
- `POSITION_UPDATE`: Position changes
- `BALANCE_UPDATE`: Balance changes

## Trading Strategy

### Near-Certainty Strategy v4

The bot uses a hockey-stick confidence curve to determine entry points:

| Time Remaining | Required Confidence |
|----------------|---------------------|
| 180s+ | 98.4% |
| 90s | 97.0% |
| 45s | 94.5% |
| 30s | 91.5% |

**Conviction Buckets:**

- **HIGH (>=98%)**: Full position up to asset limit
- **MEDIUM (95.5-97.9%)**: 28% of max position
- **PROBE (<95.5%)**: $30 probe trade only

**Asset Limits:**

- BTC: $1,200 max
- ETH: $900 max
- SOL/XRP: $350 max
- Per-market exposure cap: $2,200

## Safe Wallet Setup

The bot uses a Gnosis Safe wallet with an operator key for gasless trading on Polymarket. The Safe wallet should be:

1. Deployed on Polygon
2. Have USDC.e deposited for trading
3. Have the operator address as a signer/module

The operator key is derived from the master key and user EOA:

```typescript
operatorKey = keccak256(masterKey, userEOA)
```

## Development

### TypeScript

```bash
# Type checking
npm run typecheck

# Build
npm run build
```

### Linting

```bash
npm run lint
```

## Troubleshooting

### Server won't start

1. Check port 8000 isn't in use: `lsof -i :8000`
2. Try a different port: `SERVER_PORT=8001 npm start`

### No markets found

1. Polymarket markets may be closed - check business hours
2. API may be rate limited - wait a few minutes
3. Check VPN requirements for your region

### Trades failing

1. Check Safe wallet has USDC.e balance
2. Verify API credentials are correct
3. Check trade amount is >= $1.01

### Connection issues

1. Some regions require VPN for Polymarket
2. Check RPC URL is working
3. Verify network connectivity

## Security Notes

1. **Never commit** API credentials or private keys
2. Use a **dedicated trading wallet**
3. Start with **small amounts** for testing
4. The bot uses signature_type=2 (POLY_GNOSIS_SAFE) for all orders

## License

MIT
