/**
 * Fund Operator and Safe from User EOA
 *
 * Distributes POL from User EOA:
 * - 25% (1 POL) → Operator (for gas)
 * - 75% (3 POL) → Swap to USDC.e and send to Safe
 *
 * Flow:
 * 1. Send 1 POL from User EOA to Operator
 * 2. Wrap 3 POL to WMATIC on User EOA
 * 3. Swap WMATIC to USDC.e on Uniswap V3
 * 4. Send USDC.e to Safe
 *
 * Usage:
 *   npx ts-node scripts/fund-operator-and-safe.ts <userEOA> <userPrivateKey> <totalPolAmount>
 */

import { ethers } from 'ethers';
import * as dotenv from 'dotenv';

dotenv.config();

const USDC_E = '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174';
const CTF_EXCHANGE = '0x4bFb41d5B3570DeFd03C39a9A4D8dE6Bd8B8982E';
const WMATIC = '0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270';
const UNISWAP_V3_ROUTER = '0xE592427A0AEce92De3Edee1F18E0157C05861564';
const UNISWAP_V3_QUOTER = '0x61fFE014bA17989E743c5F6cB21bF9697530B21e';

const ERC20_ABI = [
  'function balanceOf(address) view returns (uint256)',
  'function transfer(address to, uint256 amount) returns (bool)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function allowance(address owner, address spender) view returns (uint256)',
];

const WMATIC_ABI = [
  'function deposit() payable',
  'function withdraw(uint256) external',
  'function balanceOf(address) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function allowance(address owner, address spender) view returns (uint256)',
];

const SWAP_ROUTER_ABI = [
  'function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96)) external returns (uint256 amountOut)',
];

const QUOTER_ABI = [
  'function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96)) external returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)',
];

function getOperatorPrivateKey(userEOA: string): string {
  const masterKey = process.env.MASTER_OPERATOR_PRIVATE_KEY!;
  const normalizedAddress = ethers.getAddress(userEOA);
  return ethers.solidityPackedKeccak256(['string', 'address'], [masterKey, normalizedAddress]);
}

async function getSafeAddress(operatorAddress: string, provider: ethers.Provider): Promise<string> {
  const ctfExchange = new ethers.Contract(
    CTF_EXCHANGE,
    ['function getSafeAddress(address) view returns (address)'],
    provider
  );
  return await ctfExchange.getSafeAddress(operatorAddress);
}

async function fundOperatorAndSafe(
  userEOA: string,
  userPrivateKey: string,
  totalPolAmount: number
): Promise<void> {
  console.log('\n' + '='.repeat(60));
  console.log('  FUND OPERATOR AND SAFE FROM USER EOA');
  console.log('='.repeat(60));

  const provider = new ethers.JsonRpcProvider(process.env.POLYGON_RPC_URL!);
  const userWallet = new ethers.Wallet(userPrivateKey, provider);

  if (userWallet.address.toLowerCase() !== userEOA.toLowerCase()) {
    throw new Error('Private key does not match user EOA');
  }

  const operatorPrivateKey = getOperatorPrivateKey(userEOA);
  const operatorWallet = new ethers.Wallet(operatorPrivateKey, provider);
  const operatorAddress = operatorWallet.address;

  const safeAddress = await getSafeAddress(operatorAddress, provider);

  console.log(`\nUser EOA: ${userEOA}`);
  console.log(`Operator: ${operatorAddress}`);
  console.log(`Safe: ${safeAddress}`);
  console.log(`\nTotal POL to distribute: ${totalPolAmount} POL`);

  // Calculate distribution
  const totalPol = ethers.parseEther(totalPolAmount.toString());
  const polToOperator = totalPol / 4n; // 25%
  const polToSwap = (totalPol * 3n) / 4n; // 75%

  console.log(`\nDistribution:`);
  console.log(`  → Operator (25%): ${ethers.formatEther(polToOperator)} POL`);
  console.log(`  → Swap to USDC.e (75%): ${ethers.formatEther(polToSwap)} POL`);

  // Check initial balances
  console.log('\n' + '-'.repeat(60));
  console.log('INITIAL BALANCES');
  console.log('-'.repeat(60));

  const userPolBefore = await provider.getBalance(userEOA);
  const operatorPolBefore = await provider.getBalance(operatorAddress);

  const usdcE = new ethers.Contract(USDC_E, ERC20_ABI, provider);
  const safeUsdcEBefore = await usdcE.balanceOf(safeAddress);

  console.log(`\nUser EOA: ${ethers.formatEther(userPolBefore)} POL`);
  console.log(`Operator: ${ethers.formatEther(operatorPolBefore)} POL`);
  console.log(`Safe: $${(Number(safeUsdcEBefore) / 1e6).toFixed(6)} USDC.e`);

  // Verify user has enough POL
  if (userPolBefore < totalPol) {
    throw new Error(
      `Insufficient POL. Have ${ethers.formatEther(userPolBefore)}, need ${totalPolAmount}`
    );
  }

  // Step 1: Send POL to Operator
  console.log('\n' + '-'.repeat(60));
  console.log('STEP 1: Send POL to Operator');
  console.log('-'.repeat(60));

  const fundOperatorTx = await userWallet.sendTransaction({
    to: operatorAddress,
    value: polToOperator,
  });
  await fundOperatorTx.wait();

  console.log(`Sent ${ethers.formatEther(polToOperator)} POL to Operator`);
  console.log(`TX: ${fundOperatorTx.hash}`);

  // Step 2: Wrap POL to WMATIC
  console.log('\n' + '-'.repeat(60));
  console.log('STEP 2: Wrap POL to WMATIC');
  console.log('-'.repeat(60));

  const wmatic = new ethers.Contract(WMATIC, WMATIC_ABI, userWallet);
  const wrapTx = await wmatic.deposit({ value: polToSwap });
  await wrapTx.wait();

  console.log(`Wrapped ${ethers.formatEther(polToSwap)} POL to WMATIC`);
  console.log(`TX: ${wrapTx.hash}`);

  // Step 3: Get quote from Uniswap V3
  console.log('\n' + '-'.repeat(60));
  console.log('STEP 3: Get Uniswap V3 Quote');
  console.log('-'.repeat(60));

  const quoter = new ethers.Contract(UNISWAP_V3_QUOTER, QUOTER_ABI, provider);
  const fee = 500; // 0.05%

  const quoteParams = {
    tokenIn: WMATIC,
    tokenOut: USDC_E,
    amountIn: polToSwap,
    fee: fee,
    sqrtPriceLimitX96: 0,
  };

  const quoteResult = await quoter.quoteExactInputSingle.staticCall(quoteParams);
  const amountOutQuote = quoteResult[0];

  console.log(`Expected USDC.e output: $${(Number(amountOutQuote) / 1e6).toFixed(6)}`);
  console.log(`Rate: ${(Number(amountOutQuote) / 1e6 / Number(ethers.formatEther(polToSwap))).toFixed(6)} USDC.e per POL`);

  // Set minimum output with 1% slippage
  const slippageBps = 100;
  const amountOutMinimum = (amountOutQuote * BigInt(10000 - slippageBps)) / 10000n;
  console.log(`Minimum output (1% slippage): $${(Number(amountOutMinimum) / 1e6).toFixed(6)}`);

  // Step 4: Approve WMATIC to Uniswap Router
  console.log('\n' + '-'.repeat(60));
  console.log('STEP 4: Approve WMATIC to Uniswap Router');
  console.log('-'.repeat(60));

  const currentAllowance = await wmatic.allowance(userWallet.address, UNISWAP_V3_ROUTER);

  if (currentAllowance < polToSwap) {
    console.log('Approving WMATIC...');
    const approveTx = await wmatic.approve(UNISWAP_V3_ROUTER, ethers.MaxUint256);
    await approveTx.wait();
    console.log(`Approval TX: ${approveTx.hash}`);
  } else {
    console.log('Already approved');
  }

  // Step 5: Execute swap
  console.log('\n' + '-'.repeat(60));
  console.log('STEP 5: Swap WMATIC to USDC.e on Uniswap V3');
  console.log('-'.repeat(60));

  const swapRouter = new ethers.Contract(UNISWAP_V3_ROUTER, SWAP_ROUTER_ABI, userWallet);
  const deadline = Math.floor(Date.now() / 1000) + 600; // 10 minutes

  const swapParams = {
    tokenIn: WMATIC,
    tokenOut: USDC_E,
    fee: fee,
    recipient: userWallet.address,
    deadline: deadline,
    amountIn: polToSwap,
    amountOutMinimum: amountOutMinimum,
    sqrtPriceLimitX96: 0,
  };

  const swapTx = await swapRouter.exactInputSingle(swapParams);
  await swapTx.wait();

  console.log(`Swap TX: ${swapTx.hash}`);

  // Check USDC.e received
  const usdcEWithUser = new ethers.Contract(USDC_E, ERC20_ABI, userWallet);
  const usdcEBalance = await usdcEWithUser.balanceOf(userWallet.address);
  const usdcEBalanceFormatted = Number(usdcEBalance) / 1e6;

  console.log(`Received: $${usdcEBalanceFormatted.toFixed(6)} USDC.e`);

  // Step 6: Transfer USDC.e to Safe
  console.log('\n' + '-'.repeat(60));
  console.log('STEP 6: Transfer USDC.e to Safe');
  console.log('-'.repeat(60));

  const transferTx = await usdcEWithUser.transfer(safeAddress, usdcEBalance);
  await transferTx.wait();

  console.log(`Transferred $${usdcEBalanceFormatted.toFixed(6)} USDC.e to Safe`);
  console.log(`TX: ${transferTx.hash}`);

  // Final balances
  console.log('\n' + '='.repeat(60));
  console.log('FINAL BALANCES');
  console.log('='.repeat(60));

  const userPolAfter = await provider.getBalance(userEOA);
  const operatorPolAfter = await provider.getBalance(operatorAddress);
  const safeUsdcEAfter = await usdcE.balanceOf(safeAddress);

  console.log(`\nUser EOA: ${ethers.formatEther(userPolAfter)} POL`);
  console.log(`Operator: ${ethers.formatEther(operatorPolAfter)} POL`);
  console.log(`Safe: $${(Number(safeUsdcEAfter) / 1e6).toFixed(6)} USDC.e`);

  console.log(`\n✓ Successfully funded Operator with ${ethers.formatEther(polToOperator)} POL`);
  console.log(`✓ Successfully funded Safe with $${usdcEBalanceFormatted.toFixed(6)} USDC.e`);
  console.log(`✓ POL spent: ${totalPolAmount} POL (+ gas fees)`);
}

async function main() {
  const args = process.argv.slice(2);

  if (args.length < 3) {
    console.log('Usage:');
    console.log('  npx ts-node scripts/fund-operator-and-safe.ts <userEOA> <userPrivateKey> <totalPolAmount>');
    console.log('');
    console.log('Example:');
    console.log('  npx ts-node scripts/fund-operator-and-safe.ts 0xdc370... 0x827e... 4');
    console.log('');
    console.log('Distribution:');
    console.log('  - 25% of POL → Operator (for gas)');
    console.log('  - 75% of POL → Swapped to USDC.e and sent to Safe');
    process.exit(1);
  }

  const userEOA = args[0];
  const userPrivateKey = args[1];
  const totalPolAmount = parseFloat(args[2]);

  if (isNaN(totalPolAmount) || totalPolAmount <= 0) {
    throw new Error('Total POL amount must be a positive number');
  }

  await fundOperatorAndSafe(userEOA, userPrivateKey, totalPolAmount);
}

main().catch(console.error);