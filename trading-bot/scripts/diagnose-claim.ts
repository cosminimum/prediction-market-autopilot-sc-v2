/**
 * Diagnostic Script for Claim Failure
 *
 * Checks:
 * 1. Safe Owners
 * 2. Safe Guard
 * 3. Simulates execution to find revert reason
 */

import { ethers } from 'ethers';
import * as dotenv from 'dotenv';
import * as path from 'path';

dotenv.config({ path: path.join(__dirname, '../secrets/.env') });

const USDC = '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174';
const CTF = '0x4D97DCd97eC945f40cF65F87097ACe5EA0476045';
const NEG_RISK_ADAPTER = '0xd91E80cF2E7be2e162c6513ceD06f1dD0dA35296';

const SAFE_ABI = [
    'function getOwners() view returns (address[])',
    'function isOwner(address) view returns (bool)',
    'function getThreshold() view returns (uint256)',
    'function nonce() view returns (uint256)',
    'function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 _nonce) view returns (bytes32)',
    'function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) returns (bool)',
];

// Storage slot for Guard is usually defined in Safe storage layout
// But we can check if there's a getter or just check storage
// Safe 1.3.0 doesn't have public getGuard(), it's in storage slot
// bytes32 internal constant GUARD_STORAGE_SLOT = 0x4a204f620c8c5ccdca3fd54d003b6d8c9c5d38720d1983a34220a2ce0f69a67e;

const CTF_ABI = [
    'function redeemPositions(address collateralToken, bytes32 parentCollectionId, bytes32 conditionId, uint256[] indexSets)',
];

const NEG_RISK_ABI = [
    'function redeemPositions(bytes32 conditionId, uint256[] amounts)',
];

async function getRedeemablePositions(walletAddress: string): Promise<any[]> {
    const url = `https://data-api.polymarket.com/positions?user=${walletAddress.toLowerCase()}&redeemable=true&sizeThreshold=0&limit=5`;
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Failed to fetch positions: ${response.statusText}`);
    return await response.json();
}

async function main() {
    console.log('\nDIAGNOSTIC START\n');

    const safeAddress = process.env.SAFE_ADDRESS || "0xFF6C884C31070E2FFdE8b0A3F32C2E46dbAf38FA";
    const operatorKey = process.env.OPERATOR_PRIVATE_KEY;
    const userKey = process.env.PRIVATE_KEY;
    const rpcUrl = process.env.POLYGON_RPC_URL;

    if (!operatorKey || !rpcUrl) throw new Error('Missing config');

    const provider = new ethers.JsonRpcProvider(rpcUrl);
    const operatorWallet = new ethers.Wallet(operatorKey, provider);

    console.log(`Operator: ${operatorWallet.address}`);

    const USER_EOA = "0x075C50552Bdd7fd3580b8276C47258BE3e84Abd8";
    let canDisableGuard = false;

    if (userKey) {
        const userWallet = new ethers.Wallet(userKey, provider);
        console.log(`User Key Address: ${userWallet.address}`);
        if (userWallet.address.toLowerCase() === USER_EOA.toLowerCase()) {
            console.log("SUCCESS: We have the User EOA key!");
            canDisableGuard = true;
        } else {
            console.log("User Key does NOT match User EOA.");
        }
    } else {
        console.log("No PRIVATE_KEY found.");
    }


    // 1. Check Owners
    const wallet = operatorWallet; // Use operator wallet for Safe interaction
    const safe = new ethers.Contract(safeAddress, SAFE_ABI, wallet);

    const owners = await safe.getOwners();
    console.log(`Owners: ${owners.join(', ')}`);
    const isOwner = await safe.isOwner(wallet.address);
    console.log(`Is Operator Owner? ${isOwner}`);

    if (!isOwner) {
        console.error("CRITICAL: Operator is NOT an owner!");
        return;
    }

    // 2. Check Guard (via storage slot)
    const GUARD_SLOT = "0x4a204f620c8c5ccdca3fd54d003b6d8c9c5d38720d1983a34220a2ce0f69a67e";
    const guardSlotValue = await provider.getStorage(safeAddress, GUARD_SLOT);
    const guardAddress = ethers.dataSlice(guardSlotValue, 12);
    console.log(`Guard Address: ${guardAddress}`);

    // Check Guard Owner
    try {
        const guard = new ethers.Contract(guardAddress, [
            'function owner() view returns (address)',
            'function operator() view returns (address)',
        ], provider);

        const guardOwner = await guard.owner();
        const guardOperator = await guard.operator();
        console.log(`Guard Owner: ${guardOwner}`);
        console.log(`Guard Operator: ${guardOperator}`);
    } catch (e: any) {
        console.log(`Failed to read Guard owner/operator: ${e.message}`);
    }

    /*
    // Check Guard Constants - SKIPPING due to BAD_DATA error
    const guard = new ethers.Contract(guardAddress, [
        'function CTF() view returns (address)',
        'function NEG_RISK_ADAPTER() view returns (address)',
        'function USDC() view returns (address)',
    ], provider);

    try {
        const guardCTF = await guard.CTF();
        console.log(`Guard CTF: ${guardCTF}`);
    } catch (e) { console.log("Failed to read CTF"); }
    */

    // 3. Simulate Transaction
    const positions = await getRedeemablePositions(safeAddress);
    if (positions.length === 0) {
        console.log("No positions to redeem for simulation.");
        return;
    }

    const pos = positions[0];
    console.log(`\nSimulating redemption for: ${pos.title}`);
    console.log(`Condition ID: ${pos.conditionId}`);
    console.log(`Negative Risk: ${pos.negativeRisk}`);

    let redeemData: string;
    let targetContract: string;

    const ctfInterface = new ethers.Interface(CTF_ABI);
    const negRiskInterface = new ethers.Interface(NEG_RISK_ABI);

    if (pos.negativeRisk) {
        redeemData = negRiskInterface.encodeFunctionData('redeemPositions', [
            pos.conditionId,
            [],
        ]);
        targetContract = NEG_RISK_ADAPTER;
        console.log(`Target: ${targetContract} (Neg Risk Adapter)`);
        console.log(`Selector sent: ${redeemData.substring(0, 10)}`);
        console.log(`Expected NegRisk Selector: 0x4f51407c`);
    } else {
        redeemData = ctfInterface.encodeFunctionData('redeemPositions', [
            USDC,
            ethers.ZeroHash,
            pos.conditionId,
            [1, 2],
        ]);
        targetContract = CTF;
        console.log(`Target: ${targetContract} (CTF)`);
        console.log(`Selector sent: ${redeemData.substring(0, 10)}`);
        console.log(`Expected CTF Selector: 0x01a9350e`);
    }

    const nonce = await safe.nonce();

    // Sign
    const txHash = await safe.getTransactionHash(
        targetContract,
        0,
        redeemData,
        0, // Call
        0, 0, 0, ethers.ZeroAddress, ethers.ZeroAddress,
        nonce
    );

    const signature = await wallet.signMessage(ethers.getBytes(txHash));
    const sigBytes = ethers.getBytes(signature);
    sigBytes[64] += 4;
    const adjustedSignature = ethers.hexlify(sigBytes);

    console.log(`\nSimulating execTransaction...`);

    try {
        // Use callStatic to simulate
        await safe.execTransaction.staticCall(
            targetContract,
            0,
            redeemData,
            0,
            0, 0, 0, ethers.ZeroAddress, ethers.ZeroAddress,
            adjustedSignature,
            { gasLimit: 1000000 }
        );
        console.log("Simulation SUCCESS!");
    } catch (error: any) {
        console.log("\nSimulation FAILED!");
        console.log("Error Message:", error.message);

        if (error.data) {
            console.log("Error Data:", error.data);
            try {
                const reason = ethers.toUtf8String('0x' + error.data.substring(138));
                console.log("Decoded Reason:", reason);
            } catch (e) {
                // ignore
            }
        }

        if (error.revert) {
            console.log("Revert:", error.revert);
        }
    }
}

main().catch(console.error);
