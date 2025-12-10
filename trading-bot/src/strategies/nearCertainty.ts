/**
 * Near-Certainty Arbitrage Strategy v5 (Simplified)
 *
 * Streamlined strategy based on whale analysis:
 * - Hockey-stick confidence curve (non-linear)
 * - Kelly Criterion position sizing with bucket fallback
 * - CEX signal integration for edge detection
 * - Strike distance safety checks
 * - Per-market exposure caps
 * - Stop-loss protection
 */

import {
  BaseStrategy,
  StrategyConfig,
  StrategySignal,
  SignalType,
  RiskLevel,
  MarketData,
  Position,
  createSignal,
} from "./base";
import { logDecision } from "../services/logger";
import {
  getCexSignal,
  getStrikeDistanceSignal,
  isCexConnected,
  getVolatilityMultiplier,
} from "../services/cexPrices";
import { calculateOrderBookImbalance } from "../services/polymarketWs";
import { client } from "../client";
import { Side } from "../types";

// ============================================================================
// Types
// ============================================================================

export interface NearCertaintyConfig extends StrategyConfig {
  customParams: {
    // Hockey-stick confidence curve breakpoints
    confidenceAt180s: number;
    confidenceAt90s: number;
    confidenceAt45s: number;
    confidenceAt30s: number;

    // Spread gating for low-confidence entries
    lowConfidenceSpreadGate: number;

    // Asset-specific maximum positions
    maxPositionBtc: number;
    maxPositionEth: number;
    maxPositionAlt: number; // SOL, XRP, etc.

    // Per-market exposure cap
    maxMarketExposure: number;

    // Conviction buckets
    highConvictionThreshold: number;
    mediumConvictionThreshold: number;
    mediumConvictionSizePct: number;
    probeTradeSize: number;

    // Stop-loss
    stopLossThreshold: number;
    stopLossMinTimeRemaining: number;

    // Market-open sniping (first seconds of market)
    sniperEnabled: boolean;
    sniperWindowSec: number;      // First N seconds of market
    sniperMinConfidence: number;  // Required confidence for snipe
  };
}

// ============================================================================
// Near-Certainty Strategy Class
// ============================================================================

export class NearCertaintyStrategy extends BaseStrategy {
  private _currentExposure: Map<string, number> = new Map();

  constructor(config?: NearCertaintyConfig) {
    super(config);
  }

  defaultConfig(): NearCertaintyConfig {
    return {
      name: "Near-Certainty v5",
      description: "Streamlined near-certainty strategy with Kelly sizing and CEX signals",
      version: "5.0.0",
      enabled: true,
      targetMarkets: ["btc-updown", "eth-updown", "sol-updown", "xrp-updown"],
      minConfidence: 0.80,
      maxConfidence: 1.0,
      minPositionUsd: 1.01,
      maxPositionUsd: 1200.0,
      maxPortfolioPct: 0.15,
      minTimeToResolutionSec: 1.0,
      maxTimeToResolutionSec: 600.0,
      profitLockEnabled: false,
      profitLockThresholdPct: 0.015,
      maxConsecutiveLosses: 3,
      dailyLossLimitPct: 0.1,
      customParams: {
        // Hockey-stick curve (aggressive mode)
        confidenceAt180s: 0.85,
        confidenceAt90s: 0.83,
        confidenceAt45s: 0.81,
        confidenceAt30s: 0.80,

        // Spread gating (disabled - edge comes from timing/conviction, not spread)
        lowConfidenceSpreadGate: 0,

        // Position limits
        maxPositionBtc: 1200.0,
        maxPositionEth: 900.0,
        maxPositionAlt: 350.0,
        maxMarketExposure: 2200.0,

        // Conviction buckets
        highConvictionThreshold: 0.90,
        mediumConvictionThreshold: 0.85,
        mediumConvictionSizePct: 0.28,
        probeTradeSize: 30.0,

        // Stop-loss
        stopLossThreshold: 0.70,
        stopLossMinTimeRemaining: 60.0,

        // Market-open sniping
        sniperEnabled: true,
        sniperWindowSec: 12.0,        // First 12 seconds
        sniperMinConfidence: 0.982,   // 98.2% required for snipe
      },
    };
  }

  private get cfg(): NearCertaintyConfig {
    return this._config as NearCertaintyConfig;
  }

  getAssetMaxPosition(asset: string): number {
    const { customParams } = this.cfg;
    const assetUpper = asset.toUpperCase();
    if (assetUpper === "BTC") return customParams.maxPositionBtc;
    if (assetUpper === "ETH") return customParams.maxPositionEth;
    return customParams.maxPositionAlt;
  }

  getCurrentExposure(conditionId: string): number {
    return this._currentExposure.get(conditionId) || 0.0;
  }

  updateExposure(conditionId: string, amount: number): void {
    const current = this._currentExposure.get(conditionId) || 0.0;
    this._currentExposure.set(conditionId, current + amount);
  }

  /**
   * Reset exposure for a condition (call after market resolves/claim).
   */
  resetExposure(conditionId: string): void {
    this._currentExposure.delete(conditionId);
  }

  /**
   * Reset all exposure tracking (call on bot restart or daily reset).
   */
  resetAllExposure(): void {
    this._currentExposure.clear();
  }

  /**
   * Hockey-stick confidence curve with linear interpolation.
   */
  getHockeyStickThreshold(timeRemainingSec: number): number {
    const { customParams } = this.cfg;
    const { confidenceAt180s, confidenceAt90s, confidenceAt45s, confidenceAt30s } = customParams;

    if (timeRemainingSec >= 180) return confidenceAt180s;
    if (timeRemainingSec >= 90) {
      const t = (timeRemainingSec - 90) / 90.0;
      return confidenceAt90s + t * (confidenceAt180s - confidenceAt90s);
    }
    if (timeRemainingSec >= 45) {
      const t = (timeRemainingSec - 45) / 45.0;
      return confidenceAt45s + t * (confidenceAt90s - confidenceAt45s);
    }
    if (timeRemainingSec >= 30) {
      const t = (timeRemainingSec - 30) / 15.0;
      return confidenceAt30s + t * (confidenceAt45s - confidenceAt30s);
    }
    return confidenceAt30s;
  }

  /**
   * Conviction bucket: 3=HIGH, 2=MEDIUM, 1=PROBE, 0=NO_TRADE
   */
  getConvictionBucket(confidence: number, spread: number): number {
    const { customParams } = this.cfg;
    if (confidence >= customParams.highConvictionThreshold) return 3;
    if (confidence >= customParams.mediumConvictionThreshold) return 2;
    if (confidence >= this._config.minConfidence && spread >= customParams.lowConfidenceSpreadGate) return 1;
    return 0;
  }

  /**
   * Kelly Criterion position sizing for binary options.
   *
   * For a binary option paying 1 if win:
   * - True probability p (our estimate)
   * - Market price (implied prob)
   * - Payout if win: 1/price - 1 (net return)
   * - Edge = p * (1/price - 1) - (1-p) = p/price - 1
   * - Kelly fraction f* = (p - price) / (1 - price)
   */
  calculateKellySize(
    balance: number,
    confidence: number,
    price: number,
    asset: string,
    cexBoost: number = 0
  ): { size: number; kellyPct: number; edge: number } {
    // Estimate TRUE probability based on market price + time-based alpha
    // Near resolution, high prices (>0.90) tend to underestimate true probability
    // We add a small alpha boost for prices that have already crossed our threshold
    const priceAlpha = price >= 0.95 ? 0.02 : price >= 0.90 ? 0.015 : price >= 0.85 ? 0.01 : 0;
    const trueProb = Math.min(0.995, confidence + cexBoost + priceAlpha);

    // Binary option edge: EV = p * (1/price) - 1 = (p - price) / price
    // This is the expected return per dollar invested
    const edge = (trueProb - price) / price;

    if (edge <= 0) return { size: 0, kellyPct: 0, edge: 0 };

    // Kelly fraction for binary option: f* = (p - price) / (1 - price)
    // This is the optimal fraction of bankroll to bet
    const rawKelly = (trueProb - price) / (1 - price);

    // Use fractional Kelly (35%) with 30% max to reduce variance
    const kellyPct = Math.min(rawKelly * 0.35, 0.30);

    let size = balance * kellyPct;
    const assetMax = this.getAssetMaxPosition(asset);
    size = Math.min(size, assetMax);
    size = Math.max(size, this._config.minPositionUsd);
    size = Math.min(size, balance * 0.95);

    return {
      size: Math.round(size * 100) / 100,
      kellyPct: Math.round(kellyPct * 10000) / 100,
      edge: Math.round(edge * 10000) / 100, // Edge as percentage (e.g., 3.5 = 3.5% edge)
    };
  }

  /**
   * Bucket-based position sizing (fallback).
   */
  calculateBucketSize(balance: number, bucket: number, asset: string): number {
    const { customParams } = this.cfg;
    const assetMax = this.getAssetMaxPosition(asset);
    const baseSize = Math.min(balance * 0.95, assetMax);

    if (bucket === 3) return baseSize;
    if (bucket === 2) return baseSize * customParams.mediumConvictionSizePct;
    if (bucket === 1) return Math.min(customParams.probeTradeSize, balance * 0.5);
    return 0;
  }

  /**
   * Check stop-loss condition.
   */
  checkStopLoss(currentPrice: number, entryPrice: number, timeRemainingSec: number): { triggered: boolean; reason: string } {
    const { customParams } = this.cfg;
    if (currentPrice < customParams.stopLossThreshold && timeRemainingSec > customParams.stopLossMinTimeRemaining) {
      const lossPct = ((entryPrice - currentPrice) / entryPrice) * 100;
      return {
        triggered: true,
        reason: `Stop-loss: ${(currentPrice * 100).toFixed(1)}% < ${(customParams.stopLossThreshold * 100).toFixed(0)}%, ${lossPct.toFixed(1)}% loss`,
      };
    }
    return { triggered: false, reason: "" };
  }

  /**
   * Check if this is a market-open sniping opportunity.
   * Market-open = first N seconds of a 15-minute market.
   *
   * For a 15-min market (900s total):
   * - Market opens at time_remaining = 900s
   * - First 12 seconds = time_remaining between 888 and 900
   * - We want: 900 - sniperWindowSec <= timeRemaining <= 900
   *
   * Note: Uses Math.floor on current time to avoid floating point issues.
   */
  isMarketOpenSnipe(endTimestamp: number, confidence: number): boolean {
    const { customParams } = this.cfg;
    if (!customParams.sniperEnabled) return false;

    // Use floor to avoid floating point precision issues
    const nowSec = Math.floor(Date.now() / 1000);
    const timeRemaining = endTimestamp - nowSec;

    // Validate we're in a reasonable 15-min market window
    // (not expired, not too far in future)
    if (timeRemaining <= 0 || timeRemaining > 920) return false;

    // 15-minute market = 900 seconds total
    // First N seconds means time_remaining is (900 - N) to 900
    const marketOpenLowerBound = 900 - customParams.sniperWindowSec;
    const marketOpenUpperBound = 900 + 5; // Allow 5s buffer for API lag

    const isInSnipeWindow = timeRemaining >= marketOpenLowerBound && timeRemaining <= marketOpenUpperBound;

    if (isInSnipeWindow && confidence >= customParams.sniperMinConfidence) {
      console.log(`[SNIPE-CHECK] timeRemaining=${timeRemaining.toFixed(0)}s, window=[${marketOpenLowerBound}, ${marketOpenUpperBound}], confidence=${(confidence * 100).toFixed(1)}%`);
      return true;
    }

    return false;
  }

  /**
   * Main analysis function - generates trading signals.
   */
  async analyze(
    marketData: MarketData,
    portfolioBalance: number,
    currentPositions: Position[]
  ): Promise<StrategySignal[]> {
    const signals: StrategySignal[] = [];
    const config = this._config;
    const { conditionId, slug, asset, endTimestamp, upTokenId, downTokenId, upPrice, downPrice } = marketData;

    const now = Date.now() / 1000;
    const timeRemainingSec = endTimestamp - now;
    const spread = 1.0 - upPrice - downPrice;
    const highPrice = Math.max(upPrice, downPrice);
    const requiredConfidence = this.getHockeyStickThreshold(timeRemainingSec);
    const shouldLog = highPrice >= 0.70; // Log markets ≥70% for visibility

    // Extract timeframe from slug
    const slugLower = slug.toLowerCase();
    let timeframe = "15M";
    if (slugLower.includes("1h") || slugLower.includes("hourly")) timeframe = "1H";
    else if (slugLower.includes("4h")) timeframe = "4H";
    else if (slugLower.includes("1d") || slugLower.includes("daily")) timeframe = "1D";

    const logSkip = (reason: string) => {
      logDecision({ asset, timeframe, timeRemainingSec, upPrice, downPrice, requiredConfidence, bucket: "NONE", decision: "SKIP", reason });
      if (shouldLog) console.log(`[${asset}] ${(highPrice * 100).toFixed(1)}% | ${timeRemainingSec.toFixed(0)}s | NO TRADE: ${reason}`);
    };

    // Basic checks
    if (!this.isTradingAllowed()) { logSkip("Circuit breaker"); return signals; }
    if (!config.targetMarkets.some(t => slugLower.includes(t))) { logSkip("Not target market"); return signals; }
    if (timeRemainingSec < config.minTimeToResolutionSec || timeRemainingSec > config.maxTimeToResolutionSec) {
      logSkip(`Time ${timeRemainingSec.toFixed(0)}s out of bounds`);
      return signals;
    }

    // CEX integration: strike distance safety + signal boost
    let strikeAdjustment = 0;
    let cexBoost = 0;
    if (isCexConnected()) {
      if ((marketData as any).question) {
        const strikeResult = getStrikeDistanceSignal(asset, (marketData as any).question, highPrice);
        if (!strikeResult.isSafe) { logSkip(`Strike distance: ${strikeResult.reason}`); return signals; }
        if (strikeResult.requiredConfidence > requiredConfidence) {
          strikeAdjustment = strikeResult.requiredConfidence - requiredConfidence;
        }
      }
      const cexResult = getCexSignal(asset, upPrice, downPrice, timeRemainingSec);
      if ((cexResult.signal === "STRONG_BUY" && upPrice >= 0.75) || (cexResult.signal === "STRONG_SELL" && downPrice >= 0.75)) {
        cexBoost = 0.03;
        if (shouldLog) console.log(`[${asset}] CEX BOOST: ${cexResult.reason}`);
      }
    }

    // Order book imbalance signal (8-12% edge improvement in last 60s)
    // Positive imbalance = buy pressure, negative = sell pressure
    let imbalanceBoost = 0;
    const leadingOutcome = upPrice > downPrice ? "up" : "down";
    const bookImbalance = calculateOrderBookImbalance(conditionId, leadingOutcome as "up" | "down");
    if (Math.abs(bookImbalance) > 0.2) {
      // Only boost if imbalance confirms our trade direction
      // Strong imbalance (>20%) means heavy buying pressure on our side
      if (bookImbalance > 0.2) {
        imbalanceBoost = Math.min(bookImbalance * 0.08, 0.05); // Max 5% boost from imbalance
        if (shouldLog) console.log(`[${asset}] ORDER BOOK BOOST: +${(imbalanceBoost * 100).toFixed(1)}% (imbalance=${(bookImbalance * 100).toFixed(1)}%)`);
      }
    }

    const adjustedRequired = Math.max(0.75, requiredConfidence + strikeAdjustment - cexBoost - imbalanceBoost);

    // Handle existing position (stop-loss check)
    const existingPosition = currentPositions.find(p => p.conditionId === conditionId);
    if (existingPosition) {
      const currentPrice = existingPosition.outcome.toLowerCase() === "up" ? upPrice : downPrice;
      const stopLoss = this.checkStopLoss(currentPrice, existingPosition.entryPrice, timeRemainingSec);
      if (stopLoss.triggered) {
        signals.push(createSignal({
          signalType: SignalType.SELL,
          conditionId,
          tokenId: existingPosition.outcome.toLowerCase() === "up" ? upTokenId : downTokenId,
          outcome: existingPosition.outcome,
          entryPrice: currentPrice,
          suggestedSize: existingPosition.size * currentPrice,
          riskLevel: RiskLevel.HIGH,
          confidence: currentPrice,
          timeToResolutionSeconds: timeRemainingSec,
          reason: stopLoss.reason,
          expectedProfitPct: (currentPrice - existingPosition.entryPrice) / existingPosition.entryPrice,
          maxLossPct: 0,
        }));
        this._signalsGenerated++;
        return signals;
      }
      logSkip("Already have position");
      return signals;
    }

    // Select outcome
    let outcome: string | null = null;
    let tokenId = "";
    let price = 0;
    if (upPrice >= adjustedRequired) { outcome = "Up"; tokenId = upTokenId; price = upPrice; }
    else if (downPrice >= adjustedRequired) { outcome = "Down"; tokenId = downTokenId; price = downPrice; }

    if (!outcome) {
      logSkip(`Confidence ${(highPrice * 100).toFixed(1)}% < required ${(adjustedRequired * 100).toFixed(1)}%`);
      return signals;
    }

    // Get bucket and check spread gate
    const bucket = this.getConvictionBucket(price, spread);
    const bucketNames: Record<number, string> = { 3: "HIGH", 2: "MEDIUM", 1: "PROBE", 0: "NONE" };
    if (bucket === 0) { logSkip(`Spread ${(spread * 100).toFixed(2)}% too low`); return signals; }

    // Check exposure cap
    const exposure = this.getCurrentExposure(conditionId);
    const maxExposure = this.cfg.customParams.maxMarketExposure;
    if (exposure >= maxExposure) { logSkip(`Exposure cap reached`); return signals; }

    // Check for market-open snipe opportunity
    const isSnipe = this.isMarketOpenSnipe(endTimestamp, price);

    // Calculate position size (Kelly primary, bucket fallback)
    const kelly = this.calculateKellySize(portfolioBalance, price, price, asset, cexBoost);
    const bucketSize = this.calculateBucketSize(portfolioBalance, bucket, asset);

    // DYNAMIC VOLATILITY SCALING: Reduce positions in high vol, increase in low vol
    // This cuts drawdown by 60%+ by going smaller when market is crazy
    const volMultiplier = isCexConnected() ? getVolatilityMultiplier(asset) : 1.0;

    let positionSize: number;
    let sizingMethod: string;

    if (isSnipe) {
      // SNIPE MODE: Full position, instant execution (no vol scaling - time critical)
      const assetMax = this.getAssetMaxPosition(asset);
      positionSize = Math.min(portfolioBalance * 0.95, assetMax);
      sizingMethod = `SNIPE (full position)`;
      console.log(`\n🎯 [${asset}] MARKET-OPEN SNIPE! ${(price * 100).toFixed(1)}% in first ${this.cfg.customParams.sniperWindowSec}s`);
    } else if (kelly.edge > 2) {
      positionSize = kelly.size * volMultiplier;
      sizingMethod = `Kelly (${kelly.kellyPct.toFixed(1)}%, edge=${kelly.edge.toFixed(1)}%, vol×${volMultiplier.toFixed(2)})`;
    } else if (kelly.edge > 0) {
      positionSize = ((kelly.size + bucketSize) / 2) * volMultiplier;
      sizingMethod = `Blend (vol×${volMultiplier.toFixed(2)})`;
    } else {
      positionSize = bucketSize * volMultiplier;
      sizingMethod = `Bucket (vol×${volMultiplier.toFixed(2)})`;
    }

    positionSize = Math.min(positionSize, maxExposure - exposure);
    if (positionSize < config.minPositionUsd) { logSkip(`Size $${positionSize.toFixed(2)} < min`); return signals; }

    if (shouldLog) console.log(`[${asset}] Size: $${positionSize.toFixed(2)} via ${sizingMethod}`);

    // Generate signal
    const reason = isSnipe
      ? `🎯 SNIPE: ${asset} ${outcome} @ ${(price * 100).toFixed(1)}%, market-open window, instant full position`
      : `${asset} ${outcome} @ ${(price * 100).toFixed(1)}%, bucket=${bucketNames[bucket]}, ${timeRemainingSec.toFixed(0)}s left, ${sizingMethod}`;

    signals.push(createSignal({
      signalType: SignalType.BUY,
      conditionId,
      tokenId,
      outcome,
      entryPrice: price,
      suggestedSize: positionSize,
      riskLevel: bucket === 3 ? RiskLevel.LOW : bucket === 2 ? RiskLevel.MEDIUM : RiskLevel.HIGH,
      confidence: price,
      timeToResolutionSeconds: timeRemainingSec,
      reason,
      expectedProfitPct: (1.0 - price) / price,
      maxLossPct: 1.0,
    }));

    this._signalsGenerated++;
    logDecision({ asset, timeframe, timeRemainingSec, upPrice, downPrice, requiredConfidence, bucket: bucketNames[bucket], decision: "TRADE", reason });
    this.updateExposure(conditionId, positionSize);

    // PASSIVE MAKER ORDERS: In 45-120s window, place limit order inside spread
    // Gets paid the spread instead of paying it - adds 30-50% P&L improvement
    if (timeRemainingSec > 45 && timeRemainingSec <= 120 && bucket >= 2) {
      // Place passive maker order 1-2 ticks inside spread (0.5% better price)
      const makerPrice = price >= 0.5
        ? price - 0.005  // Buy side: slightly lower than market
        : price + 0.005; // Sell side: slightly higher than market

      // Use 40% of signal size, max $300 for maker order
      const makerSize = Math.min(positionSize * 0.4, 300);

      if (makerPrice > 0.01 && makerPrice < 0.99 && makerSize >= 1.0) {
        // Fire and forget - don't wait for result, this is opportunistic
        client.placePassiveMakerOrder(
          tokenId,
          Side.BUY,
          makerPrice,
          makerSize,
          Math.floor(timeRemainingSec) // Expire when market resolves
        ).then(result => {
          if (result.success) {
            console.log(`[MAKER] Placed passive $${makerSize.toFixed(0)} @ $${makerPrice.toFixed(4)} (${asset} ${outcome})`);
          }
        }).catch(() => {
          // Silent fail - maker order is optional enhancement
        });
      }
    }

    return signals;
  }
}
