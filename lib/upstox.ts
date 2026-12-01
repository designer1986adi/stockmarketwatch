import { db } from "@/lib/supabase";

// Upstox API: real-time prices and candles. Needs an access token that Upstox
// expires every night (~3:30 AM IST). Each morning the app asks for a new one
// (requestUpstoxToken); you approve it on WhatsApp / the Upstox app, and Upstox
// posts the token to /api/upstox/notify. Without a valid token the app uses Yahoo.
//
// Simpler option: an Upstox Analytics Token (UPSTOX_ANALYTICS_TOKEN). It is read-only
// (market data only) and lasts about a year, so no daily approval is needed. When it is
// set and not expired it is used first; the daily token is the fallback.

const API = "https://api.upstox.com";
const TOKEN_KEY = "upstox_token";

type StoredToken = { access_token: string; expires_at: string; user_id?: string; saved_at: string };

export type UpstoxStatus =
  | { configured: false }
  | { configured: true; live: boolean; expiresAt?: string; userId?: string };

export function upstoxConfigured(): boolean {
  return Boolean(analyticsToken() || (process.env.UPSTOX_API_KEY && process.env.UPSTOX_API_SECRET));
}

/** The long-lived analytics token from the env, if set and not expired (reads the JWT `exp`). */
function analyticsToken(): { token: string; expiresAt?: string } | null {
  const token = process.env.UPSTOX_ANALYTICS_TOKEN?.trim();
  if (!token) return null;
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
    if (typeof payload.exp === "number") {
      if (payload.exp * 1000 <= Date.now() + 60_000) return null;
      return { token, expiresAt: new Date(payload.exp * 1000).toISOString() };
    }
  } catch {
    // not a readable JWT: use it anyway and let Upstox decide
  }
  return { token };
}

// Cache the token in memory for a minute so price polling doesn't hit the DB every time.
let cached: { token: StoredToken | null; at: number } | null = null;

async function readToken(): Promise<StoredToken | null> {
  if (cached && Date.now() - cached.at < 60_000) return cached.token;
  const { data, error } = await db().from("app_settings").select("value").eq("key", TOKEN_KEY).maybeSingle();
  if (error) throw new Error(`Couldn't read Upstox token: ${error.message}`);
  const token = (data?.value as StoredToken | undefined) ?? null;
  cached = { token, at: Date.now() };
  return token;
}

/** The current access token, or null if missing / expired / Upstox not set up. */
export async function upstoxToken(): Promise<string | null> {
  const analytics = analyticsToken();
  if (analytics) return analytics.token;
  if (!upstoxConfigured()) return null;
  try {
    const t = await readToken();
    if (!t || new Date(t.expires_at).getTime() <= Date.now() + 60_000) return null;
    return t.access_token;
  } catch {
    return null; // table missing etc. -> fall back to Yahoo
  }
}

export async function upstoxStatus(): Promise<UpstoxStatus> {
  if (!upstoxConfigured()) return { configured: false };
  const analytics = analyticsToken();
  if (analytics) return { configured: true, live: true, expiresAt: analytics.expiresAt };
  const t = await readToken().catch(() => null);
  const live = !!t && new Date(t.expires_at).getTime() > Date.now() + 60_000;
  return { configured: true, live, expiresAt: t?.expires_at, userId: t?.user_id };
}

/** Next 3:30 AM IST, used when Upstox doesn't tell us the expiry. */
function next330IST(): string {
  const now = new Date();
  const ist = new Date(now.getTime() + 5.5 * 3600_000);
  const target = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate(), 3, 30));
  if (target.getTime() <= ist.getTime()) target.setUTCDate(target.getUTCDate() + 1);
  return new Date(target.getTime() - 5.5 * 3600_000).toISOString();
}

function toIso(v: unknown): string | null {
  if (v == null || v === "") return null;
  const n = Number(v);
  const d = Number.isFinite(n) ? new Date(n < 1e12 ? n * 1000 : n) : new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** Saves a token after checking with Upstox that it really works. */
export async function saveUpstoxToken(accessToken: string, expiresAt?: unknown): Promise<{ userId: string }> {
  const res = await fetch(`${API}/v2/user/profile`, {
    headers: { Accept: "application/json", Authorization: `Bearer ${accessToken}` },
    cache: "no-store",
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.status !== "success") throw new Error("Upstox rejected this token");
  const value: StoredToken = {
    access_token: accessToken,
    expires_at: toIso(expiresAt) ?? next330IST(),
    user_id: body.data?.user_id,
    saved_at: new Date().toISOString(),
  };
  const { error } = await db().from("app_settings").upsert({ key: TOKEN_KEY, value, updated_at: value.saved_at });
  if (error) throw new Error(`Couldn't save Upstox token: ${error.message}`);
  cached = { token: value, at: Date.now() };
  return { userId: value.user_id ?? "" };
}

/** Asks Upstox to send you an approval request (WhatsApp / Upstox app). */
export async function requestUpstoxToken(): Promise<{ expiresAt?: string }> {
  const key = process.env.UPSTOX_API_KEY;
  const secret = process.env.UPSTOX_API_SECRET;
  if (!key || !secret) throw new Error("Set UPSTOX_API_KEY and UPSTOX_API_SECRET first");
  const res = await fetch(`${API}/v3/login/auth/token/request/${encodeURIComponent(key)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ client_secret: secret }),
    cache: "no-store",
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.status === "error") {
    const msg = body.errors?.[0]?.message ?? `HTTP ${res.status}`;
    throw new Error(`Upstox token request failed: ${msg}`);
  }
  return { expiresAt: toIso(body.data?.authorization_expiry) ?? undefined };
}

async function get(path: string, token: string) {
  const res = await fetch(`${API}${path}`, {
    headers: { Accept: "application/json", Authorization: `Bearer ${token}` },
    cache: "no-store",
  });
  const body = await res.json().catch(() => ({}));
  if (res.status === 401) {
    cached = null;
    throw new Error("Upstox token expired");
  }
  if (!res.ok || body.status !== "success") {
    throw new Error(`Upstox ${res.status}: ${body.errors?.[0]?.message ?? "request failed"}`);
  }
  return body.data;
}

/** Finds the Upstox instrument key (e.g. NSE_EQ|INE002A01018) for a Yahoo symbol like RELIANCE.NS. */
export async function findInstrumentKey(yahooSymbol: string, token: string): Promise<string | null> {
  const m = yahooSymbol.match(/^(.+)\.(NS|BO)$/);
  if (!m) return null;
  const [, ticker, suffix] = m;
  const exchange = suffix === "NS" ? "NSE" : "BSE";
  const q = new URLSearchParams({ query: ticker, exchanges: exchange, segments: "EQ", records: "30" });
  const rows = (await get(`/v2/instruments/search?${q}`, token)) as {
    instrument_key: string;
    trading_symbol: string;
    exchange_token?: string;
    segment: string;
  }[];
  const seg = `${exchange}_EQ`;
  // BSE stocks on Yahoo are sometimes listed by scrip code (e.g. 500325.BO).
  const hit =
    rows.find((r) => r.segment === seg && r.trading_symbol?.toUpperCase() === ticker.toUpperCase()) ??
    rows.find((r) => r.segment === seg && r.exchange_token === ticker);
  return hit?.instrument_key ?? null;
}

export type Candle = { date: Date; open: number; high: number; low: number; close: number; volume: number };

function parseCandles(rows: unknown[][]): Candle[] {
  return rows
    .map((c) => ({
      date: new Date(String(c[0])),
      open: Number(c[1]),
      high: Number(c[2]),
      low: Number(c[3]),
      close: Number(c[4]),
      volume: Number(c[5] ?? 0),
    }))
    .filter((c) => Number.isFinite(c.close) && Number.isFinite(c.low));
}

const ymd = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(d);

/** About a year of daily candles, oldest first, including today's live candle. */
export async function dailyCandles(instrumentKey: string, from: Date, token: string): Promise<Candle[]> {
  const key = encodeURIComponent(instrumentKey);
  const [hist, today] = await Promise.all([
    get(`/v3/historical-candle/${key}/days/1/${ymd(new Date())}/${ymd(from)}`, token),
    get(`/v3/historical-candle/intraday/${key}/days/1`, token).catch(() => ({ candles: [] })),
  ]);
  const byDay = new Map<string, Candle>();
  for (const c of parseCandles(hist?.candles ?? [])) byDay.set(ymd(c.date), c);
  for (const c of parseCandles(today?.candles ?? [])) byDay.set(ymd(c.date), c); // live candle wins
  return [...byDay.values()].sort((a, b) => a.date.getTime() - b.date.getTime());
}

/** Live last traded prices, keyed by instrument key. Up to 500 keys per call. */
export async function lastPrices(instrumentKeys: string[], token: string): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (let i = 0; i < instrumentKeys.length; i += 500) {
    const batch = instrumentKeys.slice(i, i + 500);
    const q = new URLSearchParams({ instrument_key: batch.join(",") });
    const data = (await get(`/v3/market-quote/ltp?${q}`, token)) as Record<
      string,
      { last_price?: number; instrument_token?: string }
    >;
    for (const v of Object.values(data ?? {})) {
      if (v?.instrument_token && typeof v.last_price === "number") out.set(v.instrument_token, v.last_price);
    }
  }
  return out;
}
