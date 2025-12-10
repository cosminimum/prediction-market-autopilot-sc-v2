/**
 * Trading Bot Orchestrator
 *
 * Main entry point for automated trading with Near-Certainty strategy.
 * Includes auto-claiming of resolved positions for compounding.
 *
 * Usage:
 *   npx tsx src/bot.ts                # Run continuous trading
 *   npx tsx src/bot.ts --scan         # Single scan
 *   npx tsx src/bot.ts --balance      # Check balance only
 *   npx tsx src/bot.ts --no-autoclaim # Disable auto-claiming
 */

import { config, ensureValidEnvironment } from "./config";
import { client } from "./client";
import { fetch15mMarkets } from "./scanner";
import { TradingExecutor, MarketData, TradeExecution } from "./services/executor";
import { Market, Position } from "./types";
import { logTrade, logActivity, logError } from "./services/logger";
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
  hasWsReconnectFailed,
  updateOrderBookCache,
  onPriceUpdate,
  offPriceUpdate,
} from "./services/polymarketWs";

// Import strategy (use base types for compatibility)
import {
  NearCertaintyStrategy,
} from "./strategies/nearCertainty";

// ============================================================================
// Bot Runner
// ============================================================================

class TradingBot {
  private executor: TradingExecutor;
  private strategy: NearCertaintyStrategy;
  private isRunning: boolean = false;
  private scanCount: number = 0;
  private intervalId?: ReturnType<typeof setInterval>;
  private autoClaimEnabled: boolean = true;
  private lastClaimCheck: number = 0;
  private claimCheckIntervalMs: number = config.autoClaimIntervalMs; // Check for claimable positions (default 15s)

  // Event-driven trading state (hydra-bot style)
  private activeMarkets: Map<string, Market> = new Map(); // conditionId -> Market
  private pendingTrades: Set<string> = new Set(); // Prevent duplicate concurrent trades
  private priceUpdateHandler: ((conditionId: string, price: any) => void) | null = null;

  // Cached data for fast event-driven trading (no REST on hot path)
  private cachedBalance: number = 0;
  private lastBalanceUpdate: number = 0;
  private readonly BALANCE_CACHE_TTL_MS = 5000; // 5 seconds

  private cachedPositions: Position[] = [];
  private lastPositionUpdate: number = 0;
  private readonly POSITION_CACHE_TTL_MS = 10000; // 10 seconds

  constructor(options?: { autoClaim?: boolean }) {
    this.executor = new TradingExecutor();
    this.strategy = new NearCertaintyStrategy();
    this.autoClaimEnabled = options?.autoClaim ?? true;

    // Create bound handler for WebSocket price updates (hydra-bot pattern)
    this.priceUpdateHandler = this.handleWsPriceUpdate.bind(this);
  }

  // ============================================================================
  // Cache Management (for fast event-driven trading - no REST on hot path)
  // ============================================================================

  /**
   * Get cached balance (fast, no REST call).
   * Returns 0 if cache is empty - caller should check.
   */
  private getCachedBalance(): number {
    return this.cachedBalance;
  }

  /**
   * Update cached balance (call in background or after trades).
   */
  private async refreshBalanceCache(): Promise<number> {
    try {
      this.cachedBalance = await this.executor.getBalance();
      this.lastBalanceUpdate = Date.now();
      return this.cachedBalance;
    } catch (error) {
      console.error("[CACHE] Failed to refresh balance");
      return this.cachedBalance;
    }
  }

  /**
   * Check if balance cache is fresh.
   */
  private isBalanceCacheFresh(): boolean {
    return Date.now() - this.lastBalanceUpdate < this.BALANCE_CACHE_TTL_MS;
  }

  /**
   * Get cached positions (fast, no REST call).
   */
  private getCachedPositions(): Position[] {
    return this.cachedPositions;
  }

  /**
   * Update cached positions (call in background).
   */
  private async refreshPositionCache(): Promise<Position[]> {
    try {
      this.cachedPositions = await this.executor.getPositions();
      this.lastPositionUpdate = Date.now();
      return this.cachedPositions;
    } catch (error) {
      console.error("[CACHE] Failed to refresh positions");
      return this.cachedPositions;
    }
  }

  /**
   * Check if position cache is fresh.
   */
  private isPositionCacheFresh(): boolean {
    return Date.now() - this.lastPositionUpdate < this.POSITION_CACHE_TTL_MS;
  }

  /**
   * Deduct from cached balance after successful trade.
   */
  private deductFromCachedBalance(amount: number): void {
    this.cachedBalance = Math.max(0, this.cachedBalance - amount);
  }

  // ============================================================================
  // Event-Driven Trading (WebSocket - FAST PATH)
  // ============================================================================

  /**
   * Handle WebSocket price update - event-driven trading (hydra-bot style)
   * OPTIMIZED: Uses cached balance/positions and WS prices - NO REST calls on hot path!
   * This is called on every price change, enabling immediate reaction.
   */
  private async handleWsPriceUpdate(conditionId: string, wsPrice: any): Promise<void> {
    if (!this.isRunning) return;

    const market = this.activeMarkets.get(conditionId);
    if (!market) return;

    // Prevent duplicate concurrent trades on same market
    if (this.pendingTrades.has(conditionId)) return;

    // Update market prices from WebSocket
    if (wsPrice.upPrice > 0) market.upPrice = wsPrice.upPrice;
    if (wsPrice.downPrice > 0) market.downPrice = wsPrice.downPrice;

    // Quick check: only process if price is interesting (>80%)
    const highPrice = Math.max(market.upPrice, market.downPrice);
    if (highPrice < 0.80) return;

    // FAST: Use cached balance (no REST call!)
    const balance = this.getCachedBalance();
    if (balance < config.trading.minTradeSize) return;

    // Validate WS has best_ask/best_bid for order execution
    const isUpLeading = market.upPrice > market.downPrice;
    const wsBestAsk = isUpLeading ? wsPrice.upBestAsk : wsPrice.downBestAsk;
    const wsBestBid = isUpLeading ? wsPrice.upBestBid : wsPrice.downBestBid;

    // Skip if WS prices are invalid (need best_ask for BUY orders)
    if (!wsBestAsk || wsBestAsk <= 0 || wsBestAsk >= 1) return;

    this.pendingTrades.add(conditionId);

    try {
      const marketData = this.toStrategyMarketData(market);

      // FAST: Use cached positions (no REST call!)
      const strategyPositions = this.getCachedPositions().map((p) => this.toStrategyPosition(p));

      const signals = await this.strategy.analyze(marketData as any, balance, strategyPositions);

      if (signals.length > 0) {
        console.log(`\n[WS-EVENT] Signal on ${market.asset}! Up: ${(market.upPrice * 100).toFixed(1)}%, Down: ${(market.downPrice * 100).toFixed(1)}%`);
        console.log(`[WS-EVENT] Using WS prices: best_ask=${wsBestAsk.toFixed(4)}, best_bid=${(wsBestBid || 0).toFixed(4)}`);

        for (const signal of signals) {
          // FAST: Execute with WS prices (no orderbook REST fetch!)
          const result = await this.executor.executeSignalWithWsPrice(
            signal as any,
            wsBestAsk,
            wsBestBid || wsBestAsk // fallback to ask if no bid
          );

          // Update cached balance after trade
          if (result.success) {
            this.deductFromCachedBalance(signal.suggestedSize);
            // Non-blocking balance refresh - ensures next trade has accurate balance
            this.refreshBalanceCache().catch(() => {});
          }

          // Log trade
          const slugLower = (market.slug || "").toLowerCase();
          let timeframe = "15M";
          if (slugLower.includes("1h") || slugLower.includes("hourly")) timeframe = "1H";
          else if (slugLower.includes("4h")) timeframe = "4H";
          else if (slugLower.includes("1d") || slugLower.includes("daily")) timeframe = "1D";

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

          logActivity("TRADE", "BOT",
            result.success
              ? `BOT: ${signal.signalType} ${signal.outcome} ${market.asset} - $${signal.suggestedSize.toFixed(2)} @ ${(signal.entryPrice * 100).toFixed(1)}%`
              : `BOT: ${signal.signalType} ${signal.outcome} ${market.asset} FAILED: ${result.error}`,
            { asset: market.asset, outcome: signal.outcome, amount: signal.suggestedSize, price: signal.entryPrice, txHash: result.transactionHash, success: result.success }
          );
        }
      }
    } catch (error: any) {
      console.error(`[WS-EVENT] Error processing ${market.asset}: ${error.message}`);
    } finally {
      this.pendingTrades.delete(conditionId);
    }
  }

  /**
   * Check and claim any resolved winning positions for compounding.
   * Called automatically before each scan if autoClaimEnabled is true.
   */
  private async checkAndClaimWinnings(): Promise<void> {
    // Only check every claimCheckIntervalMs to avoid excessive API calls
    const now = Date.now();
    if (now - this.lastClaimCheck < this.claimCheckIntervalMs) {
      return;
    }
    this.lastClaimCheck = now;

    if (!this.autoClaimEnabled) {
      return;
    }

    try {
      const result = await client.claimAllPositions();

      // Only log when we actually claim something or have errors
      if (result.claimed > 0) {
        console.log(`\n[Auto-Claim] ✓ Claimed ${result.claimed} positions for $${result.totalUsdcClaimed.toFixed(2)} USDC.e - ready for compounding`);
        logActivity("CLAIM", "BOT", `Claimed ${result.claimed} positions for $${result.totalUsdcClaimed.toFixed(2)} USDC.e`, {
          claimed: result.claimed,
          totalUsdcClaimed: result.totalUsdcClaimed,
        });
      } else if (result.failed > 0) {
        console.log(`\n[Auto-Claim] Warning: ${result.failed} positions failed to claim`);
        logActivity("ERROR", "BOT", `Failed to claim ${result.failed} positions`, { failed: result.failed });
      }
      // No log when nothing to claim - keeps output clean
    } catch (error: any) {
      console.error(`[Auto-Claim] Error: ${error.message}`);
      logError("AutoClaim", error);
    }
  }

  /**
   * Print bot header.
   */
  private printHeader(): void {
    console.log("\n" + "=".repeat(60));
    console.log("  POLYMARKET TRADING BOT - LIVE MODE");
    console.log("  Strategy: " + this.strategy.config.name);
    console.log("=".repeat(60));
    console.log(`\nSafe Address: ${config.safe.safeAddress}`);
    console.log(`Operator: ${config.safe.operatorAddress}`);
    console.log(`Scan: ${config.scanIntervalMs}ms (${(1000 / config.scanIntervalMs).toFixed(1)} scans/sec)`);
    console.log(`Auto-Claim: ${this.autoClaimEnabled ? `ENABLED (every ${config.autoClaimIntervalMs / 1000}s)` : "DISABLED"}`);
  }

  /**
   * Check and display balance.
   */
  async checkBalance(): Promise<number> {
    try {
      const balance = await this.executor.getBalance();
      console.log(`\nBalance: $${balance.toFixed(2)} USDC.e`);
      return balance;
    } catch (error) {
      console.log("\nCould not fetch balance (check connection/VPN)");
      return 0;
    }
  }

  /**
   * Convert Market to strategy-compatible MarketData.
   * Uses WebSocket prices when available and fresh for lower latency.
   */
  private toStrategyMarketData(market: Market): MarketData {
    let upPrice = market.upPrice;
    let downPrice = market.downPrice;

    // Use WebSocket prices if available and fresh (updated within 2 seconds)
    if (isPolymarketWsConnected() && isWsDataFresh(market.conditionId, 2)) {
      const wsPrice = getWsMarketPrice(market.conditionId);
      if (wsPrice && wsPrice.upPrice > 0 && wsPrice.downPrice > 0) {
        upPrice = wsPrice.upPrice;
        downPrice = wsPrice.downPrice;
        // Log when WS prices differ significantly from REST (>1%)
        const upDiff = Math.abs(upPrice - market.upPrice);
        const downDiff = Math.abs(downPrice - market.downPrice);
        if (upDiff > 0.01 || downDiff > 0.01) {
          console.log(`[WS] ${market.asset} price update: Up ${(market.upPrice*100).toFixed(1)}%→${(upPrice*100).toFixed(1)}%, Down ${(market.downPrice*100).toFixed(1)}%→${(downPrice*100).toFixed(1)}%`);
        }
      }
    }

    return {
      conditionId: market.conditionId,
      slug: market.slug,
      question: market.question,  // For strike price parsing
      asset: market.asset,
      endTimestamp: market.endTimestamp,
      upTokenId: market.upTokenId,
      downTokenId: market.downTokenId,
      upPrice,
      downPrice,
    };
  }

  /**
   * Convert Position to strategy-compatible format.
   */
  private toStrategyPosition(position: Position): any {
    return {
      conditionId: position.conditionId,
      tokenId: position.tokenId,
      outcome: position.outcome,
      entryPrice: position.entryPrice,
      size: position.size,
      shares: position.shares,
    };
  }

  /**
   * Run a single market scan.
   * Quiet mode: only logs when signals are found (for high-frequency scanning).
   * Also refreshes caches for event-driven trading (WS handler uses cached data).
   */
  async scan(verbose: boolean = false): Promise<TradeExecution[]> {
    this.scanCount++;

    // CRITICAL: Check if WebSocket reconnection has permanently failed
    // Bot cannot safely trade without real-time data - would be trading on stale prices
    if (hasWsReconnectFailed()) {
      console.error("\n[FATAL] Polymarket WebSocket disconnected and could not reconnect.");
      console.error("[FATAL] Bot cannot run safely without real-time data. Exiting...");
      console.error("[FATAL] Fix network connectivity and restart the bot.");
      this.stop();
      process.exit(1);
    }

    // Log scan number periodically (every 100 scans) to show activity
    if (verbose || this.scanCount % 100 === 0) {
      console.log(`[Scan #${this.scanCount}] ${new Date().toISOString()}`);
    }

    // Auto-claim resolved positions first (for compounding)
    await this.checkAndClaimWinnings();

    // CACHE REFRESH: Update balance for event-driven trading (WS handler uses cached data)
    const balance = await this.refreshBalanceCache();
    if (balance < config.trading.minTradeSize) {
      if (verbose) console.log("Insufficient balance for trading");
      return [];
    }

    // CACHE REFRESH: Update positions if stale (less frequent than balance)
    if (!this.isPositionCacheFresh()) {
      await this.refreshPositionCache();
    }

    // Fetch active 15m markets (REST API for market discovery)
    const markets = await fetch15mMarkets();

    // Subscribe to Polymarket WebSocket for real-time prices
    if (isPolymarketWsConnected() && markets.length > 0) {
      const marketsToSubscribe = markets.map(m => ({
        conditionId: m.conditionId,
        upTokenId: m.upTokenId,
        downTokenId: m.downTokenId,
      }));
      subscribeToMarkets(marketsToSubscribe);

      // Update activeMarkets for event-driven trading (hydra-bot style)
      for (const market of markets) {
        this.activeMarkets.set(market.conditionId, market);
      }
    }

    // Fetch and cache order books for imbalance signal (only in final 180 seconds)
    // This adds ~8-12% edge improvement - REST calls are worth it near resolution
    // Outside 180s window, skip to reduce REST load (imbalance matters less early)
    for (const market of markets) {
      // Only fetch orderbooks when close to resolution (where imbalance signal matters)
      if (market.timeRemainingSeconds > 180) continue;

      try {
        const [upBook, downBook] = await Promise.all([
          client.getOrderBook(market.upTokenId),
          client.getOrderBook(market.downTokenId),
        ]);
        updateOrderBookCache(market.conditionId, "up", upBook.bids || [], upBook.asks || []);
        updateOrderBookCache(market.conditionId, "down", downBook.bids || [], downBook.asks || []);
      } catch (e) {
        // Silent fail - order book cache is optional enhancement
      }
    }

    const allExecutions: TradeExecution[] = [];
    // Use cached positions (already refreshed above if stale)
    const strategyPositions = this.getCachedPositions().map((p) =>
      this.toStrategyPosition(p)
    );

    // Debug: log market count and prices periodically
    if (this.scanCount % 100 === 0) {
      console.log(`[DEBUG] Found ${markets.length} markets, balance: $${balance.toFixed(2)}`);
      for (const m of markets) {
        const high = Math.max(m.upPrice, m.downPrice);
        console.log(`  ${m.asset}: Up=${(m.upPrice*100).toFixed(1)}% Down=${(m.downPrice*100).toFixed(1)}% High=${(high*100).toFixed(1)}% TimeLeft=${m.timeRemainingSeconds?.toFixed(0) || '?'}s`);
      }
    }

    for (const market of markets) {
      const marketData = this.toStrategyMarketData(market);

      try {
        // Run strategy analysis
        const signals = await this.strategy.analyze(
          marketData as any,
          balance,
          strategyPositions
        );

        // Only log and execute if we have signals
        if (signals.length > 0) {
          console.log(`\n[Scan #${this.scanCount}] SIGNAL FOUND!`);
          console.log(`  ${market.asset} - Up: ${(market.upPrice * 100).toFixed(1)}%, Down: ${(market.downPrice * 100).toFixed(1)}%`);

          // Execute signals
          for (const signal of signals) {
            let result;

            // Try to use WS prices for faster execution (no orderbook REST fetch)
            const wsPrice = getWsMarketPrice(market.conditionId);
            const isUpLeading = market.upPrice > market.downPrice;
            const wsBestAsk = wsPrice ? (isUpLeading ? wsPrice.upBestAsk : wsPrice.downBestAsk) : 0;
            const wsBestBid = wsPrice ? (isUpLeading ? wsPrice.upBestBid : wsPrice.downBestBid) : 0;

            if (wsBestAsk > 0 && wsBestAsk < 1 && isWsDataFresh(market.conditionId, 2)) {
              // FAST PATH: Use WS prices
              result = await this.executor.executeSignalWithWsPrice(
                signal as any,
                wsBestAsk,
                wsBestBid || wsBestAsk
              );
            } else {
              // FALLBACK: Use REST orderbook fetch
              result = await this.executor.executeSignal(signal as any);
            }

            // Refresh balance after successful trade
            if (result.success) {
              this.refreshBalanceCache().catch(() => {});
            }

            allExecutions.push({
              signal: signal as any,
              result,
              timestamp: new Date(),
            });

            // Extract timeframe from slug
            const slugLower = (market.slug || "").toLowerCase();
            let timeframe = "15M";
            if (slugLower.includes("1h") || slugLower.includes("hourly")) {
              timeframe = "1H";
            } else if (slugLower.includes("4h")) {
              timeframe = "4H";
            } else if (slugLower.includes("1d") || slugLower.includes("daily")) {
              timeframe = "1D";
            }

            // Log trade to CSV (BOT trades)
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

            // Log activity for UI
            const activityMsg = result.success
              ? `BOT: ${signal.signalType} ${signal.outcome} ${market.asset} - $${signal.suggestedSize.toFixed(2)} @ ${(signal.entryPrice * 100).toFixed(1)}%`
              : `BOT: ${signal.signalType} ${signal.outcome} ${market.asset} FAILED: ${result.error}`;
            logActivity("TRADE", "BOT", activityMsg, {
              asset: market.asset,
              outcome: signal.outcome,
              amount: signal.suggestedSize,
              price: signal.entryPrice,
              txHash: result.transactionHash,
              success: result.success,
              reason: signal.reason,
            });

            // Small delay between trades
            if (signals.length > 1) {
              await new Promise((resolve) => setTimeout(resolve, 500));
            }
          }
        }
      } catch (error: any) {
        console.error(`[Scan #${this.scanCount}] Error analyzing ${market.asset}: ${error.message}`);
        logError("BotAnalysis", error, { asset: market.asset, scanCount: this.scanCount });
      }
    }

    // Print stats only when we had executions or periodically
    if (allExecutions.length > 0 || (verbose && this.scanCount % 100 === 0)) {
      const stats = this.strategy.getStats();
      console.log(`Strategy: Signals=${stats.signalsGenerated} Trades=${stats.totalTrades} WinRate=${(stats.winRate * 100).toFixed(1)}% P&L=$${stats.totalPnl.toFixed(2)}`);
    }

    return allExecutions;
  }

  /**
   * Run continuous trading loop.
   */
  async runContinuous(): Promise<void> {
    this.printHeader();
    await this.checkBalance();

    // Connect to Binance WebSocket for real-time CEX prices
    console.log(`\nConnecting to price feeds...`);
    try {
      await connectCexWebSocket();
      console.log(`  CEX WebSocket: Connected (BTC, ETH, SOL, XRP)`);
    } catch (error: any) {
      console.warn(`  CEX WebSocket: Failed - ${error.message}`);
    }

    // Connect to Polymarket WebSocket for real-time CLOB prices
    try {
      await connectPolymarketWs();
      console.log(`  Polymarket WebSocket: Connected (real-time prices)`);

      // Register event-driven trading handler (hydra-bot style)
      if (this.priceUpdateHandler) {
        onPriceUpdate(this.priceUpdateHandler);
        console.log(`  Event-driven trading: ENABLED`);
      }
    } catch (error: any) {
      console.warn(`  Polymarket WebSocket: Failed - ${error.message}`);
      console.warn(`  (Bot will use REST API polling as fallback)`);
    }

    console.log(`\nStarting HIGH-FREQUENCY trading...`);
    console.log(`Scan interval: ${config.scanIntervalMs}ms (${(1000 / config.scanIntervalMs).toFixed(1)} scans/sec)`);
    console.log(`Auto-claim interval: ${config.autoClaimIntervalMs / 1000}s`);
    console.log(`CEX signals: ${isCexConnected() ? "ENABLED" : "DISABLED"}`);
    console.log(`Polymarket WS: ${isPolymarketWsConnected() ? "ENABLED (real-time)" : "DISABLED (REST fallback)"}`);
    console.log(`Output: Quiet mode (logs every 100 scans + signals)`);
    console.log(`Press Ctrl+C to stop\n`);

    this.isRunning = true;

    // Initial scan (verbose)
    await this.scan(true);

    // Continuous high-frequency scanning
    this.intervalId = setInterval(async () => {
      if (this.isRunning) {
        try {
          await this.scan();
        } catch (error: any) {
          console.error(`Scan error: ${error.message}`);
        }
      }
    }, config.scanIntervalMs);

    // Handle graceful shutdown
    process.on("SIGINT", () => {
      console.log("\n\nShutting down gracefully...");
      this.stop();
      process.exit(0);
    });
  }

  /**
   * Stop the bot.
   */
  stop(): void {
    this.isRunning = false;
    if (this.intervalId) {
      clearInterval(this.intervalId);
    }

    // Unregister price update handler
    if (this.priceUpdateHandler) {
      offPriceUpdate(this.priceUpdateHandler);
    }

    // Clear state
    this.activeMarkets.clear();
    this.pendingTrades.clear();

    // Disconnect from WebSockets
    disconnectCexWebSocket();
    disconnectPolymarketWs();
    console.log("Bot stopped.");
  }
}

// ============================================================================
// Main
// ============================================================================

async function main(): Promise<void> {
  const args = process.argv.slice(2);

  const singleScan = args.includes("--scan");
  const balanceOnly = args.includes("--balance");
  const noAutoClaim = args.includes("--no-autoclaim");
  const help = args.includes("--help") || args.includes("-h");

  // Validate environment before proceeding (unless just showing help)
  if (!help) {
    ensureValidEnvironment();
  }

  if (help) {
    console.log(`
Polymarket Trading Bot - LIVE MODE

Usage:
  npx tsx src/bot.ts                Run continuous trading
  npx tsx src/bot.ts --scan         Single scan
  npx tsx src/bot.ts --balance      Check balance only
  npx tsx src/bot.ts --no-autoclaim Disable auto-claiming (no compounding)
  npx tsx src/bot.ts --help         Show this help

Configuration:
  Safe Wallet: ${config.safe.safeAddress}
  Operator:    ${config.safe.operatorAddress}
  Min Trade:   $${config.trading.minTradeSize}
  Max Trade:   $${config.trading.maxTradeSize}
  Scan Interval: ${config.scanIntervalMs}ms (${(1000 / config.scanIntervalMs).toFixed(1)} scans/sec)
  Auto-Claim:  ${!noAutoClaim ? `ENABLED (every ${config.autoClaimIntervalMs / 1000}s)` : "DISABLED"}
`);
    return;
  }

  const bot = new TradingBot({ autoClaim: !noAutoClaim });

  try {
    if (balanceOnly) {
      console.log("\n" + "=".repeat(60));
      console.log("  BALANCE CHECK");
      console.log("=".repeat(60));
      await bot.checkBalance();
      const positions = await client.getPositions();
      console.log(`Open Positions: ${positions.length}`);
      if (positions.length > 0) {
        console.log("\nPositions:");
        for (const pos of positions) {
          console.log(
            `  ${pos.asset} ${pos.outcome}: ${pos.shares.toFixed(2)} shares @ $${pos.entryPrice.toFixed(4)}`
          );
        }
      }
    } else if (singleScan) {
      await bot.scan(true); // Verbose for single scan
    } else {
      await bot.runContinuous();
    }
  } catch (error: any) {
    console.error(`\nFatal error: ${error.message}`);
    console.error(error.stack);
    process.exit(1);
  }
}

main();
