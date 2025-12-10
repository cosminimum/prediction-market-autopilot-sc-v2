/**
 * Configuration Module
 *
 * Loads settings from environment variables and provides typed configuration.
 */

import * as dotenv from "dotenv";
import * as path from "path";
import * as fs from "fs";

// Load .env file from secrets folder
const envPaths = [
  path.join(__dirname, "../../secrets/.env"),
  path.join(__dirname, "../../.env"),
];
for (const envPath of envPaths) {
  if (fs.existsSync(envPath)) {
    dotenv.config({ path: envPath });
    break;
  }
}

// ============================================================================
// Types
// ============================================================================

export interface SafeWalletConfig {
  safeAddress: string;
  operatorAddress: string;
  operatorPrivateKey: string;
  tradeRouter: string;
  apiKey: string;
  apiSecret: string;
  apiPassphrase: string;
}

export interface TradingConfig {
  minTradeSize: number;
  maxTradeSize: number;
  maxPositionPct: number;
  maxTotalExposure: number;
  defaultSlippage: number;
}

export interface RiskConfig {
  maxDrawdown: number;
  maxDailyLoss: number;
  maxConsecutiveLosses: number;
  circuitBreakerPause: number; // minutes
}

export interface ServerConfig {
  host: string;
  port: number;
  corsOrigins: string[];
}

export interface Config {
  // Environment
  env: "development" | "production";

  // Blockchain
  polygonRpcUrl: string;
  chainId: number;

  // User wallet
  userEoa: string;
  masterOperatorKey: string;

  // Safe wallet
  safe: SafeWalletConfig;

  // Trading parameters
  trading: TradingConfig;

  // Risk management
  risk: RiskConfig;

  // API server
  server: ServerConfig;

  // Polymarket endpoints
  clobHost: string;
  gammaApiHost: string;
  dataApiHost: string;

  // Scan settings
  scanIntervalMs: number;
  autoClaimIntervalMs: number;
  targetAssets: string[];
}

// ============================================================================
// Default Configuration
// ============================================================================

function getEnv(key: string, defaultValue: string = ""): string {
  return process.env[key] || defaultValue;
}

function getEnvNumber(key: string, defaultValue: number): number {
  const value = process.env[key];
  return value ? parseFloat(value) : defaultValue;
}

function requireEnv(key: string): string {
  const value = process.env[key];
  if (!value) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
  return value;
}

// ============================================================================
// Environment Validation
// ============================================================================

const REQUIRED_ENV_VARS = [
  "POLYGON_RPC_URL",
  "USER_EOA",
  "MASTER_OPERATOR_PRIVATE_KEY",
  "SAFE_ADDRESS",
  "OPERATOR_ADDRESS",
  "OPERATOR_PRIVATE_KEY",
  "TRADE_ROUTER_ADDRESS",
  "POLYMARKET_API_KEY",
  "POLYMARKET_API_SECRET",
  "POLYMARKET_API_PASSPHRASE",
];

/**
 * Validate all required environment variables are set.
 * Call this at startup before loading config.
 */
export function validateEnvironment(): { valid: boolean; missing: string[]; warnings: string[] } {
  const missing: string[] = [];
  const warnings: string[] = [];

  for (const key of REQUIRED_ENV_VARS) {
    if (!process.env[key]) {
      missing.push(key);
    }
  }

  // Check for recommended but optional vars
  if (!process.env["SERVER_PORT"]) {
    warnings.push("SERVER_PORT not set, using default 8888");
  }

  // Validate format of critical values
  const safeAddress = process.env["SAFE_ADDRESS"];
  if (safeAddress && !safeAddress.startsWith("0x")) {
    warnings.push("SAFE_ADDRESS should start with 0x");
  }

  const operatorKey = process.env["OPERATOR_PRIVATE_KEY"];
  if (operatorKey && !operatorKey.startsWith("0x")) {
    warnings.push("OPERATOR_PRIVATE_KEY should start with 0x");
  }

  return {
    valid: missing.length === 0,
    missing,
    warnings,
  };
}

/**
 * Print environment validation results and exit if invalid.
 */
export function ensureValidEnvironment(): void {
  const result = validateEnvironment();

  if (result.warnings.length > 0) {
    console.warn("\n⚠️  Environment Warnings:");
    for (const warning of result.warnings) {
      console.warn(`   - ${warning}`);
    }
  }

  if (!result.valid) {
    console.error("\n❌ Missing Required Environment Variables:");
    for (const key of result.missing) {
      console.error(`   - ${key}`);
    }
    console.error("\nPlease set these in secrets/.env or .env file");
    console.error("See .env.example for reference\n");
    process.exit(1);
  }

  console.log("✅ Environment validated");
}

// ============================================================================
// Load Configuration
// ============================================================================

export function loadConfig(): Config {
  return {
    // Environment
    env: getEnv("NODE_ENV", "development") as "development" | "production",

    // Blockchain
    polygonRpcUrl: requireEnv("POLYGON_RPC_URL"),
    chainId: 137,

    // User wallet
    userEoa: requireEnv("USER_EOA"),
    masterOperatorKey: requireEnv("MASTER_OPERATOR_PRIVATE_KEY"),

    // Safe wallet
    safe: {
      safeAddress: requireEnv("SAFE_ADDRESS"),
      operatorAddress: requireEnv("OPERATOR_ADDRESS"),
      operatorPrivateKey: requireEnv("OPERATOR_PRIVATE_KEY"),
      tradeRouter: requireEnv("TRADE_ROUTER_ADDRESS"),
      apiKey: requireEnv("POLYMARKET_API_KEY"),
      apiSecret: requireEnv("POLYMARKET_API_SECRET"),
      apiPassphrase: requireEnv("POLYMARKET_API_PASSPHRASE"),
    },

    // Trading parameters
    trading: {
      minTradeSize: getEnvNumber("MIN_TRADE_SIZE", 1.01),
      maxTradeSize: getEnvNumber("MAX_TRADE_SIZE", 1200),
      maxPositionPct: getEnvNumber("MAX_POSITION_PCT", 30),
      maxTotalExposure: getEnvNumber("MAX_TOTAL_EXPOSURE", 80),
      defaultSlippage: getEnvNumber("DEFAULT_SLIPPAGE", 0.5),
    },

    // Risk management
    risk: {
      maxDrawdown: getEnvNumber("MAX_DRAWDOWN", 15),
      maxDailyLoss: getEnvNumber("MAX_DAILY_LOSS", 10),
      maxConsecutiveLosses: getEnvNumber("MAX_CONSECUTIVE_LOSSES", 3),
      circuitBreakerPause: getEnvNumber("CIRCUIT_BREAKER_PAUSE", 30),
    },

    // API server
    server: {
      host: getEnv("SERVER_HOST", "0.0.0.0"),
      port: getEnvNumber("SERVER_PORT", 8888),
      corsOrigins: getEnv("CORS_ORIGINS", "*").split(","),
    },

    // Polymarket endpoints
    clobHost: "https://clob.polymarket.com",
    gammaApiHost: "https://gamma-api.polymarket.com",
    dataApiHost: "https://data-api.polymarket.com",

    // Scan settings
    // Data API limit: 20 req/s. With 4 timeframes scanned = 4 req/scan
    // 500ms = 2 scans/sec × 4 timeframes = 8 req/s (comfortable margin)
    scanIntervalMs: getEnvNumber("SCAN_INTERVAL_MS", 500),
    autoClaimIntervalMs: getEnvNumber("AUTO_CLAIM_INTERVAL_MS", 15000), // 15 seconds
    targetAssets: ["BTC", "ETH", "SOL", "XRP"],
  };
}

// Export singleton config
export const config = loadConfig();
