/**
 * Claim Winnings via Safe Transaction (Correct Method)
 *
 * This script executes redeemPositions calls by sending a transaction to the Safe
 * (execTransaction), signed by the Operator (who is an owner).
 *
 * The TradeRouterV2 (Guard) will validate these transactions.
 * CTF.redeemPositions and NegRiskAdapter.redeemPositions are whitelisted.
 *
 * Usage:
 *   npx tsx scripts/claim-winnings-safe.ts
 */

import { ethers } from 'ethers';
import * as dotenv from 'dotenv';
import * as path from 'path';

dotenv.config({ path: path.join(__dirname, '../secrets/.env') });

const USDC = '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174';
const CTF = '0x4D97DCd97eC945f40cF65F87097ACe5EA0476045';
const NEG_RISK_ADAPTER = '0xd91E80cF2E7be2e162c6513ceD06f1dD0dA35296';

const SAFE_ABI = [
    'function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) returns (bool)',
    'function nonce() view returns (uint256)',
    'function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 _nonce) view returns (bytes32)',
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
    console.log('  CLAIM WINNINGS VIA SAFE TRANSACTION');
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

    // Prepare contracts
    const safe = new ethers.Contract(safeAddress, SAFE_ABI, wallet);
    const ctfInterface = new ethers.Interface(CTF_ABI);
    const negRiskInterface = new ethers.Interface(NEG_RISK_ABI);

    // Execute redemptions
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
            // Standard CTF redemption
            redeemData = ctfInterface.encodeFunctionData('redeemPositions', [
                USDC,              // collateralToken
                ethers.ZeroHash,   // parentCollectionId
                conditionId,
                [1, 2],            // indexSets for both outcomes
            ]);
            targetContract = CTF;
        }

        try {
            // Execute via Safe's execTransaction
            const nonce = await safe.nonce();
            console.log(`  Safe nonce: ${nonce}`);

            // Get transaction hash for signing
            const txHash = await safe.getTransactionHash(
                targetContract, // to
                0,              // value
                redeemData,     // data
                0,              // operation: Call
                0,              // safeTxGas
                0,              // baseGas
                0,              // gasPrice
                ethers.ZeroAddress, // gasToken
                ethers.ZeroAddress, // refundReceiver
                nonce
            );

            // Sign the transaction hash directly (ECDSA signature, NOT EIP-191)
            // Safe expects r + s + v format (65 bytes)
            const sig = wallet.signingKey.sign(txHash);
            const adjustedSignature = ethers.concat([
                sig.r,
                sig.s,
                ethers.toBeHex(sig.v, 1)
            ]);

            console.log(`  Executing transaction...`);

            const tx = await safe.execTransaction(
                targetContract, // to
                0,              // value
                redeemData,     // data
                0,              // operation
                0,              // safeTxGas
                0,              // baseGas
                0,              // gasPrice
                ethers.ZeroAddress, // gasToken
                ethers.ZeroAddress, // refundReceiver
                adjustedSignature,
                { gasLimit: 500000 }
            );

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
