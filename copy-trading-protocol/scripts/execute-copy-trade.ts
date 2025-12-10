/**
 * Execute Copy Trade
 *
 * Core copy trading logic - executes a trade for all registered users
 * proportionally based on their Safe balance.
 *
 * Usage:
 *   npx ts-node scripts/execute-copy-trade.ts <tokenId> <side> <masterAmount>
 *   npx ts-node scripts/execute-copy-trade.ts 27118005682285918993655007097581489752967238777541949407788676156434813461406 BUY 100
 */

import { ClobClient, OrderType, Side, AssetType } from '@polymarket/clob-client';
import { ethers } from 'ethers';
import * as fs from 'fs';
import * as dotenv from 'dotenv';

dotenv.config();

const USDC_POLYGON = '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174';

// Load users from deployments
interface UserConfig {
  name: string;
  userEOA: string;
  operator: string;
  safe: string;
}

function loadUsers(): UserConfig[] {
  const deploymentsDir = '.deployments';
  if (!fs.existsSync(deploymentsDir)) {
    throw new Error('No .deployments directory found. Run setup-operators-complete.ts first.');
  }

  const users: UserConfig[] = [];
  const files = fs.readdirSync(deploymentsDir);

  for (const file of files) {
    if (file.endsWith('.json')) {
      const data = JSON.parse(fs.readFileSync(`${deploymentsDir}/${file}`, 'utf-8'));
      users.push({
        name: data.name || file.replace('.json', ''),
        userEOA: data.userEOA,
        operator: data.operator,
        safe: data.safe,
      });
    }
  }

  return users;
}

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

interface TradeResult {
  user: string;
  safe: string;
  success: boolean;
  orderId?: string;
  txHash?: string;
  amount?: number;
  shares?: number;
  error?: string;
}

async function executeCopyTrade(
  tokenId: string,
  side: 'BUY' | 'SELL',
  masterAmount: number
): Promise<TradeResult[]> {
  const users = loadUsers();
  const provider = new ethers.JsonRpcProvider(process.env.POLYGON_RPC_URL!);
  const usdc = new ethers.Contract(
    USDC_POLYGON,
    ['function balanceOf(address) view returns (uint256)'],
    provider
  );

  console.log(`\nExecuting ${side} copy trade`);
  console.log(`Token ID: ${tokenId}`);
  console.log(`Master trade amount: $${masterAmount}`);
  console.log(`Users to copy: ${users.length}\n`);

  const results: TradeResult[] = [];

  // Get total AUM to calculate proportional amounts
  let totalAUM = 0n;
  const userBalances: Map<string, bigint> = new Map();

  for (const user of users) {
    const balance = await usdc.balanceOf(user.safe);
    userBalances.set(user.userEOA, balance);
    totalAUM += balance;
    console.log(`${user.name} Safe balance: $${(Number(balance) / 1e6).toFixed(2)}`);
  }

  console.log(`\nTotal AUM: $${(Number(totalAUM) / 1e6).toFixed(2)}`);

  if (totalAUM === 0n) {
    console.log('No funds available for trading');
    return results;
  }

  // Execute trades for each user
  for (const user of users) {
    console.log(`\n--- Processing ${user.name} ---`);

    const userBalance = userBalances.get(user.userEOA)!;
    if (userBalance === 0n) {
      console.log(`Skipping ${user.name} - no balance`);
      results.push({
        user: user.name,
        safe: user.safe,
        success: false,
        error: 'No balance',
      });
      continue;
    }

    // Calculate proportional amount (same percentage of their balance as master)
    // For simplicity, we use a fixed percentage or the master amount scaled
    const userAmount = Math.min(
      masterAmount,
      Number(userBalance) / 1e6 * 0.95 // Use max 95% of balance
    );

    // Ensure minimum order size
    if (userAmount < 1.01) {
      console.log(`Skipping ${user.name} - below $1 minimum`);
      results.push({
        user: user.name,
        safe: user.safe,
        success: false,
        error: 'Below minimum order size',
      });
      continue;
    }

    try {
      // Load credentials
      const credsPath = `.credentials/operator-${user.operator.toLowerCase()}.json`;
      if (!fs.existsSync(credsPath)) {
        throw new Error(`Missing credentials at ${credsPath}`);
      }
      const creds = JSON.parse(fs.readFileSync(credsPath, 'utf-8'));

      // Create CLOB client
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
        2, // SignatureType.POLY_GNOSIS_SAFE
        user.safe
      );

      // Update balance allowance
      await clobClient.updateBalanceAllowance({
        asset_type: AssetType.COLLATERAL,
      });

      // Get order book
      const orderBook = await clobClient.getOrderBook(tokenId);

      let price: number;
      let shares: number;

      if (side === 'BUY') {
        if (!orderBook.asks || orderBook.asks.length === 0) {
          throw new Error('No asks available');
        }
        price = parseFloat(orderBook.asks[0].price);
        shares = Math.ceil((userAmount / price) * 100) / 100;
      } else {
        if (!orderBook.bids || orderBook.bids.length === 0) {
          throw new Error('No bids available');
        }
        price = parseFloat(orderBook.bids[0].price);
        // For SELL, we need to have the tokens first
        // This would require checking token balance
        shares = Math.floor((userAmount / price) * 100) / 100;
      }

      console.log(`Price: $${price}, Shares: ${shares}, Amount: $${(shares * price).toFixed(4)}`);

      // Create and post order
      const order = await clobClient.createOrder({
        tokenID: tokenId,
        price: price,
        size: shares,
        side: side === 'BUY' ? Side.BUY : Side.SELL,
        feeRateBps: 0,
      });

      const response = await clobClient.postOrder(order, OrderType.GTC);

      console.log(`Order ID: ${response.orderID}`);
      console.log(`Status: ${response.status}`);

      results.push({
        user: user.name,
        safe: user.safe,
        success: true,
        orderId: response.orderID,
        txHash: response.transactionsHashes?.[0],
        amount: shares * price,
        shares: parseFloat(response.takingAmount || String(shares)),
      });

      // Small delay to avoid rate limiting
      await new Promise((resolve) => setTimeout(resolve, 500));
    } catch (error: any) {
      console.error(`Error for ${user.name}:`, error.message);
      results.push({
        user: user.name,
        safe: user.safe,
        success: false,
        error: error.message,
      });
    }
  }

  return results;
}

async function main() {
  console.log('\n' + '='.repeat(60));
  console.log('  COPY TRADE EXECUTOR');
  console.log('='.repeat(60));

  const args = process.argv.slice(2);
  if (args.length < 3) {
    console.log('\nUsage: npx ts-node scripts/execute-copy-trade.ts <tokenId> <BUY|SELL> <amount>');
    console.log('\nExample:');
    console.log('  npx ts-node scripts/execute-copy-trade.ts 27118005... BUY 10');
    process.exit(1);
  }

  const tokenId = args[0];
  const side = args[1].toUpperCase() as 'BUY' | 'SELL';
  const masterAmount = parseFloat(args[2]);

  if (side !== 'BUY' && side !== 'SELL') {
    throw new Error('Side must be BUY or SELL');
  }

  if (isNaN(masterAmount) || masterAmount <= 0) {
    throw new Error('Amount must be a positive number');
  }

  const results = await executeCopyTrade(tokenId, side, masterAmount);

  console.log('\n' + '='.repeat(60));
  console.log('  TRADE SUMMARY');
  console.log('='.repeat(60));

  let successful = 0;
  let failed = 0;
  let totalAmount = 0;

  for (const result of results) {
    if (result.success) {
      successful++;
      totalAmount += result.amount || 0;
      console.log(`\n${result.user}: SUCCESS`);
      console.log(`  Order ID: ${result.orderId}`);
      console.log(`  Amount: $${result.amount?.toFixed(4)}`);
      console.log(`  Shares: ${result.shares}`);
      if (result.txHash) {
        console.log(`  TX: https://polygonscan.com/tx/${result.txHash}`);
      }
    } else {
      failed++;
      console.log(`\n${result.user}: FAILED - ${result.error}`);
    }
  }

  console.log('\n' + '-'.repeat(60));
  console.log(`Total successful: ${successful}`);
  console.log(`Total failed: ${failed}`);
  console.log(`Total volume: $${totalAmount.toFixed(2)}`);
  console.log('='.repeat(60) + '\n');
}

main().catch(console.error);
