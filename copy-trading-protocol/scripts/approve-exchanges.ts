/**
 * Approve Exchanges
 *
 * Generic script to approve USDC.e and Conditional Tokens to both
 * CTF Exchange and Neg Risk Exchange for a user's Safe.
 *
 * Usage:
 *   npx ts-node scripts/approve-exchanges.ts <userEOA>
 *   npx ts-node scripts/approve-exchanges.ts 0xbdf3fbccbd4612ab56c770e1ad6eb982040e7254
 *   npx ts-node scripts/approve-exchanges.ts --all
 */

import { ethers } from 'ethers';
import * as fs from 'fs';
import * as dotenv from 'dotenv';

dotenv.config();

const USDC_POLYGON = '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174';
const CTF_EXCHANGE = '0x4bFb41d5B3570DeFd03C39a9A4D8dE6Bd8B8982E';
const NEG_RISK_EXCHANGE = '0xC5d563A36AE78145C45a50134d48A1215220f80a';
const CONDITIONAL_TOKENS = '0x4D97DCd97eC945f40cF65F87097ACe5EA0476045';

const SAFE_ABI = [
  'function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) returns (bool)',
  'function nonce() view returns (uint256)',
  'function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 _nonce) view returns (bytes32)',
];

const ERC20_ABI = [
  'function approve(address spender, uint256 amount) returns (bool)',
  'function allowance(address owner, address spender) view returns (uint256)',
];

const CT_ABI = [
  'function setApprovalForAll(address operator, bool approved)',
  'function isApprovedForAll(address owner, address operator) view returns (bool)',
];

function getOperatorPrivateKey(userEOA: string): string {
  const masterKey = process.env.MASTER_OPERATOR_PRIVATE_KEY!;
  const normalizedAddress = ethers.getAddress(userEOA);
  return ethers.solidityPackedKeccak256(['string', 'address'], [masterKey, normalizedAddress]);
}

async function getSafeAddress(operatorAddress: string, provider: ethers.Provider): Promise<string> {
  const ctfExchange = new ethers.Contract(
    CTF_EXCHANGE,
    ['function getSafeAddress(address) view returns (address)'],
    provider
  );
  return await ctfExchange.getSafeAddress(operatorAddress);
}

async function executeSafeTransaction(
  safe: ethers.Contract,
  operatorWallet: ethers.Wallet,
  to: string,
  data: string
): Promise<string> {
  const nonce = await safe.nonce();
  const txHash = await safe.getTransactionHash(
    to,
    0,
    data,
    0,
    0,
    0,
    0,
    ethers.ZeroAddress,
    ethers.ZeroAddress,
    nonce
  );

  const signature = await operatorWallet.signMessage(ethers.getBytes(txHash));
  const sigBytes = ethers.getBytes(signature);
  sigBytes[64] += 4; // eth_sign adjustment
  const adjustedSignature = ethers.hexlify(sigBytes);

  const tx = await safe.execTransaction(
    to,
    0,
    data,
    0,
    0,
    0,
    0,
    ethers.ZeroAddress,
    ethers.ZeroAddress,
    adjustedSignature,
    { gasLimit: 200000 }
  );
  const receipt = await tx.wait();
  return tx.hash;
}

interface ApprovalResult {
  user: string;
  safe: string;
  approvals: string[];
  errors: string[];
}

async function approveExchangesForUser(userEOA: string): Promise<ApprovalResult> {
  const provider = new ethers.JsonRpcProvider(process.env.POLYGON_RPC_URL!);
  const operatorPrivateKey = getOperatorPrivateKey(userEOA);
  const operatorWallet = new ethers.Wallet(operatorPrivateKey, provider);
  const safeAddress = await getSafeAddress(operatorWallet.address, provider);

  console.log(`\nUser EOA: ${userEOA}`);
  console.log(`Operator: ${operatorWallet.address}`);
  console.log(`Safe: ${safeAddress}`);

  const safe = new ethers.Contract(safeAddress, SAFE_ABI, operatorWallet);
  const usdc = new ethers.Contract(USDC_POLYGON, ERC20_ABI, provider);
  const ct = new ethers.Contract(CONDITIONAL_TOKENS, CT_ABI, provider);

  const result: ApprovalResult = {
    user: userEOA,
    safe: safeAddress,
    approvals: [],
    errors: [],
  };

  const MAX_UINT256 = ethers.MaxUint256;

  // Check current allowances
  console.log('\nChecking current allowances...');
  const ctfUsdcAllowance = await usdc.allowance(safeAddress, CTF_EXCHANGE);
  const negRiskUsdcAllowance = await usdc.allowance(safeAddress, NEG_RISK_EXCHANGE);
  const ctfCtApproved = await ct.isApprovedForAll(safeAddress, CTF_EXCHANGE);
  const negRiskCtApproved = await ct.isApprovedForAll(safeAddress, NEG_RISK_EXCHANGE);

  console.log(`USDC.e → CTF Exchange: ${ctfUsdcAllowance > 0n ? 'Approved' : 'Not approved'}`);
  console.log(`USDC.e → Neg Risk Exchange: ${negRiskUsdcAllowance > 0n ? 'Approved' : 'Not approved'}`);
  console.log(`CT → CTF Exchange: ${ctfCtApproved ? 'Approved' : 'Not approved'}`);
  console.log(`CT → Neg Risk Exchange: ${negRiskCtApproved ? 'Approved' : 'Not approved'}`);

  // Approve USDC.e to CTF Exchange
  if (ctfUsdcAllowance === 0n) {
    try {
      console.log('\nApproving USDC.e to CTF Exchange...');
      const approveData = usdc.interface.encodeFunctionData('approve', [CTF_EXCHANGE, MAX_UINT256]);
      const hash = await executeSafeTransaction(safe, operatorWallet, USDC_POLYGON, approveData);
      console.log(`TX: ${hash}`);
      result.approvals.push(`USDC.e → CTF Exchange: ${hash}`);
    } catch (error: any) {
      console.error(`Error: ${error.message}`);
      result.errors.push(`USDC.e → CTF Exchange: ${error.message}`);
    }
  }

  // Approve USDC.e to Neg Risk Exchange
  if (negRiskUsdcAllowance === 0n) {
    try {
      console.log('\nApproving USDC.e to Neg Risk Exchange...');
      const approveData = usdc.interface.encodeFunctionData('approve', [NEG_RISK_EXCHANGE, MAX_UINT256]);
      const hash = await executeSafeTransaction(safe, operatorWallet, USDC_POLYGON, approveData);
      console.log(`TX: ${hash}`);
      result.approvals.push(`USDC.e → Neg Risk Exchange: ${hash}`);
    } catch (error: any) {
      console.error(`Error: ${error.message}`);
      result.errors.push(`USDC.e → Neg Risk Exchange: ${error.message}`);
    }
  }

  // Approve CT to CTF Exchange
  if (!ctfCtApproved) {
    try {
      console.log('\nApproving Conditional Tokens to CTF Exchange...');
      const approveData = ct.interface.encodeFunctionData('setApprovalForAll', [CTF_EXCHANGE, true]);
      const hash = await executeSafeTransaction(safe, operatorWallet, CONDITIONAL_TOKENS, approveData);
      console.log(`TX: ${hash}`);
      result.approvals.push(`CT → CTF Exchange: ${hash}`);
    } catch (error: any) {
      console.error(`Error: ${error.message}`);
      result.errors.push(`CT → CTF Exchange: ${error.message}`);
    }
  }

  // Approve CT to Neg Risk Exchange
  if (!negRiskCtApproved) {
    try {
      console.log('\nApproving Conditional Tokens to Neg Risk Exchange...');
      const approveData = ct.interface.encodeFunctionData('setApprovalForAll', [NEG_RISK_EXCHANGE, true]);
      const hash = await executeSafeTransaction(safe, operatorWallet, CONDITIONAL_TOKENS, approveData);
      console.log(`TX: ${hash}`);
      result.approvals.push(`CT → Neg Risk Exchange: ${hash}`);
    } catch (error: any) {
      console.error(`Error: ${error.message}`);
      result.errors.push(`CT → Neg Risk Exchange: ${error.message}`);
    }
  }

  if (result.approvals.length === 0 && result.errors.length === 0) {
    console.log('\nAll approvals already in place!');
  }

  return result;
}

async function approveExchangesForAllUsers(): Promise<void> {
  const deploymentsDir = '.deployments';
  if (!fs.existsSync(deploymentsDir)) {
    throw new Error('No .deployments directory found');
  }

  const files = fs.readdirSync(deploymentsDir);
  const results: ApprovalResult[] = [];

  for (const file of files) {
    if (!file.endsWith('.json')) continue;

    const data = JSON.parse(fs.readFileSync(`${deploymentsDir}/${file}`, 'utf-8'));
    console.log(`\n${'='.repeat(60)}`);
    console.log(`Processing ${data.name || file}`);
    console.log('='.repeat(60));

    const result = await approveExchangesForUser(data.userEOA);
    results.push(result);
  }

  console.log('\n' + '='.repeat(60));
  console.log('  SUMMARY');
  console.log('='.repeat(60));

  for (const result of results) {
    console.log(`\nUser: ${result.user}`);
    console.log(`Safe: ${result.safe}`);
    if (result.approvals.length > 0) {
      console.log('Approvals:');
      for (const approval of result.approvals) {
        console.log(`  - ${approval}`);
      }
    }
    if (result.errors.length > 0) {
      console.log('Errors:');
      for (const error of result.errors) {
        console.log(`  - ${error}`);
      }
    }
    if (result.approvals.length === 0 && result.errors.length === 0) {
      console.log('All approvals already in place');
    }
  }
}

async function main() {
  console.log('\n' + '='.repeat(60));
  console.log('  APPROVE EXCHANGES');
  console.log('='.repeat(60));

  const args = process.argv.slice(2);

  if (args.length === 0) {
    console.log('\nUsage:');
    console.log('  Approve for single user:');
    console.log('    npx ts-node scripts/approve-exchanges.ts <userEOA>');
    console.log('');
    console.log('  Approve for all users:');
    console.log('    npx ts-node scripts/approve-exchanges.ts --all');
    process.exit(1);
  }

  if (args[0] === '--all') {
    await approveExchangesForAllUsers();
  } else {
    await approveExchangesForUser(args[0]);
  }

  console.log('\n' + '='.repeat(60) + '\n');
}

main().catch(console.error);