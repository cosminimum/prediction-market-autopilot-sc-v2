/**
 * ACTIVATE NEW TRADEROUTER - Set up Guard + Module for Safe
 *
 * Usage:
 *   npx tsx src/activate-traderouter.ts status        - Check current guard/module status
 *   npx tsx src/activate-traderouter.ts disable-guard - Disable old guard (setGuard(0x0))
 *   npx tsx src/activate-traderouter.ts enable-module - Enable new TradeRouterV2 as module
 *   npx tsx src/activate-traderouter.ts set-guard     - Set new TradeRouterV2 as guard
 *   npx tsx src/activate-traderouter.ts full-upgrade  - Do all 3 steps in sequence
 */

import * as dotenv from "dotenv";
import * as path from "path";
import * as fs from "fs";
import { ethers } from "ethers";

const envPath = path.join(__dirname, "../.env");
if (fs.existsSync(envPath)) {
  dotenv.config({ path: envPath });
}

// New TradeRouterV2 address
const NEW_TRADEROUTER = "0x124154256d7554Ecf67982fbEBC6f8abd7BA16F2";

// Safe ABI for management operations
const SAFE_ABI = [
  "function setGuard(address guard)",
  "function enableModule(address module)",
  "function disableModule(address prevModule, address module)",
  "function getGuard() view returns (address)",
  "function getModulesPaginated(address start, uint256 pageSize) view returns (address[] array, address next)",
  "function isModuleEnabled(address module) view returns (bool)",
  "function getOwners() view returns (address[])",
  "function getThreshold() view returns (uint256)",
  "function nonce() view returns (uint256)",
  "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) returns (bool)",
  "function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 _nonce) view returns (bytes32)",
];

const GUARD_STORAGE_SLOT = "0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8";

function deriveOperatorKey(masterKey: string, userEOA: string): string {
  const normalizedAddress = ethers.getAddress(userEOA);
  return ethers.solidityPackedKeccak256(
    ["string", "address"],
    [masterKey, normalizedAddress]
  );
}

async function getStatus(provider: ethers.JsonRpcProvider, safeAddress: string) {
  console.log("\n=== SAFE STATUS ===\n");
  console.log(`Safe: ${safeAddress}`);

  const safe = new ethers.Contract(safeAddress, SAFE_ABI, provider);

  // Get owners
  const owners = await safe.getOwners();
  console.log("\nOwners:");
  for (const o of owners) {
    console.log(`  - ${o}`);
  }

  // Get threshold
  const threshold = await safe.getThreshold();
  console.log(`\nThreshold: ${threshold}`);

  // Get nonce
  const nonce = await safe.nonce();
  console.log(`Nonce: ${nonce}`);

  // Get guard from storage slot
  const guardSlot = await provider.getStorage(safeAddress, GUARD_STORAGE_SLOT);
  const guardAddress = "0x" + guardSlot.slice(-40);
  console.log(`\nCurrent Guard: ${guardAddress}`);
  if (guardAddress === "0x0000000000000000000000000000000000000000") {
    console.log("  (No guard set)");
  }

  // Get modules
  const SENTINEL = "0x0000000000000000000000000000000000000001";
  const [modules] = await safe.getModulesPaginated(SENTINEL, 10);
  console.log("\nEnabled Modules:");
  if (modules.length === 0) {
    console.log("  (None)");
  } else {
    for (const m of modules) {
      const isNewRouter = m.toLowerCase() === NEW_TRADEROUTER.toLowerCase();
      console.log(`  - ${m} ${isNewRouter ? "(NEW TRADEROUTER)" : ""}`);
    }
  }

  // Check if new TradeRouter is enabled
  const isNewRouterEnabled = await safe.isModuleEnabled(NEW_TRADEROUTER);
  console.log(`\nNew TradeRouter (${NEW_TRADEROUTER}):`);
  console.log(`  Module enabled: ${isNewRouterEnabled}`);
  console.log(`  Guard set: ${guardAddress.toLowerCase() === NEW_TRADEROUTER.toLowerCase()}`);
}

async function executeSafeTransaction(
  provider: ethers.JsonRpcProvider,
  wallet: ethers.Wallet,
  safeAddress: string,
  callData: string,
  description: string
) {
  console.log(`\n>>> Executing: ${description}`);

  const safe = new ethers.Contract(safeAddress, SAFE_ABI, provider);
  const nonce = await safe.nonce();

  // Build Safe transaction (call to Safe itself)
  const safeTxParams = {
    to: safeAddress,
    value: 0n,
    data: callData,
    operation: 0, // Call
    safeTxGas: 0n,
    baseGas: 0n,
    gasPrice: 0n,
    gasToken: ethers.ZeroAddress,
    refundReceiver: ethers.ZeroAddress,
    nonce: nonce,
  };

  // Get transaction hash for signing
  const safeTxHash = await safe.getTransactionHash(
    safeTxParams.to,
    safeTxParams.value,
    safeTxParams.data,
    safeTxParams.operation,
    safeTxParams.safeTxGas,
    safeTxParams.baseGas,
    safeTxParams.gasPrice,
    safeTxParams.gasToken,
    safeTxParams.refundReceiver,
    safeTxParams.nonce
  );

  console.log(`Safe TX Hash: ${safeTxHash}`);

  // Sign the transaction hash
  const signature = wallet.signingKey.sign(safeTxHash);

  // Format signature for Safe (r + s + v)
  const formattedSignature = ethers.concat([
    signature.r,
    signature.s,
    ethers.toBeHex(signature.v, 1),
  ]);

  console.log(`Signature: ${formattedSignature.slice(0, 42)}...`);

  // Execute transaction
  console.log("Submitting transaction...");

  const tx = await safe.connect(wallet).execTransaction(
    safeTxParams.to,
    safeTxParams.value,
    safeTxParams.data,
    safeTxParams.operation,
    safeTxParams.safeTxGas,
    safeTxParams.baseGas,
    safeTxParams.gasPrice,
    safeTxParams.gasToken,
    safeTxParams.refundReceiver,
    formattedSignature,
    { gasLimit: 500000 }
  );

  console.log(`TX Hash: ${tx.hash}`);
  console.log("Waiting for confirmation...");

  const receipt = await tx.wait();

  if (receipt?.status === 1) {
    console.log(`\n>>> SUCCESS: ${description}`);
    console.log(`https://polygonscan.com/tx/${tx.hash}`);
    return true;
  } else {
    console.error(`\n>>> FAILED: ${description}`);
    return false;
  }
}

async function main() {
  const args = process.argv.slice(2);
  const action = args[0];

  if (!action) {
    console.log(`
Usage:
  npx tsx src/activate-traderouter.ts status        - Check current guard/module status
  npx tsx src/activate-traderouter.ts disable-guard - Disable old guard (setGuard(0x0))
  npx tsx src/activate-traderouter.ts enable-module - Enable new TradeRouterV2 as module
  npx tsx src/activate-traderouter.ts set-guard     - Set new TradeRouterV2 as guard
  npx tsx src/activate-traderouter.ts full-upgrade  - Do all 3 steps in sequence

New TradeRouterV2: ${NEW_TRADEROUTER}
`);
    return;
  }

  const provider = new ethers.JsonRpcProvider(process.env.POLYGON_RPC_URL);
  const safeAddress = process.env.SAFE_ADDRESS!;

  // Derive operator key
  const operatorPrivateKey = deriveOperatorKey(
    process.env.MASTER_OPERATOR_PRIVATE_KEY!,
    process.env.USER_EOA!
  );
  const wallet = new ethers.Wallet(operatorPrivateKey, provider);

  console.log(`Operator: ${wallet.address}`);
  console.log(`Safe: ${safeAddress}`);
  console.log(`New TradeRouter: ${NEW_TRADEROUTER}`);

  const safeInterface = new ethers.Interface(SAFE_ABI);

  switch (action) {
    case "status":
      await getStatus(provider, safeAddress);
      break;

    case "disable-guard":
      const disableData = safeInterface.encodeFunctionData("setGuard", [ethers.ZeroAddress]);
      await executeSafeTransaction(provider, wallet, safeAddress, disableData, "Disable Guard");
      break;

    case "enable-module":
      const enableData = safeInterface.encodeFunctionData("enableModule", [NEW_TRADEROUTER]);
      await executeSafeTransaction(provider, wallet, safeAddress, enableData, "Enable Module");
      break;

    case "set-guard":
      const setGuardData = safeInterface.encodeFunctionData("setGuard", [NEW_TRADEROUTER]);
      await executeSafeTransaction(provider, wallet, safeAddress, setGuardData, "Set Guard");
      break;

    case "full-upgrade":
      console.log("\n=== FULL UPGRADE: 3-step process ===");

      // Step 1: Disable old guard
      console.log("\n--- Step 1/3: Disable Old Guard ---");
      const step1Data = safeInterface.encodeFunctionData("setGuard", [ethers.ZeroAddress]);
      const step1 = await executeSafeTransaction(provider, wallet, safeAddress, step1Data, "Disable Old Guard");
      if (!step1) {
        console.error("Step 1 failed. Aborting.");
        return;
      }

      // Wait a bit for chain to process
      console.log("\nWaiting 3 seconds...");
      await new Promise((r) => setTimeout(r, 3000));

      // Step 2: Enable new module
      console.log("\n--- Step 2/3: Enable New Module ---");
      const step2Data = safeInterface.encodeFunctionData("enableModule", [NEW_TRADEROUTER]);
      const step2 = await executeSafeTransaction(provider, wallet, safeAddress, step2Data, "Enable New Module");
      if (!step2) {
        console.error("Step 2 failed. Guard is disabled but module not enabled.");
        return;
      }

      // Wait a bit
      console.log("\nWaiting 3 seconds...");
      await new Promise((r) => setTimeout(r, 3000));

      // Step 3: Set new guard
      console.log("\n--- Step 3/3: Set New Guard ---");
      const step3Data = safeInterface.encodeFunctionData("setGuard", [NEW_TRADEROUTER]);
      const step3 = await executeSafeTransaction(provider, wallet, safeAddress, step3Data, "Set New Guard");
      if (!step3) {
        console.error("Step 3 failed. Module is enabled but guard not set.");
        return;
      }

      console.log("\n=== FULL UPGRADE COMPLETE ===");
      await getStatus(provider, safeAddress);
      break;

    default:
      console.error(`Unknown action: ${action}`);
  }
}

main().catch((error) => {
  console.error("Error:", error.message);
  process.exit(1);
});
