/**
 * Logging Service
 *
 * Three logging categories:
 * 1. errors.log - Exceptions and errors only
 * 2. decisions.csv - Strategy decision making (all market analysis)
 * 3. trades.csv - All executed trades (manual + automatic)
 */

import * as fs from "fs";
import * as path from "path";

const LOGS_DIR = path.join(__dirname, "../../logs");

// Ensure logs directory exists
if (!fs.existsSync(LOGS_DIR)) {
  fs.mkdirSync(LOGS_DIR, { recursive: true });
}

// File paths
const ERROR_LOG_PATH = path.join(LOGS_DIR, "errors.log");
const DECISIONS_CSV_PATH = path.join(LOGS_DIR, "decisions.csv");
const TRADES_CSV_PATH = path.join(LOGS_DIR, "trades.csv");

// CSV headers
const DECISIONS_HEADER = "timestamp,asset,timeframe,time_remaining_sec,up_price,down_price,required_confidence,bucket,decision,reason\n";
const TRADES_HEADER = "timestamp,source,asset,timeframe,outcome,side,amount_usd,price,shares,tx_hash,status,error\n";

// Initialize CSV files with headers if they don't exist
function initCsvFile(filePath: string, header: string): void {
  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, header);
  }
}

// Initialize on module load
initCsvFile(DECISIONS_CSV_PATH, DECISIONS_HEADER);
initCsvFile(TRADES_CSV_PATH, TRADES_HEADER);

// ============================================================================
// Error Logger (errors.log)
// ============================================================================

export function logError(context: string, error: Error | string, details?: Record<string, any>): void {
  const timestamp = new Date().toISOString();
  const errorMessage = error instanceof Error ? error.message : error;
  const stack = error instanceof Error ? error.stack : "";

  const logEntry = [
    `[${timestamp}] [ERROR] [${context}]`,
    `  Message: ${errorMessage}`,
    details ? `  Details: ${JSON.stringify(details)}` : "",
    stack ? `  Stack: ${stack}` : "",
    "---",
    ""
  ].filter(Boolean).join("\n");

  fs.appendFileSync(ERROR_LOG_PATH, logEntry);

  // Also log to console for visibility
  console.error(`[ERROR] [${context}] ${errorMessage}`);
}

// ============================================================================
// Decision Logger (decisions.csv)
// ============================================================================

export interface DecisionLog {
  asset: string;
  timeframe: string;
  timeRemainingSec: number;
  upPrice: number;
  downPrice: number;
  requiredConfidence: number;
  bucket: string; // HIGH, MEDIUM, PROBE, NONE
  decision: "TRADE" | "SKIP";
  reason: string;
}

export function logDecision(decision: DecisionLog): void {
  const timestamp = new Date().toISOString();

  // Escape CSV fields that might contain commas
  const escapeCsv = (val: string) => {
    if (val.includes(",") || val.includes('"') || val.includes("\n")) {
      return `"${val.replace(/"/g, '""')}"`;
    }
    return val;
  };

  const row = [
    timestamp,
    decision.asset,
    decision.timeframe,
    decision.timeRemainingSec.toFixed(1),
    (decision.upPrice * 100).toFixed(2),
    (decision.downPrice * 100).toFixed(2),
    (decision.requiredConfidence * 100).toFixed(2),
    decision.bucket,
    decision.decision,
    escapeCsv(decision.reason)
  ].join(",") + "\n";

  fs.appendFileSync(DECISIONS_CSV_PATH, row);
}

// ============================================================================
// Trade Logger (trades.csv)
// ============================================================================

export interface TradeLog {
  source: "BOT" | "MANUAL";
  asset: string;
  timeframe: string;
  outcome: string;
  side: "BUY" | "SELL";
  amountUsd: number;
  price: number;
  shares: number;
  txHash?: string;
  status: "SUCCESS" | "FAILED" | "PENDING";
  error?: string;
}

export function logTrade(trade: TradeLog): void {
  const timestamp = new Date().toISOString();

  const row = [
    timestamp,
    trade.source,
    trade.asset,
    trade.timeframe,
    trade.outcome,
    trade.side,
    trade.amountUsd.toFixed(2),
    trade.price.toFixed(4),
    trade.shares.toFixed(4),
    trade.txHash || "",
    trade.status,
    trade.error || ""
  ].join(",") + "\n";

  fs.appendFileSync(TRADES_CSV_PATH, row);
}

// ============================================================================
// Activity Log (for UI WebSocket broadcast)
// ============================================================================

export type ActivityType = "TRADE" | "CLAIM" | "ERROR" | "INFO";

export interface ActivityLog {
  type: ActivityType;
  source: "BOT" | "MANUAL" | "SYSTEM";
  message: string;
  details?: Record<string, any>;
  timestamp: Date;
}

// In-memory activity buffer (last 100 activities)
const activityBuffer: ActivityLog[] = [];
const MAX_ACTIVITIES = 100;

// Callback for broadcasting activities (set by server)
let activityBroadcaster: ((activity: ActivityLog) => void) | null = null;

export function setActivityBroadcaster(broadcaster: (activity: ActivityLog) => void): void {
  activityBroadcaster = broadcaster;
}

export function logActivity(
  type: ActivityType,
  source: "BOT" | "MANUAL" | "SYSTEM",
  message: string,
  details?: Record<string, any>
): ActivityLog {
  const activity: ActivityLog = {
    type,
    source,
    message,
    details,
    timestamp: new Date()
  };

  // Add to buffer
  activityBuffer.push(activity);
  if (activityBuffer.length > MAX_ACTIVITIES) {
    activityBuffer.shift();
  }

  // Broadcast to WebSocket clients
  if (activityBroadcaster) {
    activityBroadcaster(activity);
  }

  return activity;
}

export function getRecentActivities(count: number = 50): ActivityLog[] {
  return activityBuffer.slice(-count);
}

// ============================================================================
// Cleanup utility
// ============================================================================

export function clearAllLogs(): void {
  // Clear error log
  fs.writeFileSync(ERROR_LOG_PATH, "");

  // Reinitialize CSVs with headers
  fs.writeFileSync(DECISIONS_CSV_PATH, DECISIONS_HEADER);
  fs.writeFileSync(TRADES_CSV_PATH, TRADES_HEADER);

  // Clear activity buffer
  activityBuffer.length = 0;

  console.log("[Logger] All logs cleared");
}

export function getLogPaths(): { errors: string; decisions: string; trades: string } {
  return {
    errors: ERROR_LOG_PATH,
    decisions: DECISIONS_CSV_PATH,
    trades: TRADES_CSV_PATH
  };
}
