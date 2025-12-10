/**
 * Check Safe Configuration
 * 
 * This script checks all Safe configuration to identify why claims are failing
 */

import { ethers } from 'ethers';
import * as dotenv from 'dotenv';
import * as path from 'path';

dotenv.config({ path: path.join(__dirname, '../secrets/.env') });

const SAFE_ABI = [
    'function getOwners() view returns (address[])',
    'function getThreshold() view returns (uint256)',
    'function nonce() view returns (uint256)',
    'function getModules() view returns (address[])',
    'function isModuleEnabled(address module) view returns (bool)',
    'function VERSION() view returns (string)',
];

const TRADE_ROUTER_V2 = "0x075C50552Bdd7fd3580b8276C47258BE3e84Abd8"; // TODO: Replace with actual deployed address

async function main() {
    console.log('\n' + '='.repeat(60));
    console.log('  SAFE CONFIGURATION CHECK');
    console.log('='.repeat(60));

    const safeAddress = process.env.SAFE_ADDRESS || "0xFF6C884C31070E2FFdE8b0A3F32C2E46dbAf38FA";
    const rpcUrl = process.env.POLYGON_RPC_URL;

    if (!rpcUrl) throw new Error('Missing RPC URL');

    const provider = new ethers.JsonRpcProvider(rpcUrl);
    const safe = new ethers.Contract(safeAddress, SAFE_ABI, provider);

    console.log(`\nSafe Address: ${safeAddress}\n`);

    // 1. Owners
    const owners = await safe.getOwners();
    console.log(`Owners (${owners.length}):`);
    owners.forEach((owner, i) => console.log(`  ${i + 1}. ${owner}`));

    // 2. Threshold
    const threshold = await safe.getThreshold();
    console.log(`\nThreshold: ${threshold}`);

    // 3. Nonce
    const nonce = await safe.nonce();
    console.log(`Nonce: ${nonce}`);

    // 4. Version
    try {
        const version = await safe.VERSION();
        console.log(`Version: ${version}`);
    } catch (e) {
        console.log('Version: Could not read (might be older Safe)');
    }

    // 5. Guard (via storage slot)
    const GUARD_SLOT = "0x4a204f620c8c5ccdca3fd54d003b6d8c9c5d38720d1983a34220a2ce0f69a67e";
    const guardSlotValue = await provider.getStorage(safeAddress, GUARD_SLOT);
    const guardAddress = ethers.dataSlice(guardSlotValue, 12);
    console.log(`\nGuard Address: ${guardAddress}`);

    // 6. Modules (via getModules if available, or paginated approach)
    console.log('\nChecking Modules...');
    try {
        const modules = await safe.getModules();
        console.log(`Modules (${modules.length}):`);
        if (modules.length === 0) {
            console.log('  No modules enabled');
        } else {
            modules.forEach((module, i) => console.log(`  ${i + 1}. ${module}`));
        }
    } catch (e: any) {
        console.log('Could not call getModules() - trying alternative method...');

        // Try checking if TradeRouterV2 is enabled
        // We need to know the deployed address
        console.log('\nPlease provide TradeRouterV2 address to check if it\'s enabled as a module.');
    }

    // 7. Fallback Handler (storage slot 0x6c9a6c4a39284e37ed1cf53d337577d14212a4870fb976a4366c693b939918d5)
    const FALLBACK_HANDLER_SLOT = "0x6c9a6c4a39284e37ed1cf53d337577d14212a4870fb976a4366c693b939918d5";
    const fallbackHandlerValue = await provider.getStorage(safeAddress, FALLBACK_HANDLER_SLOT);
    const fallbackHandler = ethers.dataSlice(fallbackHandlerValue, 12);
    console.log(`\nFallback Handler: ${fallbackHandler}`);

    console.log('\n' + '='.repeat(60));
}

main().catch(console.error);
