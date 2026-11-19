import { NextResponse } from "next/server";
import { isAuthorized, unauthorized } from "@/lib/auth";
import { db, type StockRow } from "@/lib/supabase";
import { exchangesFromEnv, yahooLastPrices } from "@/lib/market";
import { lastPrices, upstoxStatus, upstoxToken } from "@/lib/upstox";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Live prices for the watchlist page. Upstox when connected, Yahoo otherwise.
export async function GET(req: Request) {
  if (!isAuthorized(req)) return unauthorized();
  const { data, error } = await db()
    .from("stocks")
    .select("id, symbol, upstox_key")
    .in("exchange", exchangesFromEnv());
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  const stocks = (data ?? []) as Pick<StockRow, "id" | "symbol" | "upstox_key">[];

  const prices: Record<string, number> = {};
  let source: "upstox" | "yahoo" = "yahoo";
  const token = await upstoxToken();
  const keyed = stocks.filter((s) => s.upstox_key);
  if (token && keyed.length) {
    try {
      const ltp = await lastPrices(keyed.map((s) => s.upstox_key!), token);
      for (const s of keyed) {
        const p = ltp.get(s.upstox_key!);
        if (p != null) prices[s.id] = p;
      }
      source = "upstox";
    } catch {
      // fall through to Yahoo
    }
  }
  const missing = stocks.filter((s) => prices[s.id] == null);
  if (missing.length) {
    try {
      const y = await yahooLastPrices(missing.map((s) => s.symbol));
      for (const s of missing) {
        const p = y.get(s.symbol);
        if (p != null) prices[s.id] = p;
      }
    } catch {
      // keep whatever we have
    }
  }

  return NextResponse.json({ prices, source, upstox: await upstoxStatus(), at: new Date().toISOString() });
}
