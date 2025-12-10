/**
 * Swap POL to USDC.e on Uniswap V3 (Polygon)
 *
 * Complete flow for funding operator and Safe with POL:
 * 1. User sends POL to Operator
 * 2. Operator keeps 5% POL for gas
 * 3. Operator swaps 95% POL to USDC.e
 * 4. Operator sends USDC.e to Safe
 *
 * Usage:
 *   Full flow (User -> Operator -> Swap -> Safe):
 *     npx ts-node scripts/swap-pol-to-usdce.ts <userPrivateKey> <polAmount>
 *
 *   Just swap (existing operator balance):
 *     npx ts-node scripts/swap-pol-to-usdce.ts --operator <userEOA> <polAmount>
 */

import { ethers } from 'ethers';
import * as dotenv from 'dotenv';

dotenv.config();

// Token addresses on Polygon
const WMATIC = '0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270'; // Wrapped POL (formerly WMATIC)
const USDC_E = '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174'; // Bridged USDC.e (6 decimals)
const CTF_EXCHANGE = '0x4bFb41d5B3570DeFd03C39a9A4D8dE6Bd8B8982E';

// Uniswap V3 addresses on Polygon
const UNISWAP_V3_ROUTER = '0xE592427A0AEce92De3Edee1F18E0157C05861564'; // SwapRouter
const UNISWAP_V3_QUOTER = '0x61fFE014bA17989E743c5F6cB21bF9697530B21e'; // QuoterV2

const ERC20_ABI = [
  'function balanceOf(address) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function decimals() view returns (uint8)',
];

// Uniswap V3 SwapRouter ABI
const SWAP_ROUTER_ABI = [
  'function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96)) external payable returns (uint256 amountOut)',
];

const QUOTER_ABI = [
  'function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96)) external returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)',
];

const WMATIC_ABI = [
  'function deposit() payable',
  'function withdraw(uint256) external',
  'function balanceOf(address) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function allowance(address owner, address spender) view returns (uint256)',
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

interface SwapResult {
  success: boolean;
  txHash?: string;
  polSpent?: number;
  usdcEReceived?: number;
  error?: string;
}

interface CompleteFlowResult {
  success: boolean;
  userEOA: string;
  operatorAddress: string;
  safeAddress: string;
  polSent?: number;
  polKeptForGas?: number;
  polSwapped?: number;
  usdcEReceived?: number;
  usdcESentToSafe?: number;
  fundingTxHash?: string;
  swapTxHash?: string;
  transferTxHash?: string;
  error?: string;
}

/**
 * Complete flow: User sends POL to Operator, Operator keeps 5% for gas,
 * swaps 95% to USDC.e, and sends USDC.e to Safe
 */
async function completeFlow(userPrivateKey: string, polAmount: number): Promise<CompleteFlowResult> {
  console.log('\n' + '='.repeat(60));
  console.log('  COMPLETE FLOW: USER → OPERATOR → SWAP → SAFE');
  console.log('='.repeat(60));

  const provider = new ethers.JsonRpcProvider(process.env.POLYGON_RPC_URL!);
  const userWallet = new ethers.Wallet(userPrivateKey, provider);
  const userEOA = userWallet.address;

  console.log(`\nUser EOA: ${userEOA}`);

  // Derive operator
  const operatorPrivateKey = getOperatorPrivateKey(userEOA);
  const operatorWallet = new ethers.Wallet(operatorPrivateKey, provider);
  const operatorAddress = operatorWallet.address;

  console.log(`Operator: ${operatorAddress}`);

  // Get Safe address
  const safeAddress = await getSafeAddress(operatorAddress, provider);
  console.log(`Safe: ${safeAddress}`);

  try {
    // Step 1: User sends POL to Operator
    console.log('\n' + '-'.repeat(60));
    console.log('STEP 1: User sends POL to Operator');
    console.log('-'.repeat(60));

    const userPolBalance = await provider.getBalance(userEOA);
    const polToSend = ethers.parseEther(polAmount.toString());

    console.log(`User POL balance: ${ethers.formatEther(userPolBalance)} POL`);
    console.log(`Sending: ${polAmount} POL`);

    if (userPolBalance < polToSend) {
      return {
        success: false,
        userEOA,
        operatorAddress,
        safeAddress,
        error: `Insufficient POL. Have ${ethers.formatEther(userPolBalance)}, need ${polAmount}`,
      };
    }

    // Keep some POL for gas on user side (0.05 POL)
    const userGasReserve = ethers.parseEther('0.05');
    if (userPolBalance - polToSend < userGasReserve) {
      return {
        success: false,
        userEOA,
        operatorAddress,
        safeAddress,
        error: `Not enough POL left for gas. Need to keep at least 0.05 POL for gas fees.`,
      };
    }

    const fundingTx = await userWallet.sendTransaction({
      to: operatorAddress,
      value: polToSend,
    });
    await fundingTx.wait();

    console.log(`Sent ${polAmount} POL to operator`);
    console.log(`TX: ${fundingTx.hash}`);

    // Step 2: Operator keeps 5% for gas, swaps 95%
    console.log('\n' + '-'.repeat(60));
    console.log('STEP 2: Operator keeps 5% for gas, swaps 95% to USDC.e');
    console.log('-'.repeat(60));

    const operatorPolBalance = await provider.getBalance(operatorAddress);
    console.log(`Operator POL balance: ${ethers.formatEther(operatorPolBalance)} POL`);

    // Keep 5% for gas
    const gasReservePercentage = 5;
    const polToSwap = (polToSend * BigInt(100 - gasReservePercentage)) / 100n;
    const polKeptForGas = polToSend - polToSwap;

    console.log(`Keeping for gas (5%): ${ethers.formatEther(polKeptForGas)} POL`);
    console.log(`Swapping (95%): ${ethers.formatEther(polToSwap)} POL`);

    // Execute swap
    const swapResult = await swapPOLtoUSDCe(operatorPrivateKey, Number(ethers.formatEther(polToSwap)));

    if (!swapResult.success) {
      return {
        success: false,
        userEOA,
        operatorAddress,
        safeAddress,
        polSent: polAmount,
        fundingTxHash: fundingTx.hash,
        error: `Swap failed: ${swapResult.error}`,
      };
    }

    // Step 3: Transfer USDC.e to Safe
    console.log('\n' + '-'.repeat(60));
    console.log('STEP 3: Transfer USDC.e to Safe');
    console.log('-'.repeat(60));

    const usdcE = new ethers.Contract(USDC_E, ERC20_ABI, operatorWallet);
    const usdcEBalance = await usdcE.balanceOf(operatorAddress);
    const usdcEBalanceFormatted = Number(usdcEBalance) / 1e6;

    console.log(`Operator USDC.e balance: $${usdcEBalanceFormatted.toFixed(6)}`);
    console.log(`Transferring to Safe: ${safeAddress}`);

    const transferTx = await usdcE.transfer(safeAddress, usdcEBalance);
    await transferTx.wait();

    console.log(`Transferred $${usdcEBalanceFormatted.toFixed(6)} USDC.e to Safe`);
    console.log(`TX: ${transferTx.hash}`);

    // Final balances
    console.log('\n' + '-'.repeat(60));
    console.log('FINAL BALANCES');
    console.log('-'.repeat(60));

    const finalOperatorPol = await provider.getBalance(operatorAddress);
    const finalSafeUsdc = await usdcE.balanceOf(safeAddress);

    console.log(`Operator POL: ${ethers.formatEther(finalOperatorPol)} POL`);
    console.log(`Safe USDC.e: $${(Number(finalSafeUsdc) / 1e6).toFixed(6)}`);

    return {
      success: true,
      userEOA,
      operatorAddress,
      safeAddress,
      polSent: polAmount,
      polKeptForGas: Number(ethers.formatEther(polKeptForGas)),
      polSwapped: swapResult.polSpent,
      usdcEReceived: swapResult.usdcEReceived,
      usdcESentToSafe: usdcEBalanceFormatted,
      fundingTxHash: fundingTx.hash,
      swapTxHash: swapResult.txHash,
      transferTxHash: transferTx.hash,
    };
  } catch (error: any) {
    console.error(`\nError: ${error.message}`);
    return {
      success: false,
      userEOA,
      operatorAddress,
      safeAddress,
      error: error.message,
    };
  }
}

async function swapPOLtoUSDCe(privateKey: string, polAmount: number): Promise<SwapResult> {
  console.log('\n' + '='.repeat(60));
  console.log('  SWAP POL → USDC.e');
  console.log('='.repeat(60));

  const provider = new ethers.JsonRpcProvider(process.env.POLYGON_RPC_URL!);
  const wallet = new ethers.Wallet(privateKey, provider);

  console.log(`\nWallet: ${wallet.address}`);

  // Check balances
  const polBalance = await provider.getBalance(wallet.address);
  const usdcE = new ethers.Contract(USDC_E, ERC20_ABI, provider);
  const usdcEBalanceBefore = await usdcE.balanceOf(wallet.address);

  console.log(`POL Balance: ${ethers.formatEther(polBalance)} POL`);
  console.log(`USDC.e Balance (before): $${(Number(usdcEBalanceBefore) / 1e6).toFixed(6)}`);

  // Amount to swap (in wei)
  const amountIn = ethers.parseEther(polAmount.toString());

  console.log(`\nSwapping: ${polAmount} POL`);

  if (polBalance < amountIn) {
    return {
      success: false,
      error: `Insufficient POL. Have ${ethers.formatEther(polBalance)}, need ${polAmount}`,
    };
  }

  // Keep some POL for gas (0.01 POL minimum)
  const minGasReserve = ethers.parseEther('0.01');
  if (polBalance - amountIn < minGasReserve) {
    return {
      success: false,
      error: `Not enough POL left for gas. Need to keep at least 0.01 POL for gas fees.`,
    };
  }

  try {
    // Step 1: Get quote from Uniswap V3 Quoter
    console.log('\n--- Getting Quote from Uniswap V3 ---');
    const quoter = new ethers.Contract(UNISWAP_V3_QUOTER, QUOTER_ABI, provider);

    // Fee tier: 500 = 0.05%, 3000 = 0.3%, 10000 = 1%
    // POL/USDC typically uses 500 (0.05%) or 3000 (0.3%) pool
    const fee = 500;

    const quoteParams = {
      tokenIn: WMATIC,
      tokenOut: USDC_E,
      amountIn: amountIn,
      fee: fee,
      sqrtPriceLimitX96: 0,
    };

    const quoteResult = await quoter.quoteExactInputSingle.staticCall(quoteParams);
    const amountOutQuote = quoteResult[0];

    console.log(`Expected output: $${(Number(amountOutQuote) / 1e6).toFixed(6)} USDC.e`);
    console.log(`Rate: ${(Number(amountOutQuote) / 1e6 / polAmount).toFixed(6)} USDC.e per POL`);

    // Set minimum output with 1% slippage (POL is more volatile)
    const slippageBps = 100; // 1%
    const amountOutMinimum = (amountOutQuote * BigInt(10000 - slippageBps)) / 10000n;

    console.log(`Minimum output (1% slippage): $${(Number(amountOutMinimum) / 1e6).toFixed(6)}`);

    // Step 2: Wrap POL to WMATIC first
    console.log('\n--- Wrapping POL to WMATIC ---');
    const wmatic = new ethers.Contract(WMATIC, WMATIC_ABI, wallet);

    const wrapTx = await wmatic.deposit({ value: amountIn });
    await wrapTx.wait();
    console.log(`Wrapped ${polAmount} POL to WMATIC`);
    console.log(`TX: ${wrapTx.hash}`);

    // Step 3: Approve WMATIC to Uniswap Router
    console.log('\n--- Approving WMATIC to Uniswap Router ---');
    const currentAllowance = await wmatic.allowance(wallet.address, UNISWAP_V3_ROUTER);

    if (currentAllowance < amountIn) {
      console.log('Approving WMATIC...');
      const approveTx = await wmatic.approve(UNISWAP_V3_ROUTER, ethers.MaxUint256);
      await approveTx.wait();
      console.log(`Approval TX: ${approveTx.hash}`);
    } else {
      console.log('Already approved');
    }

    // Step 4: Execute swap
    console.log('\n--- Executing Swap ---');
    const swapRouter = new ethers.Contract(UNISWAP_V3_ROUTER, SWAP_ROUTER_ABI, wallet);

    const deadline = Math.floor(Date.now() / 1000) + 600; // 10 minutes

    const swapParams = {
      tokenIn: WMATIC,
      tokenOut: USDC_E,
      fee: fee,
      recipient: wallet.address,
      deadline: deadline,
      amountIn: amountIn,
      amountOutMinimum: amountOutMinimum,
      sqrtPriceLimitX96: 0,
    };

    const swapTx = await swapRouter.exactInputSingle(swapParams);
    const swapReceipt = await swapTx.wait();

    console.log(`Swap TX: ${swapTx.hash}`);

    // Check final balances
    const polBalanceAfter = await provider.getBalance(wallet.address);
    const usdcEBalanceAfter = await usdcE.balanceOf(wallet.address);

    const polSpent = Number(polBalance - polBalanceAfter) / 1e18;
    const usdcEReceived = Number(usdcEBalanceAfter - usdcEBalanceBefore) / 1e6;

    console.log(`\n--- Final Balances ---`);
    console.log(`POL: ${ethers.formatEther(polBalanceAfter)} POL`);
    console.log(`USDC.e: $${(Number(usdcEBalanceAfter) / 1e6).toFixed(6)}`);
    console.log(`\nSwapped: ${polSpent.toFixed(6)} POL → $${usdcEReceived.toFixed(6)} USDC.e`);
    console.log(`Effective rate: ${(usdcEReceived / polAmount).toFixed(6)} USDC.e per POL`);

    console.log(`\nView on Polygonscan: https://polygonscan.com/tx/${swapTx.hash}`);

    return {
      success: true,
      txHash: swapTx.hash,
      polSpent: polSpent,
      usdcEReceived: usdcEReceived,
    };
  } catch (error: any) {
    console.error(`\nError: ${error.message}`);
    return {
      success: false,
      error: error.message,
    };
  }
}

async function main() {
  const args = process.argv.slice(2);

  if (args.length < 2) {
    console.log('Usage:');
    console.log('  Full flow (User -> Operator -> Swap -> Safe):');
    console.log('    npx ts-node scripts/swap-pol-to-usdce.ts <userPrivateKey> <polAmount>');
    console.log('');
    console.log('  Operator-only swap (existing operator balance):');
    console.log('    npx ts-node scripts/swap-pol-to-usdce.ts --operator <userEOA> <polAmount>');
    console.log('');
    console.log('Examples:');
    console.log('  npx ts-node scripts/swap-pol-to-usdce.ts 0x1234... 100');
    console.log('  npx ts-node scripts/swap-pol-to-usdce.ts --operator 0xbdf3... 0.5');
    process.exit(1);
  }

  // Check if operator-only mode
  if (args[0] === '--operator') {
    if (args.length < 3) {
      throw new Error('--operator mode requires: --operator <userEOA> <polAmount>');
    }

    const userEOA = args[1];
    const polAmount = parseFloat(args[2]);

    if (isNaN(polAmount) || polAmount <= 0) {
      throw new Error('POL amount must be a positive number');
    }

    console.log('Deriving operator private key from user EOA...');
    const operatorPrivateKey = getOperatorPrivateKey(userEOA);

    const result = await swapPOLtoUSDCe(operatorPrivateKey, polAmount);

    console.log('\n' + '='.repeat(60));
    console.log('  RESULT');
    console.log('='.repeat(60));

    if (result.success) {
      console.log('Status: SUCCESS');
      console.log(`POL spent: ${result.polSpent?.toFixed(6)}`);
      console.log(`USDC.e received: $${result.usdcEReceived?.toFixed(6)}`);
      console.log(`TX: https://polygonscan.com/tx/${result.txHash}`);
    } else {
      console.log('Status: FAILED');
      console.log(`Error: ${result.error}`);
    }

    console.log('\n' + '='.repeat(60) + '\n');
  } else {
    // Complete flow mode
    const userPrivateKey = args[0];
    const polAmount = parseFloat(args[1]);

    if (isNaN(polAmount) || polAmount <= 0) {
      throw new Error('POL amount must be a positive number');
    }

    if (userPrivateKey.length !== 66 || !userPrivateKey.startsWith('0x')) {
      throw new Error('User private key must be 66 characters starting with 0x');
    }

    const result = await completeFlow(userPrivateKey, polAmount);

    console.log('\n' + '='.repeat(60));
    console.log('  COMPLETE FLOW RESULT');
    console.log('='.repeat(60));

    if (result.success) {
      console.log('Status: SUCCESS ✓');
      console.log(`\nUser: ${result.userEOA}`);
      console.log(`Operator: ${result.operatorAddress}`);
      console.log(`Safe: ${result.safeAddress}`);
      console.log(`\nPOL sent: ${result.polSent} POL`);
      console.log(`POL kept for gas (5%): ${result.polKeptForGas?.toFixed(6)} POL`);
      console.log(`POL swapped (95%): ${result.polSwapped?.toFixed(6)} POL`);
      console.log(`USDC.e received: $${result.usdcEReceived?.toFixed(6)}`);
      console.log(`USDC.e sent to Safe: $${result.usdcESentToSafe?.toFixed(6)}`);
      console.log(`\nTransactions:`);
      console.log(`  Funding: https://polygonscan.com/tx/${result.fundingTxHash}`);
      console.log(`  Swap: https://polygonscan.com/tx/${result.swapTxHash}`);
      console.log(`  Transfer: https://polygonscan.com/tx/${result.transferTxHash}`);
    } else {
      console.log('Status: FAILED ✗');
      console.log(`Error: ${result.error}`);
    }

    console.log('\n' + '='.repeat(60) + '\n');
  }
}

main().catch(console.error);