/**
 * Market Scanner
 *
 * Fetches and filters crypto prediction markets from Polymarket.
 * Supports multiple timeframes: 15m, hourly, 4h, daily.
 */

import { config } from "../config";
import { Market, Timeframe } from "../types";

// ============================================================================
// Helper Functions
// ============================================================================

function formatTimeRemaining(seconds: number): string {
  if (seconds <= 0) return "0:00";

  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);

  if (hours > 0) {
    return `${hours}:${minutes.toString().padStart(2, "0")}:${secs.toString().padStart(2, "0")}`;
  }
  return `${minutes}:${secs.toString().padStart(2, "0")}`;
}

function parseTokenIds(clobTokenIds: any): string[] {
  if (!clobTokenIds) return [];
  if (Array.isArray(clobTokenIds)) return clobTokenIds.map(String);
  if (typeof clobTokenIds === "string") {
    try {
      const parsed = JSON.parse(clobTokenIds);
      if (Array.isArray(parsed)) return parsed.map(String);
      return [String(parsed)];
    } catch {
      return [];
    }
  }
  return [];
}

function parsePrices(outcomePrices: any): number[] {
  if (!outcomePrices) return [0.5, 0.5];
  if (Array.isArray(outcomePrices)) return outcomePrices.map(Number);
  if (typeof outcomePrices === "string") {
    try {
      const parsed = JSON.parse(outcomePrices);
      if (Array.isArray(parsed)) return parsed.map(Number);
      return [Number(parsed), 1 - Number(parsed)];
    } catch {
      return [0.5, 0.5];
    }
  }
  return [0.5, 0.5];
}

function parseOutcomes(outcomes: any): string[] {
  if (!outcomes) return ["Up", "Down"];
  if (Array.isArray(outcomes)) return outcomes.map(String);
  if (typeof outcomes === "string") {
    try {
      const parsed = JSON.parse(outcomes);
      if (Array.isArray(parsed)) return parsed.map(String);
      return [String(parsed)];
    } catch {
      return ["Up", "Down"];
    }
  }
  return ["Up", "Down"];
}

// ============================================================================
// Market Fetching
// ============================================================================

/**
 * Get current time info in ET timezone
 */
function getETTimeInfo(): { month: string; day: number; hour: number; nextHour: number; nextDay: number } {
  const now = new Date();
  // ET is UTC-5 (EST) or UTC-4 (EDT)
  const etOffset = -5;
  const etTime = new Date(now.getTime() + (now.getTimezoneOffset() + etOffset * 60) * 60 * 1000);

  const monthNames = [
    "january", "february", "march", "april", "may", "june",
    "july", "august", "september", "october", "november", "december",
  ];

  const month = monthNames[etTime.getMonth()];
  const day = etTime.getDate();
  const hour = etTime.getHours();
  const nextHour = (hour + 1) % 24;
  const nextDay = nextHour === 0 ? day + 1 : day;

  return { month, day, hour, nextHour, nextDay };
}

/**
 * Fetch a single market by slug
 */
async function fetchMarketBySlug(slug: string, asset: string, timeframe: Timeframe): Promise<Market | null> {
  try {
    const response = await fetch(`${config.gammaApiHost}/events?slug=${slug}`);
    const events = (await response.json()) as any[];

    if (!events || events.length === 0) return null;

    const event = events[0];
    const market = event.markets?.[0];

    if (!market || market.closed || !market.active) return null;

    const tokenIds = parseTokenIds(market.clobTokenIds);
    const prices = parsePrices(market.outcomePrices);
    const outcomes = parseOutcomes(market.outcomes);

    const endDate = market.endDate || "";
    const endTimestamp = endDate ? new Date(endDate).getTime() / 1000 : 0;
    const now = Date.now() / 1000;
    const timeRemaining = Math.max(0, endTimestamp - now);

    if (timeRemaining <= 0) return null;

    let upTokenId = tokenIds[0] || "";
    let downTokenId = tokenIds[1] || "";
    let upPrice = prices[0] || 0.5;
    let downPrice = prices[1] || 0.5;

    for (let i = 0; i < outcomes.length; i++) {
      const outcome = outcomes[i].toLowerCase();
      if (outcome === "up" || outcome === "yes") {
        upTokenId = tokenIds[i] || "";
        upPrice = prices[i] || 0.5;
      } else if (outcome === "down" || outcome === "no") {
        downTokenId = tokenIds[i] || "";
        downPrice = prices[i] || 0.5;
      }
    }

    return {
      conditionId: market.conditionId || "",
      questionId: market.questionId,
      slug: event.slug,
      question: event.title || market.question,
      endDate,
      endTimestamp,
      active: market.active,
      closed: market.closed,
      asset,
      timeframe,
      tokens: [
        { tokenId: upTokenId, outcome: "Up", price: upPrice },
        { tokenId: downTokenId, outcome: "Down", price: downPrice },
      ],
      upPrice,
      downPrice,
      upTokenId,
      downTokenId,
      spread: Math.round((1 - upPrice - downPrice) * 10000) / 10000,
      timeRemainingSeconds: timeRemaining,
      timeRemainingStr: formatTimeRemaining(timeRemaining),
    };
  } catch (error) {
    return null;
  }
}

/**
 * Calculate the Unix timestamp for the start of a 15-minute period
 */
function get15mPeriodStart(timestamp: number): number {
  const FIFTEEN_MINUTES = 15 * 60;
  return Math.floor(timestamp / FIFTEEN_MINUTES) * FIFTEEN_MINUTES;
}

/**
 * Calculate the Unix timestamp for the start of a 4-hour period in ET timezone.
 * 4H periods are aligned to: 12am, 4am, 8am, 12pm, 4pm, 8pm ET
 */
function get4hPeriodStart(timestamp: number): number {
  // ET is UTC-5 (EST) - to convert UTC to ET, subtract 5 hours
  const ET_OFFSET = 5 * 60 * 60; // 5 hours in seconds
  const FOUR_HOURS = 4 * 60 * 60;
  const secondsInDay = 24 * 60 * 60;

  // Convert UTC timestamp to ET by subtracting offset
  const etTimestamp = timestamp - ET_OFFSET;

  // Get the start of the day in ET (midnight ET)
  const dayStartET = Math.floor(etTimestamp / secondsInDay) * secondsInDay;

  // Find which 4-hour slot we're in (0=12am, 1=4am, 2=8am, 3=12pm, 4=4pm, 5=8pm)
  const secondsSinceMidnightET = etTimestamp - dayStartET;
  const fourHourSlot = Math.floor(secondsSinceMidnightET / FOUR_HOURS);

  // Calculate period start in ET, then convert back to UTC
  const periodStartET = dayStartET + (fourHourSlot * FOUR_HOURS);
  return periodStartET + ET_OFFSET;
}

/**
 * Fetch 15-minute crypto markets using timestamp-based slugs.
 * Pattern: {asset}-updown-15m-{unix_timestamp}
 */
export async function fetch15mMarkets(): Promise<Market[]> {
  const markets: Market[] = [];
  const assets = ["btc", "eth", "sol", "xrp"];
  const assetMap: Record<string, string> = {
    btc: "BTC",
    eth: "ETH",
    sol: "SOL",
    xrp: "XRP",
  };

  const now = Math.floor(Date.now() / 1000);
  const current15mStart = get15mPeriodStart(now);

  for (const asset of assets) {
    try {
      // Try current period and next period
      for (const periodOffset of [0, 15 * 60]) {
        const periodStart = current15mStart + periodOffset;
        const slug = `${asset}-updown-15m-${periodStart}`;

        const market = await fetchMarketBySlug(slug, assetMap[asset], Timeframe.FIFTEEN_MIN);
        if (market && market.timeRemainingSeconds > 0) {
          markets.push(market);
          break;
        }
      }
    } catch (error) {
      console.error(`Error fetching 15m ${asset} market:`, error);
    }
  }

  return markets;
}

/**
 * Fetch hourly crypto markets.
 */
export async function fetchHourlyMarkets(): Promise<Market[]> {
  const markets: Market[] = [];
  const assets = ["bitcoin", "ethereum", "solana", "xrp"];
  const assetMap: Record<string, string> = {
    bitcoin: "BTC",
    ethereum: "ETH",
    solana: "SOL",
    xrp: "XRP",
  };

  const now = new Date();
  const etOffset = -5; // ET is UTC-5
  const etNow = new Date(now.getTime() + etOffset * 60 * 60 * 1000);

  const monthNames = [
    "january", "february", "march", "april", "may", "june",
    "july", "august", "september", "october", "november", "december",
  ];
  const month = monthNames[etNow.getUTCMonth()];
  const day = etNow.getUTCDate();
  const hour = etNow.getUTCHours();

  for (const asset of assets) {
    try {
      // Try current hour and next hour
      for (const hourOffset of [0, 1]) {
        let checkHour = (hour + hourOffset) % 24;
        let checkDay = day + Math.floor((hour + hourOffset) / 24);

        let hourStr: string;
        if (checkHour === 0) hourStr = "12am";
        else if (checkHour < 12) hourStr = `${checkHour}am`;
        else if (checkHour === 12) hourStr = "12pm";
        else hourStr = `${checkHour - 12}pm`;

        const slug = `${asset}-up-or-down-${month}-${checkDay}-${hourStr}-et`;

        const response = await fetch(
          `${config.gammaApiHost}/events?slug=${slug}`
        );
        const events = (await response.json()) as any[];

        if (events && events.length > 0) {
          const event = events[0];
          const market = event.markets?.[0];

          if (market && !market.closed && market.active) {
            const tokenIds = parseTokenIds(market.clobTokenIds);
            const prices = parsePrices(market.outcomePrices);
            const outcomes = parseOutcomes(market.outcomes);

            const endDate = market.endDate || "";
            const endTimestamp = endDate
              ? new Date(endDate).getTime() / 1000
              : 0;
            const nowTs = Date.now() / 1000;
            const timeRemaining = Math.max(0, endTimestamp - nowTs);

            let upTokenId = tokenIds[0] || "";
            let downTokenId = tokenIds[1] || "";
            let upPrice = prices[0] || 0.5;
            let downPrice = prices[1] || 0.5;

            for (let i = 0; i < outcomes.length; i++) {
              const outcome = outcomes[i].toLowerCase();
              if (outcome === "up" || outcome === "yes") {
                upTokenId = tokenIds[i] || "";
                upPrice = prices[i] || 0.5;
              } else if (outcome === "down" || outcome === "no") {
                downTokenId = tokenIds[i] || "";
                downPrice = prices[i] || 0.5;
              }
            }

            if (timeRemaining > 0) {
              markets.push({
                conditionId: market.conditionId || "",
                questionId: market.questionId,
                slug,
                question: event.title || market.question,
                endDate,
                endTimestamp,
                active: market.active,
                closed: market.closed,
                asset: assetMap[asset],
                timeframe: Timeframe.HOURLY,
                tokens: [
                  { tokenId: upTokenId, outcome: "Up", price: upPrice },
                  { tokenId: downTokenId, outcome: "Down", price: downPrice },
                ],
                upPrice,
                downPrice,
                upTokenId,
                downTokenId,
                spread: Math.round((1 - upPrice - downPrice) * 10000) / 10000,
                timeRemainingSeconds: timeRemaining,
                timeRemainingStr: formatTimeRemaining(timeRemaining),
              });
              break; // Found active market for this asset
            }
          }
        }
      }
    } catch (error) {
      console.error(`Error fetching hourly ${asset} market:`, error);
    }
  }

  return markets;
}

/**
 * Fetch 4-hour crypto markets using timestamp-based slugs.
 * Pattern: {asset}-updown-4h-{unix_timestamp}
 */
export async function fetch4hMarkets(): Promise<Market[]> {
  const markets: Market[] = [];
  const assets = ["btc", "eth", "sol", "xrp"];
  const assetMap: Record<string, string> = {
    btc: "BTC",
    eth: "ETH",
    sol: "SOL",
    xrp: "XRP",
  };

  const now = Math.floor(Date.now() / 1000);
  const current4hStart = get4hPeriodStart(now);

  for (const asset of assets) {
    try {
      // Try current period and next period
      for (const periodOffset of [0, 4 * 60 * 60]) {
        const periodStart = current4hStart + periodOffset;
        const slug = `${asset}-updown-4h-${periodStart}`;

        const market = await fetchMarketBySlug(slug, assetMap[asset], Timeframe.FOUR_HOUR);
        if (market && market.timeRemainingSeconds > 0) {
          markets.push(market);
          break;
        }
      }
    } catch (error) {
      console.error(`Error fetching 4h ${asset} market:`, error);
    }
  }

  return markets;
}

/**
 * Fetch daily crypto markets using direct slug queries.
 */
export async function fetchDailyMarkets(): Promise<Market[]> {
  const markets: Market[] = [];
  const assets = ["bitcoin", "ethereum", "solana", "xrp"];
  const assetMap: Record<string, string> = {
    bitcoin: "BTC",
    ethereum: "ETH",
    solana: "SOL",
    xrp: "XRP",
  };

  const { month, day } = getETTimeInfo();

  for (const asset of assets) {
    try {
      // Daily market slug pattern: {asset}-up-or-down-on-{month}-{day}
      const slugPatterns = [
        `${asset}-up-or-down-on-${month}-${day}`,
        `${asset}-up-or-down-${month}-${day}`,
      ];

      for (const slug of slugPatterns) {
        const market = await fetchMarketBySlug(slug, assetMap[asset], Timeframe.DAILY);
        if (market) {
          markets.push(market);
          break;
        }
      }
    } catch (error) {
      console.error(`Error fetching daily ${asset} market:`, error);
    }
  }

  return markets;
}

/**
 * Fetch markets for a specific timeframe.
 */
export async function fetchMarkets(timeframe: Timeframe): Promise<Market[]> {
  switch (timeframe) {
    case Timeframe.FIFTEEN_MIN:
      return fetch15mMarkets();
    case Timeframe.HOURLY:
      return fetchHourlyMarkets();
    case Timeframe.FOUR_HOUR:
      return fetch4hMarkets();
    case Timeframe.DAILY:
      return fetchDailyMarkets();
    default:
      return fetch15mMarkets();
  }
}

/**
 * Fetch all markets across all timeframes.
 */
export async function fetchAllMarkets(): Promise<Record<Timeframe, Market[]>> {
  const [m15, hourly, h4, daily] = await Promise.all([
    fetch15mMarkets(),
    fetchHourlyMarkets(),
    fetch4hMarkets(),
    fetchDailyMarkets(),
  ]);

  return {
    [Timeframe.FIFTEEN_MIN]: m15,
    [Timeframe.HOURLY]: hourly,
    [Timeframe.FOUR_HOUR]: h4,
    [Timeframe.DAILY]: daily,
  };
}
