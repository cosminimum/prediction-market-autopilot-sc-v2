/**
 * Cancel Open Orders
 *
 * Cancel existing orders to free up USDC balance
 */

import { ClobClient } from '@polymarket/clob-client';
import { ethers } from 'ethers';
import * as fs from 'fs';
import * as dotenv from 'dotenv';

dotenv.config();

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

async function cancelUserOrders(user: typeof USERS[0]): Promise<void> {
  console.log(`\n${'═'.repeat(60)}`);
  console.log(`Canceling orders for ${user.name}`);
  console.log(`${'═'.repeat(60)}`);

  if (!fs.existsSync(user.credsFile)) {
    console.log('No credentials file found');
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
  const openOrders = await clobClient.getOpenOrders();
  console.log(`Found ${openOrders.length} open orders`);

  if (openOrders.length === 0) {
    console.log('No orders to cancel');
    return;
  }

  // Cancel each order
  for (const order of openOrders) {
    console.log(`\nCanceling order: ${order.id}`);
    console.log(`  Market: ${order.market}`);
    console.log(`  Side: ${order.side}`);
    console.log(`  Price: $${order.price}`);
    console.log(`  Size: ${order.original_size} shares`);

    try {
      const result = await clobClient.cancelOrder({ orderID: order.id });
      console.log(`  ✅ Canceled:`, result);
    } catch (error: any) {
      console.log(`  ❌ Error:`, error.message);
    }
  }
}

async function main() {
  console.log('\n╔══════════════════════════════════════════════════════════════╗');
  console.log('║  Cancel Open Orders                                          ║');
  console.log('╚══════════════════════════════════════════════════════════════╝');

  if (!process.env.MASTER_OPERATOR_PRIVATE_KEY) {
    throw new Error('MASTER_OPERATOR_PRIVATE_KEY not set');
  }

  const targetEOA = process.argv[2]?.toLowerCase();

  if (targetEOA) {
    const user = USERS.find(u => u.userEOA.toLowerCase() === targetEOA);
    if (user) {
      await cancelUserOrders(user);
    } else {
      console.log(`User not found: ${targetEOA}`);
    }
  } else {
    // Cancel for all users
    for (const user of USERS) {
      await cancelUserOrders(user);
    }
  }

  console.log('\n' + '═'.repeat(60) + '\n');
}

main().catch(console.error);