/**
 * WITHDRAW - Move funds from Safe wallet to your EOA
 *
 * This script withdraws USDC.e from your Safe to your USER_EOA wallet
 * by calling TradeRouterV2's withdrawal functions.
 *
 * Usage:
 *   npx tsx src/withdraw.ts              # Withdraw ALL USDC.e
 *   npx tsx src/withdraw.ts 100          # Withdraw 100 USDC.e
 *   npx tsx src/withdraw.ts --check      # Just check balances (no withdrawal)
 *
 * Required environment variables:
 *   USER_EOA_PRIVATE_KEY - Private key of your USER_EOA wallet
 *   POLYGON_RPC_URL      - Polygon RPC endpoint
 *   SAFE_ADDRESS         - Your Safe wallet address
 *
 * Security Note:
 *   Only the registered USER_EOA can withdraw funds.
 *   The operator cannot access these withdrawal functions.
 */

import * as dotenv from "dotenv";
import * as path from "path";
import * as fs from "fs";
import { ethers } from "ethers";

const envPath = path.join(__dirname, "../.env");
if (fs.existsSync(envPath)) {
  dotenv.config({ path: envPath });
}

// Contract addresses (Polygon Mainnet)
const TRADEROUTER_V2 = "0x124154256d7554Ecf67982fbEBC6f8abd7BA16F2";
const USDC_E = "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174"; // USDC.e (bridged)

// ABIs
const TRADEROUTER_ABI = [
  // View functions
  "function userEOAToSafe(address userEOA) view returns (address)",
  "function getUserSafe(address userEOA) view returns (address)",
  "function paused() view returns (bool)",
  // Withdrawal functions (user-only)
  "function withdrawUSDCe(uint256 amount) external",
  "function withdrawAllUSDCe() external",
  "function withdrawNativeUSDC(uint256 usdcEAmount, uint256 minNativeOut) external",
  "function withdrawAllNativeUSDC(uint256 minNativeOut) external",
];

const ERC20_ABI = [
  "function balanceOf(address account) view returns (uint256)",
  "function decimals() view returns (uint8)",
];

async function main() {
  console.log("\n" + "=".repeat(60));
  console.log("  WITHDRAW - Safe to EOA");
  console.log("=".repeat(60) + "\n");

  // Parse arguments
  const args = process.argv.slice(2);
  const checkOnly = args.includes("--check") || args.includes("-c");
  const amountArg = args.find(a => !a.startsWith("-"));

  // Validate environment
  if (!process.env.POLYGON_RPC_URL) {
    console.error("Error: POLYGON_RPC_URL not set in .env");
    process.exit(1);
  }

  if (!process.env.USER_EOA_PRIVATE_KEY) {
    console.error("Error: USER_EOA_PRIVATE_KEY not set in .env");
    console.error("\nThis is the private key of your USER_EOA wallet.");
    console.error("Add it to .env: USER_EOA_PRIVATE_KEY=0x...");
    process.exit(1);
  }

  const safeAddress = process.env.SAFE_ADDRESS;
  if (!safeAddress) {
    console.error("Error: SAFE_ADDRESS not set in .env");
    process.exit(1);
  }

  // Setup provider and wallet
  const provider = new ethers.JsonRpcProvider(process.env.POLYGON_RPC_URL);
  const userWallet = new ethers.Wallet(process.env.USER_EOA_PRIVATE_KEY, provider);

  console.log("Wallet Configuration:");
  console.log(`  USER_EOA:     ${userWallet.address}`);
  console.log(`  SAFE:         ${safeAddress}`);
  console.log(`  TradeRouter:  ${TRADEROUTER_V2}`);

  // Connect to contracts
  const tradeRouter = new ethers.Contract(TRADEROUTER_V2, TRADEROUTER_ABI, userWallet);
  const usdc = new ethers.Contract(USDC_E, ERC20_ABI, provider);

  // Step 1: Check if contract is paused
  console.log("\n--- Checking Contract Status ---");
  const isPaused = await tradeRouter.paused();
  if (isPaused) {
    console.error("Error: TradeRouterV2 is paused. Withdrawals are disabled.");
    process.exit(1);
  }
  console.log("  Contract status: Active");

  // Step 2: Check if user is registered
  console.log("\n--- Checking Registration ---");
  const registeredSafe = await tradeRouter.userEOAToSafe(userWallet.address);

  if (registeredSafe === ethers.ZeroAddress) {
    console.error(`Error: Your EOA (${userWallet.address}) is not registered.`);
    console.error("\nThe operator needs to register you first by calling:");
    console.error(`  tradeRouter.registerUser("${userWallet.address}", "${safeAddress}")`);
    process.exit(1);
  }

  if (registeredSafe.toLowerCase() !== safeAddress.toLowerCase()) {
    console.error(`Error: EOA is registered to a different Safe!`);
    console.error(`  Registered Safe: ${registeredSafe}`);
    console.error(`  Your SAFE_ADDRESS: ${safeAddress}`);
    process.exit(1);
  }

  console.log(`  User registered: YES`);
  console.log(`  Linked Safe: ${registeredSafe}`);

  // Step 3: Check balances
  console.log("\n--- Current Balances ---");
  const safeBalance = await usdc.balanceOf(safeAddress);
  const safeBalanceFormatted = ethers.formatUnits(safeBalance, 6);

  const eoaBalance = await usdc.balanceOf(userWallet.address);
  const eoaBalanceFormatted = ethers.formatUnits(eoaBalance, 6);

  const eoaPolBalance = await provider.getBalance(userWallet.address);
  const eoaPolFormatted = ethers.formatEther(eoaPolBalance);

  console.log(`  Safe USDC.e:  ${safeBalanceFormatted} USDC`);
  console.log(`  EOA USDC.e:   ${eoaBalanceFormatted} USDC`);
  console.log(`  EOA POL:      ${eoaPolFormatted} POL (for gas)`);

  if (safeBalance === 0n) {
    console.log("\n  No USDC.e available in Safe to withdraw.");
    process.exit(0);
  }

  // Check if enough gas
  if (eoaPolBalance < ethers.parseEther("0.01")) {
    console.warn("\n  WARNING: Low POL balance for gas. You may need to fund your EOA.");
  }

  // If check-only mode, exit here
  if (checkOnly) {
    console.log("\n--- Check Complete (no withdrawal) ---\n");
    process.exit(0);
  }

  // Step 4: Determine withdrawal amount
  let withdrawAmount: bigint;
  let withdrawAll = false;

  if (amountArg) {
    const requestedAmount = parseFloat(amountArg);
    if (isNaN(requestedAmount) || requestedAmount <= 0) {
      console.error(`Error: Invalid amount: ${amountArg}`);
      process.exit(1);
    }
    withdrawAmount = ethers.parseUnits(requestedAmount.toString(), 6);

    if (withdrawAmount > safeBalance) {
      console.error(`\nError: Insufficient balance!`);
      console.error(`  Requested: ${requestedAmount} USDC`);
      console.error(`  Available: ${safeBalanceFormatted} USDC`);
      process.exit(1);
    }

    console.log(`\n--- Withdrawing ${requestedAmount} USDC.e ---`);
  } else {
    withdrawAmount = safeBalance;
    withdrawAll = true;
    console.log(`\n--- Withdrawing ALL (${safeBalanceFormatted} USDC.e) ---`);
  }

  // Step 5: Execute withdrawal
  try {
    let tx;

    if (withdrawAll) {
      console.log("  Calling withdrawAllUSDCe()...");
      tx = await tradeRouter.withdrawAllUSDCe({
        gasLimit: 300000,
      });
    } else {
      console.log("  Calling withdrawUSDCe()...");
      tx = await tradeRouter.withdrawUSDCe(withdrawAmount, {
        gasLimit: 300000,
      });
    }

    console.log(`  TX Hash: ${tx.hash}`);
    console.log("  Waiting for confirmation...");

    const receipt = await tx.wait();

    if (receipt && receipt.status === 1) {
      console.log(`  Block: ${receipt.blockNumber}`);
      console.log(`  Gas used: ${receipt.gasUsed.toString()}`);
      console.log(`\n  >>> WITHDRAWAL SUCCESSFUL!`);
    } else {
      console.error(`\n  >>> WITHDRAWAL FAILED (transaction reverted)`);
      process.exit(1);
    }

  } catch (error: any) {
    console.error(`\n  >>> WITHDRAWAL ERROR: ${error.message}`);

    // Parse common errors
    if (error.message.includes("UserNotRegistered")) {
      console.error("  Your EOA is not registered in TradeRouterV2.");
    } else if (error.message.includes("NotAuthorizedUser")) {
      console.error("  You are not authorized to withdraw from this Safe.");
    } else if (error.message.includes("ContractPaused")) {
      console.error("  TradeRouterV2 is paused.");
    } else if (error.message.includes("NoUSDCBalance")) {
      console.error("  No USDC.e balance in Safe.");
    }

    process.exit(1);
  }

  // Step 6: Verify final balances
  console.log("\n--- Final Balances ---");

  const safeBalanceAfter = await usdc.balanceOf(safeAddress);
  const safeBalanceAfterFormatted = ethers.formatUnits(safeBalanceAfter, 6);

  const eoaBalanceAfter = await usdc.balanceOf(userWallet.address);
  const eoaBalanceAfterFormatted = ethers.formatUnits(eoaBalanceAfter, 6);

  const withdrawn = eoaBalanceAfter - eoaBalance;
  const withdrawnFormatted = ethers.formatUnits(withdrawn, 6);

  console.log(`  Safe USDC.e:    ${safeBalanceAfterFormatted} USDC`);
  console.log(`  EOA USDC.e:     ${eoaBalanceAfterFormatted} USDC`);
  console.log(`  Amount moved:   ${withdrawnFormatted} USDC`);

  console.log("\n" + "=".repeat(60));
  console.log("  Withdrawal Complete!");
  console.log("=".repeat(60) + "\n");
}

main().catch((error) => {
  console.error("\nFatal error:", error.message);
  process.exit(1);
});
