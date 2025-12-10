/**
 * Trade Script
 *
 * Execute market trades from CLI.
 *
 * Usage:
 *   npm run trade -- btc up 1.10     # Buy $1.10 of BTC UP
 *   npm run trade -- eth down 2.00   # Buy $2.00 of ETH DOWN
 *   npm run trade -- --list          # List active markets
 */

import { client } from "../client";
import { fetchMarkets, fetch15mMarkets, fetchHourlyMarkets } from "../scanner";
import { Timeframe, Market } from "../types";
import { config } from "../config";

async function listMarkets(): Promise<void> {
  console.log("\n🔍 Fetching active crypto markets...\n");

  const markets = await fetch15mMarkets();

  if (markets.length === 0) {
    console.log("No active 15-minute markets found.");
    return;
  }

  console.log(`Found ${markets.length} active 15m markets:\n`);

  for (const market of markets) {
    console.log(`📈 ${market.asset}`);
    console.log(`   Question: ${market.question}`);
    console.log(`   Time: ${market.timeRemainingStr} remaining`);
    console.log(`   UP Price: $${market.upPrice.toFixed(4)}`);
    console.log(`   DOWN Price: $${market.downPrice.toFixed(4)}`);
    console.log(`   Slug: ${market.slug}`);
    console.log("");
  }
}

async function executeTrade(
  asset: string,
  outcome: "up" | "down",
  amount: number
): Promise<void> {
  console.log("\n" + "=".repeat(60));
  console.log("  MARKET TRADE EXECUTION");
  console.log("=".repeat(60));

  console.log(`\n🎯 Trade Request:`);
  console.log(`   Asset: ${asset.toUpperCase()}`);
  console.log(`   Outcome: ${outcome.toUpperCase()}`);
  console.log(`   Amount: $${amount.toFixed(2)}`);

  // Fetch markets
  console.log(`\n🔍 Finding ${asset.toUpperCase()} market...`);
  const markets = await fetch15mMarkets();
  const market = markets.find(
    (m) => m.asset.toLowerCase() === asset.toLowerCase()
  );

  if (!market) {
    console.error(`\n❌ No active ${asset.toUpperCase()} market found.`);
    console.log(`\nRun with --list to see available markets.`);
    process.exit(1);
  }

  console.log(`\n📊 Market Found:`);
  console.log(`   Slug: ${market.slug}`);
  console.log(`   Question: ${market.question}`);
  console.log(`   Time: ${market.timeRemainingStr} remaining`);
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

  // Execute trade
  console.log(`\n⏳ Executing trade...`);
  const result = await client.marketBuy(tokenId, amount);

  if (result.success) {
    console.log("\n" + "=".repeat(60));
    console.log("  ✅ TRADE SUCCESSFUL");
    console.log("=".repeat(60));
    console.log(`   Order ID: ${result.orderId}`);
    console.log(`   Price: $${result.price?.toFixed(4)}`);
    console.log(`   Shares: ${result.size?.toFixed(2)}`);
    console.log(`   Total: $${((result.price || 0) * (result.size || 0)).toFixed(4)}`);
    if (result.transactionHash) {
      console.log(`   TX: https://polygonscan.com/tx/${result.transactionHash}`);
    }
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
Trade Script - Execute trades on Polymarket crypto markets

Usage:
  npm run trade -- <asset> <outcome> <amount>
  npm run trade -- --list

Arguments:
  asset    - Cryptocurrency: btc, eth, sol, xrp
  outcome  - Direction: up, down
  amount   - USD amount to spend (min $1.00)

Examples:
  npm run trade -- btc up 1.10     # Buy $1.10 of BTC UP
  npm run trade -- eth down 2.00   # Buy $2.00 of ETH DOWN
  npm run trade -- --list          # List active markets

Safe Wallet: ${config.safe.safeAddress}
`);
    return;
  }

  const asset = args[0].toLowerCase();
  const outcome = args[1].toLowerCase();
  const amount = parseFloat(args[2]);

  // Validate
  if (!["btc", "eth", "sol", "xrp"].includes(asset)) {
    console.error(`Invalid asset: ${asset}. Use: btc, eth, sol, xrp`);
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

  await executeTrade(asset, outcome as "up" | "down", amount);
}

main().catch((error) => {
  console.error("Fatal error:", error.message);
  process.exit(1);
});
