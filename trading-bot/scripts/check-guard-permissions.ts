/**
 * Check Guard Permissions
 *
 * Analyzes what the current Safe guard allows by:
 * 1. Reading the guard contract's storage/state
 * 2. Simulating checkTransaction for various operations
 *
 * Usage:
 *   npx tsx scripts/check-guard-permissions.ts
 */

import { ethers } from 'ethers';
import * as dotenv from 'dotenv';
import * as path from 'path';

dotenv.config({ path: path.join(__dirname, '../secrets/.env') });

// Storage slot for Guard in Gnosis Safe 1.3.0+
const GUARD_STORAGE_SLOT = '0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8';

// Polymarket contracts
const CTF = '0x4D97DCd97eC945f40cF65F87097ACe5EA0476045';
const CTF_EXCHANGE = '0x4bFb41d5B3570DeFd03C39a9A4D8dE6Bd8B8982E';
const NEG_RISK_ADAPTER = '0xd91E80cF2E7be2e162c6513ceD06f1dD0dA35296';
const USDC = '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174';

const GUARD_ABI = [
  'function checkTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures, address msgSender) view',
];

const SAFE_ABI = [
  'function setGuard(address guard)',
  'function getModules() view returns (address[])',
  'function isModuleEnabled(address module) view returns (bool)',
];

const CTF_ABI = [
  'function redeemPositions(address collateralToken, bytes32 parentCollectionId, bytes32 conditionId, uint256[] indexSets)',
];

async function main() {
  console.log('\n' + '='.repeat(60));
  console.log('  CHECK GUARD PERMISSIONS');
  console.log('='.repeat(60));

  const safeAddress = process.env.SAFE_ADDRESS || process.env.WALLET_ADDRESS;
  const rpcUrl = process.env.POLYGON_RPC_URL;

  if (!safeAddress) throw new Error('SAFE_ADDRESS not configured');
  if (!rpcUrl) throw new Error('POLYGON_RPC_URL not configured');

  const provider = new ethers.JsonRpcProvider(rpcUrl);

  console.log(`\nSafe Address: ${safeAddress}`);

  // 1. Read current guard
  const guardBytes = await provider.getStorage(safeAddress, GUARD_STORAGE_SLOT);
  const guardAddress = ethers.getAddress('0x' + guardBytes.slice(26));
  console.log(`Current Guard: ${guardAddress}`);

  if (guardAddress === ethers.ZeroAddress) {
    console.log('\nNo guard is set. All operations should be allowed.');
    return;
  }

  const guard = new ethers.Contract(guardAddress, GUARD_ABI, provider);
  const safeInterface = new ethers.Interface(SAFE_ABI);
  const ctfInterface = new ethers.Interface(CTF_ABI);

  // 2. Check what modules are enabled
  console.log('\n--- Enabled Modules ---');
  try {
    const safe = new ethers.Contract(safeAddress, [
      'function getModulesPaginated(address start, uint256 pageSize) view returns (address[] modules, address next)',
    ], provider);
    const [modules] = await safe.getModulesPaginated('0x0000000000000000000000000000000000000001', 10);
    for (const module of modules) {
      if (module !== '0x0000000000000000000000000000000000000001') {
        console.log(`  Module: ${module}`);
      }
    }
  } catch (e) {
    console.log('  Could not fetch modules');
  }

  // 3. Test various operations
  console.log('\n--- Testing Operations via Guard ---');

  const operations = [
    {
      name: 'setGuard(address(0)) on Safe',
      to: safeAddress,
      data: safeInterface.encodeFunctionData('setGuard', [ethers.ZeroAddress]),
    },
    {
      name: 'redeemPositions on CTF',
      to: CTF,
      data: ctfInterface.encodeFunctionData('redeemPositions', [
        USDC,
        ethers.ZeroHash,
        '0x1234567890123456789012345678901234567890123456789012345678901234',
        [1, 2],
      ]),
    },
    {
      name: 'redeemPositions on CTF_EXCHANGE',
      to: CTF_EXCHANGE,
      data: ctfInterface.encodeFunctionData('redeemPositions', [
        USDC,
        ethers.ZeroHash,
        '0x1234567890123456789012345678901234567890123456789012345678901234',
        [1, 2],
      ]),
    },
    {
      name: 'approve USDC to CTF_EXCHANGE',
      to: USDC,
      data: new ethers.Interface(['function approve(address,uint256)']).encodeFunctionData('approve', [CTF_EXCHANGE, ethers.MaxUint256]),
    },
  ];

  for (const op of operations) {
    try {
      // staticCall to checkTransaction - if it doesn't revert, it's allowed
      await guard.checkTransaction.staticCall(
        op.to,
        0, // value
        op.data,
        0, // operation (Call)
        0, // safeTxGas
        0, // baseGas
        0, // gasPrice
        ethers.ZeroAddress, // gasToken
        ethers.ZeroAddress, // refundReceiver
        '0x', // signatures
        safeAddress // msgSender (the Safe itself)
      );
      console.log(`  ALLOWED: ${op.name}`);
    } catch (error: any) {
      const reason = error.reason || error.message || 'Unknown';
      console.log(`  BLOCKED: ${op.name}`);
      console.log(`           Reason: ${reason}`);
    }
  }

  // 4. Additional info
  console.log('\n--- Analysis ---');
  console.log(`
If "setGuard(address(0)) on Safe" is BLOCKED:
  -> You CANNOT disable the guard via Safe transaction
  -> Options:
     1. Claim via Polymarket web UI
     2. Use an enabled module (if it supports redeemPositions)
     3. Create a new Safe without this guard
     4. Contact Polymarket support

If "redeemPositions on CTF" is BLOCKED:
  -> The guard specifically blocks position redemption
  -> This is why your auto-claim script fails
`);

  console.log('='.repeat(60) + '\n');
}

main().catch(console.error);