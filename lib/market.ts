import YahooFinance from "yahoo-finance2";
import { computeSignals, type SignalBar, type Signals } from "@/lib/signals";
import { dailyCandles } from "@/lib/upstox";

// Unofficial Yahoo Finance data. Good for personal use; switch to a broker API
// (Upstox, Angel One, Dhan, Kite) if you turn this into a product.
const yf = new YahooFinance({ suppressNotices: ["yahooSurvey"] });

export type LowStatus = "at_low" | "near_low" | "ok";

export type LowCheck = {
  symbol: string;
  price: number;
  todayLow: number;
  low3m: number;      // lowest low of the previous ~3 months, excluding today
  low3mDate: string;  // YYYY-MM-DD
  high3m: number;
  distancePct: number; // how far price is above low3m, in %
  status: LowStatus;
  low52w?: number;     // lowest low of the last 52 weeks, including today
  avg52w?: number;     // average daily close over the last 52 weeks
  signals?: Signals;   // reversal signals (base, DMA, RSI, volume)
};

export type CheckRules = {
  basis: "close" | "intraday";
  nearPct: number;
};

export function rulesFromEnv(): CheckRules {
  const basis = process.env.ALERT_BASIS === "intraday" ? "intraday" : "close";
  const near = Number(process.env.NEAR_LOW_PCT ?? "0");
  return { basis, nearPct: Number.isFinite(near) && near > 0 ? near : 0 };
}

type Bar = { date: Date; low: number; high: number; close: number };

/** Pure logic: is the latest price at (or near) the lowest low of the earlier bars? */
export function evaluateBars(symbol: string, bars: Bar[], livePrice: number | undefined, rules: CheckRules): LowCheck {
  if (bars.length < 20) {
    throw new Error(`Not enough price history for ${symbol} (${bars.length} days)`);
  }
  const today = bars[bars.length - 1];
  const prior = bars.slice(0, -1);

  let lowBar = prior[0];
  for (const b of prior) if (b.low < lowBar.low) lowBar = b;
  const high3m = Math.max(...bars.map((b) => b.high));

  const price = livePrice ?? today.close;
  const todayLow = Math.min(today.low, price);
  const compareTo = rules.basis === "intraday" ? todayLow : price;
  const low3m = lowBar.low;
  const distancePct = ((price - low3m) / low3m) * 100;

  let status: LowStatus = "ok";
  if (compareTo <= low3m) status = "at_low";
  else if (rules.nearPct > 0 && distancePct <= rules.nearPct) status = "near_low";

  return {
    symbol,
    price,
    todayLow,
    low3m,
    low3mDate: lowBar.date.toISOString().slice(0, 10),
    high3m,
    distancePct,
    status,
  };
}

export type DataSource = "upstox" | "yahoo";

async function yahooBars(symbol: string, from: Date): Promise<{ bars: SignalBar[]; livePrice?: number }> {
  const result = await yf.chart(symbol, { period1: from, interval: "1d" });
  const bars = result.quotes
    .filter((q) => q.low != null && q.high != null && q.close != null)
    .map((q) => ({ ...q, open: q.open ?? q.close, volume: q.volume ?? 0 })) as SignalBar[];
  return { bars, livePrice: result.meta.regularMarketPrice };
}

/**
 * upstox: when given (valid token + instrument key), prices come from Upstox in real time;
 * if that call fails, or it isn't given, Yahoo is used instead.
 */
export async function checkStock(
  symbol: string,
  rules: CheckRules,
  upstox?: { token: string; instrumentKey: string; livePrice?: number },
): Promise<LowCheck & { source: DataSource }> {
  const yearAgo = new Date();
  yearAgo.setFullYear(yearAgo.getFullYear() - 1);
  const threeMonthsAgo = new Date();
  threeMonthsAgo.setMonth(threeMonthsAgo.getMonth() - 3);

  let yearBars: SignalBar[] | null = null;
  let livePrice: number | undefined;
  let source: DataSource = "yahoo";
  if (upstox) {
    try {
      yearBars = await dailyCandles(upstox.instrumentKey, yearAgo, upstox.token);
      livePrice = upstox.livePrice ?? yearBars[yearBars.length - 1]?.close;
      source = "upstox";
    } catch {
      yearBars = null; // fall back to Yahoo below
    }
  }
  if (!yearBars || yearBars.length < 20) {
    ({ bars: yearBars, livePrice } = await yahooBars(symbol, yearAgo));
    source = "yahoo";
  }

  const check = evaluateBars(
    symbol,
    yearBars.filter((b) => b.date >= threeMonthsAgo),
    livePrice,
    rules,
  );

  let low52w = Math.min(...yearBars.map((b) => b.low));
  if (livePrice != null) low52w = Math.min(low52w, livePrice);
  const avg52w = yearBars.reduce((sum, b) => sum + b.close, 0) / yearBars.length;

  // Use the live price as today's close so the signals reflect the latest move.
  const signalBars = yearBars.slice();
  if (livePrice != null && signalBars.length) {
    const t = signalBars[signalBars.length - 1];
    signalBars[signalBars.length - 1] = { ...t, close: livePrice, low: Math.min(t.low, livePrice), high: Math.max(t.high, livePrice) };
  }
  const signals = computeSignals(signalBars, check.low3m);

  return { ...check, low52w, avg52w, signals, source };
}

/** Latest prices from Yahoo for many symbols at once (fallback for the live page). */
export async function yahooLastPrices(symbols: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!symbols.length) return out;
  const quotes = await yf.quote(symbols, { fields: ["symbol", "regularMarketPrice"] }, { validateResult: false });
  for (const q of Array.isArray(quotes) ? quotes : [quotes]) {
    if (q?.symbol && typeof q.regularMarketPrice === "number") out.set(q.symbol, q.regularMarketPrice);
  }
  return out;
}

export type SearchHit = { symbol: string; name: string; exchange: "NSE" | "BSE" };

export type Exchange = "NSE" | "BSE";

/** Exchanges enabled by STOCK_EXCHANGE in .env: "NSE", "BSE" or "BOTH" (default). */
export function exchangesFromEnv(): Exchange[] {
  const v = (process.env.STOCK_EXCHANGE ?? "BOTH").trim().toUpperCase();
  if (v === "NSE") return ["NSE"];
  if (v === "BSE") return ["BSE"];
  return ["NSE", "BSE"];
}

export function exchangeOf(symbol: string): Exchange | null {
  return symbol.endsWith(".NS") ? "NSE" : symbol.endsWith(".BO") ? "BSE" : null;
}

export async function searchIndianStocks(query: string): Promise<SearchHit[]> {
  const res = await yf.search(query, { quotesCount: 15, newsCount: 0 });
  const allowed = exchangesFromEnv();
  const hits: SearchHit[] = [];
  for (const q of res.quotes) {
    if (!("isYahooFinance" in q) || !q.isYahooFinance) continue;
    if (q.quoteType !== "EQUITY") continue;
    const exchange = exchangeOf(q.symbol);
    if (!exchange || !allowed.includes(exchange)) continue;
    hits.push({ symbol: q.symbol, name: q.longname ?? q.shortname ?? q.symbol, exchange });
  }
  return hits;
}
