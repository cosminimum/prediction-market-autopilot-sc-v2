/**
 * Claim Winnings via TradeRouterV2 (Operator-Based)
 *
 * This script uses the OPERATOR to call TradeRouterV2.operatorClosePosition*
 * functions. These are Module functions that execute transactions on behalf
 * of the Safe without needing the User EOA's private key.
 *
 * The operator calls TradeRouterV2 → TradeRouterV2 calls Safe.execTransactionFromModule
 *
 * Usage:
 *   npx tsx scripts/claim-via-traderouter.ts
 *
 * Required environment variables:
 *   - OPERATOR_PRIVATE_KEY: The operator's private key
 *   - SAFE_ADDRESS: The Safe wallet address
 *   - NEW_TRADEROUTER_ADDRESS: The TradeRouterV2 contract address
 *   - POLYGON_RPC_URL: Polygon RPC endpoint
 */

import { ethers } from 'ethers';
import * as dotenv from 'dotenv';
import * as path from 'path';

dotenv.config({ path: path.join(__dirname, '../secrets/.env') });

const USDC = '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174';
const CTF = '0x4D97DCd97eC945f40cF65F87097ACe5EA0476045';

const TRADEROUTER_ABI = [
  'function operatorClosePositionCTF(address safe, bytes32 conditionId, uint256[] calldata indexSets) external returns (uint256 usdcRedeemed)',
  'function operatorClosePositionNegRisk(address safe, bytes32 conditionId, uint256[] calldata amounts) external returns (uint256 usdcRedeemed)',
  'function operatorCloseAllPositions(address safe, bytes32[] calldata conditionIds, uint256[][] calldata indexSetsOrAmounts, bool[] calldata isNegRisk) external returns (uint256 usdcRedeemed)',
  'function operator() view returns (address)',
];

const CTF_ABI = [
  'function balanceOf(address owner, uint256 tokenId) view returns (uint256)',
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
    conditionId: p.conditionId || '',
    asset: p.asset || '',
    redeemable: p.redeemable === true || p.redeemable === 'true',
    negativeRisk: p.negativeRisk === true || p.negativeRisk === 'true',
  }));
}

async function main() {
  console.log('\n' + '='.repeat(60));
  console.log('  CLAIM WINNINGS VIA TRADEROUTER V2 (OPERATOR)');
  console.log('='.repeat(60));

  const safeAddress = process.env.SAFE_ADDRESS;
  const operatorKey = process.env.OPERATOR_PRIVATE_KEY;
  const rpcUrl = process.env.POLYGON_RPC_URL;
  const tradeRouterAddress = process.env.NEW_TRADEROUTER_ADDRESS || '0x124154256d7554Ecf67982fbEBC6f8abd7BA16F2';

  if (!safeAddress) throw new Error('SAFE_ADDRESS not configured');
  if (!operatorKey) throw new Error('OPERATOR_PRIVATE_KEY not configured');
  if (!rpcUrl) throw new Error('POLYGON_RPC_URL not configured');

  const provider = new ethers.JsonRpcProvider(rpcUrl);
  const operator = new ethers.Wallet(operatorKey, provider);

  console.log(`\nSafe Address: ${safeAddress}`);
  console.log(`TradeRouterV2: ${tradeRouterAddress}`);
  console.log(`Operator Address: ${operator.address}`);

  // Verify operator matches TradeRouter's operator
  const tradeRouter = new ethers.Contract(tradeRouterAddress, TRADEROUTER_ABI, operator);
  const registeredOperator = await tradeRouter.operator();
  console.log(`Registered Operator: ${registeredOperator}`);

  if (registeredOperator.toLowerCase() !== operator.address.toLowerCase()) {
    throw new Error(`Operator mismatch! Your key is for ${operator.address}, but TradeRouter expects ${registeredOperator}`);
  }
  console.log('Operator verified');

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

  // Execute redemptions via TradeRouterV2
  console.log('\n--- Executing Redemptions via TradeRouterV2 ---');

  let successCount = 0;
  let failCount = 0;

  for (const [conditionId, data] of conditionMap) {
    const marketType = data.negativeRisk ? 'Neg Risk' : 'CTF';
    console.log(`\nRedeeming ${marketType} condition: ${conditionId.substring(0, 20)}...`);

    try {
      let tx;

      if (data.negativeRisk) {
        // NegRisk redemption via operatorClosePositionNegRisk
        // Get token balances for amounts
        const ctf = new ethers.Contract(CTF, CTF_ABI, provider);
        const amounts: bigint[] = [];

        for (const pos of data.positions) {
          if (pos.asset) {
            try {
              const balance = await ctf.balanceOf(safeAddress, pos.asset);
              amounts.push(balance);
            } catch {
              amounts.push(BigInt(0));
            }
          }
        }

        console.log(`  Calling operatorClosePositionNegRisk...`);
        tx = await tradeRouter.operatorClosePositionNegRisk(
          safeAddress,
          conditionId,
          amounts.length > 0 ? amounts : [],
          { gasLimit: 500000, gasPrice: ethers.parseUnits('100', 'gwei') }
        );
      } else {
        // CTF redemption via operatorClosePositionCTF
        console.log(`  Calling operatorClosePositionCTF...`);
        tx = await tradeRouter.operatorClosePositionCTF(
          safeAddress,
          conditionId,
          [1, 2], // Index sets for both outcomes
          { gasLimit: 500000, gasPrice: ethers.parseUnits('100', 'gwei') }
        );
      }

      console.log(`  TX sent: ${tx.hash}`);
      const receipt = await tx.wait();

      if (receipt.status === 1) {
        console.log(`  SUCCESS!`);
        console.log(`  https://polygonscan.com/tx/${tx.hash}`);
        successCount++;
      } else {
        console.log(`  FAILED (reverted)`);
        failCount++;
      }

    } catch (error: any) {
      console.log(`  Error: ${error.message}`);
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

  console.log('\n' + '='.repeat(60) + '\n');
}

main().catch(console.error);
