/**
 * Direct Trade Script
 *
 * Execute market trades directly with token ID.
 *
 * Usage:
 *   npx tsx scripts/direct-trade.ts <tokenId> <amount>
 *   npx tsx scripts/direct-trade.ts --btc-up 1.10       # Buy BTC UP from current market
 *   npx tsx scripts/direct-trade.ts --btc-down 1.10    # Buy BTC DOWN from current market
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

// ============================================================================
// Market Fetch
// ============================================================================

interface MarketTokens {
  upTokenId: string;
  downTokenId: string;
  question: string;
  upPrice: number;
  downPrice: number;
  endDate: string;
}

async function fetchBTCMarket(): Promise<MarketTokens | null> {
  // Try to find the most recent BTC market (hourly or other)
  const response = await fetch(
    `${GAMMA_API_HOST}/events?active=true&closed=false`
  );
  const events = (await response.json()) as any[];

  // Look for Bitcoin Up or Down markets
  for (const event of events) {
    const slug = event.slug?.toLowerCase() || "";
    const title = event.title?.toLowerCase() || "";

    if ((slug.includes("bitcoin") || title.includes("bitcoin")) &&
        (slug.includes("up-or-down") || title.includes("up or down"))) {

      const market = event.markets?.[0];
      if (market && !market.closed && market.active) {
        // Parse token IDs
        let tokenIds: string[] = [];
        try {
          if (market.clobTokenIds) {
            tokenIds = JSON.parse(`[${market.clobTokenIds}]`);
          }
        } catch (e) {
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
        } catch (e) {}

        return {
          upTokenId: tokenIds[0] || "",
          downTokenId: tokenIds[1] || "",
          question: market.question || event.title,
          upPrice: prices[0],
          downPrice: prices[1],
          endDate: market.endDate,
        };
      }
    }
  }
  return null;
}

// ============================================================================
// Trading
// ============================================================================

async function executeMarketBuy(
  clobClient: ClobClient,
  tokenId: string,
  usdAmount: number
): Promise<void> {
  console.log(`\n⏳ Fetching order book for token...`);

  // Get order book
  const orderBook = await clobClient.getOrderBook(tokenId);

  console.log(`\n📊 Order Book:`);
  console.log(`   Bids: ${orderBook.bids?.length || 0} levels`);
  console.log(`   Asks: ${orderBook.asks?.length || 0} levels`);

  if (orderBook.asks && orderBook.asks.length > 0) {
    console.log(`   Best Ask: $${orderBook.asks[0].price} (${orderBook.asks[0].size} shares)`);
  }
  if (orderBook.bids && orderBook.bids.length > 0) {
    console.log(`   Best Bid: $${orderBook.bids[0].price} (${orderBook.bids[0].size} shares)`);
  }

  if (!orderBook.asks || orderBook.asks.length === 0) {
    throw new Error("No asks available in order book");
  }

  const askPrice = parseFloat(orderBook.asks[0].price);

  // Calculate shares: shares = USD / price
  // Round to 2 decimal places (floor)
  const rawShares = usdAmount / askPrice;
  const shares = Math.floor(rawShares * 100) / 100;

  if (shares < 0.01) {
    throw new Error(`Order size too small: ${shares} shares (raw: ${rawShares})`);
  }

  const totalCost = shares * askPrice;

  console.log(`\n📋 Order Details:`);
  console.log(`   Token ID: ${tokenId}`);
  console.log(`   Side: BUY`);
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

  console.log(`   Order created successfully`);

  // Post order
  console.log(`\n📤 Posting order to CLOB...`);
  const response = await clobClient.postOrder(order, OrderType.GTC);

  console.log(`\n✅ ORDER SUCCESSFUL!`);
  console.log(`   Order ID: ${response.orderID}`);
  console.log(`   Status: ${response.status || "SUBMITTED"}`);

  if (response.transactionsHashes && response.transactionsHashes.length > 0) {
    console.log(`   Transaction Hashes:`);
    response.transactionsHashes.forEach((hash: string, i: number) => {
      console.log(`     [${i}] ${hash}`);
    });
  }
}

// ============================================================================
// Main
// ============================================================================

async function main(): Promise<void> {
  const args = process.argv.slice(2);

  console.log("\n" + "=".repeat(60));
  console.log("  DIRECT MARKET TRADE");
  console.log("  Safe: " + SAFE_CONFIG.safeAddress);
  console.log("=".repeat(60));

  // Check for shortcuts
  if (args[0] === "--btc-up" || args[0] === "--btc-down") {
    const amount = parseFloat(args[1] || "1.10");
    const isUp = args[0] === "--btc-up";

    console.log(`\n🔍 Finding active BTC market...`);
    const market = await fetchBTCMarket();

    if (!market) {
      console.error(`\n❌ No active BTC Up/Down market found`);
      process.exit(1);
    }

    console.log(`\n📊 Found Market:`);
    console.log(`   Question: ${market.question}`);
    console.log(`   End Date: ${new Date(market.endDate).toLocaleString()}`);
    console.log(`   UP Price: $${market.upPrice.toFixed(4)}`);
    console.log(`   DOWN Price: $${market.downPrice.toFixed(4)}`);
    console.log(`   UP Token: ${market.upTokenId}`);
    console.log(`   DOWN Token: ${market.downTokenId}`);

    const tokenId = isUp ? market.upTokenId : market.downTokenId;
    console.log(`\n🎯 Trading ${isUp ? "UP" : "DOWN"} for $${amount.toFixed(2)}`);

    const client = await createClobClient();
    await executeMarketBuy(client, tokenId, amount);
    return;
  }

  // Direct token ID trade
  if (args.length < 2) {
    console.log(`
Usage:
  npx tsx scripts/direct-trade.ts <tokenId> <amount>
  npx tsx scripts/direct-trade.ts --btc-up <amount>
  npx tsx scripts/direct-trade.ts --btc-down <amount>

Examples:
  npx tsx scripts/direct-trade.ts --btc-up 1.10
  npx tsx scripts/direct-trade.ts --btc-down 2.00
  npx tsx scripts/direct-trade.ts 71559150436582417642283528151954416740318424856745672488914888316443324654071 1.10
`);
    return;
  }

  const tokenId = args[0];
  const amount = parseFloat(args[1]);

  if (isNaN(amount) || amount < 1.0) {
    console.error(`Invalid amount: ${args[1]}. Minimum is $1.00`);
    process.exit(1);
  }

  console.log(`\n🎯 Trade Request:`);
  console.log(`   Token ID: ${tokenId}`);
  console.log(`   Amount: $${amount.toFixed(2)}`);

  const client = await createClobClient();
  await executeMarketBuy(client, tokenId, amount);
}

main().catch((error) => {
  console.error("\n❌ FATAL ERROR:", error.message);
  if (error.response?.data) {
    console.error("Response:", JSON.stringify(error.response.data, null, 2));
  }
  process.exit(1);
});