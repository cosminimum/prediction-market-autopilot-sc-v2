/**
 * Polymarket WebSocket Service
 *
 * Real-time price updates from Polymarket CLOB via WebSocket.
 * Provides faster reaction times than polling the REST API.
 *
 * Based on hydra-bot's proven architecture:
 * - Subscribes to asset_ids (token IDs), not condition IDs
 * - PING/PONG heartbeat every 10 seconds
 * - Handles: "book", "price_change", "last_trade_price" events
 * - Filters suspicious 0.45-0.55 prices (likely invalid data)
 *
 * Also includes RTDS Chainlink price feed for exact crypto prices that Polymarket uses.
 */

import WebSocket from "ws";

// ============================================================================
// Constants (from hydra-bot)
// ============================================================================

const POLYMARKET_WS_URL = "wss://ws-subscriptions-clob.polymarket.com/ws/market";
const RTDS_WS_URL = "wss://ws-live-data.polymarket.com";
const WS_PING_INTERVAL_MS = 10000; // Ping every 10 seconds per Polymarket docs
const RTDS_PING_INTERVAL_MS = 5000; // Ping every 5 seconds for RTDS
const MAX_RECONNECT_ATTEMPTS = 10;
const BASE_RECONNECT_DELAY_MS = 1000;

// ============================================================================
// Types
// ============================================================================

interface MarketPrice {
  conditionId: string;
  upTokenId: string;
  downTokenId: string;
  upPrice: number;
  downPrice: number;
  upBestAsk: number;
  upBestBid: number;
  downBestAsk: number;
  downBestBid: number;
  lastUpdate: number;
}

interface OrderBookLevel {
  price: number;
  size: number;
}

interface OrderBookSide {
  bids: OrderBookLevel[];
  asks: OrderBookLevel[];
}

interface MarketOrderBook {
  up: OrderBookSide;
  down: OrderBookSide;
  lastUpdate: number;
}

type PriceUpdateCallback = (conditionId: string, price: MarketPrice) => void;

// ============================================================================
// State
// ============================================================================

let ws: WebSocket | null = null;
let isConnected = false;
let reconnectAttempts = 0;
let intentionalDisconnect = false;
let pingInterval: NodeJS.Timeout | null = null;

// Market price cache: conditionId -> MarketPrice
const marketPrices: Map<string, MarketPrice> = new Map();

// Token to condition mapping: tokenId -> { conditionId, isUp }
const tokenToMarket: Map<string, { conditionId: string; isUp: boolean }> = new Map();

// Subscribed asset IDs (token IDs, not condition IDs)
const subscribedAssetIds: Set<string> = new Set();

// Order book cache for imbalance calculations
const orderBookCache: Map<string, MarketOrderBook> = new Map();

// Callbacks for price updates
const priceUpdateCallbacks: PriceUpdateCallback[] = [];

// ============================================================================
// PING/PONG Heartbeat (Critical for connection stability)
// ============================================================================

function startPingInterval(): void {
  stopPingInterval();
  pingInterval = setInterval(() => {
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send("PING");
    }
  }, WS_PING_INTERVAL_MS);
}

function stopPingInterval(): void {
  if (pingInterval) {
    clearInterval(pingInterval);
    pingInterval = null;
  }
}

// ============================================================================
// WebSocket Connection
// ============================================================================

/**
 * Connect to Polymarket WebSocket
 */
export function connectPolymarketWs(): Promise<void> {
  return new Promise((resolve, reject) => {
    if (ws && isConnected) {
      resolve();
      return;
    }

    console.log(`[POLY-WS] Connecting to ${POLYMARKET_WS_URL}...`);
    intentionalDisconnect = false;

    ws = new WebSocket(POLYMARKET_WS_URL);

    ws.on("open", () => {
      isConnected = true;
      reconnectAttempts = 0;
      console.log(`[POLY-WS] Connected!`);

      // Start PING heartbeat (CRITICAL - connection dies without this)
      startPingInterval();

      // Re-subscribe to previously subscribed markets
      if (subscribedAssetIds.size > 0) {
        const assetIds = Array.from(subscribedAssetIds);
        subscribeToAssetsInternal(assetIds);
        console.log(`[POLY-WS] Re-subscribed to ${assetIds.length} asset IDs`);
      }

      resolve();
    });

    ws.on("message", (data: WebSocket.Data) => {
      try {
        const message = data.toString();

        // Handle PONG response (from hydra-bot)
        if (message === "PONG") {
          return;
        }

        const parsed = JSON.parse(message);
        handleMessage(parsed);
      } catch {
        // Ignore parse errors for non-JSON messages
      }
    });

    ws.on("error", (error) => {
      console.error(`[POLY-WS] Error:`, error.message);
    });

    ws.on("close", (code, reason) => {
      isConnected = false;
      stopPingInterval();

      const reasonStr = reason?.toString() || "unknown";
      console.log(`[POLY-WS] Disconnected (code: ${code}, reason: ${reasonStr})`);

      if (intentionalDisconnect) {
        console.log(`[POLY-WS] Intentional disconnect, not reconnecting`);
        return;
      }

      // Auto-reconnect with exponential backoff (from hydra-bot)
      if (reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
        reconnectAttempts++;
        const delay = Math.min(BASE_RECONNECT_DELAY_MS * Math.pow(1.5, reconnectAttempts - 1), 60000);
        console.log(`[POLY-WS] Reconnecting in ${(delay / 1000).toFixed(1)}s (attempt ${reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS})`);
        setTimeout(() => {
          connectPolymarketWs().catch((err) => {
            console.error(`[POLY-WS] Reconnect failed:`, err.message);
          });
        }, delay);
      } else {
        console.error(`[POLY-WS] Max reconnection attempts reached. WebSocket will not reconnect.`);
      }
    });

    // Timeout for initial connection
    setTimeout(() => {
      if (!isConnected) {
        reject(new Error("Connection timeout"));
      }
    }, 10000);
  });
}

/**
 * Disconnect from Polymarket WebSocket
 */
export function disconnectPolymarketWs(): void {
  intentionalDisconnect = true;
  stopPingInterval();

  if (ws) {
    ws.removeAllListeners();
    ws.close();
    ws = null;
    isConnected = false;
    console.log(`[POLY-WS] Disconnected`);
  }
}

/**
 * Reset reconnection state
 */
export function resetPolymarketWsReconnect(): void {
  intentionalDisconnect = false;
  reconnectAttempts = 0;
}

/**
 * Force reconnect
 */
export async function forceReconnectPolymarketWs(): Promise<void> {
  disconnectPolymarketWs();
  resetPolymarketWsReconnect();
  await connectPolymarketWs();
}

// ============================================================================
// Subscription (FIXED: Use asset_ids, not condition IDs)
// ============================================================================

/**
 * Internal: Send subscribe message with CORRECT format
 */
function subscribeToAssetsInternal(assetIds: string[]): void {
  if (!ws || !isConnected || assetIds.length === 0) return;

  // CORRECT FORMAT from hydra-bot:
  const subscribeMsg = {
    assets_ids: assetIds,  // TOKEN IDs, not condition IDs!
    type: "market",
  };

  ws.send(JSON.stringify(subscribeMsg));
  console.log(`[POLY-WS] Subscribed to ${assetIds.length} assets`);
}

/**
 * Subscribe to price updates for markets
 */
export function subscribeToMarkets(
  markets: Array<{
    conditionId: string;
    upTokenId: string;
    downTokenId: string;
  }>
): void {
  const newAssetIds: string[] = [];

  for (const market of markets) {
    // Store token mappings
    if (market.upTokenId) {
      tokenToMarket.set(market.upTokenId, {
        conditionId: market.conditionId,
        isUp: true,
      });
      if (!subscribedAssetIds.has(market.upTokenId)) {
        subscribedAssetIds.add(market.upTokenId);
        newAssetIds.push(market.upTokenId);
      }
    }

    if (market.downTokenId) {
      tokenToMarket.set(market.downTokenId, {
        conditionId: market.conditionId,
        isUp: false,
      });
      if (!subscribedAssetIds.has(market.downTokenId)) {
        subscribedAssetIds.add(market.downTokenId);
        newAssetIds.push(market.downTokenId);
      }
    }

    // Initialize price cache
    if (!marketPrices.has(market.conditionId)) {
      marketPrices.set(market.conditionId, {
        conditionId: market.conditionId,
        upTokenId: market.upTokenId,
        downTokenId: market.downTokenId,
        upPrice: 0.5,
        downPrice: 0.5,
        upBestAsk: 0,
        upBestBid: 0,
        downBestAsk: 0,
        downBestBid: 0,
        lastUpdate: 0,
      });
    }
  }

  // Subscribe to new assets only
  if (isConnected && newAssetIds.length > 0) {
    subscribeToAssetsInternal(newAssetIds);
  }
}

// ============================================================================
// Message Handling (from hydra-bot)
// ============================================================================

/**
 * Handle incoming WebSocket message
 */
function handleMessage(message: any): void {
  try {
    const eventType = message.event_type;
    const conditionId = message.market; // condition_id is called "market" in WS messages

    // Skip if no condition ID or not tracking this market
    if (!conditionId) return;

    switch (eventType) {
      case "book":
        handleBookMessage(message);
        break;
      case "price_change":
        handlePriceChangeMessage(message);
        break;
      case "last_trade_price":
        handleLastTradePriceMessage(message);
        break;
      default:
        break;
    }
  } catch {
    // Ignore message handling errors silently
  }
}

/**
 * Find market state by token ID
 */
function findMarketByTokenId(tokenId: string): MarketPrice | undefined {
  const mapping = tokenToMarket.get(tokenId);
  if (!mapping) return undefined;
  return marketPrices.get(mapping.conditionId);
}

/**
 * Check if price is suspicious (likely invalid data)
 */
function isSuspiciousPrice(price: number): boolean {
  return price >= 0.45 && price <= 0.55;
}

/**
 * Handle "book" message - full orderbook snapshot
 */
function handleBookMessage(message: any): void {
  const { asset_id, bids, asks, market: conditionId } = message;

  const state = findMarketByTokenId(asset_id);
  if (!state) return;

  // Skip if orderbook is empty
  const hasBids = bids && bids.length > 0;
  const hasAsks = asks && asks.length > 0;
  if (!hasBids || !hasAsks) return;

  // Get best bid/ask prices
  const bestBid = parseFloat(bids[0].price);
  const bestAsk = parseFloat(asks[0].price);
  const midPrice = (bestBid + bestAsk) / 2;

  // Skip suspicious prices around 0.5 (likely invalid data)
  if (isSuspiciousPrice(midPrice)) {
    return;
  }

  const mapping = tokenToMarket.get(asset_id);
  if (!mapping) return;

  // Update state based on which token
  if (mapping.isUp) {
    state.upPrice = midPrice;
    state.downPrice = 1 - midPrice;
    state.upBestBid = bestBid;
    state.upBestAsk = bestAsk;
  } else {
    state.downPrice = midPrice;
    state.upPrice = 1 - midPrice;
    state.downBestBid = bestBid;
    state.downBestAsk = bestAsk;
  }
  state.lastUpdate = Date.now();

  // Notify callbacks
  notifyPriceUpdate(state.conditionId, state);
}

/**
 * Handle "price_change" message - order placed/cancelled
 */
function handlePriceChangeMessage(message: any): void {
  const { price_changes, market: conditionId } = message;
  if (!price_changes || !Array.isArray(price_changes)) return;

  for (const change of price_changes) {
    const { asset_id, best_bid, best_ask } = change;
    if (!asset_id) continue;

    const state = findMarketByTokenId(asset_id);
    if (!state) continue;

    // Require BOTH bid and ask for reliable price
    if (!best_bid || !best_ask) continue;

    const bid = parseFloat(best_bid);
    const ask = parseFloat(best_ask);
    const midPrice = (bid + ask) / 2;

    // Skip suspicious prices around 0.5
    if (isSuspiciousPrice(midPrice)) {
      continue;
    }

    const mapping = tokenToMarket.get(asset_id);
    if (!mapping) continue;

    if (mapping.isUp) {
      state.upPrice = midPrice;
      state.downPrice = 1 - state.upPrice;
      state.upBestBid = bid;
      state.upBestAsk = ask;
    } else {
      state.downPrice = midPrice;
      state.upPrice = 1 - state.downPrice;
      state.downBestBid = bid;
      state.downBestAsk = ask;
    }
    state.lastUpdate = Date.now();

    // Notify callbacks
    notifyPriceUpdate(state.conditionId, state);
  }
}

/**
 * Handle "last_trade_price" message - maker/taker orders matched
 */
function handleLastTradePriceMessage(message: any): void {
  const { asset_id, price, market: conditionId } = message;
  if (!asset_id || price === undefined) return;

  const priceNum = parseFloat(price);
  const state = findMarketByTokenId(asset_id);
  if (!state) return;

  // Skip suspicious prices around 0.5
  if (isSuspiciousPrice(priceNum)) {
    return;
  }

  const mapping = tokenToMarket.get(asset_id);
  if (!mapping) return;

  if (mapping.isUp) {
    state.upPrice = priceNum;
    state.downPrice = 1 - priceNum;
  } else {
    state.downPrice = priceNum;
    state.upPrice = 1 - priceNum;
  }
  state.lastUpdate = Date.now();

  // Notify callbacks
  notifyPriceUpdate(state.conditionId, state);
}

/**
 * Notify all callbacks of price update
 */
function notifyPriceUpdate(conditionId: string, price: MarketPrice): void {
  for (const callback of priceUpdateCallbacks) {
    try {
      callback(conditionId, price);
    } catch {
      // Ignore callback errors
    }
  }
}

// ============================================================================
// Public API (Backward Compatible)
// ============================================================================

/**
 * Get cached price for a market
 */
export function getWsMarketPrice(conditionId: string): MarketPrice | null {
  return marketPrices.get(conditionId) || null;
}

/**
 * Check if WebSocket data is fresh (updated within last N seconds)
 */
export function isWsDataFresh(conditionId: string, maxAgeSec: number = 5): boolean {
  const price = marketPrices.get(conditionId);
  if (!price) return false;
  return Date.now() - price.lastUpdate < maxAgeSec * 1000;
}

/**
 * Register callback for price updates
 */
export function onPriceUpdate(callback: PriceUpdateCallback): void {
  priceUpdateCallbacks.push(callback);
}

/**
 * Remove price update callback
 */
export function offPriceUpdate(callback: PriceUpdateCallback): void {
  const index = priceUpdateCallbacks.indexOf(callback);
  if (index >= 0) {
    priceUpdateCallbacks.splice(index, 1);
  }
}

/**
 * Get connection status
 */
export function isPolymarketWsConnected(): boolean {
  return isConnected;
}

/**
 * Check if reconnection has permanently failed (max attempts reached)
 */
export function hasWsReconnectFailed(): boolean {
  return !isConnected && reconnectAttempts >= MAX_RECONNECT_ATTEMPTS && !intentionalDisconnect;
}

/**
 * Get all cached prices
 */
export function getAllWsMarketPrices(): Map<string, MarketPrice> {
  return marketPrices;
}

/**
 * Clear all subscriptions and cache
 */
export function clearWsSubscriptions(): void {
  subscribedAssetIds.clear();
  tokenToMarket.clear();
  marketPrices.clear();
  orderBookCache.clear();
}

// ============================================================================
// Order Book Cache (for imbalance signal)
// ============================================================================

/**
 * Update order book cache for a market (call from REST API fetch)
 */
export function updateOrderBookCache(
  conditionId: string,
  side: "up" | "down",
  bids: Array<{ price: string | number; size: string | number }>,
  asks: Array<{ price: string | number; size: string | number }>
): void {
  let book = orderBookCache.get(conditionId);
  if (!book) {
    book = {
      up: { bids: [], asks: [] },
      down: { bids: [], asks: [] },
      lastUpdate: 0,
    };
    orderBookCache.set(conditionId, book);
  }

  const parsedBids = bids.slice(0, 5).map(b => ({
    price: typeof b.price === "string" ? parseFloat(b.price) : b.price,
    size: typeof b.size === "string" ? parseFloat(b.size) : b.size,
  }));

  const parsedAsks = asks.slice(0, 5).map(a => ({
    price: typeof a.price === "string" ? parseFloat(a.price) : a.price,
    size: typeof a.size === "string" ? parseFloat(a.size) : a.size,
  }));

  book[side] = { bids: parsedBids, asks: parsedAsks };
  book.lastUpdate = Date.now();
}

/**
 * Get cached order book for a market
 */
export function getOrderBookCache(conditionId: string): MarketOrderBook | null {
  return orderBookCache.get(conditionId) || null;
}

/**
 * Calculate order book imbalance for a specific outcome
 * Returns -1.0 (heavy asks/selling) to +1.0 (heavy bids/buying)
 */
export function calculateOrderBookImbalance(
  conditionId: string,
  outcome: "up" | "down",
  levels: number = 3
): number {
  const book = orderBookCache.get(conditionId);
  if (!book) return 0;

  const side = book[outcome];
  if (!side || side.bids.length < levels || side.asks.length < levels) return 0;

  const bidSize = side.bids.slice(0, levels).reduce((sum, level) => sum + level.size, 0);
  const askSize = side.asks.slice(0, levels).reduce((sum, level) => sum + level.size, 0);

  return (bidSize - askSize) / (bidSize + askSize + 1e-8);
}

// ============================================================================
// RTDS Chainlink Price Feed (exact prices Polymarket uses)
// ============================================================================

interface ChainlinkPrice {
  symbol: string;
  price: number;
  timestamp: number;
}

// Chainlink price cache: symbol -> price data
const chainlinkPrices: Map<string, ChainlinkPrice> = new Map();

// Start price cache for all timeframes: "timeframe:symbol:periodStart" -> price
const chainlinkStartPrices: Map<string, number> = new Map();

// Track current period per symbol for each timeframe
const currentPeriods15m: Map<string, number> = new Map();
const currentPeriods1h: Map<string, number> = new Map();
const currentPeriods4h: Map<string, number> = new Map();
const currentPeriodsDaily: Map<string, number> = new Map();

/**
 * Get the start timestamp of the current 15-minute period
 */
function get15mPeriodStart(timestamp: number = Date.now()): number {
  const FIFTEEN_MIN_MS = 15 * 60 * 1000;
  return Math.floor(timestamp / FIFTEEN_MIN_MS) * FIFTEEN_MIN_MS;
}

/**
 * Get the start timestamp of the current hourly period
 */
function get1hPeriodStart(timestamp: number = Date.now()): number {
  const ONE_HOUR_MS = 60 * 60 * 1000;
  return Math.floor(timestamp / ONE_HOUR_MS) * ONE_HOUR_MS;
}

/**
 * Get the start timestamp of the current 4-hour period in ET timezone.
 * 4H periods are aligned to: 12am, 4am, 8am, 12pm, 4pm, 8pm ET
 */
function get4hPeriodStart(timestamp: number = Date.now()): number {
  // ET is UTC-5 (EST) - to convert UTC to ET, subtract 5 hours
  const ET_OFFSET_MS = 5 * 60 * 60 * 1000; // 5 hours in ms
  const FOUR_HOURS_MS = 4 * 60 * 60 * 1000;
  const DAY_MS = 24 * 60 * 60 * 1000;

  // Convert UTC timestamp to ET
  const etTimestamp = timestamp - ET_OFFSET_MS;

  // Get the start of the day in ET (midnight ET)
  const dayStartET = Math.floor(etTimestamp / DAY_MS) * DAY_MS;

  // Find which 4-hour slot we're in (0=12am, 1=4am, 2=8am, 3=12pm, 4=4pm, 5=8pm)
  const msSinceMidnightET = etTimestamp - dayStartET;
  const fourHourSlot = Math.floor(msSinceMidnightET / FOUR_HOURS_MS);

  // Calculate period start in ET, then convert back to UTC
  const periodStartET = dayStartET + (fourHourSlot * FOUR_HOURS_MS);
  return periodStartET + ET_OFFSET_MS;
}

/**
 * Get the start timestamp of the current daily period in ET timezone.
 * Daily periods start at midnight ET.
 */
function getDailyPeriodStart(timestamp: number = Date.now()): number {
  // ET is UTC-5 (EST)
  const ET_OFFSET_MS = 5 * 60 * 60 * 1000;
  const DAY_MS = 24 * 60 * 60 * 1000;

  // Convert UTC timestamp to ET
  const etTimestamp = timestamp - ET_OFFSET_MS;

  // Get the start of the day in ET (midnight ET)
  const dayStartET = Math.floor(etTimestamp / DAY_MS) * DAY_MS;

  // Convert back to UTC
  return dayStartET + ET_OFFSET_MS;
}

// RTDS WebSocket state
let rtdsWs: WebSocket | null = null;
let rtdsConnected = false;
let rtdsReconnectAttempts = 0;
let rtdsIntentionalDisconnect = false;
let rtdsPingInterval: NodeJS.Timeout | null = null;

// Symbol mapping: asset -> chainlink symbol
const CHAINLINK_SYMBOLS: Record<string, string> = {
  BTC: "btc/usd",
  ETH: "eth/usd",
  SOL: "sol/usd",
  XRP: "xrp/usd",
};

/**
 * Connect to Polymarket RTDS for Chainlink prices
 */
export function connectRtdsWebSocket(): Promise<void> {
  return new Promise((resolve, reject) => {
    if (rtdsWs && rtdsConnected) {
      resolve();
      return;
    }

    console.log(`[RTDS] Connecting to ${RTDS_WS_URL}...`);
    rtdsIntentionalDisconnect = false;

    rtdsWs = new WebSocket(RTDS_WS_URL);

    rtdsWs.on("open", () => {
      rtdsConnected = true;
      rtdsReconnectAttempts = 0;
      console.log(`[RTDS] Connected!`);

      // Start PING heartbeat
      startRtdsPingInterval();

      // Subscribe to Chainlink prices
      subscribeToChainlinkPrices();

      resolve();
    });

    rtdsWs.on("message", (data: WebSocket.Data) => {
      try {
        const message = data.toString();
        if (message === "PONG") return;

        const parsed = JSON.parse(message);
        handleRtdsMessage(parsed);
      } catch {
        // Ignore parse errors
      }
    });

    rtdsWs.on("error", (error) => {
      console.error(`[RTDS] Error:`, error.message);
    });

    rtdsWs.on("close", (code, reason) => {
      rtdsConnected = false;
      stopRtdsPingInterval();

      const reasonStr = reason?.toString() || "unknown";
      console.log(`[RTDS] Disconnected (code: ${code}, reason: ${reasonStr})`);

      if (rtdsIntentionalDisconnect) return;

      // Auto-reconnect
      if (rtdsReconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
        rtdsReconnectAttempts++;
        const delay = Math.min(BASE_RECONNECT_DELAY_MS * Math.pow(1.5, rtdsReconnectAttempts - 1), 60000);
        console.log(`[RTDS] Reconnecting in ${(delay / 1000).toFixed(1)}s...`);
        setTimeout(() => {
          connectRtdsWebSocket().catch(console.error);
        }, delay);
      }
    });

    setTimeout(() => {
      if (!rtdsConnected) {
        reject(new Error("RTDS connection timeout"));
      }
    }, 10000);
  });
}

/**
 * Disconnect from RTDS
 */
export function disconnectRtdsWebSocket(): void {
  rtdsIntentionalDisconnect = true;
  stopRtdsPingInterval();

  if (rtdsWs) {
    rtdsWs.removeAllListeners();
    rtdsWs.close();
    rtdsWs = null;
    rtdsConnected = false;
    console.log(`[RTDS] Disconnected`);
  }
}

function startRtdsPingInterval(): void {
  stopRtdsPingInterval();
  rtdsPingInterval = setInterval(() => {
    if (rtdsWs?.readyState === WebSocket.OPEN) {
      rtdsWs.send("PING");
    }
  }, RTDS_PING_INTERVAL_MS);
}

function stopRtdsPingInterval(): void {
  if (rtdsPingInterval) {
    clearInterval(rtdsPingInterval);
    rtdsPingInterval = null;
  }
}

/**
 * Subscribe to Chainlink crypto prices
 */
function subscribeToChainlinkPrices(): void {
  if (!rtdsWs || !rtdsConnected) return;

  const subscribeMsg = {
    action: "subscribe",
    subscriptions: [
      {
        topic: "crypto_prices_chainlink",
        type: "*",
        filters: "",
      },
    ],
  };

  rtdsWs.send(JSON.stringify(subscribeMsg));
  console.log(`[RTDS] Subscribed to Chainlink crypto prices`);
}

/**
 * Helper to track and store start price for a specific timeframe
 */
function trackStartPrice(
  symbol: string,
  price: number,
  chainlinkTimestamp: number,
  timeframe: string,
  getPeriodStart: (ts: number) => number,
  currentPeriodsMap: Map<string, number>,
  cleanupHours: number
): void {
  const pricePeriod = getPeriodStart(chainlinkTimestamp);
  const lastSeenPeriod = currentPeriodsMap.get(symbol);

  if (lastSeenPeriod !== pricePeriod) {
    const key = `${timeframe}:${symbol}:${pricePeriod}`;
    if (!chainlinkStartPrices.has(key)) {
      chainlinkStartPrices.set(key, price);
      const periodTimeStr = new Date(pricePeriod).toISOString();
      console.log(`[RTDS] ${timeframe} start price for ${symbol} at ${periodTimeStr}: $${price.toFixed(2)}`);
    }
    currentPeriodsMap.set(symbol, pricePeriod);

    // Clean up old period data
    const cleanupMs = cleanupHours * 60 * 60 * 1000;
    const oldKey = `${timeframe}:${symbol}:${pricePeriod - cleanupMs}`;
    chainlinkStartPrices.delete(oldKey);
  }
}

/**
 * Handle RTDS message
 */
function handleRtdsMessage(message: any): void {
  // Handle regular chainlink price updates
  if (message.topic !== "crypto_prices_chainlink") return;
  if (message.type !== "update") return;

  const payload = message.payload;
  if (!payload || !payload.symbol || payload.value === undefined) return;

  const symbol = payload.symbol.toLowerCase();
  const price = payload.value;
  const now = Date.now();

  // Use Chainlink timestamp to determine which period this price belongs to
  // IMPORTANT: payload.timestamp from Chainlink is in SECONDS (Unix timestamp)
  // Our period functions expect MILLISECONDS, so we need to convert
  let chainlinkTimestamp = now;
  if (payload.timestamp) {
    // Check if timestamp is in seconds (< year 2100 in seconds = ~4102444800)
    // vs milliseconds (> 1e12)
    if (payload.timestamp < 1e12) {
      // Timestamp is in seconds, convert to milliseconds
      chainlinkTimestamp = payload.timestamp * 1000;
    } else {
      // Timestamp is already in milliseconds
      chainlinkTimestamp = payload.timestamp;
    }
  }

  // Track start prices for all timeframes
  // 15-minute periods (keep 1 hour of history)
  trackStartPrice(symbol, price, chainlinkTimestamp, "15m", get15mPeriodStart, currentPeriods15m, 1);

  // Hourly periods (keep 4 hours of history)
  trackStartPrice(symbol, price, chainlinkTimestamp, "1h", get1hPeriodStart, currentPeriods1h, 4);

  // 4-hour periods (keep 12 hours of history)
  trackStartPrice(symbol, price, chainlinkTimestamp, "4h", get4hPeriodStart, currentPeriods4h, 12);

  // Daily periods (keep 48 hours of history)
  trackStartPrice(symbol, price, chainlinkTimestamp, "daily", getDailyPeriodStart, currentPeriodsDaily, 48);

  // Update current price
  chainlinkPrices.set(symbol, {
    symbol,
    price,
    timestamp: chainlinkTimestamp,
  });
}

/**
 * Get Chainlink price for an asset (exact price Polymarket uses)
 */
export function getChainlinkPrice(asset: string): number {
  const symbol = CHAINLINK_SYMBOLS[asset.toUpperCase()];
  if (!symbol) return 0;

  const priceData = chainlinkPrices.get(symbol);
  return priceData?.price || 0;
}

/**
 * Get Chainlink start price for an asset at the beginning of the current period
 * This is the "price to beat" for crypto markets
 *
 * @param asset - Asset symbol (BTC, ETH, SOL, XRP)
 * @param timeframe - Timeframe: "15m", "1h" (hourly), "4h", or "daily" (default: "15m")
 */
export function getChainlinkStartPrice(asset: string, timeframe: string = "15m"): number {
  const symbol = CHAINLINK_SYMBOLS[asset.toUpperCase()];
  if (!symbol) return 0;

  // Determine the period start based on timeframe
  let currentPeriod: number;
  let tfKey: string;

  switch (timeframe.toLowerCase()) {
    case "1h":
    case "hourly":
      currentPeriod = get1hPeriodStart();
      tfKey = "1h";
      break;
    case "4h":
      currentPeriod = get4hPeriodStart();
      tfKey = "4h";
      break;
    case "daily":
    case "1d":
      currentPeriod = getDailyPeriodStart();
      tfKey = "daily";
      break;
    case "15m":
    default:
      currentPeriod = get15mPeriodStart();
      tfKey = "15m";
      break;
  }

  const key = `${tfKey}:${symbol}:${currentPeriod}`;
  const startPrice = chainlinkStartPrices.get(key);

  if (startPrice && startPrice > 0) {
    return startPrice;
  }

  // Fallback: If RTDS hasn't captured the start price yet (joined mid-period),
  // use current Chainlink price as approximation (better than 0)
  const currentPrice = chainlinkPrices.get(symbol);
  if (currentPrice && currentPrice.price > 0) {
    // Cache this as start price so subsequent calls are consistent
    chainlinkStartPrices.set(key, currentPrice.price);
    console.log(`[RTDS] Using current price as fallback start price for ${tfKey}:${symbol}: $${currentPrice.price.toFixed(2)}`);
    return currentPrice.price;
  }

  return 0;
}

/**
 * Check if RTDS is connected
 */
export function isRtdsConnected(): boolean {
  return rtdsConnected;
}

/**
 * Get all Chainlink prices
 */
export function getAllChainlinkPrices(): Record<string, number> {
  const prices: Record<string, number> = {};
  for (const [asset, symbol] of Object.entries(CHAINLINK_SYMBOLS)) {
    const priceData = chainlinkPrices.get(symbol);
    prices[asset] = priceData?.price || 0;
  }
  return prices;
}
