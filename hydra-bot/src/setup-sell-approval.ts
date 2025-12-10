/**
 * Setup CTF Approval for Selling
 *
 * This script approves the CTF Exchange contracts to spend conditional tokens
 * from your Safe wallet, which is required for SELLING positions on Polymarket.
 *
 * Run once: npm run setup-sell
 */

import * as dotenv from "dotenv";
import * as path from "path";
import * as fs from "fs";
import { ethers } from "ethers";

// Load .env
const envPath = path.join(__dirname, "../.env");
if (fs.existsSync(envPath)) {
  dotenv.config({ path: envPath });
}

// Contract addresses
const CTF_ADDRESS = "0x4d97dcd97ec945f40cf65f87097ace5ea0476045";
const CTF_EXCHANGE = "0x4bFb41d5B3570DeFd03C39a9A4D8dE6Bd8B8982E";
const NEG_RISK_CTF_EXCHANGE = "0xC5d563A36AE78145C45a50134d48A1215220f80a";
const NEG_RISK_ADAPTER = "0xd91E80cF2E7be2e162c6513ceD06f1dD0dA35296";

// ABIs
const CTF_ABI = [
  "function isApprovedForAll(address owner, address operator) view returns (bool)",
  "function setApprovalForAll(address operator, bool approved)",
];

const SAFE_ABI = [
  "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) returns (bool)",
  "function nonce() view returns (uint256)",
  "function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 _nonce) view returns (bytes32)",
];

function deriveOperatorKey(masterKey: string, userEOA: string): string {
  const normalizedAddress = ethers.getAddress(userEOA);
  return ethers.solidityPackedKeccak256(
    ["string", "address"],
    [masterKey, normalizedAddress]
  );
}

async function main() {
  console.log("\n" + "=".repeat(60));
  console.log("  SETUP CTF APPROVAL FOR SELLING");
  console.log("=".repeat(60));

  // Load config
  const polygonRpcUrl = process.env.POLYGON_RPC_URL || "https://polygon-rpc.com";
  const userEoa = process.env.USER_EOA;
  const masterOperatorKey = process.env.MASTER_OPERATOR_PRIVATE_KEY;
  const safeAddress = process.env.SAFE_ADDRESS;

  if (!userEoa || !masterOperatorKey || !safeAddress) {
    console.error("\nMissing required environment variables:");
    if (!userEoa) console.error("  - USER_EOA");
    if (!masterOperatorKey) console.error("  - MASTER_OPERATOR_PRIVATE_KEY");
    if (!safeAddress) console.error("  - SAFE_ADDRESS");
    process.exit(1);
  }

  const provider = new ethers.JsonRpcProvider(polygonRpcUrl);
  const operatorPrivateKey = deriveOperatorKey(masterOperatorKey, userEoa);
  const operatorWallet = new ethers.Wallet(operatorPrivateKey, provider);

  console.log(`\nSafe Address: ${safeAddress}`);
  console.log(`Operator Address: ${operatorWallet.address}`);

  const ctf = new ethers.Contract(CTF_ADDRESS, CTF_ABI, provider);
  const safe = new ethers.Contract(safeAddress, SAFE_ABI, operatorWallet);

  // Check current approvals
  console.log("\n--- Checking Current Approvals ---");

  const exchanges = [
    { name: "CTF Exchange", address: CTF_EXCHANGE },
    { name: "NegRisk CTF Exchange", address: NEG_RISK_CTF_EXCHANGE },
    { name: "NegRisk Adapter", address: NEG_RISK_ADAPTER },
  ];

  const needsApproval: { name: string; address: string }[] = [];

  for (const exchange of exchanges) {
    const isApproved = await ctf.isApprovedForAll(safeAddress, exchange.address);
    const status = isApproved ? "✓ Approved" : "✗ NOT Approved";
    console.log(`  ${exchange.name}: ${status}`);

    if (!isApproved) {
      needsApproval.push(exchange);
    }
  }

  if (needsApproval.length === 0) {
    console.log("\n✓ All approvals are already set! You can sell positions.");
    process.exit(0);
  }

  console.log(`\n--- Setting Approvals (${needsApproval.length} needed) ---`);

  const ctfInterface = new ethers.Interface(CTF_ABI);

  for (const exchange of needsApproval) {
    console.log(`\nApproving ${exchange.name} (${exchange.address})...`);

    try {
      // Encode the setApprovalForAll call
      const approvalData = ctfInterface.encodeFunctionData("setApprovalForAll", [
        exchange.address,
        true,
      ]);

      // Get current nonce
      const nonce = await safe.nonce();

      // Safe transaction parameters
      const to = CTF_ADDRESS;
      const value = 0n;
      const data = approvalData;
      const operation = 0; // Call
      const safeTxGas = 0n;
      const baseGas = 0n;
      const gasPrice = 0n;
      const gasToken = ethers.ZeroAddress;
      const refundReceiver = ethers.ZeroAddress;

      // Get the transaction hash
      const safeTxHash = await safe.getTransactionHash(
        to, value, data, operation,
        safeTxGas, baseGas, gasPrice,
        gasToken, refundReceiver, nonce
      );

      // Sign the transaction hash
      const signature = operatorWallet.signingKey.sign(safeTxHash);

      // Format signature for Safe (r + s + v)
      const formattedSignature = ethers.concat([
        signature.r,
        signature.s,
        ethers.toBeHex(signature.v, 1)
      ]);

      // Execute the transaction
      const tx = await safe.execTransaction(
        to, value, data, operation,
        safeTxGas, baseGas, gasPrice,
        gasToken, refundReceiver,
        formattedSignature,
        { gasLimit: 200000 }
      );

      console.log(`  TX Hash: ${tx.hash}`);
      console.log(`  Waiting for confirmation...`);

      const receipt = await tx.wait();

      if (receipt && receipt.status === 1) {
        console.log(`  ✓ Approval set successfully!`);
      } else {
        console.log(`  ✗ Transaction failed on-chain`);
      }
    } catch (error: any) {
      console.error(`  ✗ Error: ${error.message}`);

      if (error.message.includes("execution reverted")) {
        console.log("\n  Note: This might fail if the operator is not a Safe owner/signer.");
        console.log("  You may need to set this approval manually via the Safe UI.");
      }
    }
  }

  // Verify final state
  console.log("\n--- Verifying Final State ---");
  for (const exchange of exchanges) {
    const isApproved = await ctf.isApprovedForAll(safeAddress, exchange.address);
    const status = isApproved ? "✓ Approved" : "✗ NOT Approved";
    console.log(`  ${exchange.name}: ${status}`);
  }

  console.log("\n" + "=".repeat(60));
  console.log("  DONE");
  console.log("=".repeat(60) + "\n");
}

main().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(1);
});
