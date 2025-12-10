/**
 * Type Definitions
 *
 * Core types and interfaces used throughout the trading bot.
 */

// ============================================================================
// Enums
// ============================================================================

export enum Side {
  BUY = "BUY",
  SELL = "SELL",
}

export enum OrderStatus {
  PENDING = "PENDING",
  OPEN = "OPEN",
  FILLED = "FILLED",
  PARTIALLY_FILLED = "PARTIALLY_FILLED",
  CANCELLED = "CANCELLED",
  EXPIRED = "EXPIRED",
  FAILED = "FAILED",
}

export enum MarketStatus {
  ACTIVE = "ACTIVE",
  CLOSED = "CLOSED",
  RESOLVED = "RESOLVED",
}

export enum SignalType {
  BUY = "BUY",
  SELL = "SELL",
  HOLD = "HOLD",
  HEDGE = "HEDGE",
}

export enum RiskLevel {
  LOW = "LOW",
  MEDIUM = "MEDIUM",
  HIGH = "HIGH",
}

export enum Timeframe {
  FIFTEEN_MIN = "15m",
  HOURLY = "hourly",
  FOUR_HOUR = "4h",
  DAILY = "daily",
}

// ============================================================================
// Market Types
// ============================================================================

export interface Token {
  tokenId: string;
  outcome: string; // "Up" or "Down" / "Yes" or "No"
  price: number;
}

export interface Market {
  conditionId: string;
  questionId?: string;
  slug: string;
  question: string;
  endDate: string;
  endTimestamp: number;
  active: boolean;
  closed: boolean;
  resolved?: boolean;
  asset: string;
  timeframe: Timeframe;
  tokens: Token[];
  upPrice: number;
  downPrice: number;
  upTokenId: string;
  downTokenId: string;
  spread: number;
  timeRemainingSeconds: number;
  timeRemainingStr: string;
}

export interface OrderBookLevel {
  price: string;
  size: string;
}

export interface OrderBook {
  bids: OrderBookLevel[];
  asks: OrderBookLevel[];
  market: string;
  hash: string;
  timestamp: string;
}

export interface SpreadInfo {
  upPrice: number;
  downPrice: number;
  spread: number;
  upLiquidity: number;
  downLiquidity: number;
}

// ============================================================================
// Order Types
// ============================================================================

export interface Order {
  id: string;
  conditionId: string;
  tokenId: string;
  side: Side;
  price: number;
  size: number;
  status: OrderStatus;
  createdAt: Date;
  filledAt?: Date;
  transactionHash?: string;
}

export interface TradeResult {
  success: boolean;
  orderId?: string;
  transactionHash?: string;
  price?: number;
  size?: number;
  side?: Side;
  error?: string;
}

// ============================================================================
// Position Types
// ============================================================================

export interface Position {
  conditionId: string;
  tokenId: string;
  asset: string;
  outcome: string;
  entryPrice: number;
  currentPrice: number;
  size: number; // USD
  shares: number;
  initialValue: number;
  currentValue: number;
  cashPnl: number;
  percentPnl: number;
  unrealizedPnl: number;
  unrealizedPnlPct: number;
  redeemable: boolean;
  isResolved: boolean;
  isWin: boolean;
  title: string;
  slug: string;
  eventSlug: string;
  endDate: string;
  createdAt: Date | null;
}

export interface PortfolioSummary {
  balance: number;
  totalValue: number;
  positions: Position[];
  unrealizedPnl: number;
  realizedPnl: number;
  totalPnl: number;
  exposure: number;
  exposurePct: number;
}

// ============================================================================
// Strategy Types
// ============================================================================

export interface StrategySignal {
  signalType: SignalType;
  conditionId: string;
  tokenId: string;
  outcome: string;
  asset: string;
  entryPrice: number;
  suggestedSize: number;
  riskLevel: RiskLevel;
  confidence: number;
  timeToResolutionSeconds: number;
  generatedAt: Date;
  reason: string;
  hedgeSuggested: boolean;
  hedgeTokenId?: string;
  hedgeSize: number;
  expectedProfitPct: number;
  maxLossPct: number;
}

export interface StrategyConfig {
  name: string;
  description: string;
  version: string;
  enabled: boolean;
  targetAssets: string[];
  minConfidence: number;
  maxConfidence: number;
  minPositionUsd: number;
  maxPositionUsd: number;
  maxPortfolioPct: number;
  minTimeToResolutionSec: number;
  maxTimeToResolutionSec: number;
  profitLockEnabled: boolean;
  profitLockThresholdPct: number;
  maxConsecutiveLosses: number;
  dailyLossLimitPct: number;
  customParams: Record<string, unknown>;
}

export interface StrategyStats {
  name: string;
  enabled: boolean;
  signalsGenerated: number;
  signalsExecuted: number;
  totalTrades: number;
  wins: number;
  losses: number;
  winRate: number;
  totalPnl: number;
  dailyPnl: number;
  consecutiveLosses: number;
  tradingAllowed: boolean;
}

// ============================================================================
// Risk Types
// ============================================================================

export enum RiskStatus {
  NORMAL = "NORMAL",
  CAUTION = "CAUTION",
  REDUCED = "REDUCED",
  PAUSED = "PAUSED",
  STOPPED = "STOPPED",
}

export interface RiskState {
  status: RiskStatus;
  drawdownPct: number;
  dailyPnl: number;
  consecutiveLosses: number;
  totalExposure: number;
  exposurePct: number;
  tradingAllowed: boolean;
  reason?: string;
}

// ============================================================================
// Tracker Types
// ============================================================================

export interface TradeRecord {
  id: string;
  conditionId: string;
  tokenId: string;
  asset: string;
  outcome: string;
  side: Side;
  price: number;
  size: number;
  shares: number;
  fee: number;
  transactionHash?: string;
  timestamp: Date;
  strategy?: string;
}

export interface PerformanceMetrics {
  totalTrades: number;
  wins: number;
  losses: number;
  winRate: number;
  totalPnl: number;
  realizedPnl: number;
  unrealizedPnl: number;
  roi: number;
  sharpeRatio: number;
  maxDrawdown: number;
  averageTradeSize: number;
  averageProfit: number;
  averageLoss: number;
}

// ============================================================================
// API Types
// ============================================================================

export interface ApiResponse<T> {
  success: boolean;
  data?: T;
  error?: string;
  timestamp: string;
}

export interface BotStatus {
  running: boolean;
  paused: boolean;
  autoExecute: boolean;
  lastScan?: Date;
  nextScan?: Date;
  scanCount: number;
}

export interface LiveMarketData {
  timestamp: string;
  markets: Market[];
  timeframe: Timeframe;
}

// ============================================================================
// WebSocket Types
// ============================================================================

export enum WsMessageType {
  MARKET_UPDATE = "MARKET_UPDATE",
  TRADE_EXECUTED = "TRADE_EXECUTED",
  POSITION_UPDATE = "POSITION_UPDATE",
  BALANCE_UPDATE = "BALANCE_UPDATE",
  STATUS_UPDATE = "STATUS_UPDATE",
  SESSION_LOG = "SESSION_LOG",
  BOT_STATUS = "BOT_STATUS",
  ERROR = "ERROR",
}

export interface WsMessage<T = unknown> {
  type: WsMessageType;
  data: T;
  timestamp: string;
}

// ============================================================================
// Executor Types
// ============================================================================

export interface ExecutorConfig {
  minTradeSize: number;
  maxTradeSize: number;
  logTrades: boolean;
}
