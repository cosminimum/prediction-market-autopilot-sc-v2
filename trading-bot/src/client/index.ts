/**
 * Polymarket Client
 *
 * Wrapper around Polymarket CLOB client using Gnosis Safe wallet
 * for gasless trading with signature_type=2 (POLY_GNOSIS_SAFE).
 */

import { ClobClient, OrderType, Side as ClobSide, AssetType } from "@polymarket/clob-client";
import { ethers } from "ethers";
import { config } from "../config";
import {
  Market,
  OrderBook,
  TradeResult,
  Side,
  Timeframe,
  Position,
} from "../types";

// ============================================================================
// Constants
// ============================================================================

export const POLYGON_CHAIN_ID = 137;
export const USDC_POLYGON = "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174"; // USDC.e
export const NATIVE_USDC = "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359";
export const CTF_ADDRESS = "0x4D97DCd97eC945f40cF65F87097ACe5EA0476045";
export const CTF_EXCHANGE = "0x4bFb41d5B3570DeFd03C39a9A4D8dE6Bd8B8982E";
export const NEG_RISK_EXCHANGE = "0xC5d563A36AE78145C45a50134d48A1215220f80a";
export const NEG_RISK_ADAPTER = "0xd91E80cF2E7be2e162c6513ceD06f1dD0dA35296";

// Safe wallet ABI for executing transactions
const SAFE_ABI = [
  "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) external payable returns (bool success)",
  "function nonce() external view returns (uint256)",
  "function getThreshold() external view returns (uint256)",
  "function getOwners() external view returns (address[])",
  "function domainSeparator() external view returns (bytes32)",
  "function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 _nonce) external view returns (bytes32)",
];

// CTF ABI for position redemption
const CTF_ABI = [
  "function redeemPositions(address collateralToken, bytes32 parentCollectionId, bytes32 conditionId, uint256[] indexSets) external",
  "function balanceOf(address owner, uint256 id) view returns (uint256)",
  "function payoutDenominator(bytes32 conditionId) view returns (uint256)",
  "function payoutNumerators(bytes32 conditionId, uint256 index) view returns (uint256)",
  "function getPositionId(address collateralToken, bytes32 collectionId) view returns (uint256)",
  "function getCollectionId(bytes32 parentCollectionId, bytes32 conditionId, uint256 indexSet) view returns (bytes32)",
];

// NegRiskAdapter ABI for position redemption (crypto markets)
const NEG_RISK_ADAPTER_ABI = [
  "function redeemPositions(bytes32 conditionId, uint256[] amounts) external",
  "function balanceOf(address owner, uint256 id) view returns (uint256)",
  "function isApprovedForAll(address owner, address operator) view returns (bool)",
  "function setApprovalForAll(address operator, bool approved) external",
  "function getPositionId(bytes32 questionId, bool outcome) view returns (uint256)",
];

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Derive operator private key from master key and user EOA.
 */
export function deriveOperatorKey(masterKey: string, userEOA: string): string {
  const normalizedAddress = ethers.getAddress(userEOA);
  return ethers.solidityPackedKeccak256(
    ["string", "address"],
    [masterKey, normalizedAddress]
  );
}

/**
 * Create v5-compatible wallet wrapper for CLOB client.
 */
function createV5CompatibleWallet(wallet: ethers.Wallet): any {
  return new Proxy(wallet, {
    get(target: any, prop: string) {
      if (prop === "_signTypedData") {
        return async (domain: any, types: any, value: any) => {
          return target.signTypedData(domain, types, value);
        };
      }
      return target[prop];
    },
  });
}

// ============================================================================
// PolymarketClient Class
// ============================================================================

export class PolymarketClient {
  private clobClient: ClobClient;
  private provider: ethers.JsonRpcProvider;
  private safeAddress: string;
  private operatorAddress: string;

  constructor() {
    // Derive operator private key
    const operatorPrivateKey = deriveOperatorKey(
      config.masterOperatorKey,
      config.userEoa
    );

    this.safeAddress = config.safe.safeAddress;
    this.operatorAddress = config.safe.operatorAddress;
    this.provider = new ethers.JsonRpcProvider(config.polygonRpcUrl);

    // Create v5-compatible wallet
    const wallet = new ethers.Wallet(operatorPrivateKey);
    const v5Wallet = createV5CompatibleWallet(wallet);

    // Create CLOB client with signature_type=2 (POLY_GNOSIS_SAFE)
    this.clobClient = new ClobClient(
      config.clobHost,
      POLYGON_CHAIN_ID,
      v5Wallet,
      {
        key: config.safe.apiKey,
        secret: config.safe.apiSecret,
        passphrase: config.safe.apiPassphrase,
      },
      2, // SignatureType.POLY_GNOSIS_SAFE
      config.safe.safeAddress
    );
  }

  /**
   * Get Safe wallet address.
   */
  getSafeAddress(): string {
    return this.safeAddress;
  }

  /**
   * Get operator address.
   */
  getOperatorAddress(): string {
    return this.operatorAddress;
  }

  /**
   * Get USDC.e balance of the Safe wallet.
   */
  async getBalance(): Promise<number> {
    const usdc = new ethers.Contract(
      USDC_POLYGON,
      ["function balanceOf(address) view returns (uint256)"],
      this.provider
    );
    const balance = await usdc.balanceOf(this.safeAddress);
    return Number(balance) / 1e6; // USDC has 6 decimals
  }

  /**
   * Update balance allowance for trading.
   */
  async updateAllowance(): Promise<void> {
    await this.clobClient.updateBalanceAllowance({
      asset_type: AssetType.COLLATERAL,
    });
  }

  /**
   * Get order book for a token.
   */
  async getOrderBook(tokenId: string): Promise<OrderBook> {
    return await this.clobClient.getOrderBook(tokenId);
  }

  /**
   * Get current market price for a token.
   */
  async getPrice(tokenId: string): Promise<{ bid: number; ask: number }> {
    const orderBook = await this.getOrderBook(tokenId);

    const bid =
      orderBook.bids && orderBook.bids.length > 0
        ? parseFloat(orderBook.bids[0].price)
        : 0;

    const ask =
      orderBook.asks && orderBook.asks.length > 0
        ? parseFloat(orderBook.asks[0].price)
        : 1;

    return { bid, ask };
  }

  /**
   * Place a market buy order using WebSocket price (FAST - no REST orderbook fetch).
   * Use this when you have fresh WS price data for minimal latency.
   */
  async marketBuyWithWsPrice(
    tokenId: string,
    usdAmount: number,
    wsAskPrice: number,
    maxRetries: number = 2
  ): Promise<TradeResult> {
    const MIN_ORDER_VALUE = 1.02;

    if (usdAmount < MIN_ORDER_VALUE) {
      return { success: false, error: `Minimum order value is $${MIN_ORDER_VALUE.toFixed(2)}` };
    }

    if (wsAskPrice <= 0 || wsAskPrice >= 1) {
      return { success: false, error: `Invalid WS price: ${wsAskPrice}` };
    }

    let lastError = "";

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        // Calculate shares using WS price (no REST fetch!)
        let shares = Math.ceil((usdAmount / wsAskPrice) * 100) / 100;

        if (shares * wsAskPrice < MIN_ORDER_VALUE) {
          shares = Math.ceil((MIN_ORDER_VALUE / wsAskPrice) * 100) / 100;
        }

        if (shares < 0.01) {
          return { success: false, error: "Order size too small" };
        }

        console.log(
          `[BUY-WS] ${shares.toFixed(2)} shares @ $${wsAskPrice.toFixed(4)} = $${(shares * wsAskPrice).toFixed(4)}${attempt > 0 ? ` (retry ${attempt})` : ""}`
        );

        const order = await this.clobClient.createOrder({
          tokenID: tokenId,
          price: wsAskPrice,
          size: shares,
          side: ClobSide.BUY,
          feeRateBps: 0,
        });

        const response = await this.clobClient.postOrder(order, OrderType.FAK);

        return {
          success: true,
          orderId: response.orderID,
          transactionHash: response.transactionsHashes?.[0],
          price: wsAskPrice,
          size: shares,
          side: Side.BUY,
        };
      } catch (error: any) {
        lastError = error.message;
        console.error(`Market buy (WS) error (attempt ${attempt + 1}/${maxRetries + 1}):`, error.message);

        if (attempt < maxRetries) {
          const delay = 100 * Math.pow(2, attempt);
          await new Promise(resolve => setTimeout(resolve, delay));
        }
      }
    }

    return { success: false, error: lastError };
  }

  /**
   * Place a market sell order using WebSocket price (FAST - no REST orderbook fetch).
   * Use this when you have fresh WS price data for minimal latency.
   */
  async marketSellWithWsPrice(
    tokenId: string,
    shares: number,
    wsBidPrice: number,
    maxRetries: number = 2
  ): Promise<TradeResult> {
    if (wsBidPrice <= 0 || wsBidPrice >= 1) {
      return { success: false, error: `Invalid WS price: ${wsBidPrice}` };
    }

    let lastError = "";

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        console.log(
          `[SELL-WS] ${shares.toFixed(2)} shares @ $${wsBidPrice.toFixed(4)} = $${(shares * wsBidPrice).toFixed(4)}${attempt > 0 ? ` (retry ${attempt})` : ""}`
        );

        const order = await this.clobClient.createOrder({
          tokenID: tokenId,
          price: wsBidPrice,
          size: shares,
          side: ClobSide.SELL,
          feeRateBps: 0,
        });

        const response = await this.clobClient.postOrder(order, OrderType.FAK);

        return {
          success: true,
          orderId: response.orderID,
          transactionHash: response.transactionsHashes?.[0],
          price: wsBidPrice,
          size: shares,
          side: Side.SELL,
        };
      } catch (error: any) {
        lastError = error.message;
        console.error(`Market sell (WS) error (attempt ${attempt + 1}/${maxRetries + 1}):`, error.message);

        if (attempt < maxRetries) {
          const delay = 100 * Math.pow(2, attempt);
          await new Promise(resolve => setTimeout(resolve, delay));
        }
      }
    }

    return { success: false, error: lastError };
  }

  /**
   * Place a market buy order with retry logic.
   */
  async marketBuy(tokenId: string, usdAmount: number, maxRetries: number = 2): Promise<TradeResult> {
    // CLOB minimum order value is $1.00
    // Use $1.02 as minimum to account for rounding in CLOB calculations
    const MIN_ORDER_VALUE = 1.02;

    if (usdAmount < MIN_ORDER_VALUE) {
      return { success: false, error: `Minimum order value is $${MIN_ORDER_VALUE.toFixed(2)}` };
    }

    let lastError = "";

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const orderBook = await this.getOrderBook(tokenId);

        if (!orderBook.asks || orderBook.asks.length === 0) {
          return { success: false, error: "No asks available in order book" };
        }

        const price = parseFloat(orderBook.asks[0].price);

        // Calculate shares - use ceil to avoid underfilling
        // This ensures we get at least the requested USD amount worth of shares
        let shares = Math.ceil((usdAmount / price) * 100) / 100;

        // Ensure order value meets minimum after rounding
        if (shares * price < MIN_ORDER_VALUE) {
          shares = Math.ceil((MIN_ORDER_VALUE / price) * 100) / 100;
        }

        if (shares < 0.01) {
          return { success: false, error: "Order size too small" };
        }

        console.log(
          `[BUY] ${shares.toFixed(2)} shares @ $${price.toFixed(4)} = $${(shares * price).toFixed(4)}${attempt > 0 ? ` (retry ${attempt})` : ""}`
        );

        const order = await this.clobClient.createOrder({
          tokenID: tokenId,
          price: price,
          size: shares,
          side: ClobSide.BUY,
          feeRateBps: 0,
        });

        // Use FAK (Fill and Kill) - fills what's available immediately, cancels rest
        // Better than GTC which leaves unfilled orders on book at stale prices
        // FAK is preferred over FOK because FOK fails entirely if not fully fillable
        const response = await this.clobClient.postOrder(order, OrderType.FAK);

        return {
          success: true,
          orderId: response.orderID,
          transactionHash: response.transactionsHashes?.[0],
          price,
          size: shares,
          side: Side.BUY,
        };
      } catch (error: any) {
        lastError = error.message;
        console.error(`Market buy error (attempt ${attempt + 1}/${maxRetries + 1}):`, error.message);

        // Exponential backoff: 100ms, 200ms, 400ms...
        if (attempt < maxRetries) {
          const delay = 100 * Math.pow(2, attempt);
          await new Promise(resolve => setTimeout(resolve, delay));
        }
      }
    }

    return { success: false, error: lastError };
  }

  /**
   * Place a market sell order with retry logic.
   */
  async marketSell(tokenId: string, shares: number, maxRetries: number = 2): Promise<TradeResult> {
    let lastError = "";

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const orderBook = await this.getOrderBook(tokenId);

        if (!orderBook.bids || orderBook.bids.length === 0) {
          return { success: false, error: "No bids available in order book" };
        }

        const price = parseFloat(orderBook.bids[0].price);

        console.log(
          `[SELL] ${shares.toFixed(2)} shares @ $${price.toFixed(4)} = $${(shares * price).toFixed(4)}${attempt > 0 ? ` (retry ${attempt})` : ""}`
        );

        const order = await this.clobClient.createOrder({
          tokenID: tokenId,
          price: price,
          size: shares,
          side: ClobSide.SELL,
          feeRateBps: 0,
        });

        // Use FAK (Fill and Kill) for immediate execution
        const response = await this.clobClient.postOrder(order, OrderType.FAK);

        return {
          success: true,
          orderId: response.orderID,
          transactionHash: response.transactionsHashes?.[0],
          price,
          size: shares,
          side: Side.SELL,
        };
      } catch (error: any) {
        lastError = error.message;
        console.error(`Market sell error (attempt ${attempt + 1}/${maxRetries + 1}):`, error.message);

        // Exponential backoff: 100ms, 200ms, 400ms...
        if (attempt < maxRetries) {
          const delay = 100 * Math.pow(2, attempt);
          await new Promise(resolve => setTimeout(resolve, delay));
        }
      }
    }

    return { success: false, error: lastError };
  }

  /**
   * Place a limit order.
   */
  async limitOrder(
    tokenId: string,
    side: Side,
    price: number,
    shares: number
  ): Promise<TradeResult> {
    try {
      console.log(
        `[LIMIT ${side}] ${shares.toFixed(2)} shares @ $${price.toFixed(4)}`
      );

      const order = await this.clobClient.createOrder({
        tokenID: tokenId,
        price: price,
        size: shares,
        side: side === Side.BUY ? ClobSide.BUY : ClobSide.SELL,
        feeRateBps: 0,
      });

      const response = await this.clobClient.postOrder(order, OrderType.GTC);

      return {
        success: true,
        orderId: response.orderID,
        transactionHash: response.transactionsHashes?.[0],
        price,
        size: shares,
        side,
      };
    } catch (error: any) {
      console.error("Limit order error:", error.message);
      return { success: false, error: error.message };
    }
  }

  /**
   * Place a passive maker order (GTC limit order inside the spread).
   * Gets paid the spread instead of paying it - adds 30-50% total P&L improvement.
   *
   * @param tokenId - The token ID to trade
   * @param side - BUY or SELL
   * @param price - Limit price (should be 1-2 ticks inside spread)
   * @param sizeUsd - Position size in USD
   * @param expirationSec - Order expiration in seconds (default 5 minutes)
   */
  async placePassiveMakerOrder(
    tokenId: string,
    side: Side,
    price: number,
    sizeUsd: number,
    expirationSec: number = 300
  ): Promise<TradeResult> {
    try {
      // Validate price bounds
      if (price <= 0.01 || price >= 0.99) {
        return { success: false, error: "Price out of valid range (0.01-0.99)" };
      }

      // Calculate shares from USD amount
      const shares = Math.round((sizeUsd / price) * 100) / 100;

      if (shares < 0.01) {
        return { success: false, error: "Order size too small" };
      }

      console.log(
        `[MAKER ${side}] ${shares.toFixed(2)} shares @ $${price.toFixed(4)} = $${(shares * price).toFixed(2)} (expires ${expirationSec}s)`
      );

      const order = await this.clobClient.createOrder({
        tokenID: tokenId,
        price: price,
        size: shares,
        side: side === Side.BUY ? ClobSide.BUY : ClobSide.SELL,
        feeRateBps: 0,
        expiration: Math.floor(Date.now() / 1000) + expirationSec,
      });

      // GTC = Good-Til-Canceled (will sit on book until filled or expired)
      const response = await this.clobClient.postOrder(order, OrderType.GTC);

      return {
        success: true,
        orderId: response.orderID,
        transactionHash: response.transactionsHashes?.[0],
        price,
        size: shares,
        side,
      };
    } catch (error: any) {
      console.error("Passive maker order error:", error.message);
      return { success: false, error: error.message };
    }
  }

  /**
   * Get open orders for the Safe wallet.
   */
  async getOpenOrders(): Promise<any[]> {
    try {
      const client = this.clobClient as any;
      const orders = await client.getOpenOrders();
      return orders || [];
    } catch (error) {
      console.error("Error fetching orders:", error);
      return [];
    }
  }

  /**
   * Cancel an order.
   */
  async cancelOrder(orderId: string): Promise<boolean> {
    try {
      await this.clobClient.cancelOrder({ orderID: orderId });
      return true;
    } catch (error) {
      console.error("Error canceling order:", error);
      return false;
    }
  }

  /**
   * Cancel all open orders.
   */
  async cancelAllOrders(): Promise<number> {
    const orders = await this.getOpenOrders();
    let cancelled = 0;

    for (const order of orders) {
      if (await this.cancelOrder(order.id)) {
        cancelled++;
      }
    }

    return cancelled;
  }

  /**
   * Get positions from Polymarket Data API.
   * Returns both open and resolved (redeemable) positions.
   */
  async getPositions(): Promise<Position[]> {
    try {
      const response = await fetch(
        `https://data-api.polymarket.com/positions?user=${this.safeAddress}`
      );
      const data = (await response.json()) as any[];

      return (data || []).map((p: any) => {
        // Determine status based on curPrice and redeemable flag
        const curPrice = parseFloat(p.curPrice) || 0;
        const isResolved = p.redeemable === true || curPrice === 0 || curPrice === 1;
        const isWin = isResolved && curPrice === 1;

        // Extract asset symbol from title (e.g., "Bitcoin Up or Down..." -> "BTC")
        const titleLower = (p.title || "").toLowerCase();
        let assetSymbol = "UNKNOWN";
        if (titleLower.includes("bitcoin")) assetSymbol = "BTC";
        else if (titleLower.includes("ethereum")) assetSymbol = "ETH";
        else if (titleLower.includes("solana")) assetSymbol = "SOL";
        else if (titleLower.includes("xrp")) assetSymbol = "XRP";

        // Extract timeframe from slug or title (e.g., "btc-updown-15m" -> "15M")
        const slugLower = (p.slug || p.eventSlug || "").toLowerCase();
        let timeframe = "";
        if (slugLower.includes("15m") || titleLower.includes("15 min") || titleLower.includes("15-min")) {
          timeframe = "15M";
        } else if (slugLower.includes("1h") || slugLower.includes("hourly") || titleLower.includes("1 hour") || titleLower.includes("hourly")) {
          timeframe = "1H";
        } else if (slugLower.includes("4h") || titleLower.includes("4 hour") || titleLower.includes("4-hour")) {
          timeframe = "4H";
        } else if (slugLower.includes("1d") || slugLower.includes("daily") || titleLower.includes("daily") || titleLower.includes("1 day")) {
          timeframe = "1D";
        }

        return {
          conditionId: p.conditionId,
          tokenId: p.asset,
          asset: assetSymbol,
          timeframe,
          outcome: p.outcome,
          entryPrice: parseFloat(p.avgPrice) || 0,
          currentPrice: curPrice,
          size: parseFloat(p.size) || 0,
          shares: parseFloat(p.size) || 0,
          initialValue: parseFloat(p.initialValue) || 0,
          currentValue: parseFloat(p.currentValue) || 0,
          cashPnl: parseFloat(p.cashPnl) || 0,
          percentPnl: parseFloat(p.percentPnl) || 0,
          unrealizedPnl: parseFloat(p.cashPnl) || 0,
          unrealizedPnlPct: parseFloat(p.percentPnl) || 0,
          redeemable: p.redeemable === true,
          isResolved,
          isWin,
          title: p.title || "",
          slug: p.slug || "",
          eventSlug: p.eventSlug || "",
          endDate: p.endDate || "",
          createdAt: p.createdAt ? new Date(p.createdAt) : null,
        };
      });
    } catch (error) {
      console.error("Error fetching positions:", error);
      return [];
    }
  }

  /**
   * Execute a transaction through the Safe wallet.
   * Signs and submits the transaction using EIP-712.
   */
  private async executeSafeTransaction(
    wallet: ethers.Wallet,
    to: string,
    data: string
  ): Promise<{ success: boolean; txHash: string | null; error: string | null }> {
    try {
      const safe = new ethers.Contract(this.safeAddress, SAFE_ABI, wallet);
      const nonce = await safe.nonce();

      const safeTxData = {
        to,
        value: 0n,
        data,
        operation: 0,
        safeTxGas: 0n,
        baseGas: 0n,
        gasPrice: 0n,
        gasToken: ethers.ZeroAddress,
        refundReceiver: ethers.ZeroAddress,
        nonce,
      };

      // Use Safe's own getTransactionHash to ensure correct hash
      const safeTxHash = await safe.getTransactionHash(
        safeTxData.to,
        safeTxData.value,
        safeTxData.data,
        safeTxData.operation,
        safeTxData.safeTxGas,
        safeTxData.baseGas,
        safeTxData.gasPrice,
        safeTxData.gasToken,
        safeTxData.refundReceiver,
        safeTxData.nonce
      );

      console.log(`[SAFE] Transaction hash from Safe: ${safeTxHash}`);
      console.log(`[SAFE] Nonce: ${nonce}, Operator: ${wallet.address}`);

      // Sign the hash directly (Safe expects ECDSA signature of the hash)
      const signature = wallet.signingKey.sign(safeTxHash);
      const formattedSignature = ethers.concat([
        signature.r,
        signature.s,
        ethers.toBeHex(signature.v, 1)
      ]);

      console.log(`[SAFE] Signature length: ${ethers.hexlify(formattedSignature).length}`);

      const tx = await safe.execTransaction(
        safeTxData.to,
        safeTxData.value,
        safeTxData.data,
        safeTxData.operation,
        safeTxData.safeTxGas,
        safeTxData.baseGas,
        safeTxData.gasPrice,
        safeTxData.gasToken,
        safeTxData.refundReceiver,
        formattedSignature,
        { gasLimit: 500000 }
      );

      console.log(`[SAFE] TX sent: ${tx.hash}`);
      const receipt = await tx.wait();

      if (receipt && receipt.status === 1) {
        console.log(`[SAFE] TX confirmed successfully!`);
        return { success: true, txHash: tx.hash, error: null };
      } else {
        console.log(`[SAFE] TX reverted`);
        return { success: false, txHash: tx.hash, error: "Transaction reverted" };
      }
    } catch (error: any) {
      console.error(`[SAFE] Error:`, error.reason || error.message);
      return { success: false, txHash: null, error: error.reason || error.message };
    }
  }

  /**
   * Claim winnings for a single position/condition.
   * Detects whether to use NegRiskAdapter or CTF for redemption.
   * Uses Safe.execTransaction() to execute the redemption.
   * @param conditionId The condition ID to redeem
   * @param positions Array of position info with tokenIds and sizes
   */
  async claimPosition(
    conditionId: string,
    positions: Array<{
      tokenId: string;
      oppositeTokenId: string;
      size: bigint;
      outcomeIndex: number;
    }> = []
  ): Promise<{
    success: boolean;
    totalUsdcClaimed: number;
    transactionHash: string | null;
    error: string | null;
  }> {
    try {
      // Get USDC balance before
      const usdc = new ethers.Contract(
        USDC_POLYGON,
        ["function balanceOf(address) view returns (uint256)"],
        this.provider
      );
      const usdcBefore = await usdc.balanceOf(this.safeAddress);

      // Derive operator wallet for signing (operator is the Safe owner)
      const operatorPrivateKey = deriveOperatorKey(
        config.masterOperatorKey,
        config.userEoa
      );
      const wallet = new ethers.Wallet(operatorPrivateKey, this.provider);
      const operatorAddress = wallet.address;

      console.log(`[CLAIM] Operator: ${operatorAddress}`);
      console.log(`[CLAIM] Safe: ${this.safeAddress}`);

      // Check if this is a NegRisk position by checking balances
      const negRiskAdapter = new ethers.Contract(NEG_RISK_ADAPTER, NEG_RISK_ADAPTER_ABI, this.provider);

      // Get tokenIds from positions array or derive them
      let isNegRisk = false;
      let negRiskBalances: bigint[] = [];

      if (positions.length > 0) {
        // Check NegRiskAdapter balances for provided token IDs
        for (const pos of positions) {
          try {
            const balance = await negRiskAdapter.balanceOf(this.safeAddress, pos.tokenId);
            console.log(`[CLAIM] NegRiskAdapter balance for token ${pos.tokenId.substring(0, 16)}...: ${balance}`);
            if (balance > 0n) {
              isNegRisk = true;
              negRiskBalances.push(balance);
            }
          } catch (e) {
            // Token might not exist on NegRiskAdapter
            console.log(`[CLAIM] Token ${pos.tokenId.substring(0, 16)}... not found on NegRiskAdapter`);
          }
        }
      }

      let callData: string;
      let targetContract: string;

      if (isNegRisk && negRiskBalances.length > 0) {
        // NegRisk market - use NegRiskAdapter.redeemPositions
        console.log(`[CLAIM] Detected NegRisk market, using NegRiskAdapter`);
        console.log(`[CLAIM] NegRisk balances: ${negRiskBalances.map(b => b.toString()).join(', ')}`);

        const negRiskInterface = new ethers.Interface(NEG_RISK_ADAPTER_ABI);

        // For NegRisk, amounts array has entry for each outcome (typically 2 for binary markets)
        // Pass the actual balances we found
        callData = negRiskInterface.encodeFunctionData("redeemPositions", [
          conditionId,
          negRiskBalances  // amounts array - actual balances to redeem
        ]);
        targetContract = NEG_RISK_ADAPTER;
      } else {
        // Regular CTF market
        console.log(`[CLAIM] Using CTF.redeemPositions for conditionId=${conditionId.substring(0, 16)}...`);

        const ctfInterface = new ethers.Interface(CTF_ABI);
        // indexSet 1 = outcome 0, indexSet 2 = outcome 1, [1,2] = both
        callData = ctfInterface.encodeFunctionData("redeemPositions", [
          USDC_POLYGON,     // collateralToken (USDC.e)
          ethers.ZeroHash,  // parentCollectionId (0 for standard markets)
          conditionId,
          [1, 2]            // indexSets for both outcomes
        ]);
        targetContract = CTF_ADDRESS;
      }

      console.log(`[CLAIM] Target: ${targetContract}, callData length: ${callData.length}`);

      // Execute through Safe using the helper method
      const result = await this.executeSafeTransaction(wallet, targetContract, callData);

      if (result.success) {
        // Get USDC balance after
        const usdcAfter = await usdc.balanceOf(this.safeAddress);
        const totalUsdcClaimed = (Number(usdcAfter) - Number(usdcBefore)) / 1e6;

        console.log(`[CLAIM] SUCCESS: ${result.txHash}, claimed $${totalUsdcClaimed.toFixed(4)}`);

        return {
          success: true,
          totalUsdcClaimed,
          transactionHash: result.txHash,
          error: null,
        };
      } else {
        return {
          success: false,
          totalUsdcClaimed: 0,
          transactionHash: result.txHash,
          error: result.error || "Transaction reverted",
        };
      }
    } catch (error: any) {
      const msg = error.reason || error.message || "Unknown error";
      console.error(`[CLAIM] Failed: ${msg}`);
      return {
        success: false,
        totalUsdcClaimed: 0,
        transactionHash: null,
        error: msg,
      };
    }
  }

  /**
   * Claim all redeemable positions by looping through each conditionId.
   * Uses the derived operator approach (no User EOA signing needed).
   * Operator signs Safe.execTransaction() to call CTF.redeemPositions.
   */
  async claimAllPositions(): Promise<{
    success: boolean;
    claimed: number;
    failed: number;
    totalUsdcClaimed: number;
    transactions: string[];
    errors: string[];
  }> {
    // Silent operation - only log when actually claiming

    try {
      // Get USDC balance before
      const usdc = new ethers.Contract(
        USDC_POLYGON,
        ["function balanceOf(address) view returns (uint256)"],
        this.provider
      );
      const usdcBefore = await usdc.balanceOf(this.safeAddress);

      // Fetch redeemable positions from Polymarket API
      const response = await fetch(
        `https://data-api.polymarket.com/positions?user=${this.safeAddress.toLowerCase()}&redeemable=true&sizeThreshold=0&limit=500`
      );

      if (!response.ok) {
        throw new Error(`Failed to fetch positions: ${response.statusText}`);
      }

      const positions = (await response.json()) as any[];

      if (!positions || positions.length === 0) {
        // Silent when nothing to claim
        return {
          success: true,
          claimed: 0,
          failed: 0,
          totalUsdcClaimed: 0,
          transactions: [],
          errors: [],
        };
      }

      // Only log when we have something to claim
      console.log(`[CLAIM] Found ${positions.length} redeemable positions`);

      // Group positions by conditionId to avoid duplicate redemptions
      const conditionMap = new Map<string, {
        negativeRisk: boolean;
        positions: Array<{ tokenId: string; size: number; title: string }>;
      }>();

      let totalValue = 0;
      for (const pos of positions) {
        const title = (pos.title || "Unknown").substring(0, 50);
        const curValue = parseFloat(pos.curValue || "0");
        const isNegRisk = pos.negativeRisk === true || pos.negativeRisk === "true";

        console.log(`[CLAIM-ALL] - ${title}... ($${curValue.toFixed(2)}) [${isNegRisk ? "NegRisk" : "CTF"}]`);

        if (!conditionMap.has(pos.conditionId)) {
          conditionMap.set(pos.conditionId, { negativeRisk: isNegRisk, positions: [] });
        }
        conditionMap.get(pos.conditionId)!.positions.push({
          tokenId: pos.asset || "",
          size: parseFloat(pos.size || "0"),
          title,
        });
        totalValue += curValue;
      }

      console.log(`[CLAIM-ALL] Total Value: ~$${totalValue.toFixed(2)}`);
      console.log(`[CLAIM-ALL] Unique Conditions: ${conditionMap.size}`);

      // Process each conditionId sequentially
      let successCount = 0;
      let failCount = 0;
      const transactions: string[] = [];
      const errors: string[] = [];

      for (const [conditionId, data] of conditionMap) {
        const marketType = data.negativeRisk ? "NegRisk" : "CTF";
        console.log(`[CLAIM-ALL] Processing ${marketType}: ${conditionId.substring(0, 20)}...`);

        try {
          // Pass empty array - same as Simple Claim which works
          // claimPosition will use CTF.redeemPositions which handles both CTF and NegRisk markets
          const result = await this.claimPosition(conditionId, []);

          if (result.success) {
            successCount++;
            if (result.transactionHash) {
              transactions.push(result.transactionHash);
            }
            console.log(`[CLAIM-ALL] SUCCESS: ${conditionId.substring(0, 20)}...`);
          } else {
            failCount++;
            errors.push(`${conditionId.substring(0, 20)}: ${result.error}`);
            console.log(`[CLAIM-ALL] FAILED: ${conditionId.substring(0, 20)}... - ${result.error}`);
          }
        } catch (error: any) {
          failCount++;
          errors.push(`${conditionId.substring(0, 20)}: ${error.message}`);
          console.log(`[CLAIM-ALL] ERROR: ${conditionId.substring(0, 20)}... - ${error.message}`);
        }
      }

      // Get USDC balance after
      const usdcAfter = await usdc.balanceOf(this.safeAddress);
      const totalUsdcClaimed = (Number(usdcAfter) - Number(usdcBefore)) / 1e6;

      console.log(`[CLAIM-ALL] Complete: ${successCount} success, ${failCount} failed, $${totalUsdcClaimed.toFixed(4)} claimed`);

      return {
        success: successCount > 0 || failCount === 0,
        claimed: successCount,
        failed: failCount,
        totalUsdcClaimed,
        transactions,
        errors,
      };
    } catch (error: any) {
      console.error(`[CLAIM-ALL] Error: ${error.message}`);
      return {
        success: false,
        claimed: 0,
        failed: 1,
        totalUsdcClaimed: 0,
        transactions: [],
        errors: [error.message],
      };
    }
  }
}

// Export singleton instance
export const client = new PolymarketClient();
