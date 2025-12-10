/**
 * Register User on TradeRouterV2
 *
 * This registers a user EOA -> Safe mapping in the TradeRouterV2 contract.
 * Must be called by the contract OPERATOR (0xCbDE9686C88dc090C0F0CCe732d98ECADc06AF31).
 *
 * Required env vars:
 * - POLYGON_RPC_URL
 * - MASTER_OPERATOR_KEY (private key for the operator address)
 *
 * Run with: npx tsx scripts/register-user.ts
 */

import { ethers } from 'ethers';
import * as dotenv from 'dotenv';
import * as path from 'path';

dotenv.config({ path: path.join(__dirname, '../secrets/.env') });

// TradeRouterV2 address
const TRADE_ROUTER_V2 = "0x124154256d7554Ecf67982fbEBC6f8abd7BA16F2";

// New user to register
const NEW_USER_EOA = "0x10B37BF4Ac407268d6DF659a365Ff8963382D584";
const NEW_USER_SAFE = "0xE2D0A9001800B1b0C3A25582c9aea9cabB06fC0A";

const TRADE_ROUTER_ABI = [
    'function registerUser(address userEOA, address safe) external',
    'function userEOAToSafe(address) view returns (address)',
    'function safeToUserEOA(address) view returns (address)',
    'function operator() view returns (address)',
];

async function main() {
    console.log('\n' + '='.repeat(60));
    console.log('  REGISTER USER ON TRADEROUTER V2');
    console.log('='.repeat(60));

    const rpcUrl = process.env.POLYGON_RPC_URL;
    if (!rpcUrl) throw new Error('Missing POLYGON_RPC_URL in env');

    // Get operator private key - MICROSERVICE_OPERATOR_PRIVATE_KEY is the TradeRouterV2 operator
    const adminKey = process.env.MICROSERVICE_OPERATOR_PRIVATE_KEY;
    if (!adminKey) throw new Error('Missing MICROSERVICE_OPERATOR_PRIVATE_KEY in env');

    const provider = new ethers.JsonRpcProvider(rpcUrl);
    const adminWallet = new ethers.Wallet(adminKey, provider);
    const tradeRouter = new ethers.Contract(TRADE_ROUTER_V2, TRADE_ROUTER_ABI, adminWallet);

    console.log(`\nTradeRouter V2: ${TRADE_ROUTER_V2}`);
    console.log(`Admin Wallet:   ${adminWallet.address}`);
    console.log(`\nRegistering:`);
    console.log(`  User EOA: ${NEW_USER_EOA}`);
    console.log(`  Safe:     ${NEW_USER_SAFE}`);

    // Check if already registered
    const existingSafe = await tradeRouter.userEOAToSafe(NEW_USER_EOA);
    if (existingSafe !== ethers.ZeroAddress) {
        console.log(`\n⚠️  User EOA is already registered to Safe: ${existingSafe}`);
        if (existingSafe.toLowerCase() === NEW_USER_SAFE.toLowerCase()) {
            console.log('✅ Already correctly registered!');
            return;
        }
        console.log('Different Safe - may need to update registration');
    }

    // Check operator (required for registerUser)
    try {
        const operator = await tradeRouter.operator();
        console.log(`\nContract Operator: ${operator}`);
        if (operator.toLowerCase() !== adminWallet.address.toLowerCase()) {
            console.log(`\n❌ ERROR: Your wallet is not the operator!`);
            console.log(`   Your address: ${adminWallet.address}`);
            console.log(`   Operator:     ${operator}`);
            console.log(`\nOnly the operator can call registerUser()`);
            return;
        }
        console.log(`✅ Your wallet is the operator`);
    } catch (e) {
        console.log('\nCould not fetch operator (function may not exist)');
    }

    // Register user
    console.log(`\n📝 Calling registerUser()...`);

    try {
        const tx = await tradeRouter.registerUser(NEW_USER_EOA, NEW_USER_SAFE, {
            gasLimit: 200000
        });

        console.log(`\n✅ TX Sent: ${tx.hash}`);
        console.log(`🔗 https://polygonscan.com/tx/${tx.hash}`);

        console.log('\n⏳ Waiting for confirmation...');
        const receipt = await tx.wait();

        if (receipt.status === 1) {
            console.log('\n🎉 SUCCESS! User registered.');

            // Verify registration
            const registeredSafe = await tradeRouter.userEOAToSafe(NEW_USER_EOA);
            const registeredEOA = await tradeRouter.safeToUserEOA(NEW_USER_SAFE);

            console.log('\n📊 Verification:');
            console.log(`  userEOAToSafe(${NEW_USER_EOA}): ${registeredSafe}`);
            console.log(`  safeToUserEOA(${NEW_USER_SAFE}): ${registeredEOA}`);

            if (registeredSafe.toLowerCase() === NEW_USER_SAFE.toLowerCase()) {
                console.log('\n✅ Registration verified successfully!');
            } else {
                console.log('\n❌ Registration verification failed!');
            }
        } else {
            console.log('\n❌ Transaction failed');
        }
    } catch (error: any) {
        console.error('\n❌ ERROR:', error.message);
        if (error.reason) {
            console.error('Reason:', error.reason);
        }
        throw error;
    }

    console.log('\n' + '='.repeat(60));
}

main().catch((error) => {
    console.error('\nFailed:', error.message);
    process.exit(1);
});
