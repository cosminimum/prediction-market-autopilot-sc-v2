/**
 * CEX Price Service - Binance WebSocket
 *
 * Real-time crypto price feed from Binance for:
 * - BTC, ETH, SOL, XRP spot prices
 * - 60-second momentum calculation (price change %)
 * - CEX lag signal detection (Polymarket hasn't caught up to spot move)
 */

import WebSocket from "ws";

// ============================================================================
// Types
// ============================================================================

interface PricePoint {
  price: number;
  timestamp: number;
}

interface AssetData {
  symbol: string;
  currentPrice: number;
  lastUpdate: number;
  priceHistory: PricePoint[];
}

export type CexSignal = "STRONG_BUY" | "STRONG_SELL" | "NEUTRAL";

export interface CexSignalResult {
  signal: CexSignal;
  spotPrice: number;
  momentum60s: number;  // Percentage change over 60s
  reason: string;
}

export interface StrikeDistanceResult {
  distance: number;      // Absolute distance as percentage
  isSafe: boolean;       // true if safe to trade
  requiredConfidence: number;  // Adjusted confidence threshold
  reason: string;
}

// ============================================================================
// Configuration
// ============================================================================

const BINANCE_WS_URL = "wss://stream.binance.com:9443/stream";
const SYMBOLS = ["btcusdt", "ethusdt", "solusdt", "xrpusdt"];
const STREAMS = SYMBOLS.map(s => `${s}@miniTicker`).join("/");

// Momentum thresholds
const MOMENTUM_THRESHOLD = 0.0015;  // 0.15% move triggers signal
const POLYMARKET_LAG_THRESHOLD = 0.03;  // 3% lag between CEX move and Polymarket price

// Price history duration
const HISTORY_DURATION_MS = 120 * 1000;  // Keep 120s of history for calculations

// ============================================================================
// State
// ============================================================================

let ws: WebSocket | null = null;
let isConnected = false;
let reconnectAttempts = 0;
const MAX_RECONNECT_ATTEMPTS = 10;
const RECONNECT_DELAY_MS = 5000;

// Asset data storage
const assetData: Map<string, AssetData> = new Map();

// Initialize asset data
for (const symbol of SYMBOLS) {
  const asset = symbol.replace("usdt", "").toUpperCase();
  assetData.set(asset, {
    symbol,
    currentPrice: 0,
    lastUpdate: 0,
    priceHistory: [],
  });
}

// ============================================================================
// WebSocket Connection
// ============================================================================

/**
 * Connect to Binance WebSocket stream
 */
export function connectCexWebSocket(): Promise<void> {
  return new Promise((resolve, reject) => {
    if (ws && isConnected) {
      resolve();
      return;
    }

    const url = `${BINANCE_WS_URL}?streams=${STREAMS}`;
    console.log(`[CEX] Connecting to Binance WebSocket...`);

    ws = new WebSocket(url);

    ws.on("open", () => {
      isConnected = true;
      reconnectAttempts = 0;
      console.log(`[CEX] Connected to Binance (${SYMBOLS.length} symbols)`);
      resolve();
    });

    ws.on("message", (data: WebSocket.Data) => {
      try {
        const message = JSON.parse(data.toString());
        handleMessage(message);
      } catch (error) {
        // Ignore parse errors
      }
    });

    ws.on("error", (error) => {
      console.error(`[CEX] WebSocket error:`, error.message);
    });

    ws.on("close", () => {
      isConnected = false;
      console.log(`[CEX] WebSocket disconnected`);

      // Auto-reconnect
      if (reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
        reconnectAttempts++;
        console.log(`[CEX] Reconnecting in ${RECONNECT_DELAY_MS / 1000}s... (attempt ${reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS})`);
        setTimeout(() => {
          connectCexWebSocket().catch(console.error);
        }, RECONNECT_DELAY_MS);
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
 * Disconnect from Binance WebSocket
 */
export function disconnectCexWebSocket(): void {
  if (ws) {
    reconnectAttempts = MAX_RECONNECT_ATTEMPTS; // Prevent auto-reconnect
    ws.close();
    ws = null;
    isConnected = false;
    console.log(`[CEX] Disconnected from Binance`);
  }
}

/**
 * Handle incoming WebSocket message
 */
function handleMessage(message: any): void {
  // Combined stream format: { stream: "btcusdt@miniTicker", data: {...} }
  if (!message.data || !message.stream) return;

  const ticker = message.data;
  const symbol = (ticker.s || "").toLowerCase();
  const asset = symbol.replace("usdt", "").toUpperCase();

  const data = assetData.get(asset);
  if (!data) return;

  const price = parseFloat(ticker.c); // Close price
  const now = Date.now();

  if (price > 0) {
    // Update current price
    data.currentPrice = price;
    data.lastUpdate = now;

    // Add to history
    data.priceHistory.push({ price, timestamp: now });

    // Prune old history
    const cutoff = now - HISTORY_DURATION_MS;
    data.priceHistory = data.priceHistory.filter(p => p.timestamp > cutoff);
  }
}

// ============================================================================
// Price Query Functions
// ============================================================================

/**
 * Get current spot price for an asset
 */
export function getSpotPrice(asset: string): number {
  const data = assetData.get(asset.toUpperCase());
  return data?.currentPrice || 0;
}

/**
 * Check if CEX data is fresh (updated within last 5 seconds)
 */
export function isCexDataFresh(asset: string): boolean {
  const data = assetData.get(asset.toUpperCase());
  if (!data) return false;
  return Date.now() - data.lastUpdate < 5000;
}

/**
 * Get price momentum over specified seconds
 */
export function getPriceMomentum(asset: string, seconds: number = 60): number {
  const data = assetData.get(asset.toUpperCase());
  if (!data || data.priceHistory.length < 2) return 0;

  const now = Date.now();
  const cutoff = now - (seconds * 1000);

  // Find oldest price within the window
  const oldPrices = data.priceHistory.filter(p => p.timestamp <= cutoff + 1000);
  if (oldPrices.length === 0) {
    // Use oldest available price
    const oldest = data.priceHistory[0];
    if (oldest && data.currentPrice > 0) {
      return (data.currentPrice - oldest.price) / oldest.price;
    }
    return 0;
  }

  const oldPrice = oldPrices[oldPrices.length - 1].price;
  if (oldPrice <= 0) return 0;

  return (data.currentPrice - oldPrice) / oldPrice;
}

/**
 * Get all current prices
 */
export function getAllSpotPrices(): Record<string, number> {
  const prices: Record<string, number> = {};
  for (const [asset, data] of assetData) {
    prices[asset] = data.currentPrice;
  }
  return prices;
}

// ============================================================================
// Volatility Calculation (for position sizing)
// ============================================================================

/**
 * Calculate current annualized volatility for an asset.
 * Uses log returns from the price history.
 *
 * @param asset - Asset symbol (BTC, ETH, SOL, XRP)
 * @returns Annualized volatility (e.g., 0.60 = 60% annualized vol)
 */
export function getCurrentVolatility(asset: string): number {
  const data = assetData.get(asset.toUpperCase());
  if (!data || data.priceHistory.length < 10) {
    // Default volatility when insufficient data
    // Conservative default for unknown vol environments
    return 0.60; // 60% annualized = moderate crypto vol
  }

  const hist = data.priceHistory;

  // Calculate log returns
  const returns: number[] = [];
  for (let i = 1; i < hist.length; i++) {
    if (hist[i].price > 0 && hist[i - 1].price > 0) {
      returns.push(Math.log(hist[i].price / hist[i - 1].price));
    }
  }

  if (returns.length < 5) {
    return 0.60; // Default
  }

  // Calculate mean and variance of returns
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const variance = returns.reduce((sum, r) => sum + Math.pow(r - mean, 2), 0) / returns.length;
  const stdDev = Math.sqrt(variance);

  // Annualize the volatility
  // Assuming ~1 data point per second from WebSocket, 120s history
  // Periods per year = 365 * 24 * 60 * 60 = 31,536,000 seconds
  // But we sample roughly every second, so use sqrt of that ratio
  const samplesPerYear = 365 * 24 * 60 * 60;
  const samplesInHistory = hist.length;
  const historyDurationSec = (hist[hist.length - 1].timestamp - hist[0].timestamp) / 1000;
  const samplesPerSecond = samplesInHistory / Math.max(historyDurationSec, 1);

  // Annualize: σ_annual = σ_sample * sqrt(samples_per_year)
  const annualizedVol = stdDev * Math.sqrt(samplesPerSecond * samplesPerYear);

  // Clamp to reasonable bounds (10% - 300% annualized)
  return Math.max(0.10, Math.min(3.0, annualizedVol));
}

/**
 * Calculate volatility multiplier for position sizing.
 * Shrinks position in high vol, grows in low vol.
 *
 * Target volatility = 60% (sweet spot for binary options)
 * - When vol is 30% (calm): multiplier = 2.0 (larger positions)
 * - When vol is 60% (normal): multiplier = 1.0 (normal positions)
 * - When vol is 150% (crazy): multiplier = 0.4 (smaller positions)
 *
 * @param asset - Asset symbol
 * @returns Multiplier between 0.1 and 3.0
 */
export function getVolatilityMultiplier(asset: string): number {
  const currentVol = getCurrentVolatility(asset);
  const targetVol = 0.60; // 60% annualized = calm market sweet spot

  // Inverse relationship: higher vol = smaller positions
  const multiplier = targetVol / currentVol;

  // Clamp to sane bounds
  return Math.max(0.1, Math.min(3.0, multiplier));
}

// ============================================================================
// Signal Generation
// ============================================================================

/**
 * Get CEX lag signal - detects when Polymarket hasn't caught up to spot move
 *
 * @param asset - Asset symbol (BTC, ETH, SOL, XRP)
 * @param polymarketUpPrice - Current Polymarket "Up" token price (0-1)
 * @param polymarketDownPrice - Current Polymarket "Down" token price (0-1)
 * @param timeRemainingSec - Seconds until market resolution
 */
export function getCexSignal(
  asset: string,
  polymarketUpPrice: number,
  polymarketDownPrice: number,
  timeRemainingSec: number
): CexSignalResult {
  const momentum60s = getPriceMomentum(asset, 60);
  const spotPrice = getSpotPrice(asset);

  // Default result
  const result: CexSignalResult = {
    signal: "NEUTRAL",
    spotPrice,
    momentum60s,
    reason: "No significant CEX movement",
  };

  if (!isCexDataFresh(asset)) {
    result.reason = "CEX data stale";
    return result;
  }

  // Strong upward move on CEX
  if (momentum60s > MOMENTUM_THRESHOLD) {
    // Polymarket should reflect this with higher "Up" price
    // If Up price is still relatively low, it's lagging
    const impliedPolyProbability = polymarketUpPrice;

    // If CEX moved up significantly but Polymarket Up price < 85%, there's lag
    if (impliedPolyProbability < 0.85) {
      result.signal = "STRONG_BUY";
      result.reason = `CEX +${(momentum60s * 100).toFixed(2)}% in 60s, Poly Up=${(impliedPolyProbability * 100).toFixed(1)}% (lag detected)`;
    } else {
      result.reason = `CEX +${(momentum60s * 100).toFixed(2)}% in 60s, Poly already at ${(impliedPolyProbability * 100).toFixed(1)}%`;
    }
  }

  // Strong downward move on CEX
  else if (momentum60s < -MOMENTUM_THRESHOLD) {
    // Polymarket should reflect this with higher "Down" price
    const impliedPolyProbability = polymarketDownPrice;

    // If CEX moved down significantly but Polymarket Down price < 85%, there's lag
    if (impliedPolyProbability < 0.85) {
      result.signal = "STRONG_SELL";  // Strong sell = buy Down
      result.reason = `CEX ${(momentum60s * 100).toFixed(2)}% in 60s, Poly Down=${(impliedPolyProbability * 100).toFixed(1)}% (lag detected)`;
    } else {
      result.reason = `CEX ${(momentum60s * 100).toFixed(2)}% in 60s, Poly already at ${(impliedPolyProbability * 100).toFixed(1)}%`;
    }
  }

  return result;
}

// ============================================================================
// Strike Distance Calculator
// ============================================================================

/**
 * Parse strike price from market question
 * Examples:
 * - "Will the price of BTC be above $100,000.00 at 12:15 PM ET?"
 * - "Will Bitcoin be above 95000 on December 8?"
 */
export function parseStrikePrice(question: string): number | null {
  // Pattern 1: $XXX,XXX.XX format
  const dollarMatch = question.match(/\$([0-9,]+(?:\.[0-9]+)?)/);
  if (dollarMatch) {
    return parseFloat(dollarMatch[1].replace(/,/g, ""));
  }

  // Pattern 2: "above XXXXX" or "below XXXXX" without dollar sign
  const aboveBelowMatch = question.match(/(?:above|below)\s+([0-9,]+(?:\.[0-9]+)?)/i);
  if (aboveBelowMatch) {
    return parseFloat(aboveBelowMatch[1].replace(/,/g, ""));
  }

  return null;
}

/**
 * Calculate strike distance and determine if trade is safe
 *
 * @param asset - Asset symbol
 * @param question - Market question containing strike price
 * @param currentConfidence - Current market confidence (higher price of Up/Down)
 */
export function getStrikeDistanceSignal(
  asset: string,
  question: string,
  currentConfidence: number
): StrikeDistanceResult {
  const spotPrice = getSpotPrice(asset);
  const strikePrice = parseStrikePrice(question);

  const result: StrikeDistanceResult = {
    distance: 0,
    isSafe: true,
    requiredConfidence: 0.80, // Base threshold from strategy
    reason: "",
  };

  if (!strikePrice || spotPrice <= 0) {
    result.reason = "Could not determine strike/spot prices";
    return result;
  }

  // Calculate distance as percentage
  result.distance = Math.abs(spotPrice - strikePrice) / spotPrice;

  // Danger zone logic
  if (result.distance < 0.0005) {
    // < 0.05% distance - EXTREME DANGER
    result.isSafe = false;
    result.requiredConfidence = 1.0; // Impossible to meet = skip
    result.reason = `DANGER: Spot $${spotPrice.toFixed(2)} only ${(result.distance * 100).toFixed(3)}% from strike $${strikePrice.toFixed(2)}`;
  } else if (result.distance < 0.001) {
    // < 0.1% distance - HIGH DANGER
    result.isSafe = currentConfidence >= 0.95;
    result.requiredConfidence = 0.95;
    result.reason = `CAUTION: Spot ${(result.distance * 100).toFixed(3)}% from strike, need 95%+ confidence`;
  } else if (result.distance < 0.002) {
    // < 0.2% distance - MODERATE DANGER
    result.isSafe = currentConfidence >= 0.90;
    result.requiredConfidence = 0.90;
    result.reason = `WATCH: Spot ${(result.distance * 100).toFixed(2)}% from strike, need 90%+ confidence`;
  } else {
    // Safe distance
    result.isSafe = true;
    result.reason = `SAFE: Spot ${(result.distance * 100).toFixed(2)}% from strike $${strikePrice.toFixed(2)}`;
  }

  return result;
}

// ============================================================================
// Connection Status
// ============================================================================

export function isCexConnected(): boolean {
  return isConnected;
}

export function getCexStatus(): {
  connected: boolean;
  assets: Record<string, { price: number; lastUpdate: number; historySize: number }>;
} {
  const assets: Record<string, { price: number; lastUpdate: number; historySize: number }> = {};

  for (const [symbol, data] of assetData) {
    assets[symbol] = {
      price: data.currentPrice,
      lastUpdate: data.lastUpdate,
      historySize: data.priceHistory.length,
    };
  }

  return {
    connected: isConnected,
    assets,
  };
}
