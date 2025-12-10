/**
 * Market Trade Script
 *
 * Execute market trades on Polymarket 15-minute crypto markets.
 *
 * Usage:
 *   npx tsx scripts/market-trade.ts btc up 1.10    # Buy $1.10 of BTC UP
 *   npx tsx scripts/market-trade.ts btc down 2.00  # Buy $2.00 of BTC DOWN
 *   npx tsx scripts/market-trade.ts eth up 1.50    # Buy $1.50 of ETH UP
 *   npx tsx scripts/market-trade.ts --list         # List active 15m markets
 */

import { ClobClient, OrderType, Side } from "@polymarket/clob-client";
import { ethers } from "ethers";
import { config } from "../src/config";

// ============================================================================
// Configuration (from environment)
// ============================================================================

const POLYGON_CHAIN_ID = config.chainId;
const CLOB_HOST = config.clobHost;
const GAMMA_API_HOST = config.gammaApiHost;

const SAFE_CONFIG = config.safe;
const USER_EOA = config.userEoa;
const MASTER_OPERATOR_KEY = config.masterOperatorKey;
const RPC_URL = config.polygonRpcUrl;

// ============================================================================
// Types
// ============================================================================

interface Market15m {
  slug: string;
  question: string;
  endDate: string;
  upTokenId: string;
  downTokenId: string;
  upPrice: number;
  downPrice: number;
  active: boolean;
}

interface TradeResult {
  success: boolean;
  orderId?: string;
  transactionHashes?: string[];
  price?: number;
  size?: number;
  error?: string;
}

// ============================================================================
// Helper Functions
// ============================================================================

function deriveOperatorKey(masterKey: string, userEOA: string): string {
  const normalizedAddress = ethers.getAddress(userEOA);
  return ethers.solidityPackedKeccak256(
    ["string", "address"],
    [masterKey, normalizedAddress]
  );
}

function createV5CompatibleWallet(wallet: ethers.Wallet): any {
  return new Proxy(wallet, {
    get(target: any, prop: string) {
      if (prop === "_signTypedData") {
        return async (domain: any, types: any, value: any) => {
          return target.signTypedData(domain, types, value);
        };
      }
      return target[prop];
    },
  });
}

// ============================================================================
// Market Data
// ============================================================================

async function fetch15mMarkets(): Promise<Market15m[]> {
  const response = await fetch(
    `${GAMMA_API_HOST}/events?active=true&closed=false&tag=crypto`
  );
  const events = (await response.json()) as any[];

  const markets: Market15m[] = [];
  const targetSlugs = ["btc-updown-15m", "eth-updown-15m", "sol-updown-15m", "xrp-updown-15m"];

  for (const event of events) {
    const matchedPrefix = targetSlugs.find((prefix) =>
      event.slug?.toLowerCase().startsWith(prefix)
    );

    if (matchedPrefix) {
      const market = event.markets?.[0];
      if (market && !market.closed && market.active) {
        // Parse token IDs
        let tokenIds: string[] = [];
        try {
          if (market.clobTokenIds) {
            tokenIds = JSON.parse(`[${market.clobTokenIds}]`);
          }
        } catch (e) {
          console.error(`Failed to parse token IDs for ${event.slug}`);
          continue;
        }

        // Parse prices
        let prices: number[] = [0.5, 0.5];
        try {
          if (market.outcomePrices) {
            const pricesStr = market.outcomePrices;
            if (typeof pricesStr === "string") {
              prices = JSON.parse(`[${pricesStr}]`);
            } else if (Array.isArray(pricesStr)) {
              prices = pricesStr.map(Number);
            }
          }
        } catch (e) {
          console.error(`Failed to parse prices for ${event.slug}`);
        }

        markets.push({
          slug: event.slug,
          question: market.question,
          endDate: market.endDate,
          upTokenId: tokenIds[0] || "",
          downTokenId: tokenIds[1] || "",
          upPrice: prices[0] || 0.5,
          downPrice: prices[1] || 0.5,
          active: market.active,
        });
      }
    }
  }

  return markets;
}

async function findMarket(crypto: string): Promise<Market15m | null> {
  const markets = await fetch15mMarkets();
  const normalizedCrypto = crypto.toLowerCase();

  // Sort by end date to get the most imminent market
  const sorted = markets
    .filter((m) => m.slug.toLowerCase().startsWith(`${normalizedCrypto}-updown-15m`))
    .sort((a, b) => new Date(a.endDate).getTime() - new Date(b.endDate).getTime());

  return sorted.length > 0 ? sorted[0] : null;
}

// ============================================================================
// Trading
// ============================================================================

async function createClobClient(): Promise<ClobClient> {
  const operatorPrivateKey = deriveOperatorKey(MASTER_OPERATOR_KEY, USER_EOA);
  const wallet = new ethers.Wallet(operatorPrivateKey);
  const v5Wallet = createV5CompatibleWallet(wallet);

  return new ClobClient(
    CLOB_HOST,
    POLYGON_CHAIN_ID,
    v5Wallet,
    {
      key: SAFE_CONFIG.apiKey,
      secret: SAFE_CONFIG.apiSecret,
      passphrase: SAFE_CONFIG.apiPassphrase,
    },
    2, // SignatureType.POLY_GNOSIS_SAFE
    SAFE_CONFIG.safeAddress
  );
}

async function executeMarketBuy(
  clobClient: ClobClient,
  tokenId: string,
  usdAmount: number
): Promise<TradeResult> {
  try {
    // Get order book to find the best ask price
    const orderBook = await clobClient.getOrderBook(tokenId);

    if (!orderBook.asks || orderBook.asks.length === 0) {
      return { success: false, error: "No asks available in order book" };
    }

    const askPrice = parseFloat(orderBook.asks[0].price);

    // Calculate shares: shares = USD / price, round to 2 decimals
    const shares = Math.floor((usdAmount / askPrice) * 100) / 100;

    if (shares < 0.01) {
      return { success: false, error: `Order size too small: ${shares} shares` };
    }

    const totalCost = shares * askPrice;

    console.log(`\n📊 Order Details:`);
    console.log(`   Token ID: ${tokenId.substring(0, 20)}...`);
    console.log(`   Ask Price: $${askPrice.toFixed(4)}`);
    console.log(`   USD Amount: $${usdAmount.toFixed(2)}`);
    console.log(`   Shares: ${shares.toFixed(2)}`);
    console.log(`   Est. Cost: $${totalCost.toFixed(4)}`);

    // Create order
    console.log(`\n⏳ Creating order...`);
    const order = await clobClient.createOrder({
      tokenID: tokenId,
      price: askPrice,
      size: shares,
      side: Side.BUY,
      feeRateBps: 0,
    });

    // Post order
    console.log(`📤 Posting order...`);
    const response = await clobClient.postOrder(order, OrderType.GTC);

    console.log(`\n✅ Order posted successfully!`);
    console.log(`   Order ID: ${response.orderID}`);
    if (response.transactionsHashes && response.transactionsHashes.length > 0) {
      console.log(`   Transaction: ${response.transactionsHashes[0]}`);
    }

    return {
      success: true,
      orderId: response.orderID,
      transactionHashes: response.transactionsHashes,
      price: askPrice,
      size: shares,
    };
  } catch (error: any) {
    console.error(`\n❌ Trade failed:`, error.message);
    return { success: false, error: error.message };
  }
}

// ============================================================================
// Main
// ============================================================================

async function listMarkets(): Promise<void> {
  console.log("\n🔍 Fetching active 15-minute crypto markets...\n");

  const markets = await fetch15mMarkets();

  if (markets.length === 0) {
    console.log("No active 15-minute markets found.");
    return;
  }

  console.log(`Found ${markets.length} active markets:\n`);

  for (const market of markets) {
    const endTime = new Date(market.endDate);
    const now = new Date();
    const minutesLeft = Math.round((endTime.getTime() - now.getTime()) / 60000);

    console.log(`📈 ${market.slug}`);
    console.log(`   Question: ${market.question}`);
    console.log(`   End: ${endTime.toLocaleTimeString()} (${minutesLeft} min left)`);
    console.log(`   UP Price: $${market.upPrice.toFixed(4)}`);
    console.log(`   DOWN Price: $${market.downPrice.toFixed(4)}`);
    console.log(`   UP Token: ${market.upTokenId.substring(0, 20)}...`);
    console.log(`   DOWN Token: ${market.downTokenId.substring(0, 20)}...`);
    console.log("");
  }
}

async function executeTrade(
  crypto: string,
  outcome: "up" | "down",
  usdAmount: number
): Promise<void> {
  console.log("\n" + "=".repeat(60));
  console.log("  MARKET TRADE EXECUTION");
  console.log("=".repeat(60));

  console.log(`\n🎯 Trade Request:`);
  console.log(`   Crypto: ${crypto.toUpperCase()}`);
  console.log(`   Outcome: ${outcome.toUpperCase()}`);
  console.log(`   Amount: $${usdAmount.toFixed(2)}`);

  // Find the market
  console.log(`\n🔍 Finding ${crypto.toUpperCase()} 15-minute market...`);
  const market = await findMarket(crypto);

  if (!market) {
    console.error(`\n❌ No active ${crypto.toUpperCase()} 15-minute market found.`);
    console.log(`\nRun with --list to see available markets.`);
    process.exit(1);
  }

  const endTime = new Date(market.endDate);
  const now = new Date();
  const minutesLeft = Math.round((endTime.getTime() - now.getTime()) / 60000);

  console.log(`\n📊 Market Found:`);
  console.log(`   Slug: ${market.slug}`);
  console.log(`   Question: ${market.question}`);
  console.log(`   End: ${endTime.toLocaleTimeString()} (${minutesLeft} min left)`);
  console.log(`   UP Price: $${market.upPrice.toFixed(4)}`);
  console.log(`   DOWN Price: $${market.downPrice.toFixed(4)}`);

  // Select token
  const tokenId = outcome === "up" ? market.upTokenId : market.downTokenId;
  const currentPrice = outcome === "up" ? market.upPrice : market.downPrice;

  if (!tokenId) {
    console.error(`\n❌ Token ID not found for ${outcome.toUpperCase()} outcome.`);
    process.exit(1);
  }

  console.log(`\n🎯 Selected ${outcome.toUpperCase()} outcome:`);
  console.log(`   Token ID: ${tokenId.substring(0, 30)}...`);
  console.log(`   Current Price: $${currentPrice.toFixed(4)}`);

  // Create CLOB client and execute
  console.log(`\n🔐 Initializing CLOB client...`);
  const clobClient = await createClobClient();

  const result = await executeMarketBuy(clobClient, tokenId, usdAmount);

  if (result.success) {
    console.log("\n" + "=".repeat(60));
    console.log("  ✅ TRADE SUCCESSFUL");
    console.log("=".repeat(60));
    console.log(`   Order ID: ${result.orderId}`);
    console.log(`   Price: $${result.price?.toFixed(4)}`);
    console.log(`   Shares: ${result.size?.toFixed(2)}`);
    console.log(`   Total: $${((result.price || 0) * (result.size || 0)).toFixed(4)}`);
  } else {
    console.log("\n" + "=".repeat(60));
    console.log("  ❌ TRADE FAILED");
    console.log("=".repeat(60));
    console.log(`   Error: ${result.error}`);
    process.exit(1);
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);

  if (args.includes("--list") || args.includes("-l")) {
    await listMarkets();
    return;
  }

  if (args.includes("--help") || args.includes("-h") || args.length < 3) {
    console.log(`
Market Trade Script - Execute trades on Polymarket 15-minute markets

Usage:
  npx tsx scripts/market-trade.ts <crypto> <outcome> <amount>
  npx tsx scripts/market-trade.ts --list

Arguments:
  crypto    - Cryptocurrency: btc, eth, sol, xrp
  outcome   - Direction: up, down
  amount    - USD amount to spend (min $1.00)

Examples:
  npx tsx scripts/market-trade.ts btc up 1.10     # Buy $1.10 of BTC UP
  npx tsx scripts/market-trade.ts eth down 2.00  # Buy $2.00 of ETH DOWN
  npx tsx scripts/market-trade.ts --list         # List active markets

Safe Wallet: ${SAFE_CONFIG.safeAddress}
`);
    return;
  }

  const crypto = args[0].toLowerCase();
  const outcome = args[1].toLowerCase();
  const amount = parseFloat(args[2]);

  // Validate
  if (!["btc", "eth", "sol", "xrp"].includes(crypto)) {
    console.error(`Invalid crypto: ${crypto}. Use: btc, eth, sol, xrp`);
    process.exit(1);
  }

  if (!["up", "down"].includes(outcome)) {
    console.error(`Invalid outcome: ${outcome}. Use: up, down`);
    process.exit(1);
  }

  if (isNaN(amount) || amount < 1.0) {
    console.error(`Invalid amount: ${args[2]}. Minimum is $1.00`);
    process.exit(1);
  }

  await executeTrade(crypto, outcome as "up" | "down", amount);
}

main().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(1);
});