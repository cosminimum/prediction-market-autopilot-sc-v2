/**
 * Claim Winnings
 *
 * Redeem winning outcome tokens for USDC.e after a market resolves.
 * Supports both regular CTF markets and Neg Risk markets.
 *
 * Usage:
 *   npx ts-node scripts/claim-winnings.ts <userEOA> <conditionId> [--neg-risk]
 *   npx ts-node scripts/claim-winnings.ts 0xbdf3... 0x1234...
 *   npx ts-node scripts/claim-winnings.ts --all <conditionId>
 */

import { ethers } from 'ethers';
import * as fs from 'fs';
import * as dotenv from 'dotenv';

dotenv.config();

const USDC_POLYGON = '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174';
const CTF_EXCHANGE = '0x4bFb41d5B3570DeFd03C39a9A4D8dE6Bd8B8982E';
const CONDITIONAL_TOKENS = '0x4D97DCd97eC945f40cF65F87097ACe5EA0476045';
const NEG_RISK_ADAPTER = '0xd91E80cF2E7be2e162c6513ceD06f1dD0dA35296';

const SAFE_ABI = [
  'function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) returns (bool)',
  'function nonce() view returns (uint256)',
  'function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 _nonce) view returns (bytes32)',
];

const CTF_ABI = [
  'function redeemPositions(address collateralToken, bytes32 parentCollectionId, bytes32 conditionId, uint256[] indexSets)',
];

const NEG_RISK_ADAPTER_ABI = [
  'function redeemPositions(bytes32 conditionId, uint256[] amounts)',
];

const CT_ABI = [
  'function balanceOf(address owner, uint256 id) view returns (uint256)',
  'function getConditionId(address oracle, bytes32 questionId, uint256 outcomeSlotCount) view returns (bytes32)',
  'function getCollectionId(bytes32 parentCollectionId, bytes32 conditionId, uint256 indexSet) view returns (bytes32)',
  'function getPositionId(address collateralToken, bytes32 collectionId) view returns (uint256)',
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
  data: string
): Promise<string> {
  const nonce = await safe.nonce();
  const txHash = await safe.getTransactionHash(
    to,
    0,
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
  sigBytes[64] += 4;
  const adjustedSignature = ethers.hexlify(sigBytes);

  const tx = await safe.execTransaction(
    to,
    0,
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

interface ClaimResult {
  user: string;
  safe: string;
  success: boolean;
  txHash?: string;
  usdcClaimed?: number;
  error?: string;
}

async function claimWinningsForUser(
  userEOA: string,
  conditionId: string,
  isNegRisk: boolean = false
): Promise<ClaimResult> {
  const provider = new ethers.JsonRpcProvider(process.env.POLYGON_RPC_URL!);
  const operatorPrivateKey = getOperatorPrivateKey(userEOA);
  const operatorWallet = new ethers.Wallet(operatorPrivateKey, provider);
  const safeAddress = await getSafeAddress(operatorWallet.address, provider);

  console.log(`\nUser EOA: ${userEOA}`);
  console.log(`Safe: ${safeAddress}`);
  console.log(`Condition ID: ${conditionId}`);
  console.log(`Market Type: ${isNegRisk ? 'Neg Risk' : 'Standard CTF'}`);

  const safe = new ethers.Contract(safeAddress, SAFE_ABI, operatorWallet);
  const usdc = new ethers.Contract(
    USDC_POLYGON,
    ['function balanceOf(address) view returns (uint256)'],
    provider
  );

  // Check USDC balance before
  const usdcBefore = await usdc.balanceOf(safeAddress);
  console.log(`\nUSDC.e Balance Before: $${(Number(usdcBefore) / 1e6).toFixed(6)}`);

  try {
    let txHash: string;

    if (isNegRisk) {
      // Neg Risk redemption
      const negRiskAdapter = new ethers.Contract(NEG_RISK_ADAPTER, NEG_RISK_ADAPTER_ABI, provider);

      // For Neg Risk, we need to pass the amounts of each outcome token
      // This is simplified - in production you'd query the actual balances
      const redeemData = negRiskAdapter.interface.encodeFunctionData('redeemPositions', [
        conditionId,
        [], // amounts - empty array redeems all
      ]);

      console.log('\nRedeeming via Neg Risk Adapter...');
      txHash = await executeSafeTransaction(safe, operatorWallet, NEG_RISK_ADAPTER, redeemData);
    } else {
      // Standard CTF redemption
      const ctfInterface = new ethers.Interface(CTF_ABI);

      // Index sets: [1, 2] for YES/NO in a binary market
      // 1 = 0b01 (first outcome), 2 = 0b10 (second outcome)
      const redeemData = ctfInterface.encodeFunctionData('redeemPositions', [
        USDC_POLYGON,
        ethers.ZeroHash, // parentCollectionId (0x0 for root)
        conditionId,
        [1, 2], // indexSets for both outcomes
      ]);

      console.log('\nRedeeming via CTF Exchange...');
      txHash = await executeSafeTransaction(safe, operatorWallet, CTF_EXCHANGE, redeemData);
    }

    console.log(`TX Hash: ${txHash}`);

    // Check USDC balance after
    const usdcAfter = await usdc.balanceOf(safeAddress);
    const usdcClaimed = Number(usdcAfter - usdcBefore) / 1e6;

    console.log(`USDC.e Balance After: $${(Number(usdcAfter) / 1e6).toFixed(6)}`);
    console.log(`USDC.e Claimed: $${usdcClaimed.toFixed(6)}`);

    return {
      user: userEOA,
      safe: safeAddress,
      success: true,
      txHash,
      usdcClaimed,
    };
  } catch (error: any) {
    console.error(`Error: ${error.message}`);
    return {
      user: userEOA,
      safe: safeAddress,
      success: false,
      error: error.message,
    };
  }
}

async function claimWinningsForAllUsers(conditionId: string, isNegRisk: boolean = false): Promise<void> {
  const deploymentsDir = '.deployments';
  if (!fs.existsSync(deploymentsDir)) {
    throw new Error('No .deployments directory found');
  }

  const files = fs.readdirSync(deploymentsDir);
  const results: ClaimResult[] = [];

  for (const file of files) {
    if (!file.endsWith('.json')) continue;

    const data = JSON.parse(fs.readFileSync(`${deploymentsDir}/${file}`, 'utf-8'));
    console.log(`\n${'='.repeat(60)}`);
    console.log(`Processing ${data.name || file}`);
    console.log('='.repeat(60));

    const result = await claimWinningsForUser(data.userEOA, conditionId, isNegRisk);
    results.push(result);
  }

  console.log('\n' + '='.repeat(60));
  console.log('  SUMMARY');
  console.log('='.repeat(60));

  let totalClaimed = 0;
  let successCount = 0;

  for (const result of results) {
    if (result.success) {
      successCount++;
      totalClaimed += result.usdcClaimed || 0;
      console.log(`\n${result.user}: SUCCESS`);
      console.log(`  TX: ${result.txHash}`);
      console.log(`  Claimed: $${result.usdcClaimed?.toFixed(6)}`);
    } else {
      console.log(`\n${result.user}: FAILED`);
      console.log(`  Error: ${result.error}`);
    }
  }

  console.log('\n' + '-'.repeat(60));
  console.log(`Total successful: ${successCount}/${results.length}`);
  console.log(`Total claimed: $${totalClaimed.toFixed(6)}`);
}

async function main() {
  console.log('\n' + '='.repeat(60));
  console.log('  CLAIM WINNINGS');
  console.log('='.repeat(60));

  const args = process.argv.slice(2);

  if (args.length === 0) {
    console.log('\nUsage:');
    console.log('  Claim for single user:');
    console.log('    npx ts-node scripts/claim-winnings.ts <userEOA> <conditionId> [--neg-risk]');
    console.log('');
    console.log('  Claim for all users:');
    console.log('    npx ts-node scripts/claim-winnings.ts --all <conditionId> [--neg-risk]');
    console.log('');
    console.log('Examples:');
    console.log('  npx ts-node scripts/claim-winnings.ts 0xbdf3... 0x1234...');
    console.log('  npx ts-node scripts/claim-winnings.ts --all 0x1234... --neg-risk');
    process.exit(1);
  }

  const isNegRisk = args.includes('--neg-risk');
  const filteredArgs = args.filter((arg) => arg !== '--neg-risk');

  if (filteredArgs[0] === '--all') {
    if (filteredArgs.length < 2) {
      throw new Error('Missing condition ID');
    }
    await claimWinningsForAllUsers(filteredArgs[1], isNegRisk);
  } else {
    if (filteredArgs.length < 2) {
      throw new Error('Missing arguments. Need: userEOA, conditionId');
    }
    await claimWinningsForUser(filteredArgs[0], filteredArgs[1], isNegRisk);
  }

  console.log('\n' + '='.repeat(60) + '\n');
}

main().catch(console.error);