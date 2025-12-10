/**
 * Express API Server with WebSocket
 *
 * Provides REST API and WebSocket connections for the trading dashboard.
 */

import express, { Request, Response, NextFunction } from "express";
import cors from "cors";
import { createServer } from "http";
import { WebSocketServer, WebSocket } from "ws";
import { config, ensureValidEnvironment, validateEnvironment } from "./config";
import { client } from "./client";
import {
  getOverallStatistics,
  getDailyStatistics,
  getRecentTradesList,
  getPnlByAsset,
} from "./services/metrics";
import {
  fetchMarkets,
  fetch15mMarkets,
  fetchHourlyMarkets,
  fetch4hMarkets,
  fetchDailyMarkets,
} from "./scanner";
import {
  Timeframe,
  Market,
  TradeResult,
  Side,
  WsMessage,
  WsMessageType,
  BotStatus,
} from "./types";
import { ethers } from "ethers";
import {
  logTrade,
  logActivity,
  logError,
  setActivityBroadcaster,
  getRecentActivities,
  ActivityLog,
  clearAllLogs,
  getLogPaths,
} from "./services/logger";
import { TradingExecutor, MarketData } from "./services/executor";
import { NearCertaintyStrategy } from "./strategies/nearCertainty";
import {
  connectCexWebSocket,
  disconnectCexWebSocket,
  isCexConnected,
} from "./services/cexPrices";
import {
  connectPolymarketWs,
  disconnectPolymarketWs,
  subscribeToMarkets,
  getWsMarketPrice,
  isWsDataFresh,
  isPolymarketWsConnected,
  connectRtdsWebSocket,
  disconnectRtdsWebSocket,
  getChainlinkPrice,
  getChainlinkStartPrice,
} from "./services/polymarketWs";

// ============================================================================
// ============================================================================
// Cache Configuration
// ============================================================================
// Rate limits: CLOB = 5000 req/10s (500/s), Data API = 200 req/10s (20/s)

const CACHE_TTL = {
  MIDPOINT_UI: 1000,      // 1s for UI display (safe: 4 tokens * 1/s = 4 req/s << 500/s)
  MIDPOINT_BOT: 200,      // 200ms for bot trading (safe: 4 tokens * 5/s = 20 req/s << 500/s)
  POSITIONS: 3000,        // 3s for positions (safe: 1 req/3s << 20/s)
  BALANCE: 5000,          // 5s for balance
};

// Midpoint Price Cache (for real-time UI updates)
// ============================================================================

interface MidpointPriceCache {
  mid: number;
  bid: number;
  ask: number;
  timestamp: number;
}

const midpointPriceCache: Record<string, MidpointPriceCache> = {};

/**
 * Fetch midpoint price from CLOB API.
 * Midpoint = (best_bid + best_ask) / 2 - the true market price.
 * @param tokenId - The token ID to fetch
 * @param forBot - If true, uses shorter cache TTL for trading decisions
 */
async function getCachedMidpointPrice(tokenId: string, forBot: boolean = false): Promise<number> {
  if (!tokenId) {
    return 0.5; // Default
  }

  const ttl = forBot ? CACHE_TTL.MIDPOINT_BOT : CACHE_TTL.MIDPOINT_UI;
  const cached = midpointPriceCache[tokenId];
  if (cached && Date.now() - cached.timestamp < ttl) {
    return cached.mid;
  }

  try {
    // Use CLOB midpoint endpoint directly
    const response = await fetch(`https://clob.polymarket.com/midpoint?token_id=${tokenId}`);
    if (response.ok) {
      const data = await response.json() as { mid?: string; bid?: string; ask?: string };
      const mid = parseFloat(data.mid || "0.5") || 0.5;
      const bid = parseFloat(data.bid || "0") || 0;
      const ask = parseFloat(data.ask || "1") || 1;
      midpointPriceCache[tokenId] = {
        mid,
        bid,
        ask,
        timestamp: Date.now(),
      };
      return mid;
    }
  } catch (error) {
    // Return cached value if available, otherwise default
    if (cached) {
      return cached.mid;
    }
  }
  return 0.5;
}

/**
 * Get full price data (mid, bid, ask) for a token.
 * @param tokenId - The token ID to fetch
 * @param forBot - If true, uses shorter cache TTL
 */
async function getCachedPriceData(tokenId: string, forBot: boolean = false): Promise<{ mid: number; bid: number; ask: number }> {
  if (!tokenId) {
    return { mid: 0.5, bid: 0.5, ask: 0.5 };
  }

  const ttl = forBot ? CACHE_TTL.MIDPOINT_BOT : CACHE_TTL.MIDPOINT_UI;
  const cached = midpointPriceCache[tokenId];
  if (cached && Date.now() - cached.timestamp < ttl) {
    return { mid: cached.mid, bid: cached.bid, ask: cached.ask };
  }

  // Fetch fresh data
  await getCachedMidpointPrice(tokenId, forBot);
  const freshCached = midpointPriceCache[tokenId];
  if (freshCached) {
    return { mid: freshCached.mid, bid: freshCached.bid, ask: freshCached.ask };
  }
  return { mid: 0.5, bid: 0.5, ask: 0.5 };
}

// Position Cache
// ============================================================================

interface PositionCache {
  positions: any[];
  timestamp: number;
}

let positionCache: PositionCache | null = null;

async function getCachedPositions(forceRefresh: boolean = false): Promise<any[]> {
  if (!forceRefresh && positionCache && Date.now() - positionCache.timestamp < CACHE_TTL.POSITIONS) {
    return positionCache.positions;
  }

  try {
    const positions = await client.getPositions();

    // Fetch live prices for each position (but use fixed prices for resolved)
    const positionsWithLivePrices = await Promise.all(
      positions.map(async (pos) => {
        let currentPrice: number;

        // For resolved positions, use fixed prices (1.0 for win, 0.0 for loss)
        if (pos.isResolved || pos.redeemable) {
          currentPrice = pos.isWin ? 1.0 : 0.0;
        } else {
          // For open positions, fetch live midpoint price
          currentPrice = await getCachedMidpointPrice(pos.tokenId, false);
        }

        const currentValue = pos.shares * currentPrice;
        const initialValue = pos.shares * pos.entryPrice;
        const cashPnl = currentValue - initialValue;
        const percentPnl = initialValue > 0 ? (cashPnl / initialValue) * 100 : 0;

        return {
          ...pos,
          currentPrice,
          currentValue,
          cashPnl,
          percentPnl,
          unrealizedPnl: cashPnl,
          unrealizedPnlPct: percentPnl,
        };
      })
    );

    positionCache = {
      positions: positionsWithLivePrices,
      timestamp: Date.now(),
    };
    return positionsWithLivePrices;
  } catch (error) {
    console.error("Error fetching positions:", error);
    return positionCache?.positions || [];
  }
}

// ============================================================================
// State
// ============================================================================

interface AppState {
  running: boolean;
  paused: boolean;
  autoExecute: boolean;
  lastScan?: Date;
  scanCount: number;
  cachedMarkets: Record<Timeframe, Market[]>;
}

const state: AppState = {
  running: false,
  paused: false,
  autoExecute: false,
  scanCount: 0,
  cachedMarkets: {
    [Timeframe.FIFTEEN_MIN]: [],
    [Timeframe.HOURLY]: [],
    [Timeframe.FOUR_HOUR]: [],
    [Timeframe.DAILY]: [],
  },
};

const wsClients = new Set<WebSocket>();

// ============================================================================
// Integrated Trading Bot
// ============================================================================

class IntegratedBot {
  private executor: TradingExecutor;
  private strategy: NearCertaintyStrategy;
  private scanIntervalId?: ReturnType<typeof setInterval>;
  private claimIntervalId?: ReturnType<typeof setInterval>;
  private lastClaimCheck: number = 0;

  constructor() {
    this.executor = new TradingExecutor();
    this.strategy = new NearCertaintyStrategy();
  }

  /**
   * Convert Market to strategy-compatible MarketData with WS prices
   */
  private toMarketData(market: Market): MarketData {
    let upPrice = market.upPrice;
    let downPrice = market.downPrice;

    // Use WebSocket prices if available and fresh
    if (isPolymarketWsConnected() && isWsDataFresh(market.conditionId, 2)) {
      const wsPrice = getWsMarketPrice(market.conditionId);
      if (wsPrice && wsPrice.upPrice > 0 && wsPrice.downPrice > 0) {
        upPrice = wsPrice.upPrice;
        downPrice = wsPrice.downPrice;
      }
    }

    return {
      conditionId: market.conditionId,
      slug: market.slug,
      question: market.question,
      asset: market.asset,
      endTimestamp: market.endTimestamp,
      upTokenId: market.upTokenId,
      downTokenId: market.downTokenId,
      upPrice,
      downPrice,
    };
  }

  /**
   * Run a single scan and execute trades
   */
  async scan(): Promise<void> {
    if (!state.running || state.paused) return;

    state.scanCount++;
    state.lastScan = new Date();

    try {
      let balance = await this.executor.getBalance();
      if (balance < config.trading.minTradeSize) return;

      // Fetch markets
      const markets = await fetch15mMarkets();
      state.cachedMarkets[Timeframe.FIFTEEN_MIN] = markets;

      // Subscribe to Polymarket WebSocket
      if (isPolymarketWsConnected() && markets.length > 0) {
        subscribeToMarkets(markets.map(m => ({
          conditionId: m.conditionId,
          upTokenId: m.upTokenId,
          downTokenId: m.downTokenId,
        })));
      }

      // Broadcast market update
      broadcast(WsMessageType.MARKET_UPDATE, { markets });

      // Get positions
      const positions = await this.executor.getPositions();
      const strategyPositions = positions.map(p => ({
        conditionId: p.conditionId,
        tokenId: p.tokenId,
        outcome: p.outcome,
        entryPrice: p.entryPrice,
        size: p.size,
        shares: p.shares,
      }));

      // Analyze each market and broadcast session logs
      for (const market of markets) {
        const marketData = this.toMarketData(market);

        // Calculate market analysis info for session log
        const now = Date.now() / 1000;
        const timeRemainingSec = market.endTimestamp - now;
        const highPrice = Math.max(marketData.upPrice, marketData.downPrice);
        const leadingSide = marketData.upPrice >= marketData.downPrice ? "UP" : "DOWN";
        const spread = 1.0 - marketData.upPrice - marketData.downPrice;

        // Extract timeframe from slug
        const slugLower = (market.slug || "").toLowerCase();
        let timeframe = "15M";
        if (slugLower.includes("1h") || slugLower.includes("hourly")) timeframe = "1H";
        else if (slugLower.includes("4h")) timeframe = "4H";
        else if (slugLower.includes("1d") || slugLower.includes("daily")) timeframe = "1D";

        // Get threshold from strategy
        const threshold = this.strategy.getHockeyStickThreshold(timeRemainingSec);

        // Determine decision and reason
        let decision = "NO TRADE";
        let reason = "";

        if (timeRemainingSec < 1) {
          reason = "Time expired";
        } else if (timeRemainingSec > 600) {
          reason = "Too far from resolution";
        } else if (highPrice < 0.70) {
          reason = `Price ${(highPrice * 100).toFixed(1)}% too low`;
        } else if (highPrice < threshold) {
          reason = `${(highPrice * 100).toFixed(1)}% < ${(threshold * 100).toFixed(1)}% required`;
        } else {
          // Check if we have existing position
          const hasPosition = strategyPositions.some(p => p.conditionId === market.conditionId);
          if (hasPosition) {
            decision = "SKIP";
            reason = "Already have position";
          } else {
            decision = "SIGNAL";
            reason = `${leadingSide} @ ${(highPrice * 100).toFixed(1)}% beats ${(threshold * 100).toFixed(1)}%`;
          }
        }

        // Broadcast session log for this market
        broadcast(WsMessageType.SESSION_LOG, {
          asset: market.asset,
          timeframe,
          price: highPrice,
          timeRemainingSec,
          decision,
          reason,
          leadingSide,
          threshold,
          spread,
          slug: market.slug,
        });

        // Skip if insufficient balance for minimum trade
        if (balance < config.trading.minTradeSize) {
          continue; // Skip this market, not enough balance
        }

        // Run strategy analysis
        const signals = await this.strategy.analyze(marketData as any, balance, strategyPositions);

        for (const signal of signals) {
          // Double-check balance before executing
          if (signal.suggestedSize > balance) {
            console.log(`[BOT] Skipping ${market.asset} - insufficient balance ($${balance.toFixed(2)} < $${signal.suggestedSize.toFixed(2)})`);
            continue;
          }

          console.log(`[BOT] Signal: ${signal.signalType} ${signal.outcome} ${market.asset} @ ${(signal.entryPrice * 100).toFixed(1)}%`);

          const result = await this.executor.executeSignal(signal as any);

          // Log trade to database
          logTrade({
            source: "BOT",
            asset: market.asset,
            timeframe,
            outcome: signal.outcome,
            side: signal.signalType === "BUY" ? "BUY" : "SELL",
            amountUsd: signal.suggestedSize,
            price: signal.entryPrice,
            shares: result.success ? (signal.suggestedSize / signal.entryPrice) : 0,
            txHash: result.transactionHash,
            status: result.success ? "SUCCESS" : "FAILED",
            error: result.error,
          });

          // Only broadcast to Activity Log if trade was successful with tx hash
          if (result.success && result.transactionHash) {
            broadcast(WsMessageType.TRADE_EXECUTED, {
              asset: market.asset,
              timeframe,
              outcome: signal.outcome,
              side: signal.signalType,
              amount: signal.suggestedSize,
              price: signal.entryPrice,
              success: true,
              reason: signal.reason,
              txHash: result.transactionHash,
              slug: market.slug,
            });

            // Deduct from balance to prevent duplicate trades in same scan
            balance -= signal.suggestedSize;
          }
        }
      }

      // Periodic logging
      if (state.scanCount % 100 === 0) {
        console.log(`[BOT] Scan #${state.scanCount} - ${markets.length} markets, balance: $${balance.toFixed(2)}`);
      }
    } catch (error: any) {
      console.error(`[BOT] Scan error: ${error.message}`);
      logError("BotScan", error);
    }
  }

  /**
   * Check and claim resolved positions
   */
  async checkAndClaim(): Promise<void> {
    if (!state.running) return;

    try {
      const result = await client.claimAllPositions();
      if (result.claimed > 0) {
        console.log(`[BOT] Claimed ${result.claimed} positions for $${result.totalUsdcClaimed.toFixed(2)}`);
        logActivity("CLAIM", "BOT", `Claimed ${result.claimed} positions`, {
          claimed: result.claimed,
          totalUsdcClaimed: result.totalUsdcClaimed,
        });

        // Reset exposure tracking for resolved markets
        // This prevents the strategy from being permanently capped on old conditionIds
        this.strategy.resetAllExposure();
        console.log(`[BOT] Reset exposure tracking after successful claims`);
      }
    } catch (error: any) {
      console.error(`[BOT] Claim error: ${error.message}`);
    }
  }

  /**
   * Start the bot
   */
  async start(): Promise<void> {
    if (state.running) return;

    console.log(`[BOT] Starting...`);

    // Connect to WebSockets
    try {
      await connectCexWebSocket();
      console.log(`[BOT] CEX WebSocket connected`);
    } catch (e: any) {
      console.warn(`[BOT] CEX WebSocket failed: ${e.message}`);
    }

    try {
      await connectPolymarketWs();
      console.log(`[BOT] Polymarket WebSocket connected`);
    } catch (e: any) {
      console.warn(`[BOT] Polymarket WebSocket failed: ${e.message}`);
    }

    try {
      await connectRtdsWebSocket();
      console.log(`[BOT] RTDS Chainlink WebSocket connected`);
    } catch (e: any) {
      console.warn(`[BOT] RTDS WebSocket failed: ${e.message}`);
    }

    state.running = true;
    state.paused = false;

    // Start scan loop
    this.scanIntervalId = setInterval(() => this.scan(), config.scanIntervalMs);

    // Start claim loop
    this.claimIntervalId = setInterval(() => this.checkAndClaim(), config.autoClaimIntervalMs);

    // Initial scan
    await this.scan();

    console.log(`[BOT] Started - scanning every ${config.scanIntervalMs}ms`);
    broadcast(WsMessageType.BOT_STATUS, { status: "running", running: true, paused: false });
  }

  /**
   * Stop the bot
   */
  stop(): void {
    if (!state.running) return;

    console.log(`[BOT] Stopping...`);

    state.running = false;
    state.paused = false;

    if (this.scanIntervalId) {
      clearInterval(this.scanIntervalId);
      this.scanIntervalId = undefined;
    }

    if (this.claimIntervalId) {
      clearInterval(this.claimIntervalId);
      this.claimIntervalId = undefined;
    }

    disconnectCexWebSocket();
    disconnectPolymarketWs();
    disconnectRtdsWebSocket();

    console.log(`[BOT] Stopped`);
    broadcast(WsMessageType.BOT_STATUS, { status: "stopped", running: false, paused: false });
    broadcast(WsMessageType.STATUS_UPDATE, { running: false, paused: false });
  }

  /**
   * Pause the bot (stops scanning but keeps connections)
   */
  pause(): void {
    if (!state.running || state.paused) return;

    state.paused = true;
    console.log(`[BOT] Paused`);
    broadcast(WsMessageType.BOT_STATUS, { status: "paused", running: true, paused: true });
    broadcast(WsMessageType.STATUS_UPDATE, { running: true, paused: true });
  }

  /**
   * Resume the bot
   */
  resume(): void {
    if (!state.running || !state.paused) return;

    state.paused = false;
    console.log(`[BOT] Resumed`);
    broadcast(WsMessageType.BOT_STATUS, { status: "running", running: true, paused: false });
    broadcast(WsMessageType.STATUS_UPDATE, { running: true, paused: false });
  }

  /**
   * Get bot status
   */
  getStatus() {
    return {
      running: state.running,
      paused: state.paused,
      scanCount: state.scanCount,
      lastScan: state.lastScan,
      cexConnected: isCexConnected(),
      polymarketWsConnected: isPolymarketWsConnected(),
    };
  }
}

// Create singleton bot instance
const integratedBot = new IntegratedBot();

// ============================================================================
// WebSocket Helpers
// ============================================================================

function broadcast<T>(type: WsMessageType, data: T): void {
  const message: WsMessage<T> = {
    type,
    data,
    timestamp: new Date().toISOString(),
  };

  const payload = JSON.stringify(message);

  for (const client of wsClients) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(payload);
    }
  }
}

// ============================================================================
// Express App
// ============================================================================

const app = express();

app.use(cors());
app.use(express.json());

// Static files (UI) - disable caching for development
app.use(express.static("ui", {
  etag: false,
  maxAge: 0,
  setHeaders: (res) => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
  }
}));

// Error handler
app.use((err: Error, req: Request, res: Response, next: NextFunction) => {
  console.error("Server error:", err);
  res.status(500).json({ success: false, error: err.message });
});

// ============================================================================
// Health Check Endpoint
// ============================================================================

const startTime = Date.now();

app.get("/health", async (_req: Request, res: Response) => {
  const uptime = Math.floor((Date.now() - startTime) / 1000);
  const envValidation = validateEnvironment();

  // Check if we can reach Polymarket API
  let polymarketStatus = "unknown";
  try {
    const response = await fetch("https://clob.polymarket.com/health", {
      signal: AbortSignal.timeout(3000)
    });
    polymarketStatus = response.ok ? "healthy" : "degraded";
  } catch {
    polymarketStatus = "unreachable";
  }

  // Check balance (indicates API key validity)
  let balanceStatus = "unknown";
  let balance = 0;
  try {
    balance = await client.getBalance();
    balanceStatus = balance >= 0 ? "healthy" : "error";
  } catch {
    balanceStatus = "error";
  }

  const isHealthy = envValidation.valid && polymarketStatus === "healthy" && balanceStatus === "healthy";

  res.status(isHealthy ? 200 : 503).json({
    status: isHealthy ? "healthy" : "unhealthy",
    timestamp: new Date().toISOString(),
    uptime,
    version: "5.0.0",
    checks: {
      environment: envValidation.valid ? "ok" : "missing_vars",
      polymarket_api: polymarketStatus,
      balance_check: balanceStatus,
    },
    details: {
      balance,
      safeAddress: config.safe.safeAddress,
      wsConnections: wsClients.size,
      scanCount: state.scanCount,
      running: state.running,
    },
  });
});

// ============================================================================
// Metrics Endpoints
// ============================================================================

app.get("/api/metrics", async (_req: Request, res: Response) => {
  try {
    const stats = getOverallStatistics();
    res.json({ success: true, data: stats });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.get("/api/metrics/daily", async (req: Request, res: Response) => {
  try {
    const days = parseInt(req.query.days as string) || 30;
    const stats = getDailyStatistics(days);
    res.json({ success: true, data: stats });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.get("/api/metrics/trades", async (req: Request, res: Response) => {
  try {
    const limit = parseInt(req.query.limit as string) || 50;
    const trades = getRecentTradesList(limit);
    res.json({ success: true, data: trades });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.get("/api/metrics/by-asset", async (_req: Request, res: Response) => {
  try {
    const pnlByAsset = getPnlByAsset();
    res.json({ success: true, data: pnlByAsset });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// ============================================================================
// Status Endpoints
// ============================================================================

app.get("/api/status", async (req: Request, res: Response) => {
  try {
    const balance = await client.getBalance();
    const positions = await client.getPositions();

    res.json({
      success: true,
      data: {
        running: state.running,
        paused: state.paused,
        autoExecute: state.autoExecute,
        lastScan: state.lastScan?.toISOString(),
        scanCount: state.scanCount,
        balance,
        positionsCount: positions.length,
        safeAddress: config.safe.safeAddress,
      },
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.get("/api/balance", async (req: Request, res: Response) => {
  try {
    const balance = await client.getBalance();
    res.json({ success: true, data: { balance } });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.get("/api/positions", async (req: Request, res: Response) => {
  try {
    const forceRefresh = req.query.fresh === "true";
    const positions = await getCachedPositions(forceRefresh);
    res.json({ success: true, data: { positions } });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// ============================================================================
// Market Endpoints
// ============================================================================

// Helper to convert market to snake_case for UI compatibility (with crypto prices and live order book prices)
async function marketToSnakeCase(market: Market): Promise<Record<string, any>> {
  // Fetch live midpoint prices for real-time updates (with caching)
  // Midpoint = (best_bid + best_ask) / 2 - the true market price
  let upPrice = market.upPrice;
  let downPrice = market.downPrice;

  // Get live midpoint prices from CLOB API
  // Uses 2-second cache to avoid rate limiting
  if (market.upTokenId) {
    const upMid = await getCachedMidpointPrice(market.upTokenId);
    if (upMid > 0 && upMid < 1) {
      upPrice = upMid;
    }
  }
  if (market.downTokenId) {
    const downMid = await getCachedMidpointPrice(market.downTokenId);
    if (downMid > 0 && downMid < 1) {
      downPrice = downMid;
    }
  }

  // Recalculate spread with live prices
  const spread = Math.round((1 - upPrice - downPrice) * 10000) / 10000;

  // Get Chainlink prices (exact prices Polymarket uses)
  // strike_price = price at start of the period (price to beat)
  // crypto_price = current real-time price
  let strikePrice = getChainlinkStartPrice(market.asset, market.timeframe);
  const currentPrice = getChainlinkPrice(market.asset);

  // Fallback: Parse strike price from market question if RTDS hasn't captured it
  // Question format: "Will Bitcoin be above $97,500 at 12:00 AM ET?"
  if (strikePrice === 0 && market.question) {
    const priceMatch = market.question.match(/\$([0-9,]+(?:\.[0-9]+)?)/);
    if (priceMatch) {
      const parsedPrice = parseFloat(priceMatch[1].replace(/,/g, ""));
      if (parsedPrice > 0) {
        strikePrice = parsedPrice;
      }
    }
  }

  return {
    condition_id: market.conditionId,
    question_id: market.questionId,
    slug: market.slug,
    question: market.question,
    end_date: market.endDate,
    end_timestamp: market.endTimestamp,
    active: market.active,
    closed: market.closed,
    asset: market.asset,
    timeframe: market.timeframe,
    tokens: market.tokens,
    up_price: upPrice,
    down_price: downPrice,
    up_token_id: market.upTokenId,
    down_token_id: market.downTokenId,
    spread: spread,
    time_remaining_seconds: market.timeRemainingSeconds,
    time_remaining_str: market.timeRemainingStr,
    status: market.active && !market.closed ? "active" : "inactive",
    crypto_price: currentPrice,
    strike_price: strikePrice,
  };
}

app.get("/api/live/markets", async (req: Request, res: Response) => {
  try {
    let markets = await fetch15mMarkets();
    let timeframe = Timeframe.FIFTEEN_MIN;

    // Fallback to hourly if no 15m markets available
    if (markets.length === 0) {
      markets = await fetchHourlyMarkets();
      timeframe = Timeframe.HOURLY;
    }

    state.cachedMarkets[timeframe] = markets;

    const marketsData = await Promise.all(markets.map(marketToSnakeCase));
    res.json({
      timestamp: new Date().toISOString(),
      markets: marketsData,
      timeframe: timeframe,
      fallback: timeframe !== Timeframe.FIFTEEN_MIN,
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Explicit 15m endpoint (UI expects this) - falls back to hourly if no 15m markets
app.get("/api/live/markets/15m", async (req: Request, res: Response) => {
  try {
    let markets = await fetch15mMarkets();
    let timeframe = Timeframe.FIFTEEN_MIN;

    // Fallback to hourly if no 15m markets available
    if (markets.length === 0) {
      markets = await fetchHourlyMarkets();
      timeframe = Timeframe.HOURLY;
    }

    state.cachedMarkets[timeframe] = markets;

    const marketsData = await Promise.all(markets.map(marketToSnakeCase));
    res.json({
      timestamp: new Date().toISOString(),
      markets: marketsData,
      timeframe: timeframe,
      fallback: timeframe !== Timeframe.FIFTEEN_MIN,
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.get("/api/live/markets/hourly", async (req: Request, res: Response) => {
  try {
    const markets = await fetchHourlyMarkets();
    state.cachedMarkets[Timeframe.HOURLY] = markets;

    const marketsData = await Promise.all(markets.map(marketToSnakeCase));
    res.json({
      timestamp: new Date().toISOString(),
      markets: marketsData,
      timeframe: Timeframe.HOURLY,
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.get("/api/live/markets/4h", async (req: Request, res: Response) => {
  try {
    const markets = await fetch4hMarkets();
    state.cachedMarkets[Timeframe.FOUR_HOUR] = markets;

    const marketsData = await Promise.all(markets.map(marketToSnakeCase));
    res.json({
      timestamp: new Date().toISOString(),
      markets: marketsData,
      timeframe: Timeframe.FOUR_HOUR,
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.get("/api/live/markets/daily", async (req: Request, res: Response) => {
  try {
    const markets = await fetchDailyMarkets();
    state.cachedMarkets[Timeframe.DAILY] = markets;

    const marketsData = await Promise.all(markets.map(marketToSnakeCase));
    res.json({
      timestamp: new Date().toISOString(),
      markets: marketsData,
      timeframe: Timeframe.DAILY,
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.get("/api/live/btc", async (req: Request, res: Response) => {
  try {
    // Try 15m markets first, then fallback to hourly
    let markets = await fetch15mMarkets();
    let btcMarket = markets.find((m) => m.asset === "BTC");

    if (!btcMarket) {
      // Fallback to hourly markets
      markets = await fetchHourlyMarkets();
      btcMarket = markets.find((m) => m.asset === "BTC");
    }

    if (!btcMarket) {
      res.json({ success: false, error: "No active BTC market found" });
      return;
    }

    // Get orderbook for more accurate prices
    const upOrderBook = await client.getOrderBook(btcMarket.upTokenId);
    const downOrderBook = await client.getOrderBook(btcMarket.downTokenId);

    const upBid = upOrderBook.bids?.[0]
      ? parseFloat(upOrderBook.bids[0].price)
      : btcMarket.upPrice;
    const upAsk = upOrderBook.asks?.[0]
      ? parseFloat(upOrderBook.asks[0].price)
      : btcMarket.upPrice;
    const downBid = downOrderBook.bids?.[0]
      ? parseFloat(downOrderBook.bids[0].price)
      : btcMarket.downPrice;
    const downAsk = downOrderBook.asks?.[0]
      ? parseFloat(downOrderBook.asks[0].price)
      : btcMarket.downPrice;

    const marketData = await marketToSnakeCase(btcMarket);
    res.json({
      timestamp: new Date().toISOString(),
      market: {
        ...marketData,
        up_bid: upBid,
        up_ask: upAsk,
        down_bid: downBid,
        down_ask: downAsk,
      },
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// ============================================================================
// Trading Endpoints
// ============================================================================

interface TradeRequest {
  condition_id: string;
  token_id: string;
  side: string;
  outcome: string;
  amount: number;
  price: number;
  order_type: string;
}

app.post("/api/trade/execute", async (req: Request, res: Response) => {
  try {
    const trade: TradeRequest = req.body;

    // Validate
    if (!trade.token_id || !trade.amount || trade.amount < 1) {
      res.status(400).json({
        success: false,
        error: "Invalid trade parameters. Minimum amount is $1.00",
      });
      return;
    }

    // Extract asset and timeframe from trade info (if available)
    const asset = (trade as any).asset || "UNKNOWN";
    const timeframe = (trade as any).timeframe || "15M";

    let result: TradeResult;

    if (trade.side === "BUY") {
      result = await client.marketBuy(trade.token_id, trade.amount);
    } else {
      // For SELL, amount is the number of shares to sell (not USD value)
      const shares = trade.amount;
      result = await client.marketSell(trade.token_id, shares);
    }

    // Log trade to CSV (MANUAL trades from UI)
    logTrade({
      source: "MANUAL",
      asset,
      timeframe,
      outcome: trade.outcome,
      side: trade.side as "BUY" | "SELL",
      amountUsd: trade.amount,
      price: trade.price,
      shares: result.success ? ((result as any).filledAmount || trade.amount / trade.price) : 0,
      txHash: result.transactionHash,
      status: result.success ? "SUCCESS" : "FAILED",
      error: result.error,
    });

    // Log activity for UI
    const activityMsg = result.success
      ? `${trade.side} ${trade.outcome} ${asset} - $${trade.amount.toFixed(2)} @ ${(trade.price * 100).toFixed(1)}%`
      : `${trade.side} ${trade.outcome} ${asset} FAILED: ${result.error}`;
    logActivity("TRADE", "MANUAL", activityMsg, {
      asset,
      outcome: trade.outcome,
      amount: trade.amount,
      price: trade.price,
      txHash: result.transactionHash,
      success: result.success,
    });

    // Broadcast trade result
    broadcast(WsMessageType.TRADE_EXECUTED, {
      trade,
      result,
    });

    res.json({
      success: result.success,
      data: result,
    });
  } catch (error: any) {
    logError("TradeExecution", error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// ============================================================================
// Bot Control Endpoints
// ============================================================================

app.post("/api/start", async (req: Request, res: Response) => {
  try {
    await integratedBot.start();
    res.json({ success: true, message: "Bot started", status: integratedBot.getStatus() });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.post("/api/stop", async (req: Request, res: Response) => {
  integratedBot.stop();
  res.json({ success: true, message: "Bot stopped", status: integratedBot.getStatus() });
});

app.post("/api/pause", async (req: Request, res: Response) => {
  integratedBot.pause();
  res.json({ success: true, message: "Bot paused", status: integratedBot.getStatus() });
});

app.post("/api/resume", async (req: Request, res: Response) => {
  integratedBot.resume();
  res.json({ success: true, message: "Bot resumed", status: integratedBot.getStatus() });
});

// Bot status endpoint (detailed)
app.get("/api/bot/status", async (req: Request, res: Response) => {
  res.json({ success: true, data: integratedBot.getStatus() });
});

// Manual scan trigger (for debugging)
app.post("/api/scan", async (req: Request, res: Response) => {
  try {
    await integratedBot.scan();
    res.json({
      success: true,
      data: {
        scanCount: state.scanCount,
        lastScan: state.lastScan?.toISOString(),
      },
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// ============================================================================
// Additional Endpoints for UI Compatibility
// ============================================================================

// Wallet balance endpoint (UI compatible format)
app.get("/api/wallet/balance", async (req: Request, res: Response) => {
  try {
    const balance = await client.getBalance();
    // Return both formats for UI compatibility
    // UI checks for data.balances first, then falls back to data.balance
    res.json({
      balance: balance,
      balances: {
        "USDC.e": balance,  // Main trading balance
        "USDC": 0,
        "POL": 0,
      },
      address: config.safe.safeAddress,
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Settings endpoint
app.get("/api/settings", async (req: Request, res: Response) => {
  res.json({
    mode: "live",
    safe_address: config.safe.safeAddress,
    operator_address: config.safe.operatorAddress,
    min_trade_size: config.trading.minTradeSize,
    max_trade_size: config.trading.maxTradeSize,
    scan_interval_ms: config.scanIntervalMs,
  });
});

app.get("/api/settings/scan", async (req: Request, res: Response) => {
  res.json({
    scan_interval_seconds: config.scanIntervalMs / 1000,
  });
});

app.post("/api/settings/scan", async (req: Request, res: Response) => {
  res.json({ success: true });
});

app.post("/api/settings/market-toggles", async (req: Request, res: Response) => {
  res.json({ success: true });
});

// Metrics endpoint
app.get("/api/metrics", async (req: Request, res: Response) => {
  try {
    const balance = await client.getBalance();
    const positions = await client.getPositions();

    res.json({
      performance: {
        total_trades: 0,
        wins: 0,
        losses: 0,
        win_rate: 0,
        total_pnl: 0,
        daily_pnl: 0,
      },
      balance: balance,
      positions_count: positions.length,
      running: state.running,
      mode: "live",
      total_pnl: 0,
      win_rate: 0,
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Strategies endpoints
app.get("/api/strategies", async (req: Request, res: Response) => {
  res.json({
    strategies: [
      {
        name: "near_certainty",
        display_name: "Near Certainty v4",
        enabled: true,
        active: true,
      },
    ],
  });
});

app.post("/api/strategies/:name/activate", async (req: Request, res: Response) => {
  res.json({ success: true });
});

app.get("/api/strategies/:name/config", async (req: Request, res: Response) => {
  res.json({
    min_confidence: 0.915,
    max_trade_size: config.trading.maxTradeSize,
  });
});

app.post("/api/strategies/:name/config", async (req: Request, res: Response) => {
  res.json({ success: true });
});

// Claim winnings endpoint - uses claimAllPositions (operator-based, no User EOA needed)
app.post("/api/claim-winnings", async (req: Request, res: Response) => {
  try {
    console.log("[API] Claiming all winnings (via claimAllPositions)...");
    const result = await client.claimAllPositions();

    // Broadcast update
    broadcast(WsMessageType.STATUS_UPDATE, {
      claimResult: result,
    });

    res.json({
      success: result.success,
      data: {
        claimed: result.claimed,
        failed: result.failed,
        totalUsdcClaimed: result.totalUsdcClaimed,
        transactions: result.transactions,
        errors: result.errors,
      },
    });
  } catch (error: any) {
    console.error("[API] Claim winnings error:", error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Single position claim endpoint
app.post("/api/claim-position", async (req: Request, res: Response) => {
  try {
    const { conditionId, isNegativeRisk } = req.body;

    if (!conditionId) {
      res.status(400).json({ success: false, error: "conditionId is required" });
      return;
    }

    console.log(`[API] Claiming single position: ${conditionId}...`);
    // Pass empty array - the claimWinnings flow passes full position info
    const result = await client.claimPosition(conditionId, []);

    broadcast(WsMessageType.STATUS_UPDATE, {
      claimResult: result,
    });

    res.json({
      success: result.success,
      data: {
        totalUsdcClaimed: result.totalUsdcClaimed,
        transactionHash: result.transactionHash,
        error: result.error,
      },
    });
  } catch (error: any) {
    console.error("[API] Claim position error:", error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Alias endpoint for UI compatibility - uses claimAllPositions
app.post("/api/wallet/claim-winnings", async (req: Request, res: Response) => {
  try {
    console.log("[API] Claiming winnings (via /wallet endpoint)...");
    const result = await client.claimAllPositions();

    broadcast(WsMessageType.STATUS_UPDATE, {
      claimResult: result,
    });

    res.json({
      success: result.success,
      data: {
        claimed: result.claimed,
        failed: result.failed,
        totalUsdcClaimed: result.totalUsdcClaimed,
        transactions: result.transactions,
        errors: result.errors,
      },
    });
  } catch (error: any) {
    console.error("[API] Claim winnings error:", error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Withdraw prepare endpoint
app.post("/api/wallet/prepare-withdraw", async (req: Request, res: Response) => {
  res.json({
    success: false,
    message: "Withdraw not implemented in TypeScript version",
  });
});

// Swap execute endpoint
app.post("/api/swap/execute", async (req: Request, res: Response) => {
  res.json({
    success: false,
    message: "Swap not implemented in TypeScript version",
  });
});

// Auto-execute enable/disable endpoints (UI compatibility)
app.post("/api/executor/auto/enable", async (req: Request, res: Response) => {
  state.autoExecute = true;
  broadcast(WsMessageType.STATUS_UPDATE, { autoExecute: true });
  res.json({ success: true, autoExecute: true });
});

app.post("/api/executor/auto/disable", async (req: Request, res: Response) => {
  state.autoExecute = false;
  broadcast(WsMessageType.STATUS_UPDATE, { autoExecute: false });
  res.json({ success: true, autoExecute: false });
});

// Helper to process order book data for UI
function processOrderBook(orderBook: any) {
  const bids = (orderBook.bids || []).map((level: any) => ({
    price: parseFloat(level.price),
    size: parseFloat(level.size),
  }));
  const asks = (orderBook.asks || []).map((level: any) => ({
    price: parseFloat(level.price),
    size: parseFloat(level.size),
  }));

  // Calculate totals
  const totalBidLiquidity = bids.reduce((sum: number, l: any) => sum + l.size, 0);
  const totalAskLiquidity = asks.reduce((sum: number, l: any) => sum + l.size, 0);

  // Best bid is highest price someone is willing to pay
  const bestBid = bids.length > 0 ? Math.max(...bids.map((l: any) => l.price)) : null;
  // Best ask is lowest price someone is willing to sell at
  const bestAsk = asks.length > 0 ? Math.min(...asks.map((l: any) => l.price)) : null;

  // Spread is difference between best ask and best bid
  const spread = bestBid !== null && bestAsk !== null ? bestAsk - bestBid : null;

  return {
    bids,
    asks,
    total_bid_liquidity: totalBidLiquidity,
    total_ask_liquidity: totalAskLiquidity,
    best_bid: bestBid,
    best_ask: bestAsk,
    spread,
  };
}

// Order book endpoint for specific asset
app.get("/api/orderbook/market/:asset", async (req: Request, res: Response) => {
  try {
    const asset = req.params.asset.toUpperCase();
    const timeframe = (req.query.timeframe as string) || "15m";

    // Fetch markets based on timeframe
    let markets: Market[] = [];
    let market: Market | undefined;

    switch (timeframe) {
      case "15m":
        markets = await fetch15mMarkets();
        market = markets.find((m) => m.asset === asset);
        // Fallback to hourly if no 15m
        if (!market) {
          markets = await fetchHourlyMarkets();
          market = markets.find((m) => m.asset === asset);
        }
        break;
      case "hourly":
        markets = await fetchHourlyMarkets();
        market = markets.find((m) => m.asset === asset);
        break;
      case "4h":
        markets = await fetch4hMarkets();
        market = markets.find((m) => m.asset === asset);
        break;
      case "daily":
        markets = await fetchDailyMarkets();
        market = markets.find((m) => m.asset === asset);
        break;
      default:
        markets = await fetch15mMarkets();
        market = markets.find((m) => m.asset === asset);
    }

    if (!market) {
      res.json({
        asset,
        up: { bids: [], asks: [], total_bid_liquidity: 0, total_ask_liquidity: 0, best_bid: null, best_ask: null, spread: null },
        down: { bids: [], asks: [], total_bid_liquidity: 0, total_ask_liquidity: 0, best_bid: null, best_ask: null, spread: null },
        up_token_id: null,
        down_token_id: null,
      });
      return;
    }

    // Get order books
    const upOrderBook = await client.getOrderBook(market.upTokenId);
    const downOrderBook = await client.getOrderBook(market.downTokenId);

    res.json({
      asset,
      condition_id: market.conditionId,
      up_token_id: market.upTokenId,
      down_token_id: market.downTokenId,
      up: processOrderBook(upOrderBook),
      down: processOrderBook(downOrderBook),
      up_price: market.upPrice,
      down_price: market.downPrice,
      time_remaining: market.timeRemainingStr,
      end_date: market.endDate,
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// ============================================================================
// Create HTTP + WebSocket Server
// ============================================================================

const server = createServer(app);
const wss = new WebSocketServer({ server, path: "/ws" });

// Set up activity broadcaster to send activities via WebSocket
setActivityBroadcaster((activity: ActivityLog) => {
  broadcast(WsMessageType.STATUS_UPDATE, {
    activity: {
      type: activity.type,
      source: activity.source,
      message: activity.message,
      details: activity.details,
      timestamp: activity.timestamp.toISOString(),
    },
  });
});

wss.on("connection", (ws: WebSocket, req) => {
  console.log(`WebSocket client connected from ${req.socket.remoteAddress}`);
  wsClients.add(ws);

  // Send initial state
  ws.send(
    JSON.stringify({
      type: WsMessageType.STATUS_UPDATE,
      data: {
        running: state.running,
        paused: state.paused,
        autoExecute: state.autoExecute,
        connected: true,
      },
      timestamp: new Date().toISOString(),
    })
  );

  ws.on("close", () => {
    console.log("WebSocket client disconnected");
    wsClients.delete(ws);
  });

  ws.on("error", (error) => {
    console.error("WebSocket error:", error);
    wsClients.delete(ws);
  });

  ws.on("message", (data) => {
    try {
      const message = JSON.parse(data.toString());
      console.log("Received WS message:", message);
    } catch (error) {
      console.error("Invalid WS message:", data);
    }
  });
});

// ============================================================================
// Activity Log API
// ============================================================================

// Get recent activities for UI
app.get("/api/activities", (req: Request, res: Response) => {
  const count = parseInt(req.query.count as string) || 50;
  const activities = getRecentActivities(count);
  res.json({
    success: true,
    data: activities.map(a => ({
      type: a.type,
      source: a.source,
      message: a.message,
      details: a.details,
      timestamp: a.timestamp.toISOString(),
    })),
  });
});

// Clear all logs
app.post("/api/logs/clear", (req: Request, res: Response) => {
  clearAllLogs();
  logActivity("INFO", "SYSTEM", "All logs cleared");
  res.json({ success: true, message: "All logs cleared" });
});

// Get log file paths
app.get("/api/logs/paths", (req: Request, res: Response) => {
  res.json({
    success: true,
    data: getLogPaths(),
  });
});

// ============================================================================
// Safe Management API (for Guard/Module updates via UI)
// ============================================================================

// Use config values for module addresses
const TRADE_ROUTER = config.safe.tradeRouter;

// API endpoint to get Safe config for UI
app.get("/api/safe/config", (_req: Request, res: Response) => {
  res.json({
    safeAddress: config.safe.safeAddress,
    tradeRouter: config.safe.tradeRouter,
    operatorAddress: config.safe.operatorAddress,
  });
});

// Safe status endpoint (READ-ONLY - no owner key exposure)
// SECURITY: Never expose owner private key on any server endpoint
app.get("/api/safe/status", async (_req: Request, res: Response) => {
  try {
    const provider = new ethers.JsonRpcProvider(config.polygonRpcUrl);
    const safe = new ethers.Contract(config.safe.safeAddress, [
      "function getModulesPaginated(address, uint256) view returns (address[], address)",
      "function getGuard() view returns (address)",
      "function getThreshold() view returns (uint256)",
      "function getOwners() view returns (address[])",
      "function nonce() view returns (uint256)",
    ], provider);

    const [modules] = await safe.getModulesPaginated("0x0000000000000000000000000000000000000001", 10);
    let guard = ethers.ZeroAddress;
    try {
      guard = await safe.getGuard();
    } catch (e) {
      // Guard might not be set
    }
    const threshold = await safe.getThreshold();
    const owners = await safe.getOwners();
    const nonce = await safe.nonce();

    res.json({
      success: true,
      data: {
        safeAddress: config.safe.safeAddress,
        guardSet: guard !== ethers.ZeroAddress,
        guardAddress: guard,
        tradeRouterEnabled: modules.map((m: string) => m.toLowerCase()).includes(TRADE_ROUTER.toLowerCase()),
        enabledModules: modules,
        threshold: Number(threshold),
        owners,
        nonce: Number(nonce),
      }
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// ============================================================================
// Start Server
// ============================================================================

async function main() {
  // Validate environment at startup
  ensureValidEnvironment();

  console.log("\n" + "=".repeat(60));
  console.log("  POLYMARKET TRADING BOT - TypeScript Server");
  console.log("=".repeat(60));

  console.log(`\nSafe Address: ${config.safe.safeAddress}`);
  console.log(`Operator: ${config.safe.operatorAddress}`);

  try {
    const balance = await client.getBalance();
    console.log(`Balance: $${balance.toFixed(2)} USDC.e`);
  } catch (error) {
    console.log("Could not fetch balance (VPN may be required)");
  }

  // Connect to RTDS for Chainlink prices on startup (needed for strike price)
  try {
    await connectRtdsWebSocket();
    console.log(`\nRTDS Chainlink WebSocket connected`);
  } catch (e: any) {
    console.warn(`RTDS WebSocket failed: ${e.message}`);
  }

  server.listen(config.server.port, config.server.host, () => {
    console.log(
      `\nServer running at http://${config.server.host}:${config.server.port}`
    );
    console.log(`WebSocket at ws://${config.server.host}:${config.server.port}/ws`);
    console.log(`\nDashboard: http://localhost:${config.server.port}/`);
    console.log("\n" + "=".repeat(60));
  });
}

main().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(1);
});
