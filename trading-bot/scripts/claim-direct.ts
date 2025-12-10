/**
 * Claim Winnings - Direct CTF Call
 * 
 * This script calls CTF.redeemPositions DIRECTLY from the Safe address
 * (not via execTransaction), bypassing any Guard/Module restrictions.
 */

import { ethers } from 'ethers';
import * as dotenv from 'dotenv';
import * as path from 'path';

dotenv.config({ path: path.join(__dirname, '../secrets/.env') });

const USDC = '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174';
const CTF = '0x4D97DCd97eC945f40cF65F87097ACe5EA0476045';

const CTF_ABI = [
    'function redeemPositions(address collateralToken, bytes32 parentCollectionId, bytes32 conditionId, uint256[] indexSets)',
    'function balanceOf(address account, uint256 positionId) view returns (uint256)',
];

const ERC20_ABI = [
    'function balanceOf(address) view returns (uint256)',
];

async function getRedeemablePositions(walletAddress: string): Promise<any[]> {
    const url = `https://data-api.polymarket.com/positions?user=${walletAddress.toLowerCase()}&redeemable=true&sizeThreshold=0&limit=100`;
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Failed to fetch positions: ${response.statusText}`);
    return await response.json();
}

async function main() {
    console.log('\n' + '='.repeat(60));
    console.log('  CLAIM WINNINGS - DIRECT CTF CALL (FROM OPERATOR)');
    console.log('='.repeat(60));

    const safeAddress = process.env.SAFE_ADDRESS || "0xFF6C884C31070E2FFdE8b0A3F32C2E46dbAf38FA";
    const operatorKey = process.env.OPERATOR_PRIVATE_KEY;
    const rpcUrl = process.env.POLYGON_RPC_URL;

    if (!operatorKey || !rpcUrl) throw new Error('Missing config');

    const provider = new ethers.JsonRpcProvider(rpcUrl);
    const wallet = new ethers.Wallet(operatorKey, provider);

    console.log(`\nSafe Address: ${safeAddress}`);
    console.log(`Operator Address: ${wallet.address}`);

    // Fetch redeemable positions
    console.log('\nFetching redeemable positions...');
    const positions = await getRedeemablePositions(safeAddress);

    if (positions.length === 0) {
        console.log('\nNo redeemable positions found!');
        return;
    }

    console.log(`Found ${positions.length} redeemable positions:\n`);

    // Group by condition ID
    const conditionMap = new Map<string, any[]>();
    let totalWinValue = 0;

    for (const pos of positions) {
        const status = pos.curPrice === 1 ? 'WIN ' : pos.curPrice === 0 ? 'LOSS' : '??? ';
        console.log(`${status} | ${pos.title.substring(0, 50)}`);
        console.log(`       Value: $${pos.curValue.toFixed(4)}`);

        if (!conditionMap.has(pos.conditionId)) {
            conditionMap.set(pos.conditionId, []);
        }
        conditionMap.get(pos.conditionId)!.push(pos);

        if (pos.curPrice === 1) totalWinValue += pos.curValue;
    }

    console.log(`\nTotal Winning Value: $${totalWinValue.toFixed(4)}`);

    // Check USDC balance before
    const usdc = new ethers.Contract(USDC, ERC20_ABI, provider);
    const usdcBefore = await usdc.balanceOf(safeAddress);
    console.log(`\nUSDC.e Balance Before: $${(Number(usdcBefore) / 1e6).toFixed(6)}`);

    // Prepare CTF contract
    const ctf = new ethers.Contract(CTF, CTF_ABI, wallet);

    // Execute redemptions
    console.log('\n--- Executing Redemptions (Direct CTF Call) ---');

    let successCount = 0;
    let failCount = 0;

    for (const [conditionId, data] of conditionMap) {
        console.log(`\nRedeeming condition: ${conditionId.substring(0, 20)}...`);

        try {
            // IMPORTANT: This calls CTF directly as the operator
            // The operator must be an owner of the Safe for this to work
            const tx = await ctf.redeemPositions(
                USDC,              // collateralToken
                ethers.ZeroHash,   // parentCollectionId
                conditionId,
                [1, 2],            // indexSets for both outcomes
                { gasLimit: 300000 }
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
