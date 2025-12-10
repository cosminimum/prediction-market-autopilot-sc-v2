/**
 * Check Module Capabilities
 *
 * Investigates the enabled module to see if it can be used to:
 * 1. Execute arbitrary transactions (bypassing the guard)
 * 2. Redeem positions
 * 3. Disable the guard
 *
 * Usage:
 *   npx tsx scripts/check-module-capabilities.ts
 */

import { ethers } from 'ethers';
import * as dotenv from 'dotenv';
import * as path from 'path';

dotenv.config({ path: path.join(__dirname, '../secrets/.env') });

const MODULE_ADDRESS = '0x9C4d41503aCbF6433f7D73a1507FDF8845Be4e49';

// Try various potential ABI signatures for a module
const POTENTIAL_MODULE_ABI = [
  // Common module patterns
  'function exec(address to, uint256 value, bytes data, uint8 operation) returns (bool)',
  'function execTransaction(address to, uint256 value, bytes data, uint8 operation) returns (bool)',
  'function execute(address to, uint256 value, bytes data) returns (bool)',
  'function executeTransaction(address to, uint256 value, bytes data) returns (bool)',

  // Withdrawal module patterns (based on earlier analysis)
  'function withdrawToken(address token, address user, uint256 amount)',
  'function withdrawAllTokens(address token, address user)',
  'function withdrawETH(address payable user, uint256 amount)',
  'function balanceOf(address token, address user) view returns (uint256)',

  // Admin/owner patterns
  'function owner() view returns (address)',
  'function operator() view returns (address)',
  'function safe() view returns (address)',
  'function avatar() view returns (address)',
  'function target() view returns (address)',

  // Role patterns
  'function isOperator(address) view returns (bool)',
  'function hasRole(bytes32, address) view returns (bool)',
];

async function main() {
  console.log('\n' + '='.repeat(60));
  console.log('  CHECK MODULE CAPABILITIES');
  console.log('='.repeat(60));

  const safeAddress = process.env.SAFE_ADDRESS || process.env.WALLET_ADDRESS;
  const operatorKey = process.env.OPERATOR_PRIVATE_KEY;
  const rpcUrl = process.env.POLYGON_RPC_URL;

  if (!safeAddress) throw new Error('SAFE_ADDRESS not configured');
  if (!rpcUrl) throw new Error('POLYGON_RPC_URL not configured');

  const provider = new ethers.JsonRpcProvider(rpcUrl);
  const operatorWallet = operatorKey ? new ethers.Wallet(operatorKey, provider) : null;

  console.log(`\nSafe Address: ${safeAddress}`);
  console.log(`Module Address: ${MODULE_ADDRESS}`);
  if (operatorWallet) {
    console.log(`Operator Address: ${operatorWallet.address}`);
  }

  // Get module bytecode
  const code = await provider.getCode(MODULE_ADDRESS);
  console.log(`\nModule code length: ${code.length} bytes`);

  // Extract function selectors from bytecode
  console.log('\n--- Detected Function Selectors ---');
  const selectors = extractSelectors(code);
  for (const sel of selectors.slice(0, 20)) { // Show first 20
    console.log(`  ${sel}`);
  }

  // Try to identify known selectors
  const knownSelectors: Record<string, string> = {
    '0x095ea7b3': 'approve(address,uint256)',
    '0xa9059cbb': 'transfer(address,uint256)',
    '0x23b872dd': 'transferFrom(address,address,uint256)',
    '0x70a08231': 'balanceOf(address)',
    '0x18160ddd': 'totalSupply()',
    '0xdd62ed3e': 'allowance(address,address)',
    '0x8da5cb5b': 'owner()',
    '0x570ca735': 'operator()',
    '0xb6549f75': 'safe()',
    '0x01ffc9a7': 'supportsInterface(bytes4)',
    '0x6a761202': 'execTransaction(...)', // Safe's execTransaction
    '0x468721a7': 'execTransactionFromModule(...)', // Module exec pattern
    '0xd8d11f78': 'getTransactionHash(...)',
    '0xf698da25': 'domainSeparator()',
    '0xf8dc5dd9': 'getModulesPaginated(...)',
    '0xe009cfde': 'setGuard(address)',
    '0xf84436bd': 'withdrawToken(...)',
    '0x5cf94de2': 'withdrawAllTokens(...)',
    '0x0c7c7e3b': 'withdrawETH(...)',
  };

  console.log('\n--- Known Functions Found ---');
  for (const sel of selectors) {
    if (knownSelectors[sel]) {
      console.log(`  ${sel} = ${knownSelectors[sel]}`);
    }
  }

  // Try calling various view functions
  console.log('\n--- Testing View Functions ---');
  const module = new ethers.Contract(MODULE_ADDRESS, POTENTIAL_MODULE_ABI, provider);

  const viewTests = [
    { name: 'owner()', fn: () => module.owner() },
    { name: 'operator()', fn: () => module.operator() },
    { name: 'safe()', fn: () => module.safe() },
    { name: 'avatar()', fn: () => module.avatar() },
    { name: 'target()', fn: () => module.target() },
    { name: 'balanceOf(USDC, Safe)', fn: () => module.balanceOf('0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174', safeAddress) },
  ];

  for (const test of viewTests) {
    try {
      const result = await test.fn();
      console.log(`  ${test.name} = ${result}`);
    } catch (e: any) {
      // Skip failed calls
    }
  }

  console.log('\n--- Analysis ---');
  console.log(`
This module is installed on your Safe and can bypass the guard.

If it has a generic exec/execute function:
  -> You can call redeemPositions directly on the CTF contract

If it's a limited withdrawal module:
  -> It may only support ERC20 token withdrawals
  -> You'll need to use Polymarket web UI for position redemption

IMPORTANT: Modules execute transactions WITHOUT guard validation.
The module's own access control determines what's allowed.
`);

  console.log('='.repeat(60) + '\n');
}

function extractSelectors(bytecode: string): string[] {
  // Simple selector extraction - look for PUSH4 opcodes
  const selectors: Set<string> = new Set();
  const hex = bytecode.slice(2);

  for (let i = 0; i < hex.length - 10; i += 2) {
    // PUSH4 opcode is 0x63
    if (hex.slice(i, i + 2) === '63') {
      const selector = '0x' + hex.slice(i + 2, i + 10);
      if (/^0x[0-9a-f]{8}$/i.test(selector)) {
        selectors.add(selector.toLowerCase());
      }
    }
  }

  return Array.from(selectors);
}

main().catch(console.error);