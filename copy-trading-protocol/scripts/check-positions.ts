/**
 * Check Positions for Users
 *
 * Shows open orders and token balances for each user's Safe
 */

import { ClobClient, AssetType } from '@polymarket/clob-client';
import { ethers } from 'ethers';
import * as fs from 'fs';
import * as dotenv from 'dotenv';

dotenv.config();

const CONDITIONAL_TOKENS = '0x4D97DCd97eC945f40cF65F87097ACe5EA0476045';
const TOKEN_ID = '350673840410534090730673873785725712598688938341784245351134658608710180940';

const USERS = [
  {
    name: 'User 1',
    userEOA: '0xdc370B2066417dEEA8B086af24967262725f15Fd',
    operator: '0x969285B985D9786192058e6905E8871DD09548b4',
    safe: '0x86C9102B5E312F7BAEFe435fcE588Cc826dBB436',
    credsFile: '.credentials/operator-0x969285b985d9786192058e6905e8871dd09548b4.json',
  },
  {
    name: 'User 2',
    userEOA: '0xbdf3fbccbd4612ab56c770e1ad6eb982040e7254',
    operator: '0x084d7EE662fC6a272C413e31EF279b36760f02aF',
    safe: '0xA6B53CE33528c06728Eb05ec50c3Fc9ac552fF74',
    credsFile: '.credentials/operator-0x084d7ee662fc6a272c413e31ef279b36760f02af.json',
  },
];

function getOperatorPrivateKey(userEOA: string): string {
  const masterKey = process.env.MASTER_OPERATOR_PRIVATE_KEY!;
  const normalizedAddress = ethers.getAddress(userEOA);
  return ethers.solidityPackedKeccak256(['string', 'address'], [masterKey, normalizedAddress]);
}

function createV5CompatibleWallet(privateKey: string): any {
  const wallet = new ethers.Wallet(privateKey);
  return new Proxy(wallet, {
    get(target: any, prop: string) {
      if (prop === '_signTypedData') {
        return async (domain: any, types: any, value: any) => {
          return target.signTypedData(domain, types, value);
        };
      }
      return target[prop];
    },
  });
}

async function checkUserPositions(user: typeof USERS[0]): Promise<void> {
  console.log(`\n${'═'.repeat(60)}`);
  console.log(`${user.name}`);
  console.log(`${'═'.repeat(60)}`);

  console.log('User EOA:', user.userEOA);
  console.log('Operator:', user.operator);
  console.log('Safe:', user.safe);

  // Check on-chain balances
  const provider = new ethers.JsonRpcProvider(process.env.POLYGON_RPC_URL!);

  // USDC balance
  const usdc = new ethers.Contract(
    '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174',
    ['function balanceOf(address) view returns (uint256)'],
    provider
  );
  const usdcBalance = await usdc.balanceOf(user.safe);
  console.log('\nUSDC.e Balance:', ethers.formatUnits(usdcBalance, 6));

  // Conditional token balance (for the specific market)
  const ct = new ethers.Contract(
    CONDITIONAL_TOKENS,
    ['function balanceOf(address owner, uint256 id) view returns (uint256)'],
    provider
  );
  const ctBalance = await ct.balanceOf(user.safe, TOKEN_ID);
  console.log('CT Balance (260-279):', ethers.formatUnits(ctBalance, 6), 'shares');

  // Check CLOB data
  if (!fs.existsSync(user.credsFile)) {
    console.log('\n❌ No credentials file found');
    return;
  }

  const creds = JSON.parse(fs.readFileSync(user.credsFile, 'utf-8'));
  const operatorPrivateKey = getOperatorPrivateKey(user.userEOA);
  const v5Wallet = createV5CompatibleWallet(operatorPrivateKey);

  const clobClient = new ClobClient(
    'https://clob.polymarket.com',
    137,
    v5Wallet,
    {
      key: creds.apiKey,
      secret: creds.apiSecret,
      passphrase: creds.apiPassphrase,
    },
    2,
    user.safe
  );

  // Get open orders
  console.log('\nOpen Orders:');
  try {
    const openOrders = await clobClient.getOpenOrders();
    if (openOrders.length === 0) {
      console.log('  No open orders');
    } else {
      for (const order of openOrders) {
        console.log(`  Order ID: ${order.id}`);
        console.log(`    Side: ${order.side}`);
        console.log(`    Price: $${order.price}`);
        console.log(`    Size: ${order.original_size} shares`);
        console.log(`    Filled: ${order.size_matched} shares`);
        console.log(`    Status: ${order.status}`);
        console.log(`    Created: ${order.created_at}`);
        console.log('');
      }
    }
  } catch (error: any) {
    console.log('  Error:', error.message);
  }

  // Get trade history
  console.log('Recent Trades:');
  try {
    const trades = await clobClient.getTrades();
    if (trades.length === 0) {
      console.log('  No trades yet');
    } else {
      for (const trade of trades.slice(0, 5)) {
        console.log(`  Trade: ${trade.id}`);
        console.log(`    Side: ${trade.side}`);
        console.log(`    Price: $${trade.price}`);
        console.log(`    Size: ${trade.size}`);
        console.log(`    Time: ${trade.match_time}`);
        console.log('');
      }
    }
  } catch (error: any) {
    console.log('  Error:', error.message);
  }

  // Get balance allowance from CLOB
  console.log('CLOB Balance Info:');
  try {
    const balanceInfo = await clobClient.getBalanceAllowance({
      asset_type: AssetType.COLLATERAL,
    });
    console.log(`  Balance: $${(parseInt(balanceInfo.balance) / 1000000).toFixed(6)}`);
  } catch (error: any) {
    console.log('  Error:', error.message);
  }
}

async function main() {
  console.log('\n╔══════════════════════════════════════════════════════════════╗');
  console.log('║  Check User Positions                                        ║');
  console.log('╚══════════════════════════════════════════════════════════════╝');

  if (!process.env.MASTER_OPERATOR_PRIVATE_KEY || !process.env.POLYGON_RPC_URL) {
    throw new Error('Missing environment variables');
  }

  // Check specific user or all
  const targetEOA = process.argv[2]?.toLowerCase();

  if (targetEOA) {
    const user = USERS.find(u => u.userEOA.toLowerCase() === targetEOA);
    if (user) {
      await checkUserPositions(user);
    } else {
      console.log(`\nUser not found: ${targetEOA}`);
      console.log('Available users:');
      USERS.forEach(u => console.log(`  ${u.name}: ${u.userEOA}`));
    }
  } else {
    for (const user of USERS) {
      await checkUserPositions(user);
    }
  }

  console.log('\n' + '═'.repeat(60) + '\n');
}

main().catch(console.error);