import { db, type StockRow } from "@/lib/supabase";
import { checkStock, exchangesFromEnv, rulesFromEnv, type LowCheck, type CheckRules, type DataSource } from "@/lib/market";
import { findInstrumentKey, lastPrices, upstoxToken } from "@/lib/upstox";
import { sendTelegram, escapeHtml } from "@/lib/telegram";

export function todayIST(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
}

const inr = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 2 });

function checkToColumns(c: LowCheck & { source?: DataSource }) {
  return {
    data_source: c.source ?? null,
    last_price: c.price,
    low_3m: c.low3m,
    low_3m_date: c.low3mDate,
    high_3m: c.high3m,
    low_52w: c.low52w ?? null,
    avg_52w: c.avg52w != null ? Number(c.avg52w.toFixed(2)) : null,
    distance_pct: Number(c.distancePct.toFixed(2)),
    status: c.status,
    signals: c.signals ?? null,
    last_checked_at: new Date().toISOString(),
    last_error: null,
  };
}

/**
 * Makes sure each stock has its Upstox instrument key (looked up once, then saved).
 * Returns the keys by stock id. Empty when there's no Upstox token today.
 */
export async function ensureUpstoxKeys(
  stocks: Pick<StockRow, "id" | "symbol" | "upstox_key">[],
  token: string | null,
): Promise<Map<string, string>> {
  const keys = new Map<string, string>();
  if (!token) return keys;
  await mapLimited(stocks, 3, async (s) => {
    let key = s.upstox_key;
    if (!key) {
      key = await findInstrumentKey(s.symbol, token).catch(() => null);
      if (key) await db().from("stocks").update({ upstox_key: key }).eq("id", s.id);
    }
    if (key) keys.set(s.id, key);
  });
  return keys;
}

/** Refreshes one stock's numbers without sending alerts (used right after adding it). */
export async function refreshStock(
  stock: Pick<StockRow, "id" | "symbol" | "upstox_key">,
  rules: CheckRules = rulesFromEnv(),
) {
  try {
    const token = await upstoxToken();
    const key = (await ensureUpstoxKeys([stock], token)).get(stock.id);
    const c = await checkStock(stock.symbol, rules, token && key ? { token, instrumentKey: key } : undefined);
    const { error } = await db().from("stocks").update(checkToColumns(c)).eq("id", stock.id);
    if (error) throw new Error(`Couldn't save prices: ${error.message}`);
  } catch (e) {
    await db()
      .from("stocks")
      .update({ status: "error", last_error: String(e instanceof Error ? e.message : e), last_checked_at: new Date().toISOString() })
      .eq("id", stock.id);
  }
}

type Outcome = { stock: StockRow; check?: LowCheck; error?: string };

async function mapLimited<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

export type CheckSummary = {
  source: DataSource | "mixed";
  checked: number;
  failed: number;
  alerts: { symbol: string; kind: string; price: number }[];
  telegramError?: string;
};

/** Checks every stock in the watchlist and sends one Telegram message for new alerts. */
export async function runCheck(): Promise<CheckSummary> {
  const rules = rulesFromEnv();
  const today = todayIST();

  const { data, error } = await db().from("stocks").select("*").in("exchange", exchangesFromEnv()).order("symbol");
  if (error) throw new Error(error.message);
  const stocks = (data ?? []) as StockRow[];

  // Upstox (real time) when today's token is approved; Yahoo otherwise.
  const token = await upstoxToken();
  const keys = await ensureUpstoxKeys(stocks, token);
  const ltp = token && keys.size ? await lastPrices([...keys.values()], token).catch(() => new Map<string, number>()) : new Map<string, number>();

  const outcomes: Outcome[] = await mapLimited(stocks, 4, async (stock) => {
    try {
      const key = keys.get(stock.id);
      const upstox = token && key ? { token, instrumentKey: key, livePrice: ltp.get(key) } : undefined;
      return { stock, check: await checkStock(stock.symbol, rules, upstox) };
    } catch (e) {
      return { stock, error: e instanceof Error ? e.message : String(e) };
    }
  });

  // Save fresh numbers for every stock.
  const saves = await Promise.all(
    outcomes.map(({ stock, check, error: err }) =>
      db()
        .from("stocks")
        .update(
          check
            ? checkToColumns(check)
            : { status: "error", last_error: err, last_checked_at: new Date().toISOString() },
        )
        .eq("id", stock.id),
    ),
  );
  const saveError = saves.find((r) => r.error)?.error;
  if (saveError) throw new Error(`Couldn't save prices: ${saveError.message}`);

  // Decide which stocks need a new alert: once per stock per day,
  // plus one more if it goes from "near low" to "at low" the same day.
  const toAlert = outcomes.filter(({ stock, check }) => {
    if (!check || check.status === "ok") return false;
    if (stock.last_alert_date !== today) return true;
    return stock.last_alert_status === "near_low" && check.status === "at_low";
  }) as Required<Pick<Outcome, "stock" | "check">>[];

  const sources = new Set(outcomes.map((o) => (o.check as (LowCheck & { source?: DataSource }) | undefined)?.source).filter(Boolean));
  const summary: CheckSummary = {
    source: sources.size > 1 ? "mixed" : sources.has("upstox") ? "upstox" : "yahoo",
    checked: outcomes.filter((o) => o.check).length,
    failed: outcomes.filter((o) => o.error).length,
    alerts: [],
  };
  if (toAlert.length === 0) return summary;

  const lines = toAlert.map(({ stock, check }) => {
    const label = escapeHtml(stock.symbol.replace(/\.(NS|BO)$/, ""));
    const exch = stock.exchange ?? "";
    const verdict =
      check.status === "at_low"
        ? `At 3-month low. Previous low ${inr.format(check.low3m)} on ${check.low3mDate}`
        : `${check.distancePct.toFixed(2)}% above 3-month low of ${inr.format(check.low3m)}`;
    return `<b>${label}</b> ${exch} ${inr.format(check.price)}\n${verdict}`;
  });
  const message = `📉 <b>3-month low alert</b>\n\n${lines.join("\n\n")}`;

  try {
    await sendTelegram(message);
  } catch (e) {
    // Don't mark as alerted, so the next run tries again.
    summary.telegramError = e instanceof Error ? e.message : String(e);
    return summary;
  }

  await db().from("alerts").insert(
    toAlert.map(({ stock, check }) => ({
      stock_id: stock.id,
      symbol: stock.symbol,
      kind: check.status,
      price: check.price,
      low_3m: check.low3m,
    })),
  );
  await Promise.all(
    toAlert.map(({ stock, check }) =>
      db().from("stocks").update({ last_alert_date: today, last_alert_status: check.status }).eq("id", stock.id),
    ),
  );

  summary.alerts = toAlert.map(({ stock, check }) => ({ symbol: stock.symbol, kind: check.status, price: check.price }));
  return summary;
}
