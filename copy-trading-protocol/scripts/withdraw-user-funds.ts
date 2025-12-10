/**
 * Withdraw User Funds
 *
 * Allows a user to withdraw USDC.e from their Safe to their EOA
 * using the UserWithdrawalModule.
 *
 * Usage:
 *   USER_EOA_PRIVATE_KEY=0x... npx ts-node scripts/withdraw-user-funds.ts [amount]
 *   - If amount is provided, withdraws that amount
 *   - If no amount, withdraws all available USDC
 *
 * Note: Set USER_EOA_PRIVATE_KEY environment variable to the User 1 EOA private key
 */

import { ethers } from 'ethers';
import * as dotenv from 'dotenv';

dotenv.config();

// Contract addresses
const USDC_ADDRESS = '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174';
const USER_WITHDRAWAL_MODULE = '0x9C4d41503aCbF6433f7D73a1507FDF8845Be4e49';

// User 1 details
const USER_1 = {
  name: 'User 1',
  userEOA: '0xdc370B2066417dEEA8B086af24967262725f15Fd',
  safeAddress: '0x86C9102B5E312F7BAEFe435fcE588Cc826dBB436',
};

// ABI for UserWithdrawalModule
const WITHDRAWAL_MODULE_ABI = [
  'function withdrawToken(address safe, address token, uint256 amount) external',
  'function withdrawAllTokens(address safe, address token) external',
  'function isAuthorized(address safe, address user) external view returns (bool)',
  'function getAuthorizedUser(address safe) external view returns (address)',
];

// ABI for USDC (ERC20)
const ERC20_ABI = [
  'function balanceOf(address account) external view returns (uint256)',
  'function decimals() external view returns (uint8)',
];

async function main() {
  console.log('\n╔══════════════════════════════════════════════════════════════╗');
  console.log('║  Withdraw User Funds                                         ║');
  console.log('╚══════════════════════════════════════════════════════════════╝\n');

  // Check environment
  if (!process.env.POLYGON_RPC_URL) {
    throw new Error('POLYGON_RPC_URL not set in .env');
  }

  // For this script, we need the User EOA private key
  // Can be set via USER_EOA_PRIVATE_KEY env var or fallback to PRIVATE_KEY
  const userPrivateKey = process.env.USER_EOA_PRIVATE_KEY || process.env.PRIVATE_KEY;

  if (!userPrivateKey) {
    throw new Error(
      'No private key found!\n' +
      '  Set USER_EOA_PRIVATE_KEY environment variable with User 1 EOA private key\n' +
      '  Example: USER_EOA_PRIVATE_KEY=0x... npx ts-node scripts/withdraw-user-funds.ts'
    );
  }

  // Setup provider and wallet
  const provider = new ethers.JsonRpcProvider(process.env.POLYGON_RPC_URL);
  const userWallet = new ethers.Wallet(userPrivateKey, provider);

  console.log('User Details:');
  console.log('  Name:', USER_1.name);
  console.log('  EOA:', userWallet.address);
  console.log('  Safe:', USER_1.safeAddress);
  console.log('  Withdrawal Module:', USER_WITHDRAWAL_MODULE);
  console.log('');

  // Verify the wallet address matches User 1 EOA
  if (userWallet.address.toLowerCase() !== USER_1.userEOA.toLowerCase()) {
    console.warn(
      `⚠️  WARNING: Wallet address mismatch!\n` +
        `  Expected User 1 EOA: ${USER_1.userEOA}\n` +
        `  Got: ${userWallet.address}\n`
    );

    // Allow withdrawal for any user (just update the user details)
    console.log('  Continuing with provided wallet address...\n');
    USER_1.userEOA = userWallet.address;

    // We still need to find the Safe address for this user
    // For now, we'll still use the hardcoded Safe address
    console.log(`  Note: Using Safe address ${USER_1.safeAddress}`);
    console.log(`  Make sure this Safe is authorized for ${userWallet.address}\n`);
  }

  // Connect to contracts
  const withdrawalModule = new ethers.Contract(
    USER_WITHDRAWAL_MODULE,
    WITHDRAWAL_MODULE_ABI,
    userWallet
  );

  const usdc = new ethers.Contract(USDC_ADDRESS, ERC20_ABI, provider);

  // Step 1: Check authorization
  console.log('Step 1: Checking authorization...');
  const isAuthorized = await withdrawalModule.isAuthorized(
    USER_1.safeAddress,
    userWallet.address
  );

  if (!isAuthorized) {
    const authorizedUser = await withdrawalModule.getAuthorizedUser(USER_1.safeAddress);
    throw new Error(
      `User not authorized for this Safe!\n` +
        `  Authorized user: ${authorizedUser}\n` +
        `  Your address: ${userWallet.address}`
    );
  }
  console.log('  ✅ User is authorized for this Safe\n');

  // Step 2: Check USDC balance in Safe
  console.log('Step 2: Checking USDC balance in Safe...');
  const safeBalance = await usdc.balanceOf(USER_1.safeAddress);
  const safeBalanceFormatted = ethers.formatUnits(safeBalance, 6);

  console.log(`  Safe USDC Balance: ${safeBalanceFormatted} USDC`);

  if (safeBalance === 0n) {
    console.log('  ❌ No USDC available to withdraw');
    return;
  }
  console.log('  ✅ USDC available for withdrawal\n');

  // Step 3: Check EOA balance before withdrawal
  console.log('Step 3: Checking User EOA balance before withdrawal...');
  const eoaBalanceBefore = await usdc.balanceOf(userWallet.address);
  const eoaBalanceBeforeFormatted = ethers.formatUnits(eoaBalanceBefore, 6);
  console.log(`  EOA USDC Balance: ${eoaBalanceBeforeFormatted} USDC\n`);

  // Step 4: Determine withdrawal amount
  const amountArg = process.argv[2];
  let withdrawalAmount: bigint;
  let withdrawAll = false;

  if (amountArg) {
    // Parse the amount from command line (in USDC units)
    const amountRequested = parseFloat(amountArg);
    withdrawalAmount = ethers.parseUnits(amountRequested.toString(), 6);

    if (withdrawalAmount > safeBalance) {
      throw new Error(
        `Insufficient balance!\n` +
          `  Requested: ${amountRequested} USDC\n` +
          `  Available: ${safeBalanceFormatted} USDC`
      );
    }

    console.log(`Step 4: Withdrawing ${amountRequested} USDC...`);
  } else {
    // Withdraw all
    withdrawalAmount = safeBalance;
    withdrawAll = true;
    console.log(`Step 4: Withdrawing ALL USDC (${safeBalanceFormatted} USDC)...`);
  }

  // Step 5: Execute withdrawal
  try {
    let tx;

    if (withdrawAll) {
      console.log('  Calling withdrawAllTokens()...');
      tx = await withdrawalModule.withdrawAllTokens(USER_1.safeAddress, USDC_ADDRESS);
    } else {
      console.log('  Calling withdrawToken()...');
      tx = await withdrawalModule.withdrawToken(
        USER_1.safeAddress,
        USDC_ADDRESS,
        withdrawalAmount
      );
    }

    console.log(`  Transaction sent: ${tx.hash}`);
    console.log('  Waiting for confirmation...');

    const receipt = await tx.wait();
    console.log(`  ✅ Transaction confirmed in block ${receipt.blockNumber}`);
    console.log(`  Gas used: ${receipt.gasUsed.toString()}\n`);
  } catch (error: any) {
    console.error('  ❌ Transaction failed:');
    console.error('  ', error.message);

    if (error.data) {
      console.error('  Error data:', error.data);
    }

    throw error;
  }

  // Step 6: Verify balances after withdrawal
  console.log('Step 5: Verifying balances after withdrawal...');

  const safeBalanceAfter = await usdc.balanceOf(USER_1.safeAddress);
  const safeBalanceAfterFormatted = ethers.formatUnits(safeBalanceAfter, 6);

  const eoaBalanceAfter = await usdc.balanceOf(userWallet.address);
  const eoaBalanceAfterFormatted = ethers.formatUnits(eoaBalanceAfter, 6);

  const withdrawn = eoaBalanceAfter - eoaBalanceBefore;
  const withdrawnFormatted = ethers.formatUnits(withdrawn, 6);

  console.log('  Safe USDC Balance (After):', safeBalanceAfterFormatted, 'USDC');
  console.log('  EOA USDC Balance (After):', eoaBalanceAfterFormatted, 'USDC');
  console.log('  Amount Withdrawn:', withdrawnFormatted, 'USDC');

  console.log('\n' + '═'.repeat(60));
  console.log('✅ Withdrawal completed successfully!');
  console.log('═'.repeat(60) + '\n');
}

main().catch((error) => {
  console.error('\n❌ Error:', error.message);
  process.exit(1);
});