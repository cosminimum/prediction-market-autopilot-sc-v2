/**
 * Withdraw All USDC via TradeRouterV2 User Function
 * 
 * This bypasses the Guard by calling the TradeRouter's withdrawAllUSDCe() function
 * which is whitelisted and user-authorized.
 * 
 * Run with: npx tsx scripts/withdraw-via-traderouter.ts
 */

import { ethers } from 'ethers';
import * as dotenv from 'dotenv';
import * as path from 'path';

dotenv.config({ path: path.join(__dirname, '../secrets/.env') });

const TRADE_ROUTER_V2 = "0x7D012C0efA5c5f5fA08EB5aae0cF0fa9E8E04Ca8";
const USDC = "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174";
const SAFE_ADDRESS = "0xFF6C884C31070E2FFdE8b0A3F32C2E46dbAf38FA";
const USER_EOA = "0x075C50552Bdd7fd3580b8276C47258BE3e84Abd8";
const USER_PRIVATE_KEY = "8b970386bf6cc4dd9cc24772445c0c5b9c2b24d2d9675a990202e47b69f10953";

const TRADE_ROUTER_ABI = [
    'function withdrawAllUSDCe() external',
    'function userEOAToSafe(address) view returns (address)',
];

const ERC20_ABI = [
    'function balanceOf(address) view returns (uint256)',
];

async function main() {
    console.log('\n' + '='.repeat(60));
    console.log('  WITHDRAW VIA TRADEROUTER V2 USER FUNCTION');
    console.log('='.repeat(60));

    const rpcUrl = process.env.POLYGON_RPC_URL;
    if (!rpcUrl) throw new Error('Missing RPC URL');

    const provider = new ethers.JsonRpcProvider(rpcUrl);
    const userWallet = new ethers.Wallet(USER_PRIVATE_KEY, provider);

    const tradeRouter = new ethers.Contract(TRADE_ROUTER_V2, TRADE_ROUTER_ABI, userWallet);
    const usdc = new ethers.Contract(USDC, ERC20_ABI, provider);

    console.log(`\nTradeRouter V2: ${TRADE_ROUTER_V2}`);
    console.log(`User EOA: ${USER_EOA}`);
    console.log(`Safe: ${SAFE_ADDRESS}\n`);

    // Check if user is registered
    const registeredSafe = await tradeRouter.userEOAToSafe(USER_EOA);
    console.log(`Registered Safe for User: ${registeredSafe}`);

    if (registeredSafe.toLowerCase() !== SAFE_ADDRESS.toLowerCase()) {
        console.log('\n⚠️  User EOA is not registered with this Safe in TradeRouter!');
        console.log(`Expected: ${SAFE_ADDRESS}`);
        console.log(`Got:      ${registeredSafe}`);
        return;
    }

    // Check Safe USDC balance
    const safeBalance = await usdc.balanceOf(SAFE_ADDRESS);
    const safeBalanceUSDC = Number(safeBalance) / 1e6;
    console.log(`\n💰 Safe USDC Balance: ${safeBalanceUSDC.toFixed(6)} USDC`);

    if (safeBalance === 0n) {
        console.log('\n⚠️  No USDC to withdraw!');
        return;
    }

    // Check User EOA balance before
    const eoaBalanceBefore = await usdc.balanceOf(USER_EOA);
    const eoaBalanceBeforeUSDC = Number(eoaBalanceBefore) / 1e6;
    console.log(`💼 User EOA Balance: ${eoaBalanceBeforeUSDC.toFixed(6)} USDC`);

    console.log(`\n📤 Calling withdrawAllUSDCe()...`);
    console.log(`This will transfer ${safeBalanceUSDC.toFixed(6)} USDC to your EOA`);

    try {
        const tx = await tradeRouter.withdrawAllUSDCe({
            gasLimit: 300000
        });

        console.log(`\n✅ TX Sent: ${tx.hash}`);
        console.log(`🔗 https://polygonscan.com/tx/${tx.hash}`);

        console.log('\n⏳ Waiting for confirmation...');
        const receipt = await tx.wait();

        if (receipt.status === 1) {
            console.log('\n🎉 SUCCESS! USDC withdrawn to User EOA.');

            // Check final balances
            const safeBalanceAfter = await usdc.balanceOf(SAFE_ADDRESS);
            const safeBalanceAfterUSDC = Number(safeBalanceAfter) / 1e6;

            const eoaBalanceAfter = await usdc.balanceOf(USER_EOA);
            const eoaBalanceAfterUSDC = Number(eoaBalanceAfter) / 1e6;

            console.log('\n📊 Final Balances:');
            console.log(`  Safe: ${safeBalanceAfterUSDC.toFixed(6)} USDC`);
            console.log(`  EOA:  ${eoaBalanceAfterUSDC.toFixed(6)} USDC`);
            console.log(`\n✨ Withdrew: ${(eoaBalanceAfterUSDC - eoaBalanceBeforeUSDC).toFixed(6)} USDC`);
        } else {
            console.log('\n❌ Transaction failed');
        }
    } catch (error: any) {
        console.error('\n❌ ERROR:', error.message);
        if (error.data) {
            console.error('Error data:', error.data);
        }
        throw error;
    }

    console.log('\n' + '='.repeat(60));
}

main().catch((error) => {
    console.error('\nFailed:', error.message);
    process.exit(1);
});
