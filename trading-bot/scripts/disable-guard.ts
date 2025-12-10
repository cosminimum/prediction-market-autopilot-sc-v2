/**
 * Disable Safe Guard via Safe Transaction
 *
 * Disables the Gnosis Safe Guard by calling setGuard(address(0)) through
 * a proper Safe transaction (execTransaction). This requires the Safe Owner's
 * private key and will go through the current guard's validation.
 *
 * IMPORTANT: This will ONLY work if the current guard allows setGuard() calls.
 * If the guard blocks it, you'll get a CALL_EXCEPTION error.
 *
 * Usage:
 *   npx tsx scripts/disable-guard.ts
 *   # or
 *   npx ts-node --transpile-only scripts/disable-guard.ts
 */

import { ethers } from 'ethers';
import * as dotenv from 'dotenv';
import * as path from 'path';

// Load secrets from trading-bot/secrets/.env
dotenv.config({ path: path.join(__dirname, '../secrets/.env') });

// Storage slot for Guard in Gnosis Safe 1.3.0+
// keccak256("guard_manager.guard.address")
const GUARD_STORAGE_SLOT = '0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8';

const SAFE_ABI = [
  'function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) returns (bool)',
  'function nonce() view returns (uint256)',
  'function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 _nonce) view returns (bytes32)',
  'function getThreshold() view returns (uint256)',
  'function isOwner(address owner) view returns (bool)',
  'function setGuard(address guard)',
];

async function main() {
  console.log('\n' + '='.repeat(60));
  console.log('  DISABLE SAFE GUARD (via Safe Transaction)');
  console.log('='.repeat(60));

  // Get configuration
  const safeAddress = process.env.SAFE_ADDRESS || process.env.WALLET_ADDRESS;
  const privateKey = process.env.PRIVATE_KEY; // MUST BE SAFE OWNER KEY
  const rpcUrl = process.env.POLYGON_RPC_URL;

  if (!safeAddress) throw new Error('SAFE_ADDRESS not configured');
  if (!privateKey) throw new Error('PRIVATE_KEY not configured (Need Safe Owner Key)');
  if (!rpcUrl) throw new Error('POLYGON_RPC_URL not configured');

  const provider = new ethers.JsonRpcProvider(rpcUrl);
  const wallet = new ethers.Wallet(privateKey, provider);

  console.log(`\nSafe Address: ${safeAddress}`);
  console.log(`Owner Address: ${wallet.address}`);

  // Verify wallet is an owner of the Safe
  const safe = new ethers.Contract(safeAddress, SAFE_ABI, wallet);
  const isOwner = await safe.isOwner(wallet.address);
  if (!isOwner) {
    throw new Error(`Address ${wallet.address} is NOT an owner of Safe ${safeAddress}`);
  }
  console.log('Owner verification: PASSED');

  // Check threshold
  const threshold = await safe.getThreshold();
  console.log(`Safe Threshold: ${threshold}`);
  if (threshold > 1n) {
    console.log('\nWARNING: Safe requires multiple signatures. This script only supports threshold=1.');
    console.log('You will need to use the Safe web app or collect additional signatures.');
    return;
  }

  // 1. Read current guard address from storage
  const currentGuardBytes = await provider.getStorage(safeAddress, GUARD_STORAGE_SLOT);
  const currentGuard = ethers.getAddress('0x' + currentGuardBytes.slice(26)); // Last 20 bytes

  console.log(`\nCurrent Guard Address: ${currentGuard}`);

  if (currentGuard === ethers.ZeroAddress) {
    console.log('Guard is already disabled (0x0). Nothing to do.');
    return;
  }

  console.log('\n' + '!'.repeat(60));
  console.log('  IMPORTANT: SAVE THIS ADDRESS TO RE-ENABLE LATER');
  console.log(`  GUARD ADDRESS: ${currentGuard}`);
  console.log('!'.repeat(60));

  // 2. Prepare setGuard(address(0)) call data
  // setGuard is called ON the Safe itself (to == safeAddress)
  const safeInterface = new ethers.Interface(SAFE_ABI);
  const setGuardData = safeInterface.encodeFunctionData('setGuard', [ethers.ZeroAddress]);

  console.log(`\nPreparing Safe transaction to call setGuard(0x0)...`);
  console.log(`Target: ${safeAddress} (self)`);
  console.log(`Data: ${setGuardData}`);

  // 3. Execute via Safe's execTransaction
  const nonce = await safe.nonce();
  console.log(`Safe nonce: ${nonce}`);

  // Get transaction hash for signing
  const txHash = await safe.getTransactionHash(
    safeAddress,  // to: calling Safe itself
    0,            // value
    setGuardData, // data
    0,            // operation: Call
    0,            // safeTxGas
    0,            // baseGas
    0,            // gasPrice
    ethers.ZeroAddress, // gasToken
    ethers.ZeroAddress, // refundReceiver
    nonce
  );

  console.log(`Transaction hash to sign: ${txHash}`);

  // Sign the transaction hash (EIP-191)
  const signature = await wallet.signMessage(ethers.getBytes(txHash));

  // Adjust signature for Safe (add 4 to v for eth_sign)
  const sigBytes = ethers.getBytes(signature);
  sigBytes[64] += 4; // Adjust v for EIP-191
  const adjustedSignature = ethers.hexlify(sigBytes);

  console.log(`\nExecuting transaction...`);
  console.log('NOTE: If the current guard blocks setGuard calls, this will fail.');

  try {
    const tx = await safe.execTransaction(
      safeAddress,  // to
      0,            // value
      setGuardData, // data
      0,            // operation
      0,            // safeTxGas
      0,            // baseGas
      0,            // gasPrice
      ethers.ZeroAddress, // gasToken
      ethers.ZeroAddress, // refundReceiver
      adjustedSignature,
      { gasLimit: 500000 }
    );

    console.log(`Transaction sent: ${tx.hash}`);
    console.log(`https://polygonscan.com/tx/${tx.hash}`);
    console.log('\nWaiting for confirmation...');

    const receipt = await tx.wait();

    if (receipt.status === 1) {
      console.log('\n' + '='.repeat(60));
      console.log('  SUCCESS! Guard has been DISABLED');
      console.log('='.repeat(60));

      // Verify the guard is now disabled
      const newGuardBytes = await provider.getStorage(safeAddress, GUARD_STORAGE_SLOT);
      const newGuard = ethers.getAddress('0x' + newGuardBytes.slice(26));
      console.log(`\nVerification - New Guard Address: ${newGuard}`);

      if (newGuard === ethers.ZeroAddress) {
        console.log('Guard successfully disabled!');
        console.log('\nYou can now run: npx tsx scripts/auto-claim-winnings.ts');
        console.log('\nAfter claiming, re-enable the guard with:');
        console.log(`npx tsx scripts/enable-guard.ts ${currentGuard}`);
      }
    } else {
      console.log('Transaction failed (reverted)');
    }
  } catch (error: any) {
    console.log('\n' + '!'.repeat(60));
    console.log('  TRANSACTION FAILED');
    console.log('!'.repeat(60));

    if (error.message?.includes('CALL_EXCEPTION') || error.code === 'CALL_EXCEPTION') {
      console.log('\nThe current guard BLOCKED the setGuard() call.');
      console.log('This means the Polymarket OperatorGuard does not allow changing/removing the guard.');
      console.log('\nOptions:');
      console.log('1. Claim via Polymarket Web UI: https://polymarket.com/profile');
      console.log('2. Check if the Safe has a module that can bypass the guard');
      console.log('3. Contact Polymarket support about withdrawing from guarded Safes');
      console.log('4. Create a new Safe without the restrictive guard');
    } else {
      console.log(`Error: ${error.message}`);
    }
  }

  console.log('\n' + '='.repeat(60) + '\n');
}

main().catch(console.error);