/**
 * Check Conditional Token Balance
 *
 * Checks if a Safe has enough conditional tokens to sell
 */

import { ethers } from 'ethers';
import * as dotenv from 'dotenv';

dotenv.config();

const CONDITIONAL_TOKENS = '0x4D97DCd97eC945f40cF65F87097ACe5EA0476045';
const CTF_EXCHANGE = '0x4bFb41d5B3570DeFd03C39a9A4D8dE6Bd8B8982E';
const NEG_RISK_EXCHANGE = '0xC5d563A36AE78145C45a50134d48A1215220f80a';

const CT_ABI = [
  'function balanceOf(address owner, uint256 id) view returns (uint256)',
  'function isApprovedForAll(address owner, address operator) view returns (bool)',
];

async function main() {
  const args = process.argv.slice(2);

  if (args.length < 2) {
    console.log('Usage: npx ts-node scripts/check-ct-balance.ts <safeAddress> <tokenId>');
    console.log('');
    console.log('Example:');
    console.log('  npx ts-node scripts/check-ct-balance.ts 0xA6B53CE33528c06728Eb05ec50c3Fc9ac552fF74 96649075349701030235591160889244326464619466480803346958353787318610003176730');
    process.exit(1);
  }

  const safeAddress = args[0];
  const tokenId = args[1];

  const provider = new ethers.JsonRpcProvider(process.env.POLYGON_RPC_URL!);
  const ct = new ethers.Contract(CONDITIONAL_TOKENS, CT_ABI, provider);

  console.log('\n╔══════════════════════════════════════════════════════════════╗');
  console.log('║  Conditional Token Balance Check                             ║');
  console.log('╚══════════════════════════════════════════════════════════════╝\n');

  console.log('Safe:', safeAddress);
  console.log('Token ID:', tokenId);
  console.log('');

  // Check balance
  const balance = await ct.balanceOf(safeAddress, tokenId);
  const balanceFormatted = ethers.formatUnits(balance, 6); // CT uses 6 decimals like USDC

  console.log('Balance:', balanceFormatted, 'shares');
  console.log('');

  // Check approvals
  const approvedCTF = await ct.isApprovedForAll(safeAddress, CTF_EXCHANGE);
  const approvedNegRisk = await ct.isApprovedForAll(safeAddress, NEG_RISK_EXCHANGE);

  console.log('Approvals:');
  console.log('  CTF Exchange:', approvedCTF ? '✅ Approved' : '❌ NOT Approved');
  console.log('  Neg Risk Exchange:', approvedNegRisk ? '✅ Approved' : '❌ NOT Approved');
  console.log('');

  if (balance === 0n) {
    console.log('⚠️  WARNING: Safe has ZERO shares of this conditional token!');
    console.log('   You cannot sell what you don\'t own.');
    console.log('   You need to BUY this token first before selling.');
  } else if (!approvedCTF && !approvedNegRisk) {
    console.log('⚠️  WARNING: Safe has NOT approved either exchange!');
    console.log('   Run: npx ts-node scripts/approve-exchanges.ts');
  } else {
    console.log('✅ Safe has tokens and approvals are set!');
  }

  console.log('');
}

main().catch(console.error);
