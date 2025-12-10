/**
 * Fund Safe
 *
 * Generic script to transfer USDC.e from user EOA to their Safe wallet.
 *
 * Usage:
 *   npx ts-node scripts/fund-safe.ts <userEOA> <userPrivateKey> <amount>
 *   npx ts-node scripts/fund-safe.ts 0xbdf3fbccbd4612ab56c770e1ad6eb982040e7254 0x... 100
 */

import { ethers } from 'ethers';
import * as fs from 'fs';
import * as dotenv from 'dotenv';

dotenv.config();

const USDC_POLYGON = '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174';

const ERC20_ABI = [
  'function balanceOf(address) view returns (uint256)',
  'function transfer(address to, uint256 amount) returns (bool)',
  'function decimals() view returns (uint8)',
];

function getOperatorPrivateKey(userEOA: string): string {
  const masterKey = process.env.MASTER_OPERATOR_PRIVATE_KEY!;
  const normalizedAddress = ethers.getAddress(userEOA);
  return ethers.solidityPackedKeccak256(['string', 'address'], [masterKey, normalizedAddress]);
}

async function getSafeAddress(operatorAddress: string, provider: ethers.Provider): Promise<string> {
  const CTF_EXCHANGE = '0x4bFb41d5B3570DeFd03C39a9A4D8dE6Bd8B8982E';
  const ctfExchange = new ethers.Contract(
    CTF_EXCHANGE,
    ['function getSafeAddress(address) view returns (address)'],
    provider
  );
  return await ctfExchange.getSafeAddress(operatorAddress);
}

async function fundSafe(userEOA: string, userPrivateKey: string, amount: number): Promise<string> {
  console.log('\n' + '='.repeat(60));
  console.log('  FUND SAFE');
  console.log('='.repeat(60));

  const provider = new ethers.JsonRpcProvider(process.env.POLYGON_RPC_URL!);
  const userWallet = new ethers.Wallet(userPrivateKey, provider);

  // Verify wallet matches EOA
  if (userWallet.address.toLowerCase() !== userEOA.toLowerCase()) {
    throw new Error(`Private key does not match EOA. Expected ${userEOA}, got ${userWallet.address}`);
  }

  console.log(`\nUser EOA: ${userEOA}`);

  // Derive operator and Safe address
  const operatorPrivateKey = getOperatorPrivateKey(userEOA);
  const operatorWallet = new ethers.Wallet(operatorPrivateKey);
  const safeAddress = await getSafeAddress(operatorWallet.address, provider);

  console.log(`Operator: ${operatorWallet.address}`);
  console.log(`Safe: ${safeAddress}`);

  const usdc = new ethers.Contract(USDC_POLYGON, ERC20_ABI, provider);

  // Check balances
  const eoaBalance = await usdc.balanceOf(userEOA);
  const safeBalance = await usdc.balanceOf(safeAddress);

  console.log(`\nEOA USDC.e Balance: $${(Number(eoaBalance) / 1e6).toFixed(6)}`);
  console.log(`Safe USDC.e Balance: $${(Number(safeBalance) / 1e6).toFixed(6)}`);

  // Convert amount to raw units (6 decimals)
  const amountRaw = BigInt(Math.floor(amount * 1e6));

  if (eoaBalance < amountRaw) {
    throw new Error(
      `Insufficient balance. Have $${(Number(eoaBalance) / 1e6).toFixed(2)}, need $${amount}`
    );
  }

  console.log(`\nTransferring $${amount} USDC.e to Safe...`);

  // Execute transfer
  const usdcWithSigner = usdc.connect(userWallet);
  const tx = await usdcWithSigner.transfer(safeAddress, amountRaw);
  console.log(`TX Hash: ${tx.hash}`);

  const receipt = await tx.wait();
  console.log(`Confirmed in block: ${receipt.blockNumber}`);

  // Verify new balances
  const newEoaBalance = await usdc.balanceOf(userEOA);
  const newSafeBalance = await usdc.balanceOf(safeAddress);

  console.log(`\nNew EOA Balance: $${(Number(newEoaBalance) / 1e6).toFixed(6)}`);
  console.log(`New Safe Balance: $${(Number(newSafeBalance) / 1e6).toFixed(6)}`);

  console.log(`\nView on Polygonscan: https://polygonscan.com/tx/${tx.hash}`);
  console.log('='.repeat(60) + '\n');

  return tx.hash;
}

async function fundAllSafes(percentage: number = 100): Promise<void> {
  console.log('\n' + '='.repeat(60));
  console.log('  FUND ALL SAFES');
  console.log('='.repeat(60));

  const walletsDir = '.wallets';
  if (!fs.existsSync(walletsDir)) {
    throw new Error('No .wallets directory found');
  }

  const provider = new ethers.JsonRpcProvider(process.env.POLYGON_RPC_URL!);
  const usdc = new ethers.Contract(USDC_POLYGON, ERC20_ABI, provider);

  const files = fs.readdirSync(walletsDir);
  const results: { user: string; txHash?: string; error?: string }[] = [];

  for (const file of files) {
    if (!file.endsWith('.json')) continue;

    const walletData = JSON.parse(fs.readFileSync(`${walletsDir}/${file}`, 'utf-8'));
    const userEOA = walletData.address;
    const userPrivateKey = walletData.privateKey;

    console.log(`\n--- Processing ${file} ---`);

    try {
      const operatorPrivateKey = getOperatorPrivateKey(userEOA);
      const operatorWallet = new ethers.Wallet(operatorPrivateKey);
      const safeAddress = await getSafeAddress(operatorWallet.address, provider);

      const eoaBalance = await usdc.balanceOf(userEOA);
      const transferAmount = (Number(eoaBalance) / 1e6) * (percentage / 100);

      if (transferAmount < 0.01) {
        console.log(`Skipping - balance too low ($${(Number(eoaBalance) / 1e6).toFixed(6)})`);
        results.push({ user: file, error: 'Balance too low' });
        continue;
      }

      const userWallet = new ethers.Wallet(userPrivateKey, provider);
      const amountRaw = BigInt(Math.floor(transferAmount * 1e6));

      const usdcWithSigner = usdc.connect(userWallet);
      const tx = await usdcWithSigner.transfer(safeAddress, amountRaw);
      await tx.wait();

      console.log(`Transferred $${transferAmount.toFixed(6)} to Safe`);
      console.log(`TX: ${tx.hash}`);

      results.push({ user: file, txHash: tx.hash });
    } catch (error: any) {
      console.error(`Error: ${error.message}`);
      results.push({ user: file, error: error.message });
    }
  }

  console.log('\n' + '='.repeat(60));
  console.log('  SUMMARY');
  console.log('='.repeat(60));

  for (const result of results) {
    if (result.txHash) {
      console.log(`${result.user}: SUCCESS - ${result.txHash}`);
    } else {
      console.log(`${result.user}: FAILED - ${result.error}`);
    }
  }
}

async function main() {
  const args = process.argv.slice(2);

  if (args.length === 0) {
    console.log('Usage:');
    console.log('  Fund single Safe:');
    console.log('    npx ts-node scripts/fund-safe.ts <userEOA> <userPrivateKey> <amount>');
    console.log('');
    console.log('  Fund all Safes (from .wallets directory):');
    console.log('    npx ts-node scripts/fund-safe.ts --all [percentage]');
    console.log('');
    console.log('Examples:');
    console.log('  npx ts-node scripts/fund-safe.ts 0xbdf3... 0x... 100');
    console.log('  npx ts-node scripts/fund-safe.ts --all 95');
    process.exit(1);
  }

  if (args[0] === '--all') {
    const percentage = args[1] ? parseFloat(args[1]) : 100;
    await fundAllSafes(percentage);
  } else {
    if (args.length < 3) {
      throw new Error('Missing arguments. Need: userEOA, userPrivateKey, amount');
    }
    const userEOA = args[0];
    const userPrivateKey = args[1];
    const amount = parseFloat(args[2]);

    if (isNaN(amount) || amount <= 0) {
      throw new Error('Amount must be a positive number');
    }

    await fundSafe(userEOA, userPrivateKey, amount);
  }
}

main().catch(console.error);
