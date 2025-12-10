/**
 * Balance Script
 *
 * Check Safe wallet balance and positions.
 */

import { client } from "../client";
import { config } from "../config";

async function main(): Promise<void> {
  console.log("\n" + "=".repeat(60));
  console.log("  SAFE WALLET STATUS");
  console.log("=".repeat(60));

  console.log(`\nSafe Address: ${config.safe.safeAddress}`);
  console.log(`Operator: ${config.safe.operatorAddress}`);
  console.log(`User EOA: ${config.userEoa}`);

  try {
    const balance = await client.getBalance();
    console.log(`\n💰 USDC.e Balance: $${balance.toFixed(6)}`);

    const positions = await client.getPositions();
    console.log(`📊 Open Positions: ${positions.length}`);

    if (positions.length > 0) {
      console.log("\nPositions:");
      for (const pos of positions) {
        const pnlSymbol = pos.unrealizedPnl >= 0 ? "+" : "";
        console.log(`  - ${pos.asset} ${pos.outcome}`);
        console.log(`    Size: ${pos.shares.toFixed(2)} shares ($${pos.size.toFixed(2)})`);
        console.log(`    Entry: $${pos.entryPrice.toFixed(4)} → Current: $${pos.currentPrice.toFixed(4)}`);
        console.log(`    P&L: ${pnlSymbol}$${pos.unrealizedPnl.toFixed(2)} (${pnlSymbol}${(pos.unrealizedPnlPct * 100).toFixed(1)}%)`);
      }
    }

    const orders = await client.getOpenOrders();
    console.log(`\n📋 Open Orders: ${orders.length}`);

    if (orders.length > 0) {
      console.log("\nOrders:");
      for (const order of orders) {
        console.log(`  - ${order.id.substring(0, 20)}...`);
        console.log(`    ${order.side} ${order.size} @ $${order.price}`);
      }
    }
  } catch (error: any) {
    console.error(`\n❌ Error: ${error.message}`);
    console.log("\nNote: VPN may be required to access Polymarket APIs.");
  }

  console.log("\n" + "=".repeat(60));
}

main().catch((error) => {
  console.error("Fatal error:", error.message);
  process.exit(1);
});
