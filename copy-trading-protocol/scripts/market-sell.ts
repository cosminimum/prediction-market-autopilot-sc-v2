/**
 * Market Sell
 *
 * Sell outcome tokens at market price for a user's Safe.
 *
 * Usage:
 *   npx ts-node scripts/market-sell.ts <userEOA> <tokenId> <shares>
 *   npx ts-node scripts/market-sell.ts 0xbdf3... 27118005... 1.5
 *   npx ts-node scripts/market-sell.ts 0xbdf3... 27118005... --all
 */

import { ClobClient, OrderType, Side, AssetType } from '@polymarket/clob-client';
import { ethers } from 'ethers';
import * as fs from 'fs';
import * as dotenv from 'dotenv';

dotenv.config();

const CONDITIONAL_TOKENS = '0x4D97DCd97eC945f40cF65F87097ACe5EA0476045';
const CTF_EXCHANGE = '0x4bFb41d5B3570DeFd03C39a9A4D8dE6Bd8B8982E';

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

interface SellResult {
  success: boolean;
  orderId?: string;
  txHash?: string;
  sharesSold?: number;
  usdcReceived?: number;
  price?: number;
  error?: string;
}

async function marketSell(
  userEOA: string,
  tokenId: string,
  sharesToSell: number | 'all'
): Promise<SellResult> {
  console.log('\n' + '='.repeat(60));
  console.log('  MARKET SELL');
  console.log('='.repeat(60));

  const provider = new ethers.JsonRpcProvider(process.env.POLYGON_RPC_URL!);
  const operatorPrivateKey = getOperatorPrivateKey(userEOA);
  const operatorWallet = new ethers.Wallet(operatorPrivateKey);
  const safeAddress = await getSafeAddress(operatorWallet.address, provider);

  console.log(`\nUser EOA: ${userEOA}`);
  console.log(`Operator: ${operatorWallet.address}`);
  console.log(`Safe: ${safeAddress}`);
  console.log(`Token ID: ${tokenId}`);

  // Check token balance
  const ct = new ethers.Contract(
    CONDITIONAL_TOKENS,
    ['function balanceOf(address owner, uint256 id) view returns (uint256)'],
    provider
  );

  const tokenBalance = await ct.balanceOf(safeAddress, tokenId);
  const tokenBalanceFormatted = Number(tokenBalance) / 1e6; // Conditional tokens have 6 decimals

  console.log(`Token Balance: ${tokenBalanceFormatted} shares`);

  if (tokenBalance === 0n) {
    return {
      success: false,
      error: 'No tokens to sell',
    };
  }

  // Determine shares to sell
  let actualShares: number;
  if (sharesToSell === 'all') {
    actualShares = tokenBalanceFormatted;
  } else {
    if (sharesToSell > tokenBalanceFormatted) {
      return {
        success: false,
        error: `Insufficient tokens. Have ${tokenBalanceFormatted}, trying to sell ${sharesToSell}`,
      };
    }
    actualShares = sharesToSell;
  }

  // Round to 2 decimals
  actualShares = Math.floor(actualShares * 100) / 100;

  if (actualShares < 0.01) {
    return {
      success: false,
      error: 'Sell amount too small (minimum 0.01 shares)',
    };
  }

  console.log(`Shares to sell: ${actualShares}`);

  // Load credentials
  const credsPath = `.credentials/operator-${operatorWallet.address.toLowerCase()}.json`;
  if (!fs.existsSync(credsPath)) {
    throw new Error(`Missing credentials at ${credsPath}`);
  }
  const creds = JSON.parse(fs.readFileSync(credsPath, 'utf-8'));

  // Create CLOB client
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
    safeAddress
  );

  // Update balance allowances
  console.log('\nUpdating balance allowances...');
  await clobClient.updateBalanceAllowance({
    asset_type: AssetType.CONDITIONAL,
  });

  // Get order book for best bid
  const orderBook = await clobClient.getOrderBook(tokenId);

  if (!orderBook.bids || orderBook.bids.length === 0) {
    return {
      success: false,
      error: 'No bids available in order book',
    };
  }

  const bestBid = parseFloat(orderBook.bids[0].price);
  const availableSize = parseFloat(orderBook.bids[0].size);

  console.log(`Best bid price: $${bestBid}`);
  console.log(`Available size: ${availableSize}`);

  // Check if there's enough liquidity
  if (actualShares > availableSize) {
    console.log(`Warning: Selling more than top bid size. May get partial fill.`);
  }

  const expectedUsdc = actualShares * bestBid;
  console.log(`Expected USDC: $${expectedUsdc.toFixed(4)}`);

  // Ensure minimum order value
  if (expectedUsdc < 1.0) {
    return {
      success: false,
      error: `Order value $${expectedUsdc.toFixed(4)} below $1 minimum`,
    };
  }

  try {
    // Create SELL order
    console.log('\nCreating sell order...');
    const order = await clobClient.createOrder({
      tokenID: tokenId,
      price: bestBid,
      size: actualShares,
      side: Side.SELL,
      feeRateBps: 0,
    });

    console.log('Posting order...');
    const response = await clobClient.postOrder(order, OrderType.GTC);

    console.log(`\nOrder ID: ${response.orderID}`);
    console.log(`Status: ${response.status}`);

    const sharesSold = parseFloat(response.makingAmount || String(actualShares));
    const usdcReceived = parseFloat(response.takingAmount || String(expectedUsdc));

    if (response.takingAmount) {
      console.log(`USDC Received: $${usdcReceived.toFixed(6)}`);
    }
    if (response.makingAmount) {
      console.log(`Shares Sold: ${sharesSold}`);
    }

    if (response.transactionsHashes && response.transactionsHashes.length > 0) {
      console.log('\nTransaction Hashes:');
      for (const hash of response.transactionsHashes) {
        console.log(`  https://polygonscan.com/tx/${hash}`);
      }
    }

    return {
      success: true,
      orderId: response.orderID,
      txHash: response.transactionsHashes?.[0],
      sharesSold,
      usdcReceived,
      price: bestBid,
    };
  } catch (error: any) {
    console.error(`Error: ${error.message}`);
    if (error.response) {
      console.error('Response:', JSON.stringify(error.response.data));
    }
    return {
      success: false,
      error: error.message,
    };
  }
}

async function main() {
  const args = process.argv.slice(2);

  if (args.length < 2) {
    console.log('Usage:');
    console.log('  npx ts-node scripts/market-sell.ts <userEOA> <tokenId> <shares>');
    console.log('  npx ts-node scripts/market-sell.ts <userEOA> <tokenId> --all');
    console.log('');
    console.log('Examples:');
    console.log('  npx ts-node scripts/market-sell.ts 0xbdf3... 27118005... 1.5');
    console.log('  npx ts-node scripts/market-sell.ts 0xbdf3... 27118005... --all');
    process.exit(1);
  }

  const userEOA = args[0];
  const tokenId = args[1];
  const sharesArg = args[2] || '--all';

  const shares = sharesArg === '--all' ? 'all' : parseFloat(sharesArg);

  if (shares !== 'all' && (isNaN(shares) || shares <= 0)) {
    throw new Error('Shares must be a positive number or --all');
  }

  const result = await marketSell(userEOA, tokenId, shares);

  console.log('\n' + '='.repeat(60));
  console.log('  RESULT');
  console.log('='.repeat(60));

  if (result.success) {
    console.log('Status: SUCCESS');
    console.log(`Order ID: ${result.orderId}`);
    console.log(`Shares Sold: ${result.sharesSold}`);
    console.log(`USDC Received: $${result.usdcReceived?.toFixed(6)}`);
    console.log(`Price: $${result.price}`);
    if (result.txHash) {
      console.log(`TX: https://polygonscan.com/tx/${result.txHash}`);
    }
  } else {
    console.log('Status: FAILED');
    console.log(`Error: ${result.error}`);
  }

  console.log('='.repeat(60) + '\n');
}

main().catch(console.error);