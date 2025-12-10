import * as dotenv from "dotenv";
import * as path from "path";
import * as fs from "fs";
import { ethers } from "ethers";

const envPath = path.join(__dirname, "../.env");
if (fs.existsSync(envPath)) {
  dotenv.config({ path: envPath });
}

function deriveOperatorKey(masterKey: string, userEOA: string): string {
  const normalizedAddress = ethers.getAddress(userEOA);
  return ethers.solidityPackedKeccak256(
    ["string", "address"],
    [masterKey, normalizedAddress]
  );
}

async function main() {
  const provider = new ethers.JsonRpcProvider(process.env.POLYGON_RPC_URL);
  const safeAddress = process.env.SAFE_ADDRESS!;

  console.log("Safe:", safeAddress);

  // Derive operator
  const derivedKey = deriveOperatorKey(
    process.env.MASTER_OPERATOR_PRIVATE_KEY!,
    process.env.USER_EOA!
  );
  const derivedOperator = new ethers.Wallet(derivedKey);
  console.log("\nDerived Operator:", derivedOperator.address);

  // Check Safe owners
  const safeAbi = [
    "function getOwners() view returns (address[])",
    "function getThreshold() view returns (uint256)",
    "function getModulesPaginated(address start, uint256 pageSize) view returns (address[] array, address next)",
    "function nonce() view returns (uint256)",
  ];

  const safe = new ethers.Contract(safeAddress, safeAbi, provider);

  const owners = await safe.getOwners();
  console.log("\nSafe Owners:");
  for (const o of owners) {
    const isOperator = o.toLowerCase() === derivedOperator.address.toLowerCase();
    console.log(`  - ${o} ${isOperator ? "(DERIVED OPERATOR)" : ""}`);
  }

  const threshold = await safe.getThreshold();
  console.log("\nThreshold:", threshold.toString());

  const nonce = await safe.nonce();
  console.log("Nonce:", nonce.toString());

  // Get modules
  const SENTINEL = "0x0000000000000000000000000000000000000001";
  const [modules, next] = await safe.getModulesPaginated(SENTINEL, 10);
  console.log("\nEnabled modules:");
  for (const m of modules) {
    console.log("  -", m);
  }

  // Get Guard address from storage slot
  const GUARD_STORAGE_SLOT = "0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8";
  const guardSlot = await provider.getStorage(safeAddress, GUARD_STORAGE_SLOT);
  const guardAddress = "0x" + guardSlot.slice(-40);
  console.log("\nGuard address:", guardAddress);
  if (guardAddress !== "0x0000000000000000000000000000000000000000") {
    console.log("https://polygonscan.com/address/" + guardAddress);
  }
}

main().catch(console.error);
