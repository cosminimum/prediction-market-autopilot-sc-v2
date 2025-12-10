/**
 * Metrics Service
 *
 * Tracks trading performance metrics using SQLite database.
 * Provides historical data for analysis and monitoring.
 */

import Database from "better-sqlite3";
import * as path from "path";
import * as fs from "fs";

// ============================================================================
// Types
// ============================================================================

export interface TradeMetric {
  id?: number;
  timestamp: string;
  conditionId: string;
  asset: string;
  timeframe: string;
  outcome: string;
  side: "BUY" | "SELL";
  entryPrice: number;
  exitPrice: number | null;
  size: number;
  shares: number;
  pnl: number | null;
  pnlPct: number | null;
  isWin: boolean | null;
  status: "OPEN" | "CLOSED" | "CLAIMED";
  source: "BOT" | "MANUAL";
  reason: string;
}

export interface DailyStats {
  date: string;
  totalTrades: number;
  wins: number;
  losses: number;
  winRate: number;
  totalPnl: number;
  avgTradeSize: number;
  largestWin: number;
  largestLoss: number;
}

export interface OverallStats {
  totalTrades: number;
  openTrades: number;
  closedTrades: number;
  wins: number;
  losses: number;
  winRate: number;
  totalPnl: number;
  realizedPnl: number;
  avgTradeSize: number;
  avgWin: number;
  avgLoss: number;
  largestWin: number;
  largestLoss: number;
  profitFactor: number;
  sharpeRatio: number | null;
}

// ============================================================================
// Database Setup
// ============================================================================

const DB_DIR = path.join(__dirname, "../../data");
const DB_PATH = path.join(DB_DIR, "metrics.db");

// Ensure data directory exists
if (!fs.existsSync(DB_DIR)) {
  fs.mkdirSync(DB_DIR, { recursive: true });
}

const db = new Database(DB_PATH);

// Enable WAL mode for better concurrent access
db.pragma("journal_mode = WAL");

// Create tables
db.exec(`
  CREATE TABLE IF NOT EXISTS trades (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    timestamp TEXT NOT NULL,
    condition_id TEXT NOT NULL,
    asset TEXT NOT NULL,
    timeframe TEXT NOT NULL,
    outcome TEXT NOT NULL,
    side TEXT NOT NULL,
    entry_price REAL NOT NULL,
    exit_price REAL,
    size REAL NOT NULL,
    shares REAL NOT NULL,
    pnl REAL,
    pnl_pct REAL,
    is_win INTEGER,
    status TEXT NOT NULL DEFAULT 'OPEN',
    source TEXT NOT NULL DEFAULT 'BOT',
    reason TEXT,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE INDEX IF NOT EXISTS idx_trades_timestamp ON trades(timestamp);
  CREATE INDEX IF NOT EXISTS idx_trades_asset ON trades(asset);
  CREATE INDEX IF NOT EXISTS idx_trades_status ON trades(status);
  CREATE INDEX IF NOT EXISTS idx_trades_condition ON trades(condition_id);

  CREATE TABLE IF NOT EXISTS daily_summary (
    date TEXT PRIMARY KEY,
    total_trades INTEGER NOT NULL DEFAULT 0,
    wins INTEGER NOT NULL DEFAULT 0,
    losses INTEGER NOT NULL DEFAULT 0,
    total_pnl REAL NOT NULL DEFAULT 0,
    largest_win REAL NOT NULL DEFAULT 0,
    largest_loss REAL NOT NULL DEFAULT 0,
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP
  );
`);

// ============================================================================
// Prepared Statements
// ============================================================================

const insertTrade = db.prepare(`
  INSERT INTO trades (timestamp, condition_id, asset, timeframe, outcome, side, entry_price, size, shares, status, source, reason)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

const updateTradeResult = db.prepare(`
  UPDATE trades SET
    exit_price = ?,
    pnl = ?,
    pnl_pct = ?,
    is_win = ?,
    status = ?,
    updated_at = CURRENT_TIMESTAMP
  WHERE id = ?
`);

const updateTradeByCondition = db.prepare(`
  UPDATE trades SET
    exit_price = ?,
    pnl = ?,
    pnl_pct = ?,
    is_win = ?,
    status = ?,
    updated_at = CURRENT_TIMESTAMP
  WHERE condition_id = ? AND status = 'OPEN'
`);

const getOpenTrades = db.prepare(`
  SELECT * FROM trades WHERE status = 'OPEN' ORDER BY timestamp DESC
`);

const getRecentTrades = db.prepare(`
  SELECT * FROM trades ORDER BY timestamp DESC LIMIT ?
`);

const getTradesByAsset = db.prepare(`
  SELECT * FROM trades WHERE asset = ? ORDER BY timestamp DESC LIMIT ?
`);

const getTradesByDateRange = db.prepare(`
  SELECT * FROM trades WHERE timestamp >= ? AND timestamp <= ? ORDER BY timestamp DESC
`);

const getOverallStats = db.prepare(`
  SELECT
    COUNT(*) as total_trades,
    SUM(CASE WHEN status = 'OPEN' THEN 1 ELSE 0 END) as open_trades,
    SUM(CASE WHEN status IN ('CLOSED', 'CLAIMED') THEN 1 ELSE 0 END) as closed_trades,
    SUM(CASE WHEN is_win = 1 THEN 1 ELSE 0 END) as wins,
    SUM(CASE WHEN is_win = 0 THEN 1 ELSE 0 END) as losses,
    COALESCE(SUM(pnl), 0) as total_pnl,
    COALESCE(SUM(CASE WHEN status IN ('CLOSED', 'CLAIMED') THEN pnl ELSE 0 END), 0) as realized_pnl,
    COALESCE(AVG(size), 0) as avg_trade_size,
    COALESCE(AVG(CASE WHEN is_win = 1 THEN pnl ELSE NULL END), 0) as avg_win,
    COALESCE(AVG(CASE WHEN is_win = 0 THEN pnl ELSE NULL END), 0) as avg_loss,
    COALESCE(MAX(pnl), 0) as largest_win,
    COALESCE(MIN(pnl), 0) as largest_loss,
    COALESCE(SUM(CASE WHEN pnl > 0 THEN pnl ELSE 0 END), 0) as gross_profit,
    COALESCE(ABS(SUM(CASE WHEN pnl < 0 THEN pnl ELSE 0 END)), 0) as gross_loss
  FROM trades
`);

const getDailyStats = db.prepare(`
  SELECT
    DATE(timestamp) as date,
    COUNT(*) as total_trades,
    SUM(CASE WHEN is_win = 1 THEN 1 ELSE 0 END) as wins,
    SUM(CASE WHEN is_win = 0 THEN 1 ELSE 0 END) as losses,
    COALESCE(SUM(pnl), 0) as total_pnl,
    COALESCE(AVG(size), 0) as avg_trade_size,
    COALESCE(MAX(pnl), 0) as largest_win,
    COALESCE(MIN(pnl), 0) as largest_loss
  FROM trades
  WHERE status IN ('CLOSED', 'CLAIMED')
  GROUP BY DATE(timestamp)
  ORDER BY date DESC
  LIMIT ?
`);

// ============================================================================
// Public API
// ============================================================================

/**
 * Record a new trade entry.
 */
export function recordTrade(trade: Omit<TradeMetric, "id" | "exitPrice" | "pnl" | "pnlPct" | "isWin">): number {
  const result = insertTrade.run(
    trade.timestamp,
    trade.conditionId,
    trade.asset,
    trade.timeframe,
    trade.outcome,
    trade.side,
    trade.entryPrice,
    trade.size,
    trade.shares,
    trade.status,
    trade.source,
    trade.reason
  );
  return result.lastInsertRowid as number;
}

/**
 * Update trade with exit result.
 */
export function closeTradeById(
  id: number,
  exitPrice: number,
  pnl: number,
  pnlPct: number,
  isWin: boolean,
  status: "CLOSED" | "CLAIMED" = "CLOSED"
): void {
  updateTradeResult.run(exitPrice, pnl, pnlPct, isWin ? 1 : 0, status, id);
}

/**
 * Close trade by condition ID.
 */
export function closeTradeByCondition(
  conditionId: string,
  exitPrice: number,
  pnl: number,
  pnlPct: number,
  isWin: boolean,
  status: "CLOSED" | "CLAIMED" = "CLOSED"
): void {
  updateTradeByCondition.run(exitPrice, pnl, pnlPct, isWin ? 1 : 0, status, conditionId);
}

/**
 * Get all open trades.
 */
export function getOpenTradesList(): TradeMetric[] {
  return getOpenTrades.all() as TradeMetric[];
}

/**
 * Get recent trades.
 */
export function getRecentTradesList(limit: number = 50): TradeMetric[] {
  return getRecentTrades.all(limit) as TradeMetric[];
}

/**
 * Get trades for a specific asset.
 */
export function getTradesForAsset(asset: string, limit: number = 50): TradeMetric[] {
  return getTradesByAsset.all(asset, limit) as TradeMetric[];
}

/**
 * Get trades within a date range.
 */
export function getTradesInRange(startDate: string, endDate: string): TradeMetric[] {
  return getTradesByDateRange.all(startDate, endDate) as TradeMetric[];
}

/**
 * Get overall trading statistics.
 */
export function getOverallStatistics(): OverallStats {
  const row = getOverallStats.get() as any;

  const winRate = row.closed_trades > 0
    ? (row.wins / row.closed_trades) * 100
    : 0;

  const profitFactor = row.gross_loss > 0
    ? row.gross_profit / row.gross_loss
    : row.gross_profit > 0 ? Infinity : 0;

  return {
    totalTrades: row.total_trades,
    openTrades: row.open_trades,
    closedTrades: row.closed_trades,
    wins: row.wins,
    losses: row.losses,
    winRate: Math.round(winRate * 100) / 100,
    totalPnl: Math.round(row.total_pnl * 100) / 100,
    realizedPnl: Math.round(row.realized_pnl * 100) / 100,
    avgTradeSize: Math.round(row.avg_trade_size * 100) / 100,
    avgWin: Math.round(row.avg_win * 100) / 100,
    avgLoss: Math.round(row.avg_loss * 100) / 100,
    largestWin: Math.round(row.largest_win * 100) / 100,
    largestLoss: Math.round(row.largest_loss * 100) / 100,
    profitFactor: Math.round(profitFactor * 100) / 100,
    sharpeRatio: null, // TODO: Calculate with daily returns
  };
}

/**
 * Get daily statistics.
 */
export function getDailyStatistics(days: number = 30): DailyStats[] {
  const rows = getDailyStats.all(days) as any[];

  return rows.map(row => ({
    date: row.date,
    totalTrades: row.total_trades,
    wins: row.wins,
    losses: row.losses,
    winRate: row.total_trades > 0 ? Math.round((row.wins / row.total_trades) * 10000) / 100 : 0,
    totalPnl: Math.round(row.total_pnl * 100) / 100,
    avgTradeSize: Math.round(row.avg_trade_size * 100) / 100,
    largestWin: Math.round(row.largest_win * 100) / 100,
    largestLoss: Math.round(row.largest_loss * 100) / 100,
  }));
}

/**
 * Get P&L summary by asset.
 */
export function getPnlByAsset(): Record<string, { trades: number; pnl: number; winRate: number }> {
  const stmt = db.prepare(`
    SELECT
      asset,
      COUNT(*) as trades,
      COALESCE(SUM(pnl), 0) as pnl,
      SUM(CASE WHEN is_win = 1 THEN 1 ELSE 0 END) as wins
    FROM trades
    WHERE status IN ('CLOSED', 'CLAIMED')
    GROUP BY asset
  `);

  const rows = stmt.all() as any[];
  const result: Record<string, { trades: number; pnl: number; winRate: number }> = {};

  for (const row of rows) {
    result[row.asset] = {
      trades: row.trades,
      pnl: Math.round(row.pnl * 100) / 100,
      winRate: row.trades > 0 ? Math.round((row.wins / row.trades) * 10000) / 100 : 0,
    };
  }

  return result;
}

/**
 * Close the database connection.
 */
export function closeMetricsDb(): void {
  db.close();
}

// Handle process exit
process.on("exit", () => {
  try {
    db.close();
  } catch {
    // Ignore errors on exit
  }
});

console.log(`[Metrics] Database initialized at ${DB_PATH}`);
