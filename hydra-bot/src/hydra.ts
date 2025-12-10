/**
 * HYDRA BOT - Simplified Polymarket Trading Bot
 *
 * A single-class bot that:
 * 1. Connects to Polymarket WebSocket for real-time price updates
 * 2. Uses simple MIN_CONFIDENCE / MAX_CONFIDENCE thresholds
 * 3. Executes fixed-amount trades
 *
 * Usage: npm run hydra
 */

import * as dotenv from "dotenv";
import * as path from "path";
import * as fs from "fs";
import { ethers } from "ethers";
import { ClobClient, Side, OrderType, TickSize } from "@polymarket/clob-client";
import { RelayClient, OperationType, type SafeTransaction } from "@polymarket/builder-relayer-client";
import { BuilderConfig, BuilderApiKeyCreds } from "@polymarket/builder-signing-sdk";
import { createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { polygon } from "viem/chains";
import WebSocket from "ws";

// Load .env
const envPath = path.join(__dirname, "../.env");
if (fs.existsSync(envPath)) {
  dotenv.config({ path: envPath });
}

// ==============================================================================
// Logger with EEST timestamps and file output
// ==============================================================================

class Logger {
  private logFile: string;
  private stream: fs.WriteStream;
  private csvFile: string;
  private csvStream: fs.WriteStream;
  private csvHeaderWritten: boolean = false;

  constructor() {
    const logsDir = path.join(__dirname, "../logs");
    if (!fs.existsSync(logsDir)) {
      fs.mkdirSync(logsDir, { recursive: true });
    }

    const date = new Date().toISOString().split("T")[0];
    this.logFile = path.join(logsDir, `hydra-${date}.log`);
    this.stream = fs.createWriteStream(this.logFile, { flags: "a" });

    // Phase 1: CSV trade log for structured analysis
    this.csvFile = path.join(logsDir, `trades-${date}.csv`);
    const csvExists = fs.existsSync(this.csvFile);
    this.csvStream = fs.createWriteStream(this.csvFile, { flags: "a" });
    this.csvHeaderWritten = csvExists;

    // Write CSV header if new file
    if (!csvExists) {
      this.csvStream.write("timestamp,type,market,slug,side,entryPrice,timeToCloseSeconds,reason,outcome,pnl,shares\n");
      this.csvHeaderWritten = true;
    }
  }

  private getEESTTimestamp(): string {
    const now = new Date();
    // Romania timezone (EEST in summer, EET in winter)
    const formatter = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/Bucharest",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
    const parts = formatter.formatToParts(now);
    const getPart = (type: string) => parts.find((p) => p.type === type)?.value || "";
    return `${getPart("year")}-${getPart("month")}-${getPart("day")} ${getPart("hour")}:${getPart("minute")}:${getPart("second")}`;
  }

  log(message: string): void {
    const timestamp = this.getEESTTimestamp();
    const logLine = `[${timestamp}] ${message}`;
    console.log(message);
    this.stream.write(logLine + "\n");
  }

  warn(message: string): void {
    const timestamp = this.getEESTTimestamp();
    const logLine = `[${timestamp}] WARN: ${message}`;
    console.warn(message);
    this.stream.write(logLine + "\n");
  }

  error(message: string): void {
    const timestamp = this.getEESTTimestamp();
    const logLine = `[${timestamp}] ERROR: ${message}`;
    console.error(message);
    this.stream.write(logLine + "\n");
  }

  // Phase 1: Log structured trade data to CSV
  logTrade(tradeLog: {
    timestamp: Date;
    type: "TRADE" | "SKIP" | "NEAR_MISS" | "OUTCOME";
    market: string;
    slug: string;
    side: "UP" | "DOWN";
    entryPrice: number;
    timeToCloseSeconds: number;
    reason?: string;
    outcome?: "WIN" | "LOSS";
    pnl?: number;
    shares?: number;
  }): void {
    const csvLine = [
      tradeLog.timestamp.toISOString(),
      tradeLog.type,
      tradeLog.market,
      tradeLog.slug,
      tradeLog.side,
      tradeLog.entryPrice.toFixed(4),
      tradeLog.timeToCloseSeconds.toFixed(0),
      tradeLog.reason || "",
      tradeLog.outcome || "",
      tradeLog.pnl !== undefined ? tradeLog.pnl.toFixed(2) : "",
      tradeLog.shares !== undefined ? tradeLog.shares.toFixed(2) : "",
    ].join(",");

    this.csvStream.write(csvLine + "\n");
  }

  close(): void {
    this.stream.end();
    this.csvStream.end();
  }
}

const logger = new Logger();

// ==============================================================================
// Constants
// ==============================================================================

const GAMMA_API_HOST = "https://gamma-api.polymarket.com";
const CLOB_WS_URL = "wss://ws-subscriptions-clob.polymarket.com/ws/market";
const TRADE_COOLDOWN_MS = 10000; // 10 seconds between trades (accumulation mode only)
const WS_PING_INTERVAL_MS = 10000; // Ping every 10 seconds per docs
const MARKET_REFRESH_INTERVAL_MS = 60000; // Check for new markets every 1 minute
const REDEMPTION_CHECK_INTERVAL_MS = 30000; // Check for redeemable positions every 30s
const MIN_SHARES = 5; // Polymarket minimum order size
const FAILED_SELL_COOLDOWN_MS = 10000; // 10 seconds cooldown after failed sell attempt

// CTF (Conditional Token Framework) contract for redemption status checking
const CTF_ADDRESS = "0x4d97dcd97ec945f40cf65f87097ace5ea0476045";
const CTF_ABI = [
  "function redeemPositions(address collateralToken, bytes32 parentCollectionId, bytes32 conditionId, uint256[] indexSets) external",
  "function payoutDenominator(bytes32 conditionId) view returns (uint256)",
  "function payoutNumerators(bytes32 conditionId, uint256 index) view returns (uint256)",
];
const USDC_POLYGON = "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174";

// Safe ABI for direct execution
const SAFE_ABI = [
  "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) returns (bool)",
  "function nonce() view returns (uint256)",
  "function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 _nonce) view returns (bytes32)",
];

// Polymarket Relayer for redemption (still used for RelayClient initialization)
const RELAYER_URL = "https://relayer-v2.polymarket.com/";

// NegRiskAdapter - for neg risk markets (most BTC updown markets)
const NEG_RISK_ADAPTER_ADDRESS = "0xd91E80cF2E7be2e162c6513ceD06f1dD0dA35296";

// ==============================================================================
// Types
// ==============================================================================

interface Config {
  // Wallet
  polygonRpcUrl: string;
  userEoa: string;
  masterOperatorKey: string;
  safeAddress: string;
  operatorAddress: string;

  // Polymarket CLOB API (for trading)
  apiKey: string;
  apiSecret: string;
  apiPassphrase: string;

  // Polymarket Builder API (for relayer/redemption)
  builderApiKey: string;
  builderSecret: string;
  builderPassphrase: string;

  // Markets - can include wildcards like "btc-updown-15m-*"
  marketPatterns: string[];

  // Strategy
  minConfidence: number;
  maxConfidence: number;
  tradeAmountUsd: number;
  tradeSide: "UP" | "DOWN" | "BOTH";

  // Money protection
  maxDailyLossUsd: number;

  // Late trade protection - skip ALL trades when too close to market close
  lateTradeMinutes: number;      // Minutes before close to skip trading (0 = disabled)

  // A/B Testing
  tradeAccumulation: boolean;
  maxAccumulationTrades: number; // 0 = unlimited

  // Stop-loss
  stopLossThreshold: number; // e.g., 0.50 = sell when price drops to 50%

  // Phase 2: Price stability filter
  requiredStabilitySeconds: number; // Seconds price must stay in range before trading (0 = disabled)

  // Phase 3: Higher confidence for accumulated trades
  minConfidenceAccumulation: number; // Min confidence for 2nd+ trades (0 = use minConfidence)

  // Phase 4: Stop-loss cooldown
  stopLossCooldownSeconds: number; // Seconds price must stay below threshold before selling (0 = immediate)
}

interface MarketState {
  conditionId: string;
  slug: string;
  upTokenId: string;
  downTokenId: string;
  upPrice: number;
  downPrice: number;
  tickSize: TickSize;
  negRisk: boolean;
  endDate: Date;
  lastUpdate: Date;
  lastTradeTimeUp: Date | null; // For cooldown (UP direction)
  lastTradeTimeDown: Date | null; // For cooldown (DOWN direction)
  tradeCount: number; // For accumulation limit (combined UP+DOWN)
  // Phase 2: Price stability tracking
  upPriceStableAt: Date | null;   // When UP price first entered trading range
  downPriceStableAt: Date | null; // When DOWN price first entered trading range
}

interface Position {
  conditionId: string;
  slug: string;
  side: "UP" | "DOWN";
  tokenId: string;
  shares: number;
  entryPrice: number;
  entryTime: Date;
  redeemed: boolean;
  // Phase 4: Stop-loss cooldown tracking
  stopLossTriggerTime: Date | null; // When price first dropped below threshold
}

// Phase 1: Structured trade logging for analysis
interface TradeLog {
  timestamp: Date;
  type: "TRADE" | "SKIP" | "NEAR_MISS" | "OUTCOME";
  market: string;           // btc/eth/sol/xrp extracted from slug
  slug: string;             // full slug for reference
  side: "UP" | "DOWN";
  entryPrice: number;       // price at decision time
  timeToCloseSeconds: number;  // seconds until market close
  reason?: string;          // why skipped or near miss
  outcome?: "WIN" | "LOSS"; // for OUTCOME type
  pnl?: number;             // profit/loss in USD
  shares?: number;          // number of shares
}

// ==============================================================================
// Helper Functions
// ==============================================================================

/**
 * Extract market name (btc/eth/sol/xrp) from slug
 * e.g., "btc-updown-15m-1733583600" -> "btc"
 */
function extractMarketName(slug: string): string {
  const match = slug.match(/^(btc|eth|sol|xrp)/i);
  return match ? match[1].toLowerCase() : "unknown";
}

// ==============================================================================
// HydraBot Class
// ==============================================================================

class HydraBot {
  private config: Config;
  private clobClient: ClobClient | null = null;
  private ws: WebSocket | null = null;
  private provider: ethers.JsonRpcProvider;
  private markets: Map<string, MarketState> = new Map(); // conditionId -> MarketState
  private positions: Map<string, Position> = new Map(); // conditionId-side -> Position
  private isRunning = false;
  private tradeCount = 0;
  private redemptionCount = 0;
  private totalRedeemed = 0;
  private pendingTrades: Set<string> = new Set(); // Prevent duplicate concurrent trades
  private pendingSells: Set<string> = new Set(); // Prevent duplicate concurrent sells
  private failedSellAttempts: Map<string, Date> = new Map(); // Track failed sell attempts for cooldown
  // Phase 1: Rate limit logging (log once per market/side/reason)
  private loggedNearMisses: Set<string> = new Set(); // conditionId-side
  private loggedStabilityWaits: Set<string> = new Set(); // conditionId-side
  private pingInterval: NodeJS.Timeout | null = null;
  private marketRefreshInterval: NodeJS.Timeout | null = null;
  private redemptionInterval: NodeJS.Timeout | null = null;
  private reconnectAttempts = 0;
  private maxReconnectAttempts = 10;
  private ctf: ethers.Contract | null = null;
  private operatorWallet: ethers.Wallet | null = null;
  private relayClient: RelayClient | null = null;
  private operatorPrivateKey: string = "";

  // Money protection state
  private dailyLossUsd = 0;
  private tradingHalted = false;
  private sessionStartBalance = 0;

  constructor() {
    this.config = this.loadConfig();
    this.validateConfig();
    this.provider = new ethers.JsonRpcProvider(this.config.polygonRpcUrl);
  }

  // ==============================================================================
  // Configuration
  // ==============================================================================

  private loadConfig(): Config {
    const getEnv = (key: string, defaultValue = ""): string => {
      return process.env[key] || defaultValue;
    };

    // Support patterns like "btc-updown-15m-*" or exact condition IDs
    const marketPatternsRaw = getEnv("MARKET_PATTERNS", getEnv("MARKET_IDS", ""));
    const marketPatterns = marketPatternsRaw
      .split(",")
      .map((p) => p.trim())
      .filter((p) => p.length > 0);

    const tradeSide = getEnv("TRADE_SIDE", "BOTH").toUpperCase() as
      | "UP"
      | "DOWN"
      | "BOTH";

    return {
      polygonRpcUrl: getEnv(
        "POLYGON_RPC_URL",
        "https://polygon-mainnet.g.alchemy.com/v2/demo"
      ),
      userEoa: getEnv("USER_EOA"),
      masterOperatorKey: getEnv("MASTER_OPERATOR_PRIVATE_KEY"),
      safeAddress: getEnv("SAFE_ADDRESS"),
      operatorAddress: getEnv("OPERATOR_ADDRESS"),
      apiKey: getEnv("POLYMARKET_API_KEY"),
      apiSecret: getEnv("POLYMARKET_API_SECRET"),
      apiPassphrase: getEnv("POLYMARKET_API_PASSPHRASE"),
      builderApiKey: getEnv("BUILDER_API_KEY"),
      builderSecret: getEnv("BUILDER_SECRET"),
      builderPassphrase: getEnv("BUILDER_PASSPHRASE"),
      marketPatterns,
      minConfidence: parseFloat(getEnv("MIN_CONFIDENCE", "0.91")),
      maxConfidence: parseFloat(getEnv("MAX_CONFIDENCE", "0.99")),
      tradeAmountUsd: parseFloat(getEnv("TRADE_AMOUNT_USD", "50")),
      tradeSide,
      // Money protection
      maxDailyLossUsd: parseFloat(getEnv("MAX_DAILY_LOSS_USD", "100")),
      // Late trade protection (0 = disabled, otherwise skip trades when <= X minutes remain)
      lateTradeMinutes: parseFloat(getEnv("LATE_TRADE_MINUTES", "5")),
      // A/B Testing
      tradeAccumulation: getEnv("TRADE_ACCUMULATION", "false").toLowerCase() === "true",
      maxAccumulationTrades: parseInt(getEnv("MAX_ACCUMULATION_TRADES", "0"), 10),
      // Stop-loss
      stopLossThreshold: parseFloat(getEnv("STOP_LOSS_THRESHOLD", "0.50")),
      // Phase 2: Price stability filter (0 = disabled)
      requiredStabilitySeconds: parseInt(getEnv("REQUIRED_STABILITY_SECONDS", "30"), 10),
      // Phase 3: Higher confidence for accumulated trades (0 = use minConfidence)
      minConfidenceAccumulation: parseFloat(getEnv("MIN_CONFIDENCE_ACCUMULATION", "0")),
      // Phase 4: Stop-loss cooldown (0 = immediate sell)
      stopLossCooldownSeconds: parseInt(getEnv("STOP_LOSS_COOLDOWN_SECONDS", "5"), 10),
    };
  }

  private validateConfig(): void {
    const errors: string[] = [];

    // Required wallet fields
    if (!this.config.userEoa) errors.push("USER_EOA is required");
    if (!this.config.masterOperatorKey)
      errors.push("MASTER_OPERATOR_PRIVATE_KEY is required");
    if (!this.config.safeAddress) errors.push("SAFE_ADDRESS is required");

    // Required API fields
    if (!this.config.apiKey) errors.push("POLYMARKET_API_KEY is required");
    if (!this.config.apiSecret) errors.push("POLYMARKET_API_SECRET is required");
    if (!this.config.apiPassphrase)
      errors.push("POLYMARKET_API_PASSPHRASE is required");

    // Validate confidence range
    if (this.config.minConfidence >= this.config.maxConfidence) {
      errors.push(
        `MIN_CONFIDENCE (${this.config.minConfidence}) must be less than MAX_CONFIDENCE (${this.config.maxConfidence})`
      );
    }
    if (this.config.minConfidence < 0 || this.config.minConfidence > 1) {
      errors.push("MIN_CONFIDENCE must be between 0 and 1");
    }
    if (this.config.maxConfidence < 0 || this.config.maxConfidence > 1) {
      errors.push("MAX_CONFIDENCE must be between 0 and 1");
    }

    // Validate stop-loss threshold
    if (this.config.stopLossThreshold < 0 || this.config.stopLossThreshold > 1) {
      errors.push("STOP_LOSS_THRESHOLD must be between 0 and 1");
    }

    // Validate trade amount - Polymarket minimum is 5 shares
    // At MAX_CONFIDENCE price, we need: 5 * maxConfidence = minimum USD
    const minTradeAmount = 5 * this.config.maxConfidence;
    if (this.config.tradeAmountUsd <= 0) {
      errors.push("TRADE_AMOUNT_USD must be positive");
    }
    if (this.config.tradeAmountUsd < minTradeAmount) {
      errors.push(
        `TRADE_AMOUNT_USD must be at least $${minTradeAmount.toFixed(2)} ` +
          `(5 shares × ${(this.config.maxConfidence * 100).toFixed(0)}% max price)`
      );
    }

    // Markets
    if (this.config.marketPatterns.length === 0) {
      logger.warn("WARNING: No MARKET_PATTERNS configured. Bot will not trade.");
    }

    if (errors.length > 0) {
      logger.error("Configuration errors:");
      errors.forEach((e) => logger.error(`  - ${e}`));
      throw new Error("Invalid configuration. Fix errors and restart.");
    }
  }

  // ==============================================================================
  // CLOB Client Initialization
  // ==============================================================================

  private deriveOperatorKey(masterKey: string, userEOA: string): string {
    const normalizedAddress = ethers.getAddress(userEOA);
    return ethers.solidityPackedKeccak256(
      ["string", "address"],
      [masterKey, normalizedAddress]
    );
  }

  private createV5CompatibleWallet(wallet: ethers.Wallet): any {
    return new Proxy(wallet, {
      get(target: any, prop: string) {
        if (prop === "_signTypedData") {
          return async (domain: any, types: any, value: any) => {
            return target.signTypedData(domain, types, value);
          };
        }
        return target[prop];
      },
    });
  }

  private async initClobClient(): Promise<void> {
    logger.log("Initializing CLOB client...");

    this.operatorPrivateKey = this.deriveOperatorKey(
      this.config.masterOperatorKey,
      this.config.userEoa
    );

    const wallet = new ethers.Wallet(this.operatorPrivateKey);
    const v5Wallet = this.createV5CompatibleWallet(wallet);

    this.clobClient = new ClobClient(
      "https://clob.polymarket.com",
      137, // Polygon mainnet
      v5Wallet,
      {
        key: this.config.apiKey,
        secret: this.config.apiSecret,
        passphrase: this.config.apiPassphrase,
      },
      2, // SignatureType.POLY_GNOSIS_SAFE
      this.config.safeAddress
    );

    // Initialize wallet and CTF for redemption checking
    this.operatorWallet = new ethers.Wallet(this.operatorPrivateKey, this.provider);
    this.ctf = new ethers.Contract(
      CTF_ADDRESS,
      CTF_ABI,
      this.operatorWallet
    );

    // Initialize RelayClient for automatic redemption (if Builder credentials available)
    if (this.config.builderApiKey && this.config.builderSecret && this.config.builderPassphrase) {
      logger.log("  Initializing Relayer client for auto-redemption...");

      const viemAccount = privateKeyToAccount(this.operatorPrivateKey as `0x${string}`);
      const viemWalletClient = createWalletClient({
        account: viemAccount,
        chain: polygon,
        transport: http(this.config.polygonRpcUrl),
      });

      const builderCreds: BuilderApiKeyCreds = {
        key: this.config.builderApiKey,
        secret: this.config.builderSecret,
        passphrase: this.config.builderPassphrase,
      };
      const builderConfig = new BuilderConfig({ localBuilderCreds: builderCreds });

      this.relayClient = new RelayClient(RELAYER_URL, 137, viemWalletClient, builderConfig);
      logger.log("  Relayer client initialized.");
    } else {
      logger.log("  WARNING: Builder credentials not found. Auto-redemption disabled.");
      logger.log("  Add BUILDER_API_KEY, BUILDER_SECRET, BUILDER_PASSPHRASE to enable.");
    }

    logger.log(`  Safe Address: ${this.config.safeAddress}`);
    logger.log(`  Operator Address: ${this.config.operatorAddress}`);
    logger.log("  CLOB client initialized.");
  }

  // ==============================================================================
  // Market Data Fetching
  // ==============================================================================

  /**
   * Search Gamma API for markets matching a slug pattern.
   * Pattern can be exact slug or wildcard like "btc-updown-15m-*"
   *
   * For wildcard patterns with timestamps (e.g., btc-updown-15m-*),
   * generates possible timestamps and queries each slug directly.
   */
  private async searchMarketsByPattern(pattern: string): Promise<MarketState[]> {
    const results: MarketState[] = [];

    try {
      const isWildcard = pattern.endsWith("*");

      if (!isWildcard) {
        // Exact slug - query directly
        const market = await this.fetchMarketBySlug(pattern);
        if (market) results.push(market);
        return results;
      }

      const searchPrefix = pattern.slice(0, -1).toLowerCase(); // Remove *

      // Detect interval from pattern (e.g., "15m", "1h", "4h", "daily")
      const intervalMatch = searchPrefix.match(/(\d+)(m|h)|daily/i);
      let intervalSeconds = 900; // Default 15 minutes

      if (intervalMatch) {
        if (searchPrefix.includes("daily")) {
          intervalSeconds = 86400; // 24 hours
        } else {
          const num = parseInt(intervalMatch[1] || "15");
          const unit = intervalMatch[2]?.toLowerCase() || "m";
          intervalSeconds = unit === "h" ? num * 3600 : num * 60;
        }
      }

      logger.log(`    Pattern: ${pattern} (interval: ${intervalSeconds}s)`);

      // Generate timestamps: look at past 2, current, and next 5 slots
      const now = Math.floor(Date.now() / 1000);
      const currentSlot = Math.floor(now / intervalSeconds) * intervalSeconds;

      const timestamps: number[] = [];
      for (let i = -2; i <= 5; i++) {
        timestamps.push(currentSlot + i * intervalSeconds);
      }

      logger.log(`    Checking ${timestamps.length} timestamp slots...`);

      // Query each possible slug in parallel
      const queries = timestamps.map(async (ts) => {
        const slug = `${searchPrefix}${ts}`;
        const market = await this.fetchMarketBySlug(slug);
        return market;
      });

      const markets = await Promise.all(queries);

      let foundCount = 0;
      for (const market of markets) {
        if (market) {
          results.push(market);
          foundCount++;
        }
      }
      logger.log(`    Found ${foundCount} markets`);

    } catch (error: any) {
      logger.error(`  Error searching markets: ${error.message}`);
    }

    return results;
  }

  /**
   * Fetch a single market by exact slug from Gamma API
   */
  private async fetchMarketBySlug(slug: string): Promise<MarketState | null> {
    try {
      const url = `${GAMMA_API_HOST}/markets?slug=${encodeURIComponent(slug)}`;
      const response = await fetch(url);
      const markets = await response.json();

      if (!Array.isArray(markets) || markets.length === 0) {
        return null;
      }

      const market = markets[0];

      // Skip closed markets
      if (market.closed) {
        return null;
      }

      // Must have token IDs
      if (!market.clobTokenIds) {
        return null;
      }

      return this.parseMarketData(market);
    } catch {
      return null;
    }
  }

  /**
   * Parse market data from Gamma API response into MarketState
   */
  private parseMarketData(market: any): MarketState | null {
    try {
      // API returns conditionId (camelCase), not condition_id
      const conditionId = market.conditionId || market.condition_id;
      if (!conditionId) return null;

      // Parse token IDs
      let tokenIds: string[] = [];
      if (market.clobTokenIds) {
        if (typeof market.clobTokenIds === "string") {
          try {
            const parsed = JSON.parse(market.clobTokenIds);
            tokenIds = Array.isArray(parsed) ? parsed : [parsed];
          } catch {
            tokenIds = market.clobTokenIds.split(",").map((t: string) => t.trim());
          }
        } else if (Array.isArray(market.clobTokenIds)) {
          tokenIds = market.clobTokenIds;
        }
      }

      // Parse prices
      let upPrice = 0.5;
      let downPrice = 0.5;
      if (market.outcomePrices) {
        if (typeof market.outcomePrices === "string") {
          const prices = JSON.parse(market.outcomePrices);
          upPrice = parseFloat(prices[0]) || 0.5;
          downPrice = parseFloat(prices[1]) || 0.5;
        } else {
          upPrice = parseFloat(market.outcomePrices[0]) || 0.5;
          downPrice = parseFloat(market.outcomePrices[1]) || 0.5;
        }
      }

      // Validate tickSize is one of the allowed values
      const validTickSizes: TickSize[] = ["0.1", "0.01", "0.001", "0.0001"];
      const rawTickSize = market.minimumTickSize || "0.01";
      const tickSize: TickSize = validTickSizes.includes(rawTickSize) ? rawTickSize : "0.01";

      return {
        conditionId,
        slug: market.slug || "",
        upTokenId: tokenIds[0] || "",
        downTokenId: tokenIds[1] || "",
        upPrice,
        downPrice,
        tickSize,
        negRisk: market.negRisk || false,
        endDate: market.endDate ? new Date(market.endDate) : new Date(Date.now() + 3600000),
        lastUpdate: new Date(),
        lastTradeTimeUp: null,
        lastTradeTimeDown: null,
        tradeCount: 0,
        // Phase 2: Price stability tracking
        upPriceStableAt: null,
        downPriceStableAt: null,
      };
    } catch (error: any) {
      logger.error(`  Error parsing market: ${error.message}`);
      return null;
    }
  }

  private async loadMarkets(): Promise<void> {
    logger.log("\nDiscovering markets matching patterns...");

    for (const pattern of this.config.marketPatterns) {
      logger.log(`  Searching: ${pattern}`);
      const foundMarkets = await this.searchMarketsByPattern(pattern);
      logger.log(`    Found ${foundMarkets.length} markets`);

      for (const market of foundMarkets) {
        if (!this.markets.has(market.conditionId)) {
          this.markets.set(market.conditionId, market);
        }
      }
    }

    logger.log(`\nTotal markets to track: ${this.markets.size}`);

    // List discovered markets
    if (this.markets.size > 0) {
      logger.log("Markets:");
      for (const [conditionId, state] of this.markets) {
        logger.log(`  - ${conditionId.slice(0, 30)}...`);
        logger.log(`    UP:   ${state.upTokenId.slice(0, 30)}...`);
        logger.log(`    DOWN: ${state.downTokenId.slice(0, 30)}...`);
      }
    }
  }

  // ==============================================================================
  // WebSocket Connection (CLOB Market Channel)
  // ==============================================================================

  private getSubscribedAssetIds(): string[] {
    const assetIds: string[] = [];
    for (const state of this.markets.values()) {
      if (state.upTokenId) assetIds.push(state.upTokenId);
      if (state.downTokenId) assetIds.push(state.downTokenId);
    }
    return assetIds;
  }

  private initWebSocket(): void {
    logger.log("\nInitializing CLOB WebSocket connection...");
    logger.log(`  URL: ${CLOB_WS_URL}`);

    const assetIds = this.getSubscribedAssetIds();

    if (assetIds.length === 0) {
      logger.warn("  No asset IDs to subscribe. Skipping WebSocket connection.");
      logger.warn("  Will retry when markets are discovered...");
      return;
    }

    this.ws = new WebSocket(CLOB_WS_URL);

    this.ws.on("open", () => {
      logger.log("  WebSocket connected!");
      this.reconnectAttempts = 0;

      // Subscribe to discovered market asset IDs
      const subscribeMsg = {
        assets_ids: assetIds,
        type: "market",
      };

      logger.log(`  Subscribing to ${assetIds.length} asset IDs...`);
      this.ws?.send(JSON.stringify(subscribeMsg));

      // Start ping interval (every 10 seconds per docs)
      this.startPingInterval();
    });

    this.ws.on("message", (data: WebSocket.Data) => {
      try {
        const message = data.toString();

        // Handle PONG response
        if (message === "PONG") {
          return;
        }

        const parsed = JSON.parse(message);
        this.handleWebSocketMessage(parsed);
      } catch {
        // Ignore parse errors for non-JSON messages
      }
    });

    this.ws.on("close", (code: number, reason: Buffer) => {
      const reasonStr = reason.toString() || "none";
      logger.log(`  WebSocket closed. Code: ${code}, Reason: ${reasonStr}`);

      this.stopPingInterval();

      if (!this.isRunning) return;

      // Reconnect with exponential backoff
      if (this.reconnectAttempts < this.maxReconnectAttempts) {
        this.reconnectAttempts++;
        const delay = Math.min(5000 * Math.pow(1.5, this.reconnectAttempts - 1), 60000);
        logger.log(`  Reconnecting in ${(delay / 1000).toFixed(1)}s (attempt ${this.reconnectAttempts}/${this.maxReconnectAttempts})`);
        setTimeout(() => this.initWebSocket(), delay);
      } else {
        logger.error("  Max reconnection attempts reached. Stopping.");
        this.stop();
      }
    });

    this.ws.on("error", (error: Error) => {
      logger.error(`  WebSocket error: ${error.message}`);
    });
  }

  private startPingInterval(): void {
    this.stopPingInterval();
    // Send PING every 10 seconds per docs
    this.pingInterval = setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.ws.send("PING");
      }
    }, WS_PING_INTERVAL_MS);
  }

  private stopPingInterval(): void {
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
      this.pingInterval = null;
    }
  }

  // ==============================================================================
  // Market Refresh Loop
  // ==============================================================================

  private startMarketRefreshLoop(): void {
    logger.log(`\n  Market refresh interval: ${MARKET_REFRESH_INTERVAL_MS / 1000}s`);

    this.marketRefreshInterval = setInterval(async () => {
      await this.checkForNewMarkets();
    }, MARKET_REFRESH_INTERVAL_MS);
  }

  private stopMarketRefreshLoop(): void {
    if (this.marketRefreshInterval) {
      clearInterval(this.marketRefreshInterval);
      this.marketRefreshInterval = null;
    }
  }

  private async checkForNewMarkets(): Promise<void> {
    const previousCount = this.markets.size;
    const previousAssetIds = new Set(this.getSubscribedAssetIds());

    // Re-fetch markets matching our patterns
    for (const pattern of this.config.marketPatterns) {
      const foundMarkets = await this.searchMarketsByPattern(pattern);

      for (const market of foundMarkets) {
        if (!this.markets.has(market.conditionId)) {
          this.markets.set(market.conditionId, market);
          logger.log(`\n>>> NEW MARKET DISCOVERED: ${market.conditionId.slice(0, 20)}...`);
        }
      }
    }

    // Check if we have new asset IDs to subscribe to
    const currentAssetIds = this.getSubscribedAssetIds();
    const hasNewAssets = currentAssetIds.some((id) => !previousAssetIds.has(id));

    if (hasNewAssets) {
      logger.log(`\n  New markets found! Reconnecting WebSocket...`);
      logger.log(`  Markets: ${previousCount} -> ${this.markets.size}`);
      this.reconnectWebSocket();
    }

    // If we had no markets before but now we do, connect
    if (previousCount === 0 && this.markets.size > 0 && !this.ws) {
      logger.log(`\n  Markets discovered! Connecting WebSocket...`);
      this.initWebSocket();
    }
  }

  private reconnectWebSocket(): void {
    // Close existing connection
    this.stopPingInterval();
    if (this.ws) {
      this.ws.removeAllListeners();
      this.ws.close();
      this.ws = null;
    }

    // Reconnect with new asset IDs
    this.initWebSocket();
  }

  private handleWebSocketMessage(message: any): void {
    try {
      const eventType = message.event_type;
      const conditionId = message.market; // condition_id is called "market" in WS messages

      // Skip if no condition ID or not tracking this market
      if (!conditionId || !this.markets.has(conditionId)) return;

      switch (eventType) {
        case "book":
          this.handleBookMessage(message);
          break;
        case "price_change":
          this.handlePriceChangeMessage(message);
          break;
        case "last_trade_price":
          this.handleLastTradePriceMessage(message);
          break;
        default:
          break;
      }
    } catch {
      // Ignore message handling errors silently
    }
  }

  // Helper to find market state by token ID
  private findMarketByTokenId(tokenId: string): MarketState | undefined {
    for (const state of this.markets.values()) {
      if (state.upTokenId === tokenId || state.downTokenId === tokenId) {
        return state;
      }
    }
    return undefined;
  }

  /**
   * Phase 2: Update price stability tracking
   * Tracks when price first enters the trading range for stability filtering
   */
  private updatePriceStability(state: MarketState): void {
    const { minConfidence, maxConfidence } = this.config;

    // Check if UP price is in trading range
    const upInRange = state.upPrice >= minConfidence && state.upPrice <= maxConfidence;
    if (upInRange) {
      // If just entered range, record the timestamp
      if (state.upPriceStableAt === null) {
        state.upPriceStableAt = new Date();
      }
    } else {
      // Left range, reset stability tracker
      state.upPriceStableAt = null;
    }

    // Check if DOWN price is in trading range
    const downInRange = state.downPrice >= minConfidence && state.downPrice <= maxConfidence;
    if (downInRange) {
      if (state.downPriceStableAt === null) {
        state.downPriceStableAt = new Date();
      }
    } else {
      state.downPriceStableAt = null;
    }
  }

  /**
   * Handle "book" message - full orderbook snapshot
   * Emitted on subscription or when trades affect the book
   */
  private handleBookMessage(message: any): void {
    const { asset_id, bids, asks } = message;

    const state = this.findMarketByTokenId(asset_id);
    if (!state) return;

    // Skip if orderbook is empty - don't update price with invalid data
    const hasBids = bids && bids.length > 0;
    const hasAsks = asks && asks.length > 0;
    if (!hasBids && !hasAsks) {
      return; // No valid price data
    }

    // Get best bid/ask prices - require BOTH sides for valid price
    if (!hasBids || !hasAsks) {
      return; // Need both bid and ask for reliable price
    }

    const bestBid = parseFloat(bids[0].price);
    const bestAsk = parseFloat(asks[0].price);
    const midPrice = (bestBid + bestAsk) / 2;

    // Skip suspicious prices around 0.5 (likely invalid data)
    if (midPrice >= 0.45 && midPrice <= 0.55) {
      return;
    }

    // Update state based on which token
    if (asset_id === state.upTokenId) {
      state.upPrice = midPrice;
      state.downPrice = 1 - midPrice;
    } else if (asset_id === state.downTokenId) {
      state.downPrice = midPrice;
      state.upPrice = 1 - midPrice;
    }
    state.lastUpdate = new Date();

    // Phase 2: Update price stability tracking
    this.updatePriceStability(state);

    // Check stop-loss first (protect existing positions)
    this.checkStopLoss(state);
    // Then check for new buy opportunities
    this.checkTradingOpportunity(state);
  }

  /**
   * Handle "price_change" message - order placed/cancelled
   * New format: { market, price_changes: [...], timestamp, event_type }
   */
  private handlePriceChangeMessage(message: any): void {
    const { price_changes } = message;
    if (!price_changes || !Array.isArray(price_changes)) return;

    for (const change of price_changes) {
      const { asset_id, best_bid, best_ask } = change;
      if (!asset_id) continue;

      const state = this.findMarketByTokenId(asset_id);
      if (!state) continue;

      // Require BOTH bid and ask for reliable price
      if (!best_bid || !best_ask) {
        continue; // Need both for valid price
      }

      const bid = parseFloat(best_bid);
      const ask = parseFloat(best_ask);
      const midPrice = (bid + ask) / 2;

      // Skip suspicious prices around 0.5 (likely invalid data)
      if (midPrice >= 0.45 && midPrice <= 0.55) {
        continue;
      }

      if (asset_id === state.upTokenId) {
        state.upPrice = midPrice;
        state.downPrice = 1 - state.upPrice;
      } else if (asset_id === state.downTokenId) {
        state.downPrice = midPrice;
        state.upPrice = 1 - state.downPrice;
      }
      state.lastUpdate = new Date();

      // Phase 2: Update price stability tracking
      this.updatePriceStability(state);

      // Check stop-loss first (protect existing positions)
      this.checkStopLoss(state);
      // Then check for new buy opportunities
      this.checkTradingOpportunity(state);
    }
  }

  /**
   * Handle "last_trade_price" message - maker/taker orders matched
   */
  private handleLastTradePriceMessage(message: any): void {
    const { asset_id, price } = message;
    if (!asset_id || price === undefined) return;

    const priceNum = parseFloat(price);
    const state = this.findMarketByTokenId(asset_id);
    if (!state) return;

    // Skip suspicious prices around 0.5 (likely invalid data)
    if (priceNum >= 0.45 && priceNum <= 0.55) {
      return;
    }

    if (asset_id === state.upTokenId) {
      state.upPrice = priceNum;
      state.downPrice = 1 - priceNum;
    } else if (asset_id === state.downTokenId) {
      state.downPrice = priceNum;
      state.upPrice = 1 - priceNum;
    }
    state.lastUpdate = new Date();

    // Phase 2: Update price stability tracking
    this.updatePriceStability(state);

    // Check stop-loss first (protect existing positions)
    this.checkStopLoss(state);
    // Then check for new buy opportunities
    this.checkTradingOpportunity(state);
  }

  // ==============================================================================
  // Trading Logic
  // ==============================================================================

  private checkTradingOpportunity(state: MarketState): void {
    const { minConfidence, maxConfidence, tradeSide, lateTradeMinutes, minConfidenceAccumulation } = this.config;

    // Circuit breaker check
    if (this.tradingHalted) {
      return;
    }

    // Phase 3: Use higher confidence threshold for accumulated trades
    // First trade uses minConfidence, subsequent trades use minConfidenceAccumulation (if set)
    const effectiveMinConfidence = (state.tradeCount > 0 && minConfidenceAccumulation > 0)
      ? minConfidenceAccumulation
      : minConfidence;

    // Calculate time remaining until market close
    const now = Date.now();
    const timeRemainingMs = state.endDate.getTime() - now;
    const timeRemainingMinutes = timeRemainingMs / (1000 * 60);
    const timeRemainingSeconds = timeRemainingMs / 1000;

    // ONLY trade when close to market end (within lateTradeMinutes)
    // This ensures we wait for more certainty before entering
    if (timeRemainingMinutes <= 0 || timeRemainingMinutes > lateTradeMinutes) {
      return; // Too early or market ended - don't trade
    }

    // Phase 1: Track near misses (price close to but below threshold)
    // Only log ONCE per market/side to avoid flooding
    const nearMissThreshold = 0.02; // 2% below threshold
    const upNearMiss = state.upPrice >= (effectiveMinConfidence - nearMissThreshold) && state.upPrice < effectiveMinConfidence;
    const downNearMiss = state.downPrice >= (effectiveMinConfidence - nearMissThreshold) && state.downPrice < effectiveMinConfidence;

    const upNearMissKey = `${state.conditionId}-UP-nearmiss`;
    const downNearMissKey = `${state.conditionId}-DOWN-nearmiss`;

    if (upNearMiss && (tradeSide === "UP" || tradeSide === "BOTH")) {
      if (!this.loggedNearMisses.has(upNearMissKey)) {
        this.loggedNearMisses.add(upNearMissKey);
        logger.logTrade({
          timestamp: new Date(),
          type: "NEAR_MISS",
          market: extractMarketName(state.slug),
          slug: state.slug,
          side: "UP",
          entryPrice: state.upPrice,
          timeToCloseSeconds: timeRemainingSeconds,
          reason: `Price ${(state.upPrice * 100).toFixed(1)}% below threshold ${(effectiveMinConfidence * 100).toFixed(0)}%`,
        });
      }
    } else {
      // Price left near-miss range, allow logging again if it returns
      this.loggedNearMisses.delete(upNearMissKey);
    }

    if (downNearMiss && (tradeSide === "DOWN" || tradeSide === "BOTH")) {
      if (!this.loggedNearMisses.has(downNearMissKey)) {
        this.loggedNearMisses.add(downNearMissKey);
        logger.logTrade({
          timestamp: new Date(),
          type: "NEAR_MISS",
          market: extractMarketName(state.slug),
          slug: state.slug,
          side: "DOWN",
          entryPrice: state.downPrice,
          timeToCloseSeconds: timeRemainingSeconds,
          reason: `Price ${(state.downPrice * 100).toFixed(1)}% below threshold ${(effectiveMinConfidence * 100).toFixed(0)}%`,
        });
      }
    } else {
      this.loggedNearMisses.delete(downNearMissKey);
    }

    // Check which sides are in trading range (using effective threshold for accumulation)
    const upInRange = state.upPrice >= effectiveMinConfidence && state.upPrice <= maxConfidence && state.upTokenId;
    const downInRange = state.downPrice >= effectiveMinConfidence && state.downPrice <= maxConfidence && state.downTokenId;

    // Phase 2: Check price stability (if enabled)
    const requiredStabilityMs = this.config.requiredStabilitySeconds * 1000;
    let upStable = true;
    let downStable = true;

    if (requiredStabilityMs > 0) {
      const upStabilityKey = `${state.conditionId}-UP-stability`;
      const downStabilityKey = `${state.conditionId}-DOWN-stability`;

      // Check if UP price has been stable long enough
      if (upInRange && state.upPriceStableAt) {
        const stableForMs = now - state.upPriceStableAt.getTime();
        upStable = stableForMs >= requiredStabilityMs;
        if (!upStable && (tradeSide === "UP" || tradeSide === "BOTH")) {
          // Log ONCE when entering stability wait
          if (!this.loggedStabilityWaits.has(upStabilityKey)) {
            this.loggedStabilityWaits.add(upStabilityKey);
            logger.logTrade({
              timestamp: new Date(),
              type: "SKIP",
              market: extractMarketName(state.slug),
              slug: state.slug,
              side: "UP",
              entryPrice: state.upPrice,
              timeToCloseSeconds: timeRemainingSeconds,
              reason: `Waiting for stability: ${this.config.requiredStabilitySeconds}s required`,
            });
          }
        } else if (upStable) {
          // Became stable, clear the flag so we can log again if price leaves/re-enters
          this.loggedStabilityWaits.delete(upStabilityKey);
        }
      } else {
        // Not in range, clear stability tracking
        this.loggedStabilityWaits.delete(upStabilityKey);
      }

      // Check if DOWN price has been stable long enough
      if (downInRange && state.downPriceStableAt) {
        const stableForMs = now - state.downPriceStableAt.getTime();
        downStable = stableForMs >= requiredStabilityMs;
        if (!downStable && (tradeSide === "DOWN" || tradeSide === "BOTH")) {
          if (!this.loggedStabilityWaits.has(downStabilityKey)) {
            this.loggedStabilityWaits.add(downStabilityKey);
            logger.logTrade({
              timestamp: new Date(),
              type: "SKIP",
              market: extractMarketName(state.slug),
              slug: state.slug,
              side: "DOWN",
              entryPrice: state.downPrice,
              timeToCloseSeconds: timeRemainingSeconds,
              reason: `Waiting for stability: ${this.config.requiredStabilitySeconds}s required`,
            });
          }
        } else if (downStable) {
          this.loggedStabilityWaits.delete(downStabilityKey);
        }
      } else {
        this.loggedStabilityWaits.delete(downStabilityKey);
      }
    }

    const canTradeUp = (tradeSide === "UP" || tradeSide === "BOTH") && upInRange && upStable;
    const canTradeDown = (tradeSide === "DOWN" || tradeSide === "BOTH") && downInRange && downStable;

    // If both sides in range, pick the higher confidence
    if (canTradeUp && canTradeDown) {
      const bestSide = state.upPrice >= state.downPrice ? "UP" : "DOWN";
      if (this.canTradeDirection(state, bestSide)) {
        this.tryExecuteTrade(state, bestSide);
      }
      return;
    }

    // Trade whichever side is in range
    if (canTradeUp && this.canTradeDirection(state, "UP")) {
      this.tryExecuteTrade(state, "UP");
      return;
    }

    if (canTradeDown && this.canTradeDirection(state, "DOWN")) {
      this.tryExecuteTrade(state, "DOWN");
    }
  }

  /**
   * Check if we can trade this direction based on A/B mode
   */
  private canTradeDirection(state: MarketState, side: "UP" | "DOWN"): boolean {
    const positionKey = `${state.conditionId}-${side}`;

    if (this.config.tradeAccumulation) {
      // ACCUMULATION MODE: 10s cooldown between trades on SAME market+direction

      // Check accumulation limit (0 = unlimited)
      if (this.config.maxAccumulationTrades > 0 && state.tradeCount >= this.config.maxAccumulationTrades) {
        return false; // Reached max trades for this market
      }

      const lastTradeTime = side === "UP" ? state.lastTradeTimeUp : state.lastTradeTimeDown;
      if (lastTradeTime) {
        const elapsed = Date.now() - lastTradeTime.getTime();
        if (elapsed < TRADE_COOLDOWN_MS) {
          return false; // Still in cooldown
        }
      }
      return true; // Can trade (accumulate more)
    } else {
      // SINGLE-TRADE MODE: One trade per market per direction, NO cooldown
      if (this.positions.has(positionKey)) {
        return false; // Already have position
      }
      return true; // Can trade (no cooldown between different markets)
    }
  }

  // ==============================================================================
  // Stop-Loss Logic
  // ==============================================================================

  private checkStopLoss(state: MarketState): void {
    // Skip if trading is halted
    if (this.tradingHalted) {
      return;
    }

    // Skip if market has ended - let redemption handle it instead
    const now = Date.now();
    if (state.endDate.getTime() <= now) {
      return;
    }

    // Skip if price is suspiciously close to 0.5 (likely invalid/default data)
    // In high-confidence markets (90%+), prices rarely drop to 50% legitimately
    // Use a wider range to catch any suspicious middle-ground prices
    const isSuspiciousPrice = (price: number) => price >= 0.45 && price <= 0.55;

    // Phase 4: Calculate cooldown in milliseconds
    const cooldownMs = this.config.stopLossCooldownSeconds * 1000;

    // Check UP position
    const upPositionKey = `${state.conditionId}-UP`;
    const upPosition = this.positions.get(upPositionKey);
    if (upPosition && !upPosition.redeemed) {
      if (state.upPrice <= this.config.stopLossThreshold) {
        // Skip if price is suspicious 0.5 (likely bad data)
        if (isSuspiciousPrice(state.upPrice)) {
          logger.log(`>>> STOP-LOSS SKIPPED (suspicious 50% price): ${state.slug}`);
          return;
        }

        // Phase 4: Apply cooldown before selling
        if (cooldownMs > 0) {
          if (!upPosition.stopLossTriggerTime) {
            // First time dropping below threshold - start cooldown timer
            upPosition.stopLossTriggerTime = new Date();
            logger.log(`>>> STOP-LOSS COOLDOWN STARTED: ${state.slug} UP @ ${(state.upPrice * 100).toFixed(1)}%`);
            return; // Don't sell yet
          }

          const elapsedMs = now - upPosition.stopLossTriggerTime.getTime();
          if (elapsedMs < cooldownMs) {
            return; // Still in cooldown, don't sell yet
          }
          // Cooldown elapsed, proceed to sell
        }

        // Check if we recently failed to sell this position
        const lastFailedAttempt = this.failedSellAttempts.get(upPositionKey);
        if (lastFailedAttempt && (now - lastFailedAttempt.getTime()) < FAILED_SELL_COOLDOWN_MS) {
          return; // Still in cooldown from failed attempt
        }
        this.tryExecuteSell(upPosition, state, state.upPrice);
      } else {
        // Price recovered above threshold - reset cooldown timer
        if (upPosition.stopLossTriggerTime) {
          logger.log(`>>> STOP-LOSS COOLDOWN RESET: ${state.slug} UP recovered to ${(state.upPrice * 100).toFixed(1)}%`);
          upPosition.stopLossTriggerTime = null;
        }
      }
    }

    // Check DOWN position
    const downPositionKey = `${state.conditionId}-DOWN`;
    const downPosition = this.positions.get(downPositionKey);
    if (downPosition && !downPosition.redeemed) {
      if (state.downPrice <= this.config.stopLossThreshold) {
        // Skip if price is suspicious 0.5 (likely bad data)
        if (isSuspiciousPrice(state.downPrice)) {
          logger.log(`>>> STOP-LOSS SKIPPED (suspicious 50% price): ${state.slug}`);
          return;
        }

        // Phase 4: Apply cooldown before selling
        if (cooldownMs > 0) {
          if (!downPosition.stopLossTriggerTime) {
            // First time dropping below threshold - start cooldown timer
            downPosition.stopLossTriggerTime = new Date();
            logger.log(`>>> STOP-LOSS COOLDOWN STARTED: ${state.slug} DOWN @ ${(state.downPrice * 100).toFixed(1)}%`);
            return; // Don't sell yet
          }

          const elapsedMs = now - downPosition.stopLossTriggerTime.getTime();
          if (elapsedMs < cooldownMs) {
            return; // Still in cooldown, don't sell yet
          }
          // Cooldown elapsed, proceed to sell
        }

        // Check if we recently failed to sell this position
        const lastFailedAttempt = this.failedSellAttempts.get(downPositionKey);
        if (lastFailedAttempt && (now - lastFailedAttempt.getTime()) < FAILED_SELL_COOLDOWN_MS) {
          return; // Still in cooldown from failed attempt
        }
        this.tryExecuteSell(downPosition, state, state.downPrice);
      } else {
        // Price recovered above threshold - reset cooldown timer
        if (downPosition.stopLossTriggerTime) {
          logger.log(`>>> STOP-LOSS COOLDOWN RESET: ${state.slug} DOWN recovered to ${(state.downPrice * 100).toFixed(1)}%`);
          downPosition.stopLossTriggerTime = null;
        }
      }
    }
  }

  private async tryExecuteSell(
    position: Position,
    state: MarketState,
    currentPrice: number
  ): Promise<void> {
    const sellKey = `${position.conditionId}-${position.side}`;

    if (this.pendingSells.has(sellKey)) {
      return; // Already processing this sell
    }

    this.pendingSells.add(sellKey);

    try {
      await this.executeSell(position, state, currentPrice);
    } finally {
      this.pendingSells.delete(sellKey);
    }
  }

  private async executeSell(
    position: Position,
    state: MarketState,
    currentPrice: number
  ): Promise<void> {
    if (!this.clobClient) {
      logger.error(">>> STOP-LOSS ERROR: CLOB client not initialized");
      return;
    }

    const positionKey = `${position.conditionId}-${position.side}`;

    // Query ACTUAL balance from CTF contract (fixes partial fill issues)
    const actualBalance = await this.getCtfBalance(position.tokenId);

    if (actualBalance < 1) {
      logger.log(`>>> STOP-LOSS: No tokens to sell (balance: ${actualBalance.toFixed(2)})`);
      // Clean up phantom position (position tracking was wrong)
      this.positions.delete(positionKey);
      this.failedSellAttempts.delete(positionKey);
      return;
    }

    // Use actual balance directly - position.shares might be wrong due to partial fills
    const sharesToSell = actualBalance;
    const lossAmount = sharesToSell * (position.entryPrice - currentPrice);

    logger.log(
      `\n>>> STOP-LOSS TRIGGERED: ${position.side} | ` +
      `${state.slug} | Price: ${(currentPrice * 100).toFixed(1)}%`
    );
    logger.log(
      `    Selling ${sharesToSell.toFixed(2)} shares ` +
      `(bought @ ${(position.entryPrice * 100).toFixed(1)}%)`
    );

    try {
      const response = await this.clobClient.createAndPostMarketOrder(
        {
          tokenID: position.tokenId,
          amount: sharesToSell,  // Use actual balance, not position.shares
          side: Side.SELL,
          orderType: OrderType.FAK,
        },
        {
          tickSize: state.tickSize,
          negRisk: state.negRisk,
        },
        OrderType.FAK
      );

      if (response.status === "matched") {
        logger.log(`>>> SOLD: ${sharesToSell.toFixed(2)} shares @ ${(currentPrice * 100).toFixed(1)}%`);
        logger.log(`>>> LOSS: -$${lossAmount.toFixed(2)}`);

        // Track loss for circuit breaker
        this.dailyLossUsd += lossAmount;
        if (this.dailyLossUsd >= this.config.maxDailyLossUsd) {
          logger.log(`>>> HALTED: Daily loss limit reached ($${this.dailyLossUsd.toFixed(2)})`);
          this.tradingHalted = true;
        }

        // Remove position and clear any failed attempt tracking
        this.positions.delete(positionKey);
        this.failedSellAttempts.delete(positionKey);
      } else {
        logger.log(`>>> SELL NOT FILLED: Status ${response.status} (will retry in ${FAILED_SELL_COOLDOWN_MS / 1000}s)`);
        this.failedSellAttempts.set(positionKey, new Date());
      }
    } catch (error: any) {
      logger.log(`>>> SELL FAILED: ${error.message} (will retry in ${FAILED_SELL_COOLDOWN_MS / 1000}s)`);
      this.failedSellAttempts.set(positionKey, new Date());
    }
  }

  private async tryExecuteTrade(
    state: MarketState,
    side: "UP" | "DOWN"
  ): Promise<void> {
    const tradeKey = `${state.conditionId}-${side}`;

    // Check if already processing this trade
    if (this.pendingTrades.has(tradeKey)) {
      return;
    }

    this.pendingTrades.add(tradeKey);

    try {
      await this.executeTrade(state, side);
      // Update cooldown on success (per direction)
      if (side === "UP") {
        state.lastTradeTimeUp = new Date();
      } else {
        state.lastTradeTimeDown = new Date();
      }
    } finally {
      this.pendingTrades.delete(tradeKey);
    }
  }

  private async executeTrade(
    state: MarketState,
    side: "UP" | "DOWN"
  ): Promise<void> {
    if (!this.clobClient) {
      logger.error(">>> ERROR: CLOB client not initialized");
      return;
    }

    const tokenId = side === "UP" ? state.upTokenId : state.downTokenId;
    const price = side === "UP" ? state.upPrice : state.downPrice;
    const amount = this.config.tradeAmountUsd;
    const timeRemainingSeconds = (state.endDate.getTime() - Date.now()) / 1000;

    // Validate token ID
    if (!tokenId) {
      return;
    }

    // Validate price
    if (price <= 0 || price >= 1) {
      return;
    }

    // Balance check before trade
    const currentBalance = await this.getBalance();
    if (currentBalance < amount) {
      logger.log(`>>> HALTED: Insufficient balance ($${currentBalance.toFixed(2)} < $${amount.toFixed(2)})`);
      // Phase 1: Log skip due to insufficient balance
      logger.logTrade({
        timestamp: new Date(),
        type: "SKIP",
        market: extractMarketName(state.slug),
        slug: state.slug,
        side,
        entryPrice: price,
        timeToCloseSeconds: timeRemainingSeconds,
        reason: `Insufficient balance: $${currentBalance.toFixed(2)} < $${amount.toFixed(2)}`,
      });
      this.tradingHalted = true;
      return;
    }

    // Log trade attempt
    logger.log(`\n>>> BUY ${side} | $${amount.toFixed(2)} | ${(price * 100).toFixed(1)}% | ${state.slug}`);

    try {
      // Calculate shares from USD amount (round to 2 decimals)
      const shares = Math.floor((amount / price) * 100) / 100;

      // Polymarket minimum is MIN_SHARES
      if (shares < MIN_SHARES) {
        logger.log(`>>> ERROR: Shares (${shares.toFixed(2)}) below minimum (${MIN_SHARES})`);
        return;
      }

      // Use FAK (Fill-and-Kill) for immediate execution with partial fills
      const response = await this.clobClient.createAndPostMarketOrder(
        {
          tokenID: tokenId,
          amount: amount,
          side: Side.BUY,
          orderType: OrderType.FAK,
        },
        {
          tickSize: state.tickSize,
          negRisk: state.negRisk,
        },
        OrderType.FAK
      );

      this.tradeCount++;

      // Record position for matched orders (FAK allows partial fills)
      if (response.status === "matched") {
        // Increment trade count for accumulation limit
        state.tradeCount++;

        // Query ACTUAL balance to handle partial fills correctly
        const actualBalance = await this.getCtfBalance(tokenId);
        const positionKey = `${state.conditionId}-${side}`;
        const existingPosition = this.positions.get(positionKey);

        if (existingPosition) {
          // Use actual balance for accurate tracking
          const previousShares = existingPosition.shares;
          const actualNewShares = actualBalance - previousShares;
          const totalCost = (existingPosition.shares * existingPosition.entryPrice) + (actualNewShares * price);
          existingPosition.shares = actualBalance; // Use actual balance
          existingPosition.entryPrice = actualBalance > 0 ? totalCost / actualBalance : price;
          logger.log(`>>> FILLED: ${actualNewShares.toFixed(2)} shares | ACCUMULATED: ${actualBalance.toFixed(2)} total @ avg ${(existingPosition.entryPrice * 100).toFixed(1)}%`);

          // Phase 1: Log trade to CSV
          logger.logTrade({
            timestamp: new Date(),
            type: "TRADE",
            market: extractMarketName(state.slug),
            slug: state.slug,
            side,
            entryPrice: price,
            timeToCloseSeconds: timeRemainingSeconds,
            shares: actualNewShares,
          });
        } else {
          const position: Position = {
            conditionId: state.conditionId,
            slug: state.slug,
            side,
            tokenId,
            shares: actualBalance, // Use actual balance, not calculated
            entryPrice: price,
            entryTime: new Date(),
            redeemed: false,
            stopLossTriggerTime: null, // Phase 4: Initialize cooldown tracker
          };
          this.positions.set(positionKey, position);
          logger.log(`>>> FILLED: ${actualBalance.toFixed(2)} shares (actual) | Order: ${response.orderID?.slice(0, 12)}...`);

          // Phase 1: Log trade to CSV
          logger.logTrade({
            timestamp: new Date(),
            type: "TRADE",
            market: extractMarketName(state.slug),
            slug: state.slug,
            side,
            entryPrice: price,
            timeToCloseSeconds: timeRemainingSeconds,
            shares: actualBalance,
          });
        }
      } else {
        logger.log(`>>> NOT FILLED: Status ${response.status}`);
        // Phase 1: Log failed fill to CSV
        logger.logTrade({
          timestamp: new Date(),
          type: "SKIP",
          market: extractMarketName(state.slug),
          slug: state.slug,
          side,
          entryPrice: price,
          timeToCloseSeconds: timeRemainingSeconds,
          reason: `Order not filled: ${response.status}`,
        });
      }
    } catch (error: any) {
      logger.log(`>>> FAILED: ${error.message}`);
      // Phase 1: Log error to CSV
      logger.logTrade({
        timestamp: new Date(),
        type: "SKIP",
        market: extractMarketName(state.slug),
        slug: state.slug,
        side,
        entryPrice: price,
        timeToCloseSeconds: timeRemainingSeconds,
        reason: `Error: ${error.message}`,
      });
    }
  }

  // ==============================================================================
  // Balance Check
  // ==============================================================================

  async getBalance(): Promise<number> {
    const usdc = new ethers.Contract(
      USDC_POLYGON,
      ["function balanceOf(address) view returns (uint256)"],
      this.provider
    );
    const balance = await usdc.balanceOf(this.config.safeAddress);
    return Number(balance) / 1e6;
  }

  /**
   * Get CTF conditional token balance for a specific token ID
   * Used to verify actual holdings before selling
   */
  private async getCtfBalance(tokenId: string): Promise<number> {
    const ctf = new ethers.Contract(
      CTF_ADDRESS,
      ["function balanceOf(address owner, uint256 id) view returns (uint256)"],
      this.provider
    );
    const balance = await ctf.balanceOf(this.config.safeAddress, tokenId);
    // CTF conditional tokens use 6 decimals (like USDC)
    return Number(balance) / 1e6;
  }

  // ==============================================================================
  // Redemption Checking
  // ==============================================================================

  private startRedemptionLoop(): void {
    logger.log(`\n  Redemption check interval: ${REDEMPTION_CHECK_INTERVAL_MS / 1000}s`);

    this.redemptionInterval = setInterval(async () => {
      await this.checkRedemptions();
    }, REDEMPTION_CHECK_INTERVAL_MS);
  }

  private stopRedemptionLoop(): void {
    if (this.redemptionInterval) {
      clearInterval(this.redemptionInterval);
      this.redemptionInterval = null;
    }
  }

  private async checkRedemptions(): Promise<void> {
    if (this.positions.size === 0 || !this.ctf) return;

    const now = Date.now();

    // Position keys are now "conditionId-side"
    for (const [positionKey, position] of this.positions) {
      if (position.redeemed) continue;

      const conditionId = position.conditionId;

      // Get market state to check end date
      const market = this.markets.get(conditionId);
      if (!market) continue;

      // Only check markets that have ended
      if (market.endDate.getTime() > now) continue;

      // Check if resolved on-chain
      try {
        const payoutDenominator = await this.ctf.payoutDenominator(conditionId);

        if (payoutDenominator === 0n) {
          // Not yet resolved, skip
          continue;
        }

        // Market is resolved - check winning outcome
        const upNumerator = await this.ctf.payoutNumerators(conditionId, 0);
        const downNumerator = await this.ctf.payoutNumerators(conditionId, 1);

        const upPayout = Number(upNumerator) / Number(payoutDenominator);
        const downPayout = Number(downNumerator) / Number(payoutDenominator);

        const winningOutcome = upPayout > 0.5 ? "UP" : "DOWN";
        const isWinner = position.side === winningOutcome;
        const payout = isWinner ? position.shares : 0;
        const cost = position.shares * position.entryPrice;
        const pnl = isWinner ? (payout - cost) : -cost;

        logger.log(
          `\n>>> MARKET RESOLVED: ${position.slug}\n` +
            `    Outcome: ${winningOutcome} wins\n` +
            `    Your bet: ${position.side} (${position.shares.toFixed(2)} shares @ ${(position.entryPrice * 100).toFixed(1)}%)\n` +
            `    Result: ${isWinner ? `WON $${payout.toFixed(2)}` : "LOST"}`
        );

        // Phase 1: Log outcome to CSV for analysis
        logger.logTrade({
          timestamp: new Date(),
          type: "OUTCOME",
          market: extractMarketName(position.slug),
          slug: position.slug,
          side: position.side,
          entryPrice: position.entryPrice,
          timeToCloseSeconds: 0, // Market already closed
          outcome: isWinner ? "WIN" : "LOSS",
          pnl: pnl,
          shares: position.shares,
        });

        // Attempt automatic redemption if RelayClient is available
        if (this.relayClient) {
          const redeemSuccess = await this.executeRedemption(conditionId, market.negRisk);
          if (redeemSuccess) {
            position.redeemed = true;
            this.redemptionCount++;
            if (isWinner) {
              this.totalRedeemed += payout;
              logger.log(`>>> AUTO-REDEEMED! Total redeemed: $${this.totalRedeemed.toFixed(2)}`);
            }
          } else {
            logger.log(`>>> Auto-redemption failed. Visit https://polymarket.com/portfolio to claim manually.`);
          }
        } else {
          // No RelayClient - mark as redeemed anyway (manual claim required)
          position.redeemed = true;
          this.redemptionCount++;
          if (isWinner) {
            this.totalRedeemed += payout;
          }
          logger.log(`>>> Go to https://polymarket.com/portfolio to claim winnings`);
        }

        // Remove market from tracking (but keep position for records)
        this.markets.delete(conditionId);

      } catch (error: any) {
        // Only log unexpected errors (not "condition not resolved" errors)
        if (error.code !== "CALL_EXCEPTION") {
          logger.error(`>>> Redemption check error: ${error.message}`);
        }
        // Not resolved yet or error, skip
      }
    }
  }

  /**
   * Execute redemption via direct Safe.execTransaction
   * Uses CTF directly - operator signs and executes the Safe transaction
   */
  private async executeRedemption(conditionId: string, _isNegRisk: boolean): Promise<boolean> {
    if (!this.operatorWallet) {
      logger.log(`    Cannot redeem: Operator wallet not initialized`);
      return false;
    }

    logger.log(`    Executing auto-redemption via Safe.execTransaction...`);

    try {
      // Encode the redeem call
      const ctfInterface = new ethers.Interface([
        "function redeemPositions(address collateralToken, bytes32 parentCollectionId, bytes32 conditionId, uint256[] indexSets)",
      ]);

      const redeemData = ctfInterface.encodeFunctionData("redeemPositions", [
        USDC_POLYGON,          // collateralToken
        ethers.ZeroHash,       // parentCollectionId (root)
        conditionId,           // conditionId
        [1, 2],                // indexSets for both outcomes
      ]);

      // Create Safe contract instance
      const safe = new ethers.Contract(this.config.safeAddress, SAFE_ABI, this.operatorWallet);

      // Get current nonce
      const nonce = await safe.nonce();

      // Safe transaction parameters
      const to = CTF_ADDRESS;
      const value = 0n;
      const data = redeemData;
      const operation = 0; // Call
      const safeTxGas = 0n;
      const baseGas = 0n;
      const gasPrice = 0n;
      const gasToken = ethers.ZeroAddress;
      const refundReceiver = ethers.ZeroAddress;

      logger.log(`    Target: CTF (${CTF_ADDRESS})`);

      // Get the transaction hash that needs to be signed
      const safeTxHash = await safe.getTransactionHash(
        to, value, data, operation,
        safeTxGas, baseGas, gasPrice,
        gasToken, refundReceiver, nonce
      );

      // Sign the transaction hash with operator's private key
      const signature = this.operatorWallet.signingKey.sign(safeTxHash);

      // Format signature for Safe (r + s + v)
      const formattedSignature = ethers.concat([
        signature.r,
        signature.s,
        ethers.toBeHex(signature.v, 1)
      ]);

      logger.log(`    Executing Safe transaction...`);

      // Execute the transaction
      const tx = await safe.execTransaction(
        to, value, data, operation,
        safeTxGas, baseGas, gasPrice,
        gasToken, refundReceiver,
        formattedSignature,
        { gasLimit: 500000 }
      );

      logger.log(`    TX Hash: ${tx.hash}`);
      logger.log(`    Waiting for confirmation...`);

      const receipt = await tx.wait();

      if (receipt && receipt.status === 1) {
        logger.log(`    >>> REDEMPTION SUCCESS!`);
        logger.log(`    https://polygonscan.com/tx/${tx.hash}`);
        return true;
      } else {
        logger.log(`    >>> Redemption failed on-chain`);
        return false;
      }
    } catch (error: any) {
      logger.log(`    >>> Redemption error: ${error.message}`);
      return false;
    }
  }

  // ==============================================================================
  // Main Loop
  // ==============================================================================

  async start(): Promise<void> {
    logger.log("\n" + "=".repeat(60));
    logger.log("  HYDRA BOT - Starting");
    logger.log("=".repeat(60));

    // Print configuration
    logger.log("\nConfiguration:");
    logger.log(`  Market Patterns: ${this.config.marketPatterns.join(", ")}`);
    logger.log(
      `  Confidence Range: ${(this.config.minConfidence * 100).toFixed(0)}% - ${(this.config.maxConfidence * 100).toFixed(0)}%`
    );
    logger.log(`  Trade Amount: $${this.config.tradeAmountUsd}`);
    logger.log(`  Trade Side: ${this.config.tradeSide}`);
    logger.log(`  Max Daily Loss: $${this.config.maxDailyLossUsd}`);
    logger.log(`  Trade Window: Last ${this.config.lateTradeMinutes} minutes before market close`);
    const accumulationStatus = this.config.tradeAccumulation
      ? `ON (10s cooldown, max ${this.config.maxAccumulationTrades > 0 ? this.config.maxAccumulationTrades : "unlimited"} trades/market)`
      : "OFF (single trade)";
    logger.log(`  Accumulation Mode: ${accumulationStatus}`);
    logger.log(`  Stop-Loss Threshold: ${(this.config.stopLossThreshold * 100).toFixed(0)}%`);
    const stopLossCooldownStatus = this.config.stopLossCooldownSeconds > 0
      ? `${this.config.stopLossCooldownSeconds}s cooldown`
      : "immediate";
    logger.log(`  Stop-Loss Cooldown: ${stopLossCooldownStatus}`);
    const stabilityStatus = this.config.requiredStabilitySeconds > 0
      ? `${this.config.requiredStabilitySeconds}s required`
      : "disabled";
    logger.log(`  Price Stability Filter: ${stabilityStatus}`);
    const accumulationConfidenceStatus = this.config.minConfidenceAccumulation > 0
      ? `${(this.config.minConfidenceAccumulation * 100).toFixed(0)}% (first trade: ${(this.config.minConfidence * 100).toFixed(0)}%)`
      : `same as first trade (${(this.config.minConfidence * 100).toFixed(0)}%)`;
    logger.log(`  Accumulation Min Confidence: ${accumulationConfidenceStatus}`);

    // Initialize CLOB client
    await this.initClobClient();

    // Get balance and store for session tracking
    const balance = await this.getBalance();
    this.sessionStartBalance = balance;
    logger.log(`\nSafe Balance: $${balance.toFixed(2)} USDC.e`);

    if (balance < this.config.tradeAmountUsd) {
      logger.warn(
        `>>> WARNING: Balance ($${balance.toFixed(2)}) < trade amount ($${this.config.tradeAmountUsd})`
      );
    }

    // Load initial markets matching our patterns from Gamma API
    await this.loadMarkets();

    if (this.markets.size === 0) {
      logger.warn("\nWARNING: No markets found matching patterns. Will keep checking...");
    }

    // Initialize WebSocket with discovered asset IDs
    this.initWebSocket();

    // Start refresh loop to discover new markets periodically
    this.startMarketRefreshLoop();

    // Start redemption checking loop
    this.startRedemptionLoop();

    this.isRunning = true;

    logger.log("\n" + "=".repeat(60));
    logger.log("  Listening for market updates...");
    logger.log("  Press Ctrl+C to stop");
    logger.log("=".repeat(60) + "\n");

    // Handle graceful shutdown
    process.on("SIGINT", () => this.stop());
    process.on("SIGTERM", () => this.stop());

    // Keep process alive
    await new Promise<void>((resolve) => {
      const checkInterval = setInterval(() => {
        if (!this.isRunning) {
          clearInterval(checkInterval);
          resolve();
        }
      }, 1000);
    });
  }

  stop(): void {
    logger.log("\n\nShutting down...");
    this.isRunning = false;

    this.stopPingInterval();
    this.stopMarketRefreshLoop();
    this.stopRedemptionLoop();

    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }

    logger.log("\n=== SESSION SUMMARY ===");
    logger.log(`  Trades executed: ${this.tradeCount}`);
    logger.log(`  Positions tracked: ${this.positions.size}`);
    logger.log(`  Markets resolved: ${this.redemptionCount}`);
    logger.log(`  Total redeemed: $${this.totalRedeemed.toFixed(2)}`);
    logger.log(`  Daily losses (stop-loss): $${this.dailyLossUsd.toFixed(2)}`);
    logger.log(`  Markets still active: ${this.markets.size}`);
    logger.log("========================");
    logger.log("Hydra Bot stopped.\n");
    logger.close();
    process.exit(0);
  }
}

// ==============================================================================
// Entry Point
// ==============================================================================

async function main(): Promise<void> {
  const bot = new HydraBot();
  await bot.start();
}

main().catch((error) => {
  logger.error(`Fatal error: ${error.message || error}`);
  logger.close();
  process.exit(1);
});
