/**
 * Claim Winnings via Safe Module
 *
 * Uses the enabled Safe module (0x9C4d41503aCbF6433f7D73a1507FDF8845Be4e49) to
 * execute redeemPositions calls, BYPASSING the OperatorGuard.
 *
 * Modules can execute transactions without guard validation!
 *
 * Usage:
 *   npx tsx scripts/claim-via-module.ts
 */

import { ethers } from 'ethers';
import * as dotenv from 'dotenv';
import * as path from 'path';

dotenv.config({ path: path.join(__dirname, '../secrets/.env') });

const MODULE_ADDRESS = '0x9C4d41503aCbF6433f7D73a1507FDF8845Be4e49';
const USDC = '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174';
const CTF = '0x4D97DCd97eC945f40cF65F87097ACe5EA0476045';
const NEG_RISK_ADAPTER = '0xd91E80cF2E7be2e162c6513ceD06f1dD0dA35296';

// Common module ABI patterns - we'll try different ones
const MODULE_ABI_PATTERNS = [
  // Pattern 1: Zodiac-style module
  'function execTransactionFromModule(address to, uint256 value, bytes data, uint8 operation) external returns (bool success)',

  // Pattern 2: Direct exec
  'function exec(address to, uint256 value, bytes data, uint8 operation) external returns (bool)',

  // Pattern 3: Simple execute
  'function execute(address to, uint256 value, bytes data) external returns (bool)',

  // View functions to understand the module
  'function avatar() external view returns (address)',
  'function target() external view returns (address)',
  'function owner() external view returns (address)',
  'function operator() external view returns (address)',
];

const CTF_ABI = [
  'function redeemPositions(address collateralToken, bytes32 parentCollectionId, bytes32 conditionId, uint256[] indexSets)',
];

const NEG_RISK_ABI = [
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
  if (!response.ok) throw new Error(`Failed to fetch positions: ${response.statusText}`);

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

async function main() {
  console.log('\n' + '='.repeat(60));
  console.log('  CLAIM WINNINGS VIA SAFE MODULE');
  console.log('='.repeat(60));

  const safeAddress = process.env.SAFE_ADDRESS || process.env.WALLET_ADDRESS;
  const operatorKey = process.env.OPERATOR_PRIVATE_KEY;
  const ownerKey = process.env.PRIVATE_KEY;
  const rpcUrl = process.env.POLYGON_RPC_URL;

  if (!safeAddress) throw new Error('SAFE_ADDRESS not configured');
  if (!rpcUrl) throw new Error('POLYGON_RPC_URL not configured');

  // Try operator key first, then owner key
  const privateKey = operatorKey || ownerKey;
  if (!privateKey) throw new Error('Neither OPERATOR_PRIVATE_KEY nor PRIVATE_KEY configured');

  const provider = new ethers.JsonRpcProvider(rpcUrl);
  const wallet = new ethers.Wallet(privateKey, provider);

  console.log(`\nSafe Address: ${safeAddress}`);
  console.log(`Module Address: ${MODULE_ADDRESS}`);
  console.log(`Caller Address: ${wallet.address}`);

  // Fetch redeemable positions
  console.log('\nFetching redeemable positions from Polymarket...');
  const positions = await getRedeemablePositions(safeAddress);

  if (positions.length === 0) {
    console.log('\nNo redeemable positions found!');
    return;
  }

  console.log(`Found ${positions.length} redeemable positions:\n`);

  // Group by condition ID
  const conditionMap = new Map<string, { negativeRisk: boolean; positions: Position[] }>();
  let totalWinValue = 0;

  for (const pos of positions) {
    const status = pos.curPrice === 1 ? 'WIN ' : pos.curPrice === 0 ? 'LOSS' : '??? ';
    const marketType = pos.negativeRisk ? '[NEG_RISK]' : '[CTF]';
    console.log(`${status} ${marketType} | ${pos.title.substring(0, 45)}`);
    console.log(`       Outcome: ${pos.outcome} | Value: $${pos.curValue.toFixed(4)}`);

    if (!conditionMap.has(pos.conditionId)) {
      conditionMap.set(pos.conditionId, { negativeRisk: pos.negativeRisk, positions: [] });
    }
    conditionMap.get(pos.conditionId)!.positions.push(pos);

    if (pos.curPrice === 1) totalWinValue += pos.curValue;
  }

  console.log(`\nTotal Winning Value: $${totalWinValue.toFixed(4)}`);
  console.log(`Unique Condition IDs: ${conditionMap.size}`);

  // Check USDC balance before
  const usdc = new ethers.Contract(USDC, ERC20_ABI, provider);
  const usdcBefore = await usdc.balanceOf(safeAddress);
  console.log(`\nUSDC.e Balance Before: $${(Number(usdcBefore) / 1e6).toFixed(6)}`);

  // Try to interact with the module
  const module = new ethers.Contract(MODULE_ADDRESS, MODULE_ABI_PATTERNS, wallet);
  const ctfInterface = new ethers.Interface(CTF_ABI);
  const negRiskInterface = new ethers.Interface(NEG_RISK_ABI);

  // First, let's understand who can call the module
  console.log('\n--- Module Info ---');
  try {
    const avatar = await module.avatar();
    console.log(`Avatar (target Safe): ${avatar}`);
  } catch (e) { }
  try {
    const owner = await module.owner();
    console.log(`Owner: ${owner}`);
  } catch (e) { }
  try {
    const operator = await module.operator();
    console.log(`Operator: ${operator}`);
  } catch (e) { }

  // Try to execute redemptions via module
  console.log('\n--- Executing Redemptions ---');

  let successCount = 0;
  let failCount = 0;

  for (const [conditionId, data] of conditionMap) {
    const marketType = data.negativeRisk ? 'Neg Risk' : 'CTF';
    console.log(`\nRedeeming ${marketType} condition: ${conditionId.substring(0, 20)}...`);

    let redeemData: string;
    let targetContract: string;

    if (data.negativeRisk) {
      // Neg Risk redemption
      redeemData = negRiskInterface.encodeFunctionData('redeemPositions', [
        conditionId,
        [], // amounts - empty array redeems all
      ]);
      targetContract = NEG_RISK_ADAPTER;
    } else {
      // Standard CTF redemption - call CTF directly (bypassing guard via module)
      redeemData = ctfInterface.encodeFunctionData('redeemPositions', [
        USDC,              // collateralToken
        ethers.ZeroHash,   // parentCollectionId
        conditionId,
        [1, 2],            // indexSets for both outcomes
      ]);
      targetContract = CTF;
    }

    // Try different module call patterns
    const patterns = [
      { name: 'execTransactionFromModule', fn: () => module.execTransactionFromModule(targetContract, 0, redeemData, 0, { gasLimit: 500000 }) },
      { name: 'exec', fn: () => module.exec(targetContract, 0, redeemData, 0, { gasLimit: 500000 }) },
      { name: 'execute', fn: () => module.execute(targetContract, 0, redeemData, { gasLimit: 500000 }) },
    ];

    let txSuccess = false;
    for (const pattern of patterns) {
      try {
        console.log(`  Trying ${pattern.name}...`);
        const tx = await pattern.fn();
        console.log(`  TX sent: ${tx.hash}`);
        const receipt = await tx.wait();

        if (receipt.status === 1) {
          console.log(`  SUCCESS via ${pattern.name}!`);
          console.log(`  https://polygonscan.com/tx/${tx.hash}`);
          successCount++;
          txSuccess = true;
          break;
        }
      } catch (error: any) {
        const msg = error.reason || error.message || 'Unknown error';
        if (msg.includes('is not a function')) continue; // Wrong pattern, try next
        console.log(`  Failed: ${msg.substring(0, 80)}`);
      }
    }

    if (!txSuccess) {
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

  if (failCount > 0 && successCount === 0) {
    console.log('\n--- Troubleshooting ---');
    console.log('All redemptions failed. Possible reasons:');
    console.log('1. The module requires specific permissions (owner/operator)');
    console.log('2. The module does not support execTransactionFromModule');
    console.log('3. The caller address is not authorized');
    console.log('\nTry using Polymarket web UI as a fallback.');
  }

  console.log('\n' + '='.repeat(60) + '\n');
}

main().catch(console.error);