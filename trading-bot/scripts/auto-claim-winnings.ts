/**
 * Auto-Claim All Winnings
 *
 * Automatically discovers and redeems all redeemable positions from the Polymarket Data API.
 * Uses the configured OPERATOR_PRIVATE_KEY and SAFE_ADDRESS from secrets/.env
 * Supports both standard CTF markets and Neg Risk markets.
 *
 * Usage:
 *   npx ts-node scripts/auto-claim-winnings.ts
 */

import { ethers } from 'ethers';
import * as dotenv from 'dotenv';
import * as path from 'path';

// Load secrets from trading-bot/secrets/.env
dotenv.config({ path: path.join(__dirname, '../secrets/.env') });

const USDC_POLYGON = '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174';
const CTF_EXCHANGE = '0x4bFb41d5B3570DeFd03C39a9A4D8dE6Bd8B8982E';  // Use Exchange, not Conditional Tokens directly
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

const ERC20_ABI = [
  'function balanceOf(address) view returns (uint256)',
];

interface Position {
  title: string;
  outcome: string;
  size: number;
  curPrice: number;
  curValue: number;
  cashPnl: number;
  conditionId: string;
  asset: string;
  redeemable: boolean;
  negativeRisk: boolean;
}

async function getRedeemablePositions(walletAddress: string): Promise<Position[]> {
  const url = `https://data-api.polymarket.com/positions?user=${walletAddress.toLowerCase()}&redeemable=true&sizeThreshold=0&limit=500`;

  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to fetch positions: ${response.statusText}`);
  }

  const data = await response.json() as any[];
  return data.map((p: any) => ({
    title: p.title || 'Unknown',
    outcome: p.outcome || 'Unknown',
    size: parseFloat(p.size || '0'),
    curPrice: parseFloat(p.curPrice || '0'),
    curValue: parseFloat(p.curValue || '0'),
    cashPnl: parseFloat(p.cashPnl || '0'),
    conditionId: p.conditionId || '',
    asset: p.asset || '',
    redeemable: p.redeemable === true || p.redeemable === 'true',
    negativeRisk: p.negativeRisk === true || p.negativeRisk === 'true',
  }));
}

async function executeSafeTransaction(
  safe: ethers.Contract,
  operatorWallet: ethers.Wallet,
  to: string,
  data: string,
  gasLimit: number = 500000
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
  sigBytes[64] += 4; // Adjust v for EIP-191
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
    { gasLimit }
  );
  const receipt = await tx.wait();
  return tx.hash;
}

async function main() {
  console.log('\n' + '='.repeat(60));
  console.log('  AUTO-CLAIM ALL WINNINGS');
  console.log('='.repeat(60));

  // Get configuration
  const safeAddress = process.env.SAFE_ADDRESS || process.env.WALLET_ADDRESS;
  const operatorPrivateKey = process.env.OPERATOR_PRIVATE_KEY;
  const rpcUrl = process.env.POLYGON_RPC_URL;

  if (!safeAddress) {
    throw new Error('SAFE_ADDRESS or WALLET_ADDRESS not configured in secrets/.env');
  }
  if (!operatorPrivateKey) {
    throw new Error('OPERATOR_PRIVATE_KEY not configured in secrets/.env');
  }
  if (!rpcUrl) {
    throw new Error('POLYGON_RPC_URL not configured in secrets/.env');
  }

  console.log(`\nSafe Address: ${safeAddress}`);

  // Connect to Polygon
  const provider = new ethers.JsonRpcProvider(rpcUrl);
  const operatorWallet = new ethers.Wallet(operatorPrivateKey, provider);

  console.log(`Operator Address: ${operatorWallet.address}`);

  // Fetch redeemable positions
  console.log('\nFetching redeemable positions from Polymarket...');
  const positions = await getRedeemablePositions(safeAddress);

  if (positions.length === 0) {
    console.log('\nNo redeemable positions found!');
    return;
  }

  console.log(`\nFound ${positions.length} redeemable positions:\n`);

  // Group by condition ID and track negRisk status
  const conditionMap = new Map<string, { negativeRisk: boolean; positions: Position[] }>();
  let totalWinValue = 0;
  let totalLossValue = 0;

  for (const pos of positions) {
    const status = pos.curPrice === 1 ? 'WIN ' : pos.curPrice === 0 ? 'LOSS' : '??? ';
    const marketType = pos.negativeRisk ? '[NEG_RISK]' : '[CTF]';
    console.log(`${status} ${marketType} | ${pos.title.substring(0, 45)}`);
    console.log(`       Outcome: ${pos.outcome} | Shares: ${pos.size.toFixed(4)} | Value: $${pos.curValue.toFixed(4)} | PnL: $${pos.cashPnl.toFixed(4)}`);
    console.log(`       ConditionID: ${pos.conditionId}`);
    console.log();

    if (!conditionMap.has(pos.conditionId)) {
      conditionMap.set(pos.conditionId, { negativeRisk: pos.negativeRisk, positions: [] });
    }
    conditionMap.get(pos.conditionId)!.positions.push(pos);

    if (pos.curPrice === 1) {
      totalWinValue += pos.curValue;
    } else {
      totalLossValue += Math.abs(pos.cashPnl);
    }
  }

  console.log('-'.repeat(60));
  console.log(`Total Winning Value: $${totalWinValue.toFixed(4)}`);
  console.log(`Total Loss Value: $${totalLossValue.toFixed(4)}`);
  console.log(`Unique Condition IDs: ${conditionMap.size}`);
  console.log();

  // Setup contracts
  const safe = new ethers.Contract(safeAddress, SAFE_ABI, operatorWallet);
  const usdc = new ethers.Contract(USDC_POLYGON, ERC20_ABI, provider);
  const ctfInterface = new ethers.Interface(CTF_ABI);
  const negRiskInterface = new ethers.Interface(NEG_RISK_ADAPTER_ABI);

  // Check USDC balance before
  const usdcBefore = await usdc.balanceOf(safeAddress);
  console.log(`USDC.e Balance Before: $${(Number(usdcBefore) / 1e6).toFixed(6)}`);

  // Process each condition ID
  let successCount = 0;
  let failCount = 0;
  const txHashes: string[] = [];

  for (const [conditionId, data] of conditionMap) {
    const marketType = data.negativeRisk ? 'Neg Risk' : 'CTF';
    console.log(`\nRedeeming ${marketType} condition: ${conditionId}`);

    try {
      let redeemData: string;
      let targetContract: string;

      if (data.negativeRisk) {
        // Neg Risk redemption via NEG_RISK_ADAPTER
        // Empty amounts array redeems all
        redeemData = negRiskInterface.encodeFunctionData('redeemPositions', [
          conditionId,
          [], // amounts - empty array redeems all
        ]);
        targetContract = NEG_RISK_ADAPTER;
      } else {
        // Standard CTF redemption via CTF_EXCHANGE (Guard blocks direct CONDITIONAL_TOKENS calls)
        redeemData = ctfInterface.encodeFunctionData('redeemPositions', [
          USDC_POLYGON,
          ethers.ZeroHash, // parentCollectionId (0x0 for root)
          conditionId,
          [1, 2], // indexSets for both outcomes (YES/NO)
        ]);
        targetContract = CTF_EXCHANGE;
      }

      // Execute via Safe
      const txHash = await executeSafeTransaction(
        safe,
        operatorWallet,
        targetContract,
        redeemData
      );

      console.log(`  SUCCESS: ${txHash}`);
      console.log(`  https://polygonscan.com/tx/${txHash}`);
      txHashes.push(txHash);
      successCount++;
    } catch (error: any) {
      console.log(`  FAILED: ${error.message}`);
      failCount++;
    }
  }

  // Check USDC balance after
  const usdcAfter = await usdc.balanceOf(safeAddress);
  const usdcClaimed = (Number(usdcAfter) - Number(usdcBefore)) / 1e6;

  console.log('\n' + '='.repeat(60));
  console.log('  SUMMARY');
  console.log('='.repeat(60));
  console.log(`\nConditions processed: ${conditionMap.size}`);
  console.log(`Successful: ${successCount}`);
  console.log(`Failed: ${failCount}`);
  console.log(`\nUSDC.e Balance Before: $${(Number(usdcBefore) / 1e6).toFixed(6)}`);
  console.log(`USDC.e Balance After:  $${(Number(usdcAfter) / 1e6).toFixed(6)}`);
  console.log(`USDC.e Claimed:        $${usdcClaimed.toFixed(6)}`);

  if (txHashes.length > 0) {
    console.log('\nTransaction Hashes:');
    for (const hash of txHashes) {
      console.log(`  https://polygonscan.com/tx/${hash}`);
    }
  }

  console.log('\n' + '='.repeat(60) + '\n');
}

main().catch(console.error);
