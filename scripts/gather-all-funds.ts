/**
 * Gather All Funds
 *
 * Consolidates all funds (USDC, USDC.e, POL) from Operator and Safe to User EOA,
 * then swaps all stablecoins to POL.
 *
 * Flow:
 * 1. Transfer all USDC.e from Operator to User EOA
 * 2. Transfer all USDC from Operator to User EOA
 * 3. Transfer all POL from Operator to User EOA (keeping minimum for gas)
 * 4. Withdraw all POL from Safe to User EOA
 * 5. Withdraw all USDC.e from Safe to User EOA
 * 6. Withdraw all USDC from Safe to User EOA
 * 7. Swap all USDC to POL on User EOA
 * 8. Swap all USDC.e to POL on User EOA
 *
 * Usage:
 *   npx ts-node scripts/gather-all-funds.ts <userEOA> <userPrivateKey>
 */

import { ethers } from 'ethers';
import * as dotenv from 'dotenv';

dotenv.config();

const USDC_NATIVE = '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359';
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

const WITHDRAWAL_MODULE_ABI = [
  'function withdraw(address token, uint256 amount)',
  'function withdrawNative(uint256 amount)',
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

async function swapToPolOnUniswap(
  wallet: ethers.Wallet,
  tokenIn: string,
  amountIn: bigint,
  provider: ethers.Provider
): Promise<string | null> {
  if (amountIn === 0n) {
    console.log('Amount is 0, skipping swap');
    return null;
  }

  console.log(`\nSwapping ${ethers.formatUnits(amountIn, 6)} to POL...`);

  const quoter = new ethers.Contract(UNISWAP_V3_QUOTER, QUOTER_ABI, provider);
  const swapRouter = new ethers.Contract(UNISWAP_V3_ROUTER, SWAP_ROUTER_ABI, wallet);

  // Fee tier: 500 = 0.05%
  const fee = 500;

  // Get quote
  const quoteParams = {
    tokenIn: tokenIn,
    tokenOut: WMATIC,
    amountIn: amountIn,
    fee: fee,
    sqrtPriceLimitX96: 0,
  };

  const quoteResult = await quoter.quoteExactInputSingle.staticCall(quoteParams);
  const amountOutQuote = quoteResult[0];

  console.log(`Expected POL output: ${ethers.formatEther(amountOutQuote)} POL`);

  // Set minimum output with 1% slippage
  const slippageBps = 100;
  const amountOutMinimum = (amountOutQuote * BigInt(10000 - slippageBps)) / 10000n;

  // Approve token
  const token = new ethers.Contract(tokenIn, ERC20_ABI, wallet);
  const currentAllowance = await token.allowance(wallet.address, UNISWAP_V3_ROUTER);

  if (currentAllowance < amountIn) {
    console.log('Approving token...');
    const approveTx = await token.approve(UNISWAP_V3_ROUTER, ethers.MaxUint256);
    await approveTx.wait();
    console.log(`Approval TX: ${approveTx.hash}`);
  }

  // Execute swap
  const deadline = Math.floor(Date.now() / 1000) + 600;

  const swapParams = {
    tokenIn: tokenIn,
    tokenOut: WMATIC,
    fee: fee,
    recipient: wallet.address,
    deadline: deadline,
    amountIn: amountIn,
    amountOutMinimum: amountOutMinimum,
    sqrtPriceLimitX96: 0,
  };

  const swapTx = await swapRouter.exactInputSingle(swapParams);
  await swapTx.wait();

  console.log(`Swap TX: ${swapTx.hash}`);
  console.log(`Received: ${ethers.formatEther(amountOutQuote)} WMATIC`);

  // Unwrap WMATIC to POL
  const wmatic = new ethers.Contract(WMATIC, WMATIC_ABI, wallet);
  const wmaticBalance = await wmatic.balanceOf(wallet.address);

  if (wmaticBalance > 0n) {
    console.log(`Unwrapping ${ethers.formatEther(wmaticBalance)} WMATIC to POL...`);
    const unwrapTx = await wmatic.withdraw(wmaticBalance);
    await unwrapTx.wait();
    console.log(`Unwrap TX: ${unwrapTx.hash}`);
  }

  return swapTx.hash;
}

async function gatherAllFunds(userEOA: string, userPrivateKey: string): Promise<void> {
  console.log('\n' + '='.repeat(60));
  console.log('  GATHER ALL FUNDS');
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

  const usdcNative = new ethers.Contract(USDC_NATIVE, ERC20_ABI, provider);
  const usdcE = new ethers.Contract(USDC_E, ERC20_ABI, provider);

  // Check initial balances
  console.log('\n' + '-'.repeat(60));
  console.log('INITIAL BALANCES');
  console.log('-'.repeat(60));

  const userPolBefore = await provider.getBalance(userEOA);
  const userUsdcBefore = await usdcNative.balanceOf(userEOA);
  const userUsdcEBefore = await usdcE.balanceOf(userEOA);

  const operatorPol = await provider.getBalance(operatorAddress);
  const operatorUsdc = await usdcNative.balanceOf(operatorAddress);
  const operatorUsdcE = await usdcE.balanceOf(operatorAddress);

  const safePol = await provider.getBalance(safeAddress);
  const safeUsdc = await usdcNative.balanceOf(safeAddress);
  const safeUsdcE = await usdcE.balanceOf(safeAddress);

  console.log(`\nUser EOA:`);
  console.log(`  POL: ${ethers.formatEther(userPolBefore)}`);
  console.log(`  USDC: $${(Number(userUsdcBefore) / 1e6).toFixed(6)}`);
  console.log(`  USDC.e: $${(Number(userUsdcEBefore) / 1e6).toFixed(6)}`);

  console.log(`\nOperator:`);
  console.log(`  POL: ${ethers.formatEther(operatorPol)}`);
  console.log(`  USDC: $${(Number(operatorUsdc) / 1e6).toFixed(6)}`);
  console.log(`  USDC.e: $${(Number(operatorUsdcE) / 1e6).toFixed(6)}`);

  console.log(`\nSafe:`);
  console.log(`  POL: ${ethers.formatEther(safePol)}`);
  console.log(`  USDC: $${(Number(safeUsdc) / 1e6).toFixed(6)}`);
  console.log(`  USDC.e: $${(Number(safeUsdcE) / 1e6).toFixed(6)}`);

  // Step 1: Transfer USDC.e from Operator to User EOA
  if (operatorUsdcE > 0n) {
    console.log('\n' + '-'.repeat(60));
    console.log('STEP 1: Transfer USDC.e from Operator to User EOA');
    console.log('-'.repeat(60));

    const usdcEWithOperator = new ethers.Contract(USDC_E, ERC20_ABI, operatorWallet);
    const transferTx = await usdcEWithOperator.transfer(userEOA, operatorUsdcE);
    await transferTx.wait();

    console.log(`Transferred $${(Number(operatorUsdcE) / 1e6).toFixed(6)} USDC.e`);
    console.log(`TX: ${transferTx.hash}`);
  } else {
    console.log('\nSkipping Step 1: No USDC.e in Operator');
  }

  // Step 2: Transfer USDC from Operator to User EOA (if any)
  if (operatorUsdc > 0n) {
    console.log('\n' + '-'.repeat(60));
    console.log('STEP 2: Transfer USDC from Operator to User EOA');
    console.log('-'.repeat(60));

    const usdcWithOperator = new ethers.Contract(USDC_NATIVE, ERC20_ABI, operatorWallet);
    const transferTx = await usdcWithOperator.transfer(userEOA, operatorUsdc);
    await transferTx.wait();

    console.log(`Transferred $${(Number(operatorUsdc) / 1e6).toFixed(6)} USDC`);
    console.log(`TX: ${transferTx.hash}`);
  } else {
    console.log('\nSkipping Step 2: No USDC in Operator');
  }

  // Step 3: Transfer POL from Operator to User EOA (keep 0.01 for gas)
  const minGasReserve = ethers.parseEther('0.01');
  if (operatorPol > minGasReserve) {
    console.log('\n' + '-'.repeat(60));
    console.log('STEP 3: Transfer POL from Operator to User EOA');
    console.log('-'.repeat(60));

    const polToTransfer = operatorPol - minGasReserve;
    const transferTx = await operatorWallet.sendTransaction({
      to: userEOA,
      value: polToTransfer,
    });
    await transferTx.wait();

    console.log(`Transferred ${ethers.formatEther(polToTransfer)} POL`);
    console.log(`Kept ${ethers.formatEther(minGasReserve)} POL for gas`);
    console.log(`TX: ${transferTx.hash}`);
  } else {
    console.log('\nSkipping Step 3: Operator POL below minimum gas reserve');
  }

  // Step 4: Withdraw all from Safe to User EOA
  const withdrawalModuleAddress = process.env.USER_WITHDRAWAL_MODULE!;

  if (safePol > 0n) {
    console.log('\n' + '-'.repeat(60));
    console.log('STEP 4: Withdraw POL from Safe to User EOA');
    console.log('-'.repeat(60));

    const withdrawalModule = new ethers.Contract(
      withdrawalModuleAddress,
      WITHDRAWAL_MODULE_ABI,
      userWallet
    );

    const withdrawTx = await withdrawalModule.withdrawNative(safePol);
    await withdrawTx.wait();

    console.log(`Withdrew ${ethers.formatEther(safePol)} POL from Safe`);
    console.log(`TX: ${withdrawTx.hash}`);
  } else {
    console.log('\nSkipping Step 4: No POL in Safe');
  }

  if (safeUsdcE > 0n) {
    console.log('\n' + '-'.repeat(60));
    console.log('STEP 5: Withdraw USDC.e from Safe to User EOA');
    console.log('-'.repeat(60));

    const withdrawalModule = new ethers.Contract(
      withdrawalModuleAddress,
      WITHDRAWAL_MODULE_ABI,
      userWallet
    );

    const withdrawTx = await withdrawalModule.withdraw(USDC_E, safeUsdcE);
    await withdrawTx.wait();

    console.log(`Withdrew $${(Number(safeUsdcE) / 1e6).toFixed(6)} USDC.e from Safe`);
    console.log(`TX: ${withdrawTx.hash}`);
  } else {
    console.log('\nSkipping Step 5: No USDC.e in Safe');
  }

  if (safeUsdc > 0n) {
    console.log('\n' + '-'.repeat(60));
    console.log('STEP 6: Withdraw USDC from Safe to User EOA');
    console.log('-'.repeat(60));

    const withdrawalModule = new ethers.Contract(
      withdrawalModuleAddress,
      WITHDRAWAL_MODULE_ABI,
      userWallet
    );

    const withdrawTx = await withdrawalModule.withdraw(USDC_NATIVE, safeUsdc);
    await withdrawTx.wait();

    console.log(`Withdrew $${(Number(safeUsdc) / 1e6).toFixed(6)} USDC from Safe`);
    console.log(`TX: ${withdrawTx.hash}`);
  } else {
    console.log('\nSkipping Step 6: No USDC in Safe');
  }

  // Step 7: Swap all USDC to POL on User EOA
  const finalUserUsdc = await usdcNative.balanceOf(userEOA);
  if (finalUserUsdc > 0n) {
    console.log('\n' + '-'.repeat(60));
    console.log('STEP 7: Swap USDC to POL on User EOA');
    console.log('-'.repeat(60));

    await swapToPolOnUniswap(userWallet, USDC_NATIVE, finalUserUsdc, provider);
  } else {
    console.log('\nSkipping Step 7: No USDC to swap');
  }

  // Step 8: Swap all USDC.e to POL on User EOA
  const finalUserUsdcE = await usdcE.balanceOf(userEOA);
  if (finalUserUsdcE > 0n) {
    console.log('\n' + '-'.repeat(60));
    console.log('STEP 8: Swap USDC.e to POL on User EOA');
    console.log('-'.repeat(60));

    await swapToPolOnUniswap(userWallet, USDC_E, finalUserUsdcE, provider);
  } else {
    console.log('\nSkipping Step 8: No USDC.e to swap');
  }

  // Final balances
  console.log('\n' + '='.repeat(60));
  console.log('FINAL BALANCES');
  console.log('='.repeat(60));

  const userPolAfter = await provider.getBalance(userEOA);
  const userUsdcAfter = await usdcNative.balanceOf(userEOA);
  const userUsdcEAfter = await usdcE.balanceOf(userEOA);

  const operatorPolAfter = await provider.getBalance(operatorAddress);
  const operatorUsdcAfter = await usdcNative.balanceOf(operatorAddress);
  const operatorUsdcEAfter = await usdcE.balanceOf(operatorAddress);

  const safePolAfter = await provider.getBalance(safeAddress);
  const safeUsdcAfter = await usdcNative.balanceOf(safeAddress);
  const safeUsdcEAfter = await usdcE.balanceOf(safeAddress);

  console.log(`\nUser EOA:`);
  console.log(`  POL: ${ethers.formatEther(userPolAfter)}`);
  console.log(`  USDC: $${(Number(userUsdcAfter) / 1e6).toFixed(6)}`);
  console.log(`  USDC.e: $${(Number(userUsdcEAfter) / 1e6).toFixed(6)}`);

  console.log(`\nOperator:`);
  console.log(`  POL: ${ethers.formatEther(operatorPolAfter)}`);
  console.log(`  USDC: $${(Number(operatorUsdcAfter) / 1e6).toFixed(6)}`);
  console.log(`  USDC.e: $${(Number(operatorUsdcEAfter) / 1e6).toFixed(6)}`);

  console.log(`\nSafe:`);
  console.log(`  POL: ${ethers.formatEther(safePolAfter)}`);
  console.log(`  USDC: $${(Number(safeUsdcAfter) / 1e6).toFixed(6)}`);
  console.log(`  USDC.e: $${(Number(safeUsdcEAfter) / 1e6).toFixed(6)}`);

  console.log(`\nPOL gained: ${ethers.formatEther(userPolAfter - userPolBefore)} POL`);
}

async function main() {
  const args = process.argv.slice(2);

  if (args.length < 2) {
    console.log('Usage:');
    console.log('  npx ts-node scripts/gather-all-funds.ts <userEOA> <userPrivateKey>');
    console.log('');
    console.log('Example:');
    console.log('  npx ts-node scripts/gather-all-funds.ts 0xbdf3... 0x1234...');
    process.exit(1);
  }

  const userEOA = args[0];
  const userPrivateKey = args[1];

  await gatherAllFunds(userEOA, userPrivateKey);
}

main().catch(console.error);
