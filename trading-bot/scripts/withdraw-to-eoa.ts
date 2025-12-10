/**
 * Withdraw All USDC to User EOA
 * 
 * Run with: npx tsx scripts/withdraw-to-eoa.ts
 */

import { ethers } from 'ethers';
import * as dotenv from 'dotenv';
import * as path from 'path';

dotenv.config({ path: path.join(__dirname, '../secrets/.env') });

const SAFE_ADDRESS = "0xFF6C884C31070E2FFdE8b0A3F32C2E46dbAf38FA";
const USDC = "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174";
const USER_EOA = "0x075C50552Bdd7fd3580b8276C47258BE3e84Abd8";
const USER_PRIVATE_KEY = "8b970386bf6cc4dd9cc24772445c0c5b9c2b24d2d9675a990202e47b69f10953";

const SAFE_ABI = [
    'function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) returns (bool)',
    'function nonce() view returns (uint256)',
    'function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 _nonce) view returns (bytes32)',
];

const ERC20_ABI = [
    'function balanceOf(address) view returns (uint256)',
    'function transfer(address to, uint256 amount) returns (bool)',
];

async function main() {
    console.log('\n' + '='.repeat(60));
    console.log('  WITHDRAW ALL USDC TO USER EOA');
    console.log('='.repeat(60));

    const rpcUrl = process.env.POLYGON_RPC_URL;
    if (!rpcUrl) throw new Error('Missing RPC URL');

    const provider = new ethers.JsonRpcProvider(rpcUrl);
    const userWallet = new ethers.Wallet(USER_PRIVATE_KEY, provider);
    const safe = new ethers.Contract(SAFE_ADDRESS, SAFE_ABI, userWallet);
    const usdc = new ethers.Contract(USDC, ERC20_ABI, provider);

    console.log(`\nSafe: ${SAFE_ADDRESS}`);
    console.log(`User EOA: ${USER_EOA}`);
    console.log(`USDC: ${USDC}\n`);

    // Check USDC balance
    const balance = await usdc.balanceOf(SAFE_ADDRESS);
    const balanceUSDC = Number(balance) / 1e6;

    console.log(`💰 Safe USDC Balance: ${balanceUSDC.toFixed(6)} USDC`);

    if (balance === 0n) {
        console.log('\n⚠️  No USDC to withdraw!');
        return;
    }

    console.log(`\n📤 Withdrawing ${balanceUSDC.toFixed(6)} USDC to ${USER_EOA}...`);

    // Prepare USDC transfer
    const usdcInterface = new ethers.Interface(ERC20_ABI);
    const transferData = usdcInterface.encodeFunctionData('transfer', [USER_EOA, balance]);

    const nonce = await safe.nonce();
    console.log(`Safe nonce: ${nonce}`);

    // Get transaction hash
    const txHash = await safe.getTransactionHash(
        USDC,              // to: USDC contract
        0,                 // value
        transferData,      // data: transfer call
        0,                 // operation: Call
        0, 0, 0,
        ethers.ZeroAddress,
        ethers.ZeroAddress,
        nonce
    );

    console.log('\n📝 Signing with User EOA...');
    const signature = await userWallet.signMessage(ethers.getBytes(txHash));
    const sigBytes = ethers.getBytes(signature);
    sigBytes[64] += 4; // Adjust for EIP-191
    const adjustedSignature = ethers.hexlify(sigBytes);

    console.log('🚀 Executing withdrawal...');

    const tx = await safe.execTransaction(
        USDC,
        0,
        transferData,
        0, 0, 0, 0,
        ethers.ZeroAddress,
        ethers.ZeroAddress,
        adjustedSignature,
        { gasLimit: 300000 }
    );

    console.log(`\n✅ TX Sent: ${tx.hash}`);
    console.log(`🔗 https://polygonscan.com/tx/${tx.hash}`);

    console.log('\n⏳ Waiting for confirmation...');
    const receipt = await tx.wait();

    if (receipt.status === 1) {
        console.log('\n🎉 SUCCESS! USDC withdrawn to User EOA.');

        const newBalance = await usdc.balanceOf(SAFE_ADDRESS);
        const newBalanceUSDC = Number(newBalance) / 1e6;
        const eoaBalance = await usdc.balanceOf(USER_EOA);
        const eoaBalanceUSDC = Number(eoaBalance) / 1e6;

        console.log('\n📊 Final Balances:');
        console.log(`  Safe: ${newBalanceUSDC.toFixed(6)} USDC`);
        console.log(`  EOA:  ${eoaBalanceUSDC.toFixed(6)} USDC`);
    } else {
        console.log('\n❌ Transaction failed');
        console.log('The old module may be blocking USDC transfers as well.');
    }

    console.log('\n' + '='.repeat(60));
}

main().catch((error) => {
    console.error('\n❌ ERROR:', error.message);
    if (error.data) {
        console.error('Error data:', error.data);
    }
    process.exit(1);
});
