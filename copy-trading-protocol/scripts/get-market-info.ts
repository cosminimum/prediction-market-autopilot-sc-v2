/**
 * Get Market Info
 *
 * Fetch market information from Polymarket including token IDs,
 * current prices, liquidity, and market type.
 *
 * Usage:
 *   npx ts-node scripts/get-market-info.ts <conditionId or tokenId>
 *   npx ts-node scripts/get-market-info.ts 0x1234...
 *   npx ts-node scripts/get-market-info.ts 27118005...
 */

import { ClobClient } from '@polymarket/clob-client';
import { ethers } from 'ethers';
import * as dotenv from 'dotenv';

dotenv.config();

interface MarketInfo {
  conditionId?: string;
  questionId?: string;
  tokens: {
    tokenId: string;
    outcome: string;
    price: number;
    lastTradePrice?: number;
  }[];
  volume?: number;
  liquidity?: number;
  endDate?: string;
  description?: string;
  isNegRisk?: boolean;
}

interface OrderBookSummary {
  tokenId: string;
  bestBid: number;
  bestAsk: number;
  spread: number;
  bidDepth: number;
  askDepth: number;
}

async function getMarketFromTokenId(tokenId: string): Promise<MarketInfo | null> {
  // Create a simple CLOB client without auth for public queries
  const clobClient = new ClobClient('https://clob.polymarket.com', 137);

  try {
    // Get market info from CLOB
    const market = await clobClient.getMarket(tokenId);

    if (!market) {
      return null;
    }

    const tokens: MarketInfo['tokens'] = [];

    // Get order book for this token
    const orderBook = await clobClient.getOrderBook(tokenId);

    let bestAsk = 0;
    let bestBid = 0;

    if (orderBook.asks && orderBook.asks.length > 0) {
      bestAsk = parseFloat(orderBook.asks[0].price);
    }
    if (orderBook.bids && orderBook.bids.length > 0) {
      bestBid = parseFloat(orderBook.bids[0].price);
    }

    // Mid price as current price
    const currentPrice = bestAsk > 0 && bestBid > 0 ? (bestAsk + bestBid) / 2 : bestAsk || bestBid;

    tokens.push({
      tokenId: tokenId,
      outcome: market.outcome || 'Unknown',
      price: currentPrice,
    });

    return {
      conditionId: market.condition_id,
      questionId: market.question_id,
      tokens,
      description: market.question,
      endDate: market.end_date_iso,
    };
  } catch (error: any) {
    console.error(`Error fetching market: ${error.message}`);
    return null;
  }
}

async function getOrderBookSummary(tokenId: string): Promise<OrderBookSummary | null> {
  const clobClient = new ClobClient('https://clob.polymarket.com', 137);

  try {
    const orderBook = await clobClient.getOrderBook(tokenId);

    let bestBid = 0;
    let bestAsk = 0;
    let bidDepth = 0;
    let askDepth = 0;

    if (orderBook.bids && orderBook.bids.length > 0) {
      bestBid = parseFloat(orderBook.bids[0].price);
      // Sum up bid depth (total USDC available)
      bidDepth = orderBook.bids.reduce((sum, bid) => {
        return sum + parseFloat(bid.size) * parseFloat(bid.price);
      }, 0);
    }

    if (orderBook.asks && orderBook.asks.length > 0) {
      bestAsk = parseFloat(orderBook.asks[0].price);
      // Sum up ask depth (total shares available)
      askDepth = orderBook.asks.reduce((sum, ask) => {
        return sum + parseFloat(ask.size) * parseFloat(ask.price);
      }, 0);
    }

    const spread = bestAsk > 0 && bestBid > 0 ? bestAsk - bestBid : 0;

    return {
      tokenId,
      bestBid,
      bestAsk,
      spread,
      bidDepth,
      askDepth,
    };
  } catch (error: any) {
    console.error(`Error fetching order book: ${error.message}`);
    return null;
  }
}

async function getAllMarkets(limit: number = 10): Promise<void> {
  const clobClient = new ClobClient('https://clob.polymarket.com', 137);

  try {
    const markets = await clobClient.getMarkets();

    console.log(`\nFound ${markets.length} markets`);
    console.log('\nFirst ' + limit + ' markets:');
    console.log('-'.repeat(100));

    for (let i = 0; i < Math.min(limit, markets.length); i++) {
      const market = markets[i];
      console.log(`\n${i + 1}. ${market.question || 'No description'}`);
      console.log(`   Condition ID: ${market.condition_id}`);
      console.log(`   End Date: ${market.end_date_iso || 'N/A'}`);

      if (market.tokens) {
        for (const token of market.tokens) {
          console.log(`   Token (${token.outcome}): ${token.token_id}`);
          console.log(`     Price: $${token.price}`);
        }
      }
    }
  } catch (error: any) {
    console.error(`Error fetching markets: ${error.message}`);
  }
}

async function searchMarkets(query: string): Promise<void> {
  const clobClient = new ClobClient('https://clob.polymarket.com', 137);

  try {
    const markets = await clobClient.getMarkets();

    const matchingMarkets = markets.filter((market) =>
      market.question?.toLowerCase().includes(query.toLowerCase())
    );

    console.log(`\nFound ${matchingMarkets.length} markets matching "${query}":`);
    console.log('-'.repeat(100));

    for (const market of matchingMarkets.slice(0, 10)) {
      console.log(`\n${market.question}`);
      console.log(`  Condition ID: ${market.condition_id}`);

      if (market.tokens) {
        for (const token of market.tokens) {
          console.log(`  ${token.outcome} Token: ${token.token_id}`);
          console.log(`    Price: $${token.price}`);
        }
      }
    }

    if (matchingMarkets.length > 10) {
      console.log(`\n... and ${matchingMarkets.length - 10} more`);
    }
  } catch (error: any) {
    console.error(`Error searching markets: ${error.message}`);
  }
}

async function main() {
  console.log('\n' + '='.repeat(60));
  console.log('  GET MARKET INFO');
  console.log('='.repeat(60));

  const args = process.argv.slice(2);

  if (args.length === 0) {
    console.log('\nUsage:');
    console.log('  Get specific market by token ID:');
    console.log('    npx ts-node scripts/get-market-info.ts <tokenId>');
    console.log('');
    console.log('  List all markets:');
    console.log('    npx ts-node scripts/get-market-info.ts --list [limit]');
    console.log('');
    console.log('  Search markets:');
    console.log('    npx ts-node scripts/get-market-info.ts --search <query>');
    console.log('');
    console.log('Examples:');
    console.log('  npx ts-node scripts/get-market-info.ts 27118005...');
    console.log('  npx ts-node scripts/get-market-info.ts --list 20');
    console.log('  npx ts-node scripts/get-market-info.ts --search "Bitcoin"');
    process.exit(1);
  }

  if (args[0] === '--list') {
    const limit = args[1] ? parseInt(args[1]) : 10;
    await getAllMarkets(limit);
  } else if (args[0] === '--search') {
    if (args.length < 2) {
      throw new Error('Search query required');
    }
    const query = args.slice(1).join(' ');
    await searchMarkets(query);
  } else {
    const tokenId = args[0];

    console.log(`\nFetching market info for token: ${tokenId}`);

    // Get market info
    const marketInfo = await getMarketFromTokenId(tokenId);

    if (marketInfo) {
      console.log('\n--- Market Information ---');
      if (marketInfo.description) {
        console.log(`Question: ${marketInfo.description}`);
      }
      if (marketInfo.conditionId) {
        console.log(`Condition ID: ${marketInfo.conditionId}`);
      }
      if (marketInfo.endDate) {
        console.log(`End Date: ${marketInfo.endDate}`);
      }

      console.log('\nTokens:');
      for (const token of marketInfo.tokens) {
        console.log(`  ${token.outcome}: ${token.tokenId}`);
        console.log(`    Current Price: $${token.price.toFixed(4)}`);
      }
    } else {
      console.log('Market not found or error fetching info');
    }

    // Get order book
    console.log('\n--- Order Book Summary ---');
    const orderBookSummary = await getOrderBookSummary(tokenId);

    if (orderBookSummary) {
      console.log(`Best Bid: $${orderBookSummary.bestBid.toFixed(4)}`);
      console.log(`Best Ask: $${orderBookSummary.bestAsk.toFixed(4)}`);
      console.log(`Spread: $${orderBookSummary.spread.toFixed(4)} (${((orderBookSummary.spread / orderBookSummary.bestAsk) * 100).toFixed(2)}%)`);
      console.log(`Bid Depth: $${orderBookSummary.bidDepth.toFixed(2)}`);
      console.log(`Ask Depth: $${orderBookSummary.askDepth.toFixed(2)}`);

      // Implied probability (mid price)
      const midPrice = (orderBookSummary.bestBid + orderBookSummary.bestAsk) / 2;
      console.log(`\nImplied Probability: ${(midPrice * 100).toFixed(1)}%`);
    } else {
      console.log('Could not fetch order book');
    }
  }

  console.log('\n' + '='.repeat(60) + '\n');
}

main().catch(console.error);