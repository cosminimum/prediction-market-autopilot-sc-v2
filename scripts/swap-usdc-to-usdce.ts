/**
 * Swap USDC to USDC.e on Uniswap V3 (Polygon)
 *
 * Swaps native USDC to bridged USDC.e via Uniswap V3 pool for a user's Safe.
 * This is needed because Polymarket only accepts USDC.e (bridged USDC).
 *
 * Usage:
 *   npx ts-node scripts/swap-usdc-to-usdce.ts <userEOA> <amount>
 *   npx ts-node scripts/swap-usdc-to-usdce.ts 0xbdf3... 100
 *   npx ts-node scripts/swap-usdc-to-usdce.ts --all
 */

import { ethers } from 'ethers';
import * as fs from 'fs';
import * as dotenv from 'dotenv';

dotenv.config();

// Token addresses on Polygon
const USDC_NATIVE = '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359'; // Native USDC (6 decimals)
const USDC_E = '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174'; // Bridged USDC.e (6 decimals)
const CTF_EXCHANGE = '0x4bFb41d5B3570DeFd03C39a9A4D8dE6Bd8B8982E';

// Uniswap V3 addresses on Polygon
const UNISWAP_V3_ROUTER = '0xE592427A0AEce92De3Edee1F18E0157C05861564'; // SwapRouter
const UNISWAP_V3_QUOTER = '0x61fFE014bA17989E743c5F6cB21bF9697530B21e'; // QuoterV2 (correct address for Polygon)

const SAFE_ABI = [
  'function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) returns (bool)',
  'function nonce() view returns (uint256)',
  'function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 _nonce) view returns (bytes32)',
];

const ERC20_ABI = [
  'function balanceOf(address) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function decimals() view returns (uint8)',
];

// Uniswap V3 SwapRouter ABI (only what we need)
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

async function executeSafeTransaction(
  safe: ethers.Contract,
  operatorWallet: ethers.Wallet,
  to: string,
  data: string,
  value: bigint = 0n
): Promise<string> {
  const nonce = await safe.nonce();
  const txHash = await safe.getTransactionHash(
    to,
    value,
    data,
    0,
    0,
    0,
    0,
    ethers.ZeroAddress,
    ethers.ZeroAddress,
    nonce
  );

  const signature = await operatorWallet.signMessage(ethers.getBytes(txHash));
  const sigBytes = ethers.getBytes(signature);
  sigBytes[64] += 4; // eth_sign adjustment
  const adjustedSignature = ethers.hexlify(sigBytes);

  const tx = await safe.execTransaction(
    to,
    value,
    data,
    0,
    0,
    0,
    0,
    ethers.ZeroAddress,
    ethers.ZeroAddress,
    adjustedSignature,
    { gasLimit: 300000 }
  );
  await tx.wait();
  return tx.hash;
}

interface SwapResult {
  success: boolean;
  txHash?: string;
  amountIn?: number;
  amountOut?: number;
  error?: string;
}

async function swapUSDCtoUSDCe(userEOA: string, amountUSDC: number): Promise<SwapResult> {
  console.log('\n' + '='.repeat(60));
  console.log('  SWAP USDC → USDC.e');
  console.log('='.repeat(60));

  const provider = new ethers.JsonRpcProvider(process.env.POLYGON_RPC_URL!);
  const operatorPrivateKey = getOperatorPrivateKey(userEOA);
  const operatorWallet = new ethers.Wallet(operatorPrivateKey, provider);
  const safeAddress = await getSafeAddress(operatorWallet.address, provider);

  console.log(`\nUser EOA: ${userEOA}`);
  console.log(`Operator: ${operatorWallet.address}`);
  console.log(`Safe: ${safeAddress}`);

  const safe = new ethers.Contract(safeAddress, SAFE_ABI, operatorWallet);
  const usdcNative = new ethers.Contract(USDC_NATIVE, ERC20_ABI, provider);
  const usdcE = new ethers.Contract(USDC_E, ERC20_ABI, provider);

  // Check balances
  const usdcBalance = await usdcNative.balanceOf(safeAddress);
  const usdcEBalanceBefore = await usdcE.balanceOf(safeAddress);

  console.log(`\nUSDC Balance: $${(Number(usdcBalance) / 1e6).toFixed(6)}`);
  console.log(`USDC.e Balance (before): $${(Number(usdcEBalanceBefore) / 1e6).toFixed(6)}`);

  // Determine amount to swap
  let amountIn: bigint;
  if (amountUSDC === -1) {
    // Swap all USDC
    amountIn = usdcBalance;
    console.log(`\nSwapping ALL USDC: $${(Number(amountIn) / 1e6).toFixed(6)}`);
  } else {
    amountIn = BigInt(Math.floor(amountUSDC * 1e6));
    console.log(`\nSwapping: $${amountUSDC}`);
  }

  if (amountIn === 0n) {
    return {
      success: false,
      error: 'No USDC to swap',
    };
  }

  if (usdcBalance < amountIn) {
    return {
      success: false,
      error: `Insufficient USDC. Have $${(Number(usdcBalance) / 1e6).toFixed(2)}, need $${(Number(amountIn) / 1e6).toFixed(2)}`,
    };
  }

  try {
    // Step 1: Get quote from Uniswap V3 Quoter
    console.log('\n--- Getting Quote from Uniswap V3 ---');
    const quoter = new ethers.Contract(UNISWAP_V3_QUOTER, QUOTER_ABI, provider);

    // Fee tier: 100 = 0.01%, 500 = 0.05%, 3000 = 0.3%, 10000 = 1%
    // USDC/USDC.e typically uses 100 (0.01%) pool
    const fee = 100;

    const quoteParams = {
      tokenIn: USDC_NATIVE,
      tokenOut: USDC_E,
      amountIn: amountIn,
      fee: fee,
      sqrtPriceLimitX96: 0, // No price limit
    };

    const quoteResult = await quoter.quoteExactInputSingle.staticCall(quoteParams);
    const amountOutQuote = quoteResult[0]; // First element is amountOut

    console.log(`Expected output: $${(Number(amountOutQuote) / 1e6).toFixed(6)} USDC.e`);
    console.log(`Rate: ${(Number(amountOutQuote) / Number(amountIn)).toFixed(6)}`);

    // Set minimum output with 0.5% slippage
    const slippageBps = 50; // 0.5%
    const amountOutMinimum = (amountOutQuote * BigInt(10000 - slippageBps)) / 10000n;

    console.log(`Minimum output (0.5% slippage): $${(Number(amountOutMinimum) / 1e6).toFixed(6)}`);

    // Step 2: Approve USDC to Uniswap Router
    console.log('\n--- Approving USDC to Uniswap Router ---');
    const currentAllowance = await usdcNative.allowance(safeAddress, UNISWAP_V3_ROUTER);

    if (currentAllowance < amountIn) {
      console.log('Approving USDC...');
      const approveData = usdcNative.interface.encodeFunctionData('approve', [
        UNISWAP_V3_ROUTER,
        ethers.MaxUint256,
      ]);
      const approveTx = await executeSafeTransaction(safe, operatorWallet, USDC_NATIVE, approveData);
      console.log(`Approval TX: ${approveTx}`);
    } else {
      console.log('Already approved');
    }

    // Step 3: Execute swap
    console.log('\n--- Executing Swap ---');
    const swapRouter = new ethers.Contract(UNISWAP_V3_ROUTER, SWAP_ROUTER_ABI, provider);

    const deadline = Math.floor(Date.now() / 1000) + 600; // 10 minutes from now

    const swapParams = {
      tokenIn: USDC_NATIVE,
      tokenOut: USDC_E,
      fee: fee,
      recipient: safeAddress,
      deadline: deadline,
      amountIn: amountIn,
      amountOutMinimum: amountOutMinimum,
      sqrtPriceLimitX96: 0,
    };

    const swapData = swapRouter.interface.encodeFunctionData('exactInputSingle', [swapParams]);
    const swapTx = await executeSafeTransaction(safe, operatorWallet, UNISWAP_V3_ROUTER, swapData);

    console.log(`Swap TX: ${swapTx}`);

    // Check final balances
    const usdcBalanceAfter = await usdcNative.balanceOf(safeAddress);
    const usdcEBalanceAfter = await usdcE.balanceOf(safeAddress);

    const usdcSpent = Number(usdcBalance - usdcBalanceAfter) / 1e6;
    const usdcEReceived = Number(usdcEBalanceAfter - usdcEBalanceBefore) / 1e6;

    console.log(`\n--- Final Balances ---`);
    console.log(`USDC: $${(Number(usdcBalanceAfter) / 1e6).toFixed(6)}`);
    console.log(`USDC.e: $${(Number(usdcEBalanceAfter) / 1e6).toFixed(6)}`);
    console.log(`\nSwapped: $${usdcSpent.toFixed(6)} USDC → $${usdcEReceived.toFixed(6)} USDC.e`);
    console.log(`Effective rate: ${(usdcEReceived / usdcSpent).toFixed(6)}`);

    console.log(`\nView on Polygonscan: https://polygonscan.com/tx/${swapTx}`);

    return {
      success: true,
      txHash: swapTx,
      amountIn: usdcSpent,
      amountOut: usdcEReceived,
    };
  } catch (error: any) {
    console.error(`\nError: ${error.message}`);
    return {
      success: false,
      error: error.message,
    };
  }
}

async function swapAllUsers(): Promise<void> {
  const deploymentsDir = '.deployments';
  if (!fs.existsSync(deploymentsDir)) {
    throw new Error('No .deployments directory found');
  }

  const files = fs.readdirSync(deploymentsDir);
  const results: Array<{ user: string; result: SwapResult }> = [];

  for (const file of files) {
    if (!file.endsWith('.json')) continue;

    const data = JSON.parse(fs.readFileSync(`${deploymentsDir}/${file}`, 'utf-8'));
    console.log(`\n${'='.repeat(60)}`);
    console.log(`Processing ${data.name || file}`);
    console.log('='.repeat(60));

    const result = await swapUSDCtoUSDCe(data.userEOA, -1); // -1 means swap all
    results.push({ user: data.name || file, result });
  }

  console.log('\n' + '='.repeat(60));
  console.log('  SUMMARY');
  console.log('='.repeat(60));

  let totalSwapped = 0;
  let successCount = 0;

  for (const { user, result } of results) {
    if (result.success) {
      successCount++;
      totalSwapped += result.amountOut || 0;
      console.log(`\n${user}: SUCCESS`);
      console.log(`  Swapped: $${result.amountIn?.toFixed(6)} → $${result.amountOut?.toFixed(6)}`);
      console.log(`  TX: ${result.txHash}`);
    } else {
      console.log(`\n${user}: FAILED`);
      console.log(`  Error: ${result.error}`);
    }
  }

  console.log('\n' + '-'.repeat(60));
  console.log(`Total successful: ${successCount}/${results.length}`);
  console.log(`Total USDC.e received: $${totalSwapped.toFixed(6)}`);
}

async function main() {
  const args = process.argv.slice(2);

  if (args.length === 0) {
    console.log('Usage:');
    console.log('  Swap for single user:');
    console.log('    npx ts-node scripts/swap-usdc-to-usdce.ts <userEOA> <amount>');
    console.log('    npx ts-node scripts/swap-usdc-to-usdce.ts <userEOA> --all');
    console.log('');
    console.log('  Swap for all users:');
    console.log('    npx ts-node scripts/swap-usdc-to-usdce.ts --all');
    console.log('');
    console.log('Examples:');
    console.log('  npx ts-node scripts/swap-usdc-to-usdce.ts 0xbdf3... 100');
    console.log('  npx ts-node scripts/swap-usdc-to-usdce.ts 0xbdf3... --all');
    console.log('  npx ts-node scripts/swap-usdc-to-usdce.ts --all');
    process.exit(1);
  }

  if (args[0] === '--all') {
    await swapAllUsers();
  } else {
    const userEOA = args[0];
    const amountArg = args[1] || '--all';

    let amount: number;
    if (amountArg === '--all') {
      amount = -1; // Special value meaning swap all
    } else {
      amount = parseFloat(amountArg);
      if (isNaN(amount) || amount <= 0) {
        throw new Error('Amount must be a positive number or --all');
      }
    }

    const result = await swapUSDCtoUSDCe(userEOA, amount);

    console.log('\n' + '='.repeat(60));
    console.log('  RESULT');
    console.log('='.repeat(60));

    if (result.success) {
      console.log('Status: SUCCESS');
      console.log(`USDC spent: $${result.amountIn?.toFixed(6)}`);
      console.log(`USDC.e received: $${result.amountOut?.toFixed(6)}`);
      console.log(`TX: https://polygonscan.com/tx/${result.txHash}`);
    } else {
      console.log('Status: FAILED');
      console.log(`Error: ${result.error}`);
    }
  }

  console.log('\n' + '='.repeat(60) + '\n');
}

main().catch(console.error);