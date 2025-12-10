/**
 * Trading Executor
 *
 * Executes trading signals from strategies using the Safe wallet.
 */

import { PolymarketClient, client } from "../client";
import {
  Market,
  TradeResult,
  Position,
  StrategySignal,
  SignalType,
  Side,
  ExecutorConfig,
} from "../types";
import { config } from "../config";
import { recordTrade, closeTradeByCondition } from "./metrics";

// Re-export types for strategy compatibility
export interface MarketData {
  conditionId: string;
  slug: string;
  question?: string;  // Market question (for strike price parsing)
  asset: string;
  endTimestamp: number;
  upTokenId: string;
  downTokenId: string;
  upPrice: number;
  downPrice: number;
}

export interface TradeExecution {
  signal: StrategySignal;
  result: TradeResult;
  timestamp: Date;
}

// ============================================================================
// Trading Executor
// ============================================================================

export class TradingExecutor {
  private _client: PolymarketClient;
  private config: ExecutorConfig;
  private positions: Map<string, Position> = new Map();
  private executions: TradeExecution[] = [];

  constructor(executorConfig?: Partial<ExecutorConfig>) {
    this._client = client;
    this.config = {
      minTradeSize: config.trading.minTradeSize,
      maxTradeSize: config.trading.maxTradeSize,
      logTrades: true,
      ...executorConfig,
    };
  }

  /**
   * Get current portfolio balance.
   */
  async getBalance(): Promise<number> {
    return this._client.getBalance();
  }

  /**
   * Get current positions.
   */
  async getPositions(): Promise<Position[]> {
    return this._client.getPositions();
  }

  /**
   * Convert Market to MarketData format for strategy.
   */
  toMarketData(market: Market): MarketData {
    return {
      conditionId: market.conditionId,
      slug: market.slug,
      asset: market.asset,
      endTimestamp: market.endTimestamp,
      upTokenId: market.upTokenId,
      downTokenId: market.downTokenId,
      upPrice: market.upPrice,
      downPrice: market.downPrice,
    };
  }

  /**
   * Execute a trading signal using WebSocket prices (FAST - minimal REST calls).
   * Use this when you have fresh WS best_ask/best_bid data.
   */
  async executeSignalWithWsPrice(
    signal: StrategySignal,
    wsBestAsk: number,
    wsBestBid: number
  ): Promise<TradeResult> {
    const timestamp = new Date().toISOString().slice(11, 19);
    console.log(`\n[ACTIVITY-WS] ${timestamp} | ${signal.signalType} ${signal.outcome} @ ${(signal.confidence * 100).toFixed(1)}% | $${signal.suggestedSize.toFixed(2)}`);
    console.log(`[ACTIVITY-WS] Reason: ${signal.reason}`);

    // Validate trade size (same logic as executeSignal)
    if (signal.suggestedSize < this.config.minTradeSize) {
      console.log(`[ACTIVITY-WS] ❌ REJECTED: Trade size $${signal.suggestedSize.toFixed(2)} below minimum $${this.config.minTradeSize}`);
      return {
        success: false,
        error: `Trade size $${signal.suggestedSize.toFixed(2)} below minimum $${this.config.minTradeSize}`,
      };
    }

    if (signal.suggestedSize > this.config.maxTradeSize) {
      signal.suggestedSize = this.config.maxTradeSize;
      console.log(`[ACTIVITY-WS] Capped trade size to max $${this.config.maxTradeSize}`);
    }

    let result: TradeResult;

    switch (signal.signalType) {
      case SignalType.BUY:
        // Use WS best_ask price for buying
        result = await this._client.marketBuyWithWsPrice(
          signal.tokenId,
          signal.suggestedSize,
          wsBestAsk
        );
        break;

      case SignalType.SELL:
        const sellShares = signal.suggestedSize / signal.entryPrice;
        // Use WS best_bid price for selling
        result = await this._client.marketSellWithWsPrice(
          signal.tokenId,
          sellShares,
          wsBestBid
        );
        break;

      case SignalType.HEDGE:
        // Hedge uses the hedgeTokenId with best_ask
        result = await this._client.marketBuyWithWsPrice(
          signal.hedgeTokenId!,
          signal.suggestedSize,
          wsBestAsk
        );
        break;

      default:
        result = {
          success: false,
          error: `Unknown signal type: ${signal.signalType}`,
        };
    }

    // Record execution (same as executeSignal)
    this.executions.push({
      signal,
      result,
      timestamp: new Date(),
    });

    // Record trade in metrics database (same logic)
    if (result.success) {
      try {
        if (signal.signalType === SignalType.BUY || signal.signalType === SignalType.HEDGE) {
          recordTrade({
            timestamp: new Date().toISOString(),
            conditionId: signal.conditionId,
            asset: signal.asset || "UNKNOWN",
            timeframe: "15M",
            outcome: signal.outcome,
            side: "BUY",
            entryPrice: signal.entryPrice,
            size: signal.suggestedSize,
            shares: result.size || signal.suggestedSize / signal.entryPrice,
            status: "OPEN",
            source: "BOT",
            reason: signal.reason,
          });
        } else if (signal.signalType === SignalType.SELL) {
          const exitPrice = signal.entryPrice;
          const existingPosition = this.positions.get(signal.conditionId);
          if (existingPosition) {
            const pnl = (exitPrice - existingPosition.entryPrice) * existingPosition.shares;
            const pnlPct = ((exitPrice - existingPosition.entryPrice) / existingPosition.entryPrice) * 100;
            closeTradeByCondition(
              signal.conditionId,
              exitPrice,
              pnl,
              pnlPct,
              pnl > 0,
              "CLOSED"
            );
          }
        }
      } catch (metricsError) {
        console.error("[Metrics] Failed to record trade:", metricsError);
      }
    }

    // Update position tracking (same logic)
    if (result.success && signal.signalType === SignalType.BUY) {
      const existingPosition = this.positions.get(signal.conditionId);

      if (existingPosition) {
        const newShares = existingPosition.shares + (result.size || 0);
        const newSize = existingPosition.size + signal.suggestedSize;
        const newEntryPrice =
          (existingPosition.entryPrice * existingPosition.shares +
            signal.entryPrice * (result.size || 0)) /
          newShares;

        this.positions.set(signal.conditionId, {
          ...existingPosition,
          shares: newShares,
          size: newSize,
          entryPrice: newEntryPrice,
        });
      } else {
        const shares = result.size || signal.suggestedSize / signal.entryPrice;
        const size = signal.suggestedSize;
        this.positions.set(signal.conditionId, {
          conditionId: signal.conditionId,
          tokenId: signal.tokenId,
          asset: signal.asset || "UNKNOWN",
          outcome: signal.outcome,
          entryPrice: signal.entryPrice,
          currentPrice: signal.entryPrice,
          size,
          shares,
          initialValue: size,
          currentValue: size,
          cashPnl: 0,
          percentPnl: 0,
          unrealizedPnl: 0,
          unrealizedPnlPct: 0,
          redeemable: false,
          isResolved: false,
          isWin: false,
          title: "",
          slug: "",
          eventSlug: "",
          endDate: "",
          createdAt: new Date(),
        });
      }
    }

    // Log results
    if (result.success) {
      console.log(`[ACTIVITY-WS] ✅ SUCCESS: Order ${result.orderId}`);
      if (result.transactionHash) {
        console.log(`[ACTIVITY-WS] TX: https://polygonscan.com/tx/${result.transactionHash}`);
      }
    } else {
      console.log(`[ACTIVITY-WS] ❌ FAILED: ${result.error}`);
    }

    return result;
  }

  /**
   * Execute a trading signal.
   */
  async executeSignal(signal: StrategySignal): Promise<TradeResult> {
    // ACTIVITY LOG - Always log trade attempts prominently
    const timestamp = new Date().toISOString().slice(11, 19);
    console.log(`\n[ACTIVITY] ${timestamp} | ${signal.signalType} ${signal.outcome} @ ${(signal.confidence * 100).toFixed(1)}% | $${signal.suggestedSize.toFixed(2)}`);
    console.log(`[ACTIVITY] Reason: ${signal.reason}`);

    // Validate trade size
    if (signal.suggestedSize < this.config.minTradeSize) {
      console.log(`[ACTIVITY] ❌ REJECTED: Trade size $${signal.suggestedSize.toFixed(2)} below minimum $${this.config.minTradeSize}`);
      return {
        success: false,
        error: `Trade size $${signal.suggestedSize.toFixed(2)} below minimum $${this.config.minTradeSize}`,
      };
    }

    if (signal.suggestedSize > this.config.maxTradeSize) {
      signal.suggestedSize = this.config.maxTradeSize;
      console.log(`[ACTIVITY] Capped trade size to max $${this.config.maxTradeSize}`);
    }

    let result: TradeResult;

    switch (signal.signalType) {
      case SignalType.BUY:
        result = await this._client.marketBuy(
          signal.tokenId,
          signal.suggestedSize
        );
        break;

      case SignalType.SELL:
        const sellShares = signal.suggestedSize / signal.entryPrice;
        result = await this._client.marketSell(signal.tokenId, sellShares);
        break;

      case SignalType.HEDGE:
        result = await this._client.marketBuy(
          signal.hedgeTokenId!,
          signal.suggestedSize
        );
        break;

      default:
        result = {
          success: false,
          error: `Unknown signal type: ${signal.signalType}`,
        };
    }

    // Record execution
    this.executions.push({
      signal,
      result,
      timestamp: new Date(),
    });

    // Record trade in metrics database
    if (result.success) {
      try {
        if (signal.signalType === SignalType.BUY || signal.signalType === SignalType.HEDGE) {
          // Record new position
          recordTrade({
            timestamp: new Date().toISOString(),
            conditionId: signal.conditionId,
            asset: signal.asset || "UNKNOWN",
            timeframe: "15M", // Default, can be enhanced
            outcome: signal.outcome,
            side: "BUY",
            entryPrice: signal.entryPrice,
            size: signal.suggestedSize,
            shares: result.size || signal.suggestedSize / signal.entryPrice,
            status: "OPEN",
            source: "BOT",
            reason: signal.reason,
          });
        } else if (signal.signalType === SignalType.SELL) {
          // Close existing position
          const exitPrice = signal.entryPrice;
          const existingPosition = this.positions.get(signal.conditionId);
          if (existingPosition) {
            const pnl = (exitPrice - existingPosition.entryPrice) * existingPosition.shares;
            const pnlPct = ((exitPrice - existingPosition.entryPrice) / existingPosition.entryPrice) * 100;
            closeTradeByCondition(
              signal.conditionId,
              exitPrice,
              pnl,
              pnlPct,
              pnl > 0,
              "CLOSED"
            );
          }
        }
      } catch (metricsError) {
        console.error("[Metrics] Failed to record trade:", metricsError);
      }
    }

    // Update position tracking on successful trade
    if (result.success && signal.signalType === SignalType.BUY) {
      const existingPosition = this.positions.get(signal.conditionId);

      if (existingPosition) {
        const newShares = existingPosition.shares + (result.size || 0);
        const newSize = existingPosition.size + signal.suggestedSize;
        const newEntryPrice =
          (existingPosition.entryPrice * existingPosition.shares +
            signal.entryPrice * (result.size || 0)) /
          newShares;

        this.positions.set(signal.conditionId, {
          ...existingPosition,
          shares: newShares,
          size: newSize,
          entryPrice: newEntryPrice,
        });
      } else {
        const shares = result.size || signal.suggestedSize / signal.entryPrice;
        const size = signal.suggestedSize;
        this.positions.set(signal.conditionId, {
          conditionId: signal.conditionId,
          tokenId: signal.tokenId,
          asset: signal.asset || "UNKNOWN",
          outcome: signal.outcome,
          entryPrice: signal.entryPrice,
          currentPrice: signal.entryPrice,
          size,
          shares,
          initialValue: size,
          currentValue: size,
          cashPnl: 0,
          percentPnl: 0,
          unrealizedPnl: 0,
          unrealizedPnlPct: 0,
          redeemable: false,
          isResolved: false,
          isWin: false,
          title: "",
          slug: "",
          eventSlug: "",
          endDate: "",
          createdAt: new Date(),
        });
      }
    }

    // Always log trade results prominently
    if (result.success) {
      console.log(`[ACTIVITY] ✅ SUCCESS: Order ${result.orderId}`);
      if (result.transactionHash) {
        console.log(`[ACTIVITY] TX: https://polygonscan.com/tx/${result.transactionHash}`);
      }
    } else {
      console.log(`[ACTIVITY] ❌ FAILED: ${result.error}`);
    }

    return result;
  }

  /**
   * Get execution history.
   */
  getExecutionHistory(): TradeExecution[] {
    return [...this.executions];
  }

  /**
   * Get internal positions.
   */
  getInternalPositions(): Position[] {
    return Array.from(this.positions.values());
  }

  /**
   * Get executor stats.
   */
  getStats() {
    const total = this.executions.length;
    const successful = this.executions.filter((e) => e.result.success).length;
    const failed = total - successful;

    return {
      totalExecutions: total,
      successful,
      failed,
      successRate: total > 0 ? successful / total : 0,
    };
  }
}

// Export singleton instance
export const executor = new TradingExecutor();
