/**
 * CREATE NEW SAFE - Fresh setup with TradeRouterV2
 *
 * This script:
 * 1. Generates or uses existing master operator key
 * 2. Derives operator key for the user EOA
 * 3. Creates a new Safe with operator as owner
 * 4. Enables TradeRouterV2 as Module
 * 5. Sets TradeRouterV2 as Guard
 * 6. Outputs all config for .env
 *
 * Usage:
 *   npx tsx src/create-new-safe.ts [--new-master] [userEOA]
 *
 * Options:
 *   --new-master, -n    Force generate a new master operator key
 *   userEOA             User's EOA address (or uses USER_EOA from .env)
 *
 * Examples:
 *   npx tsx src/create-new-safe.ts --new-master
 *   npx tsx src/create-new-safe.ts -n 0x1234...
 */

import * as dotenv from "dotenv";
import * as path from "path";
import * as fs from "fs";
import { ethers } from "ethers";
import { ClobClient } from "@polymarket/clob-client";

const envPath = path.join(__dirname, "../.env");
if (fs.existsSync(envPath)) {
  dotenv.config({ path: envPath });
}

// Contract addresses (Polygon Mainnet)
const NEW_TRADEROUTER = "0x124154256d7554Ecf67982fbEBC6f8abd7BA16F2";

// Polymarket Safe Factory on Polygon (required for CLOB API recognition)
const POLYMARKET_SAFE_FACTORY = "0xaacFeEa03eb1561C4e67d661e40682Bd20E3541b";
const SAFE_SINGLETON = "0x3E5c63644E683549055b9Be8653de26E0B4CD36E"; // Safe v1.3.0
const COMPATIBILITY_FALLBACK_HANDLER = "0xf48f2B2d2a534e402487b3ee7C18c33Aec0Fe5e4";

// ABIs
const POLYMARKET_FACTORY_ABI = [
  "function createProxy(address paymentToken, uint256 payment, address paymentReceiver, tuple(uint8 v, bytes32 r, bytes32 s) createSig) external",
  "function computeProxyAddress(address user) external view returns (address)",
  "event ProxyCreated(address indexed proxy, address indexed user)",
];

const SAFE_ABI = [
  "function setup(address[] calldata _owners, uint256 _threshold, address to, bytes calldata data, address fallbackHandler, address paymentToken, uint256 payment, address paymentReceiver)",
  "function setGuard(address guard)",
  "function enableModule(address module)",
  "function getOwners() view returns (address[])",
  "function getThreshold() view returns (uint256)",
  "function nonce() view returns (uint256)",
  "function isModuleEnabled(address module) view returns (bool)",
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

function generateMasterKey(): string {
  const wallet = ethers.Wallet.createRandom();
  return wallet.privateKey;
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

async function deriveClobApiCredentials(
  operatorWallet: ethers.Wallet,
  safeAddress: string
): Promise<{ apiKey: string; apiSecret: string; apiPassphrase: string }> {
  console.log("\n=== Creating/Deriving CLOB API Credentials ===");

  const v5Wallet = createV5CompatibleWallet(operatorWallet);

  // Create CLOB client without credentials - use createOrDeriveApiKey
  const client = new ClobClient(
    "https://clob.polymarket.com",
    137,
    v5Wallet,
    undefined, // No creds yet
    2, // SignatureType.POLY_GNOSIS_SAFE
    safeAddress // funderAddress = Safe address
  );

  // Create or derive API credentials (recommended approach per docs)
  console.log("Creating or deriving API key...");
  console.log(`Safe (funder): ${safeAddress}`);
  console.log(`Operator (signer): ${operatorWallet.address}`);

  try {
    const creds = await client.createOrDeriveApiKey();
    console.log("Response:", JSON.stringify(creds, null, 2));

    // Handle different response structures
    const apiKey = creds.apiKey || creds.key || "";
    const apiSecret = creds.secret || creds.apiSecret || "";
    const apiPassphrase = creds.passphrase || creds.apiPassphrase || "";

    if (!apiKey || !apiSecret || !apiPassphrase) {
      console.log("\nWARNING: Could not derive CLOB credentials automatically.");
      console.log("You may need to create them via Polymarket website.");
    } else {
      console.log(">>> CLOB API credentials created/derived!");
    }

    return { apiKey, apiSecret, apiPassphrase };
  } catch (error: any) {
    console.log("\nError creating API key:", error.message);
    if (error.response?.data) {
      console.log("API response:", JSON.stringify(error.response.data, null, 2));
    }
    return { apiKey: "", apiSecret: "", apiPassphrase: "" };
  }
}

async function createSafe(
  provider: ethers.JsonRpcProvider,
  operatorWallet: ethers.Wallet
): Promise<string> {
  console.log("\n=== Creating New Safe via Polymarket Factory ===");
  console.log(`Operator/Owner: ${operatorWallet.address}`);
  console.log(`Factory: ${POLYMARKET_SAFE_FACTORY}`);

  const factory = new ethers.Contract(
    POLYMARKET_SAFE_FACTORY,
    POLYMARKET_FACTORY_ABI,
    operatorWallet
  );

  // Check if Safe already exists for this address
  const predictedAddress = await factory.computeProxyAddress(operatorWallet.address);
  console.log(`Predicted Safe address: ${predictedAddress}`);

  const existingCode = await provider.getCode(predictedAddress);
  if (existingCode !== "0x") {
    console.log(`\n>>> Safe already exists at: ${predictedAddress}`);
    return predictedAddress;
  }

  // EIP-712 domain for Polymarket Safe Factory (no version!)
  const domain = {
    name: "Polymarket Contract Proxy Factory",
    chainId: 137,
    verifyingContract: POLYMARKET_SAFE_FACTORY,
  };

  // CreateProxy struct type
  const types = {
    CreateProxy: [
      { name: "paymentToken", type: "address" },
      { name: "payment", type: "uint256" },
      { name: "paymentReceiver", type: "address" },
    ],
  };

  // Value to sign (no payment)
  const value = {
    paymentToken: ethers.ZeroAddress,
    payment: 0,
    paymentReceiver: ethers.ZeroAddress,
  };

  console.log("Signing EIP-712 message for Safe creation...");
  const signature = await operatorWallet.signTypedData(domain, types, value);

  // Parse signature into v, r, s
  const sig = ethers.Signature.from(signature);

  console.log("Creating Safe proxy...");

  const tx = await factory.createProxy(
    ethers.ZeroAddress, // paymentToken (no payment)
    0, // payment amount
    ethers.ZeroAddress, // paymentReceiver
    { v: sig.v, r: sig.r, s: sig.s },
    { gasLimit: 500000 }
  );

  console.log(`TX Hash: ${tx.hash}`);
  const receipt = await tx.wait();

  // Verify the Safe was created at predicted address
  const newCode = await provider.getCode(predictedAddress);
  if (newCode === "0x") {
    throw new Error("Safe creation failed - no code at predicted address");
  }

  console.log(`\n>>> Safe created: ${predictedAddress}`);
  console.log(`https://polygonscan.com/address/${predictedAddress}`);

  return predictedAddress;
}

async function executeSafeTransaction(
  provider: ethers.JsonRpcProvider,
  wallet: ethers.Wallet,
  safeAddress: string,
  to: string,
  callData: string,
  description: string
): Promise<boolean> {
  console.log(`\n>>> Executing: ${description}`);

  const safe = new ethers.Contract(safeAddress, SAFE_ABI, provider);
  const nonce = await safe.nonce();

  const safeTxParams = {
    to: to,
    value: 0n,
    data: callData,
    operation: 0,
    safeTxGas: 0n,
    baseGas: 0n,
    gasPrice: 0n,
    gasToken: ethers.ZeroAddress,
    refundReceiver: ethers.ZeroAddress,
    nonce: nonce,
  };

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

  const signature = wallet.signingKey.sign(safeTxHash);
  const formattedSignature = ethers.concat([
    signature.r,
    signature.s,
    ethers.toBeHex(signature.v, 1),
  ]);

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
    { gasLimit: 300000 }
  );

  console.log(`TX: ${tx.hash}`);
  const receipt = await tx.wait();

  if (receipt?.status === 1) {
    console.log(`>>> SUCCESS`);
    return true;
  } else {
    console.error(`>>> FAILED`);
    return false;
  }
}

async function setupSafeWithTradeRouter(
  provider: ethers.JsonRpcProvider,
  operatorWallet: ethers.Wallet,
  safeAddress: string
): Promise<void> {
  console.log("\n=== Setting up TradeRouterV2 ===");

  const safeInterface = new ethers.Interface(SAFE_ABI);

  // Step 1: Enable TradeRouterV2 as Module
  console.log("\n--- Step 1/2: Enable Module ---");
  const enableModuleData = safeInterface.encodeFunctionData("enableModule", [NEW_TRADEROUTER]);
  const step1 = await executeSafeTransaction(
    provider,
    operatorWallet,
    safeAddress,
    safeAddress, // Self-call
    enableModuleData,
    "Enable TradeRouterV2 as Module"
  );

  if (!step1) {
    console.error("Failed to enable module");
    return;
  }

  // Wait for chain
  await new Promise((r) => setTimeout(r, 3000));

  // Step 2: Set TradeRouterV2 as Guard
  console.log("\n--- Step 2/2: Set Guard ---");
  const setGuardData = safeInterface.encodeFunctionData("setGuard", [NEW_TRADEROUTER]);
  const step2 = await executeSafeTransaction(
    provider,
    operatorWallet,
    safeAddress,
    safeAddress, // Self-call
    setGuardData,
    "Set TradeRouterV2 as Guard"
  );

  if (!step2) {
    console.error("Failed to set guard");
    return;
  }

  // Verify setup
  console.log("\n=== Verifying Setup ===");
  const safe = new ethers.Contract(safeAddress, SAFE_ABI, provider);

  const isModuleEnabled = await safe.isModuleEnabled(NEW_TRADEROUTER);
  console.log(`Module enabled: ${isModuleEnabled}`);

  const guardSlot = await provider.getStorage(safeAddress, GUARD_STORAGE_SLOT);
  const guardAddress = "0x" + guardSlot.slice(-40);
  const isGuardSet = guardAddress.toLowerCase() === NEW_TRADEROUTER.toLowerCase();
  console.log(`Guard set: ${isGuardSet}`);

  if (isModuleEnabled && isGuardSet) {
    console.log("\n>>> TradeRouterV2 setup COMPLETE!");
  }
}

async function main() {
  const args = process.argv.slice(2);

  // Check for --new-master flag
  const forceNewMaster = args.includes("--new-master") || args.includes("-n");
  const filteredArgs = args.filter(a => a !== "--new-master" && a !== "-n");

  // Get or generate master key
  let masterKey: string;
  let isNewMasterKey = false;

  if (forceNewMaster || !process.env.MASTER_OPERATOR_PRIVATE_KEY) {
    console.log("Generating NEW master operator key...");
    masterKey = generateMasterKey();
    isNewMasterKey = true;
  } else {
    masterKey = process.env.MASTER_OPERATOR_PRIVATE_KEY;
  }

  // Get user EOA
  const userEOA = filteredArgs[0] || process.env.USER_EOA;
  if (!userEOA) {
    console.error("Error: USER_EOA not provided. Pass as argument or set in .env");
    console.log("\nUsage: npx tsx src/create-new-safe.ts [--new-master] [userEOA]");
    return;
  }

  // Validate user EOA
  let normalizedUserEOA: string;
  try {
    normalizedUserEOA = ethers.getAddress(userEOA);
  } catch {
    console.error(`Error: Invalid address: ${userEOA}`);
    return;
  }

  console.log("\n" + "=".repeat(60));
  console.log("CREATE NEW SAFE WITH TRADEROUTER V2");
  console.log("=".repeat(60));

  // Derive operator key
  const operatorPrivateKey = deriveOperatorKey(masterKey, normalizedUserEOA);
  const operatorWallet = new ethers.Wallet(operatorPrivateKey);

  console.log(`\nUser EOA: ${normalizedUserEOA}`);
  console.log(`Derived Operator: ${operatorWallet.address}`);
  console.log(`TradeRouterV2: ${NEW_TRADEROUTER}`);

  // Check if we have RPC URL
  const rpcUrl = process.env.POLYGON_RPC_URL;
  if (!rpcUrl) {
    console.error("\nError: POLYGON_RPC_URL not set in .env");
    return;
  }

  const provider = new ethers.JsonRpcProvider(rpcUrl);
  const connectedWallet = operatorWallet.connect(provider);

  // Check operator balance
  const operatorBalance = await provider.getBalance(operatorWallet.address);
  const operatorBalancePOL = Number(operatorBalance) / 1e18;

  console.log(`\nOperator POL Balance: ${operatorBalancePOL.toFixed(4)} POL`);

  // Predict Safe address
  const factory = new ethers.Contract(
    POLYMARKET_SAFE_FACTORY,
    POLYMARKET_FACTORY_ABI,
    provider
  );
  const predictedSafeAddress = await factory.computeProxyAddress(operatorWallet.address);

  // Check if Safe already exists
  const existingCode = await provider.getCode(predictedSafeAddress);
  const safeExists = existingCode !== "0x";

  console.log(`\nPredicted Safe Address: ${predictedSafeAddress}`);
  console.log(`Safe exists: ${safeExists}`);

  if (operatorBalance < ethers.parseEther("0.1")) {
    console.log("\n" + "=".repeat(60));
    console.log("STEP 1: FUND THE OPERATOR");
    console.log("=".repeat(60));
    console.log(`\nThe operator needs POL for gas to create and configure the Safe.`);
    console.log(`\nSend at least 0.5 POL to:`);
    console.log(`  ${operatorWallet.address}`);
    console.log(`\nThen run this script again.`);

    // Still output the config
    console.log("\n" + "=".repeat(60));
    console.log("PRELIMINARY .ENV CONFIG");
    console.log("=".repeat(60));
    console.log(`
# User EOA (your Polymarket account)
USER_EOA=${normalizedUserEOA}

# Master Operator Key ${isNewMasterKey ? "(NEW - SAVE THIS!)" : "(from existing .env)"}
MASTER_OPERATOR_PRIVATE_KEY=${masterKey}

# Derived Operator (auto-derived, do not change)
# Address: ${operatorWallet.address}

# Predicted Safe Address (will be created after funding operator)
SAFE_ADDRESS=${predictedSafeAddress}
`);
    return;
  }

  // Create the Safe via Polymarket Factory
  const safeAddress = await createSafe(provider, connectedWallet);

  // Setup TradeRouterV2
  await setupSafeWithTradeRouter(provider, connectedWallet, safeAddress);

  // Derive CLOB API credentials
  const clobCreds = await deriveClobApiCredentials(connectedWallet, safeAddress);

  // Output final config
  console.log("\n" + "=".repeat(60));
  console.log("SUCCESS! ADD TO YOUR .ENV FILE:");
  console.log("=".repeat(60));
  console.log(`
# ==============================================================================
# NEW SAFE CONFIGURATION
# ==============================================================================

# User EOA (your Polymarket account)
USER_EOA=${normalizedUserEOA}

# CLOB API Credentials (derived from operator signature)
POLYMARKET_API_KEY=${clobCreds.apiKey}
POLYMARKET_API_SECRET=${clobCreds.apiSecret}
POLYMARKET_API_PASSPHRASE=${clobCreds.apiPassphrase}

# Master Operator Key ${isNewMasterKey ? "(NEW - SAVE THIS SECURELY!)" : "(unchanged)"}
MASTER_OPERATOR_PRIVATE_KEY=${masterKey}

# Derived Operator Address: ${operatorWallet.address}

# New Safe Address
SAFE_ADDRESS=${safeAddress}

# TradeRouterV2 (already configured as Guard + Module)
# ${NEW_TRADEROUTER}
`);

  console.log("=".repeat(60));
  console.log("NEXT STEPS:");
  console.log("=".repeat(60));
  console.log(`
1. Update your .env with the values above
2. Fund the Safe with USDC.e for trading:
   ${safeAddress}
3. Register user in TradeRouterV2 (if using copy-trading features)
4. Test redemption:
   npm run test-trade redeem <conditionId>
`);
}

main().catch((error) => {
  console.error("Error:", error.message);
  process.exit(1);
});
