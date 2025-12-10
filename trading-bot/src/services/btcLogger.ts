/**
 * BTC 15M Market Analysis Logger
 *
 * Logs detailed analysis of why trades are/aren't happening for BTC 15M markets.
 * Only logs when Up or Down price is > 90%.
 */

import * as fs from "fs";
import * as path from "path";

const LOG_DIR = path.join(__dirname, "../../logs");
const LOG_FILE = path.join(LOG_DIR, "btc-15m-analysis.log");
const TRADE_LOG_FILE = path.join(LOG_DIR, "trades-executed.log");

// Ensure log directory exists
if (!fs.existsSync(LOG_DIR)) {
  fs.mkdirSync(LOG_DIR, { recursive: true });
}

interface MarketState {
  timestamp: string;
  asset: string;
  upPrice: number;
  downPrice: number;
  spread: number;
  timeRemainingSec: number;
  requiredConfidence: number;
}

interface AnalysisResult {
  shouldTrade: boolean;
  outcome?: string;
  confidence?: number;
  bucket?: number;
  positionSize?: number;
  reason: string;
  rejectionPath?: string;
}

export function logBtcAnalysis(
  market: MarketState,
  result: AnalysisResult,
  details: string[]
): void {
  const lines: string[] = [];

  lines.push(`\n${"=".repeat(80)}`);
  lines.push(`[${market.timestamp}] BTC 15M ANALYSIS`);
  lines.push(`${"=".repeat(80)}`);

  // Market State
  lines.push(`\n--- MARKET STATE ---`);
  lines.push(`  Up Price:     ${(market.upPrice * 100).toFixed(2)}%`);
  lines.push(`  Down Price:   ${(market.downPrice * 100).toFixed(2)}%`);
  lines.push(`  Spread:       ${(market.spread * 100).toFixed(2)}%`);
  lines.push(`  Time Left:    ${market.timeRemainingSec.toFixed(0)}s`);
  lines.push(`  Required:     ${(market.requiredConfidence * 100).toFixed(2)}%`);

  // Decision Path
  lines.push(`\n--- DECISION PATH ---`);
  for (const detail of details) {
    lines.push(`  ${detail}`);
  }

  // Result
  lines.push(`\n--- RESULT ---`);
  if (result.shouldTrade) {
    lines.push(`  TRADE: YES`);
    lines.push(`  Outcome: ${result.outcome}`);
    lines.push(`  Confidence: ${(result.confidence! * 100).toFixed(2)}%`);
    lines.push(`  Bucket: ${result.bucket}`);
    lines.push(`  Position Size: $${result.positionSize?.toFixed(2)}`);
  } else {
    lines.push(`  TRADE: NO`);
    lines.push(`  Rejection Path: ${result.rejectionPath}`);
  }
  lines.push(`  Reason: ${result.reason}`);
  lines.push(`${"=".repeat(80)}\n`);

  const logContent = lines.join("\n");

  // Write to file
  fs.appendFileSync(LOG_FILE, logContent);

  // Also print to console for visibility
  console.log(logContent);
}

export function clearBtcLog(): void {
  if (fs.existsSync(LOG_FILE)) {
    fs.writeFileSync(LOG_FILE, `BTC 15M Analysis Log - Started ${new Date().toISOString()}\n`);
  }
}

export function getBtcLogPath(): string {
  return LOG_FILE;
}
