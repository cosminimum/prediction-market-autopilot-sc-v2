/**
 * TEST SCRIPT - Verify Buy and Redeem functionality
 *
 * Usage:
 *   npm run test-trade balance
 *   npm run test-trade market <slug>
 *   npm run test-trade positions
 *   npm run test-trade buy <tokenId> <price> <amount>
 *   npm run test-trade redeem <conditionId>
 *   npm run test-trade cancel
 *
 * Examples:
 *   npm run test-trade balance
 *   npm run test-trade market btc-updown-15m-1765017000
 *   npm run test-trade buy <tokenId> 0.50 3
 *   npm run test-trade redeem 0xb2303b85f2097981b2d20b87ab3de667949c5b1a7737c6ec5426e0ea5017eab3
 */

import * as dotenv from "dotenv";
import * as path from "path";
import * as fs from "fs";
import { ethers } from "ethers";
import { ClobClient, Side, OrderType } from "@polymarket/clob-client";
import { RelayClient, OperationType, type SafeTransaction } from "@polymarket/builder-relayer-client";
import { BuilderConfig, BuilderApiKeyCreds } from "@polymarket/builder-signing-sdk";
import { createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { polygon } from "viem/chains";

// Load .env
const envPath = path.join(__dirname, "../.env");
if (fs.existsSync(envPath)) {
  dotenv.config({ path: envPath });
}

const GAMMA_API_HOST = "https://gamma-api.polymarket.com";

// ==============================================================================
// Config
// ==============================================================================

interface Config {
  polygonRpcUrl: string;
  userEoa: string;
  masterOperatorKey: string;
  safeAddress: string;
  // CLOB API credentials (for trading)
  apiKey: string;
  apiSecret: string;
  apiPassphrase: string;
  // Builder API credentials (for relayer/redemption)
  builderApiKey: string;
  builderSecret: string;
  builderPassphrase: string;
}

function loadConfig(): Config {
  const getEnv = (key: string, defaultValue = ""): string => {
    return process.env[key] || defaultValue;
  };

  return {
    polygonRpcUrl: getEnv("POLYGON_RPC_URL"),
    userEoa: getEnv("USER_EOA"),
    masterOperatorKey: getEnv("MASTER_OPERATOR_PRIVATE_KEY"),
    safeAddress: getEnv("SAFE_ADDRESS"),
    apiKey: getEnv("POLYMARKET_API_KEY"),
    apiSecret: getEnv("POLYMARKET_API_SECRET"),
    apiPassphrase: getEnv("POLYMARKET_API_PASSPHRASE"),
    builderApiKey: getEnv("BUILDER_API_KEY"),
    builderSecret: getEnv("BUILDER_SECRET"),
    builderPassphrase: getEnv("BUILDER_PASSPHRASE"),
  };
}

// ==============================================================================
// CLOB Client Setup
// ==============================================================================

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

async function createClobClient(config: Config): Promise<ClobClient> {
  const operatorPrivateKey = deriveOperatorKey(
    config.masterOperatorKey,
    config.userEoa
  );

  const wallet = new ethers.Wallet(operatorPrivateKey);
  const v5Wallet = createV5CompatibleWallet(wallet);

  return new ClobClient(
    "https://clob.polymarket.com",
    137,
    v5Wallet,
    {
      key: config.apiKey,
      secret: config.apiSecret,
      passphrase: config.apiPassphrase,
    },
    2, // SignatureType.POLY_GNOSIS_SAFE
    config.safeAddress
  );
}

// ==============================================================================
// Commands
// ==============================================================================

async function getBalance(config: Config): Promise<void> {
  console.log("\n=== BALANCE CHECK ===\n");

  const provider = new ethers.JsonRpcProvider(config.polygonRpcUrl);

  // USDC.e on Polygon
  const USDC_POLYGON = "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174";
  const usdc = new ethers.Contract(
    USDC_POLYGON,
    ["function balanceOf(address) view returns (uint256)"],
    provider
  );

  const balance = await usdc.balanceOf(config.safeAddress);
  const balanceUsd = Number(balance) / 1e6;

  console.log(`Safe Address: ${config.safeAddress}`);
  console.log(`USDC.e Balance: $${balanceUsd.toFixed(2)}`);

  // Also check MATIC for gas
  const maticBalance = await provider.getBalance(config.safeAddress);
  console.log(`MATIC Balance: ${ethers.formatEther(maticBalance)} MATIC`);
}

async function getMarketInfo(slug: string): Promise<void> {
  console.log(`\n=== MARKET INFO: ${slug} ===\n`);

  const url = `${GAMMA_API_HOST}/markets?slug=${encodeURIComponent(slug)}`;
  const response = await fetch(url);
  const markets = await response.json();

  if (!Array.isArray(markets) || markets.length === 0) {
    console.log("Market not found");
    return;
  }

  const market = markets[0];

  console.log(`Question: ${market.question}`);
  console.log(`Condition ID: ${market.conditionId}`);
  console.log(`Active: ${market.active}`);
  console.log(`Closed: ${market.closed}`);
  console.log(`End Date: ${market.endDate}`);
  console.log(`Tick Size: ${market.minimumTickSize}`);
  console.log(`Neg Risk: ${market.negRisk}`);

  // Parse token IDs
  let tokenIds: string[] = [];
  if (market.clobTokenIds) {
    if (typeof market.clobTokenIds === "string") {
      tokenIds = JSON.parse(market.clobTokenIds);
    } else {
      tokenIds = market.clobTokenIds;
    }
  }

  // Parse outcomes
  let outcomes: string[] = [];
  if (market.outcomes) {
    if (typeof market.outcomes === "string") {
      outcomes = JSON.parse(market.outcomes);
    } else {
      outcomes = market.outcomes;
    }
  }

  // Parse prices
  let prices: number[] = [];
  if (market.outcomePrices) {
    if (typeof market.outcomePrices === "string") {
      prices = JSON.parse(market.outcomePrices).map(Number);
    } else {
      prices = market.outcomePrices.map(Number);
    }
  }

  console.log("\nOutcomes:");
  for (let i = 0; i < outcomes.length; i++) {
    console.log(`  ${outcomes[i]}:`);
    console.log(`    Token ID: ${tokenIds[i]}`);
    console.log(`    Price: ${(prices[i] * 100).toFixed(1)}%`);
  }
}

async function getPositions(config: Config): Promise<void> {
  console.log("\n=== POSITIONS ===\n");

  const client = await createClobClient(config);

  try {
    // Get open orders
    const openOrders = await client.getOpenOrders();
    console.log(`Open Orders: ${openOrders.length}`);

    if (openOrders.length > 0) {
      for (const order of openOrders.slice(0, 5)) {
        console.log(`  - ${order.side} ${order.original_size} @ ${order.price} (${order.status})`);
      }
      if (openOrders.length > 5) {
        console.log(`  ... and ${openOrders.length - 5} more`);
      }
    }
  } catch (error: any) {
    console.log(`Error fetching positions: ${error.message}`);
  }
}

async function executeBuy(
  config: Config,
  tokenId: string,
  price: number,
  amount: number
): Promise<void> {
  console.log("\n=== EXECUTING BUY ORDER ===\n");

  console.log(`Token ID: ${tokenId}`);
  console.log(`Price: ${(price * 100).toFixed(1)}%`);
  console.log(`Amount: $${amount.toFixed(2)}`);

  const client = await createClobClient(config);

  // Calculate shares
  const shares = Math.floor((amount / price) * 100) / 100;
  console.log(`Shares: ${shares.toFixed(2)}`);

  // Validate - Polymarket minimum is 5 shares
  if (shares < 5) {
    console.error(`ERROR: Minimum order size is 5 shares (you have ${shares.toFixed(2)})`);
    console.error(`       Increase amount to at least $${(5 * price).toFixed(2)}`);
    return;
  }

  if (price <= 0 || price >= 1) {
    console.error("ERROR: Price must be between 0 and 1");
    return;
  }

  console.log("\nPlacing order...");

  try {
    const response = await client.createAndPostOrder(
      {
        tokenID: tokenId,
        price: price,
        size: shares,
        side: Side.BUY,
      },
      {
        tickSize: "0.01", // Default tick size
        negRisk: false,
      },
      OrderType.GTC
    );

    console.log("\n=== ORDER RESULT ===");
    console.log(`Order ID: ${response.orderID}`);
    console.log(`Status: ${response.status}`);
    console.log(`Success: ${response.success}`);

    if (response.errorMsg) {
      console.log(`Error: ${response.errorMsg}`);
    }
  } catch (error: any) {
    console.error(`\nORDER FAILED: ${error.message}`);

    if (error.response?.data) {
      console.error("API Response:", JSON.stringify(error.response.data, null, 2));
    }
  }
}

async function cancelAllOrders(config: Config): Promise<void> {
  console.log("\n=== CANCELLING ALL ORDERS ===\n");

  const client = await createClobClient(config);

  try {
    const result = await client.cancelAll();
    console.log("Result:", result);
  } catch (error: any) {
    console.error(`Error: ${error.message}`);
  }
}

// CTF (Conditional Token Framework) contract for checking resolution status
const CTF_ADDRESS = "0x4d97dcd97ec945f40cf65f87097ace5ea0476045";
const CTF_READ_ABI = [
  "function getOutcomeSlotCount(bytes32 conditionId) view returns (uint256)",
  "function payoutDenominator(bytes32 conditionId) view returns (uint256)",
  "function payoutNumerators(bytes32 conditionId, uint256 index) view returns (uint256)",
];

// CTF Exchange - Used for trading
const CTF_EXCHANGE_ADDRESS = "0x4bFb41d5B3570DeFd03C39a9A4D8dE6Bd8B8982E";

// NegRiskAdapter - For neg risk markets, handles wrapped positions
// May be whitelisted by the Guard for redemption
const NEG_RISK_ADAPTER_ADDRESS = "0xd91E80cF2E7be2e162c6513ceD06f1dD0dA35296";

// NegRisk CTF Exchange - For trading neg risk markets
const NEG_RISK_CTF_EXCHANGE_ADDRESS = "0xC5d563A36AE78145C45a50134d48A1215220f80a";

// Safe ABI for executing transactions
const SAFE_ABI = [
  "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) returns (bool)",
  "function nonce() view returns (uint256)",
  "function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 _nonce) view returns (bytes32)",
];

// CTF Exchange ABI for redemption (same interface as CTF)
const CTF_REDEEM_ABI = [
  "function redeemPositions(address collateralToken, bytes32 parentCollectionId, bytes32 conditionId, uint256[] indexSets)",
];

const USDC_POLYGON = "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174";

async function redeemPositions(config: Config, conditionId: string): Promise<void> {
  console.log("\n=== REDEEM POSITIONS ===\n");
  console.log(`Condition ID: ${conditionId}`);

  const provider = new ethers.JsonRpcProvider(config.polygonRpcUrl);

  // Derive operator key and create wallet
  const operatorPrivateKey = deriveOperatorKey(config.masterOperatorKey, config.userEoa);
  const operatorWallet = new ethers.Wallet(operatorPrivateKey, provider);

  console.log(`Operator: ${operatorWallet.address}`);
  console.log(`Safe: ${config.safeAddress}`);

  // Check if there are redeemable positions via Polymarket API
  try {
    const posUrl = `https://data-api.polymarket.com/positions?user=${config.safeAddress.toLowerCase()}&redeemable=true&sizeThreshold=0&limit=100`;
    const posResp = await fetch(posUrl);
    const positions = await posResp.json();
    console.log(`\nRedeemable positions from Polymarket API: ${positions.length}`);

    if (positions.length === 0) {
      console.log("No redeemable positions found. Position may already be redeemed or not yet resolved.");
      // Continue anyway to check on-chain status
    } else {
      for (const pos of positions) {
        if (pos.conditionId === conditionId) {
          console.log(`  Found position: ${pos.outcome} | Size: ${pos.size} | Value: $${pos.curValue}`);
        }
      }
    }
  } catch (e: any) {
    console.log(`Note: Could not fetch positions from API: ${e.message}`);
  }

  // Create CTF contract instance for checking resolution
  const ctf = new ethers.Contract(CTF_ADDRESS, CTF_READ_ABI, provider);

  // Check if market is resolved
  try {
    const payoutDenominator = await ctf.payoutDenominator(conditionId);
    console.log(`\nPayout Denominator: ${payoutDenominator}`);

    if (payoutDenominator === 0n) {
      console.error("\nERROR: Market not yet resolved. Wait for resolution before redeeming.");
      return;
    }

    // Get payout numerators for each outcome
    const outcomeCount = await ctf.getOutcomeSlotCount(conditionId);
    console.log(`Outcome Count: ${outcomeCount}`);

    console.log("\nPayout per outcome:");
    for (let i = 0; i < Number(outcomeCount); i++) {
      const numerator = await ctf.payoutNumerators(conditionId, i);
      const payout = Number(numerator) / Number(payoutDenominator);
      const label = i === 0 ? "Up" : "Down";
      console.log(`  ${label}: ${(payout * 100).toFixed(0)}% (${numerator}/${payoutDenominator})`);
    }

    console.log("\n>>> MARKET IS RESOLVED - Executing redemption via direct Safe.execTransaction...");

    // Check USDC balance before
    const usdc = new ethers.Contract(USDC_POLYGON, ["function balanceOf(address) view returns (uint256)"], provider);
    const usdcBefore = await usdc.balanceOf(config.safeAddress);
    console.log(`\nUSDC Before: $${(Number(usdcBefore) / 1e6).toFixed(6)}`);

    // Encode the redeem call for CTF
    const ctfInterface = new ethers.Interface(CTF_REDEEM_ABI);
    const redeemData = ctfInterface.encodeFunctionData("redeemPositions", [
      USDC_POLYGON,           // collateralToken
      ethers.ZeroHash,        // parentCollectionId (root)
      conditionId,            // conditionId
      [1, 2],                 // indexSets for both outcomes
    ]);

    // Create Safe contract instance
    const safe = new ethers.Contract(config.safeAddress, SAFE_ABI, operatorWallet);

    // Get current nonce
    const nonce = await safe.nonce();
    console.log(`Safe nonce: ${nonce}`);

    // Safe transaction parameters
    const to = CTF_ADDRESS;  // Call CTF directly (Guard should allow redeemPositions)
    const value = 0n;
    const data = redeemData;
    const operation = 0; // Call
    const safeTxGas = 0n;
    const baseGas = 0n;
    const gasPrice = 0n;
    const gasToken = ethers.ZeroAddress;
    const refundReceiver = ethers.ZeroAddress;

    console.log(`Target: CTF (${CTF_ADDRESS})`);

    // Get the transaction hash that needs to be signed
    const safeTxHash = await safe.getTransactionHash(
      to, value, data, operation,
      safeTxGas, baseGas, gasPrice,
      gasToken, refundReceiver, nonce
    );
    console.log(`Safe TX Hash: ${safeTxHash}`);

    // Sign the transaction hash with operator's private key
    const signature = operatorWallet.signingKey.sign(safeTxHash);

    // Format signature for Safe (r + s + v, where v is adjusted for contract signature)
    // For EOA signatures in Safe, v should be 27 or 28 + 4 = 31 or 32
    const v = signature.v;
    const formattedSignature = ethers.concat([
      signature.r,
      signature.s,
      ethers.toBeHex(v, 1)
    ]);

    console.log(`Signature: ${formattedSignature.slice(0, 20)}...`);
    console.log("Executing Safe transaction...");

    // Execute the transaction
    const tx = await safe.execTransaction(
      to, value, data, operation,
      safeTxGas, baseGas, gasPrice,
      gasToken, refundReceiver,
      formattedSignature,
      { gasLimit: 500000 }
    );

    console.log(`TX Hash: ${tx.hash}`);
    console.log(`https://polygonscan.com/tx/${tx.hash}`);
    console.log("Waiting for confirmation...");

    const receipt = await tx.wait();

    if (receipt && receipt.status === 1) {
      console.log("\n>>> REDEMPTION SUCCESSFUL!");

      // Check USDC balance after
      const usdcAfter = await usdc.balanceOf(config.safeAddress);
      const claimed = (Number(usdcAfter) - Number(usdcBefore)) / 1e6;
      console.log(`\nUSDC Before: $${(Number(usdcBefore) / 1e6).toFixed(6)}`);
      console.log(`USDC After:  $${(Number(usdcAfter) / 1e6).toFixed(6)}`);
      console.log(`Claimed:     $${claimed.toFixed(6)}`);
    } else {
      console.error("\nERROR: Transaction failed!");
    }

  } catch (error: any) {
    console.error(`\nError: ${error.message}`);

    // Try to extract more detail from the error
    if (error.reason) {
      console.error(`Reason: ${error.reason}`);
    }
    if (error.code) {
      console.error(`Code: ${error.code}`);
    }
    if (error.data) {
      console.error(`Data: ${error.data}`);
    }
    if (error.transaction) {
      console.error(`Transaction to: ${error.transaction.to}`);
    }
  }
}

async function checkMarketResolution(slug: string): Promise<void> {
  console.log(`\n=== CHECK MARKET RESOLUTION: ${slug} ===\n`);

  const url = `${GAMMA_API_HOST}/markets?slug=${encodeURIComponent(slug)}`;
  const response = await fetch(url);
  const markets = await response.json();

  if (!Array.isArray(markets) || markets.length === 0) {
    console.log("Market not found");
    return;
  }

  const market = markets[0];

  console.log(`Question: ${market.question}`);
  console.log(`Condition ID: ${market.conditionId}`);
  console.log(`Active: ${market.active}`);
  console.log(`Closed: ${market.closed}`);
  console.log(`Resolved: ${market.resolved || "unknown"}`);
  console.log(`End Date: ${market.endDate}`);

  // Parse prices
  let prices: number[] = [];
  if (market.outcomePrices) {
    if (typeof market.outcomePrices === "string") {
      prices = JSON.parse(market.outcomePrices).map(Number);
    } else {
      prices = market.outcomePrices.map(Number);
    }
  }

  // Parse outcomes
  let outcomes: string[] = [];
  if (market.outcomes) {
    if (typeof market.outcomes === "string") {
      outcomes = JSON.parse(market.outcomes);
    } else {
      outcomes = market.outcomes;
    }
  }

  console.log("\nOutcome prices:");
  for (let i = 0; i < outcomes.length; i++) {
    console.log(`  ${outcomes[i]}: ${(prices[i] * 100).toFixed(1)}%`);
  }

  const endDate = new Date(market.endDate);
  const now = new Date();
  const remaining = endDate.getTime() - now.getTime();

  if (market.closed) {
    console.log("\n>>> Market is CLOSED and resolved.");
    console.log(`\nTo check redemption status, run:`);
    console.log(`  npm run test-trade redeem ${market.conditionId}`);
  } else if (remaining < 0) {
    const elapsed = Math.abs(remaining);
    const minutes = Math.floor(elapsed / 60000);
    const seconds = Math.floor((elapsed % 60000) / 1000);
    console.log(`\n>>> Market ended ${minutes}m ${seconds}s ago. Waiting for resolution...`);
    console.log("   (Resolution typically takes 1-5 minutes after end time)");
    console.log(`\nTo check redemption status, run:`);
    console.log(`  npm run test-trade redeem ${market.conditionId}`);
  } else {
    const minutes = Math.floor(remaining / 60000);
    const seconds = Math.floor((remaining % 60000) / 1000);
    console.log(`\n>>> Market closes in ${minutes}m ${seconds}s`);
  }
}

// ==============================================================================
// Main
// ==============================================================================

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const command = args[0];

  if (!command) {
    console.log(`
Usage:
  npm run test-trade balance              - Check USDC balance
  npm run test-trade market <slug>        - Get market info + countdown
  npm run test-trade positions            - View open orders
  npm run test-trade buy <tokenId> <price> <amount>  - Execute buy
  npm run test-trade redeem <conditionId> - Check redemption status
  npm run test-trade cancel               - Cancel all orders

Examples:
  npm run test-trade balance
  npm run test-trade market btc-updown-15m-1765017000
  npm run test-trade buy <tokenId> 0.50 3
  npm run test-trade redeem 0xb2303b85f2097981b2d20b87ab3de667949c5b1a7737c6ec5426e0ea5017eab3
`);
    return;
  }

  const config = loadConfig();

  // Validate config
  if (!config.apiKey || !config.apiSecret || !config.apiPassphrase) {
    console.error("ERROR: Missing Polymarket API credentials in .env");
    return;
  }

  switch (command) {
    case "balance":
      await getBalance(config);
      break;

    case "market":
      if (!args[1]) {
        console.error("Usage: npm run test-trade market <slug>");
        return;
      }
      await checkMarketResolution(args[1]);
      break;

    case "positions":
      await getPositions(config);
      break;

    case "buy":
      if (!args[1] || !args[2] || !args[3]) {
        console.error("Usage: npm run test-trade buy <tokenId> <price> <amount>");
        return;
      }
      await executeBuy(
        config,
        args[1],
        parseFloat(args[2]),
        parseFloat(args[3])
      );
      break;

    case "cancel":
      await cancelAllOrders(config);
      break;

    case "redeem":
      if (!args[1]) {
        console.error("Usage: npm run test-trade redeem <conditionId>");
        return;
      }
      await redeemPositions(config, args[1]);
      break;

    default:
      console.error(`Unknown command: ${command}`);
  }
}

main().catch((error) => {
  console.error("Error:", error.message);
  process.exit(1);
});
