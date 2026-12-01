"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { AlertRow, StockRow } from "@/lib/supabase";

type Hit = { symbol: string; name: string; exchange: "NSE" | "BSE" };
type Notice = { text: string; bad?: boolean } | null;

const inr = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 2 });
const when = new Intl.DateTimeFormat("en-IN", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Kolkata" });

function ticker(symbol: string) {
  return symbol.replace(/\.(NS|BO)$/, "");
}

function statusText(s: StockRow): string {
  if (s.status === "error") return s.last_error ?? "Couldn't fetch price";
  if (s.status === "at_low") return "At 3-month low";
  if (s.distance_pct == null) return "Waiting for first check";
  const pct = `${Number(s.distance_pct).toFixed(1)}% above low`;
  return s.status === "near_low" ? `Near low, ${pct}` : pct;
}

/** Where the price sits against the 52-week low: "below" = at or under it (new low), "near" = within nearPct above. */
function vs52w(s: StockRow, nearPct: number): { kind: "below" | "near" | null; pct: number | null } {
  if (s.last_price == null || !s.low_52w || s.status === "error") return { kind: null, pct: null };
  const pct = ((s.last_price - s.low_52w) / s.low_52w) * 100;
  if (pct <= 0) return { kind: "below", pct };
  if (nearPct > 0 && pct <= nearPct) return { kind: "near", pct };
  return { kind: null, pct };
}

type UpstoxStatus = { configured: false } | { configured: true; live: boolean; expiresAt?: string; userId?: string };

/** Swap in the live price (and its distance from the 3-month low) when we have one. */
function withLive(s: StockRow, live: number | undefined): StockRow {
  if (live == null || s.status === "error") return s;
  const distance = s.low_3m ? ((live - s.low_3m) / s.low_3m) * 100 : s.distance_pct;
  return { ...s, last_price: live, distance_pct: distance };
}

const LIVE_MS_UPSTOX = 5_000; // Upstox: real time, refresh every 5 s
const LIVE_MS_YAHOO = 60_000; // Yahoo fallback: delayed anyway, refresh every minute

function money(v: number | null): string {
  return v != null ? inr.format(v) : "—";
}

const fmt1 = (v: number | null | undefined, suffix = "") => (v == null ? "—" : `${v.toFixed(1)}${suffix}`);
const signed = (v: number | null | undefined) => (v == null ? "—" : `${v >= 0 ? "+" : ""}${v.toFixed(1)}%`);

type Verdict = { kind: "buy" | "wait" | "no"; label: string; reason: string; next?: string };

/**
 * Buy  = 3+ of 4 signals AND price below its 52-week average (buying at a discount).
 *        Never all at once: buy in 3 tranches.
 *          1st 30%: valuation attractive (below 52W avg) and support holds
 *          2nd 30%: trend reversal, holding above the 50 DMA
 *          last 40%: quarterly earnings confirm recovery (check results yourself)
 * Wait = 2 signals, or 3+ signals but price is above the 52-week average.
 * No   = 0–1 signals (still falling / no sign of a bottom yet).
 */
function verdictFor(s: StockRow): Verdict | null {
  const g = s.signals;
  if (s.status === "error" || !g || g.base.rangePct === undefined || s.last_price == null) return null;
  const vsAvg = s.avg_52w ? ((s.last_price - s.avg_52w) / s.avg_52w) * 100 : null;
  const avgText =
    vsAvg == null ? "52W avg n/a" : `${Math.abs(vsAvg).toFixed(1)}% ${vsAvg < 0 ? "below" : "above"} 52W avg`;
  const belowAvg = vsAvg != null && vsAvg < 0;

  if (g.score >= 3 && belowAvg) {
    if (g.ma.held50) {
      return {
        kind: "buy",
        label: "Buy 2nd 30%",
        reason: `Tranche 2 of 3 · above 50 DMA · ${avgText}`,
        next: "Last 40% after quarterly results confirm recovery",
      };
    }
    return {
      kind: "buy",
      label: "Buy 1st 30%",
      reason: `Tranche 1 of 3 · ${g.score}/4 signals · ${avgText}`,
      next: "Next 30% once it holds above the 50 DMA",
    };
  }
  if (g.score >= 3) return { kind: "wait", label: "Wait", reason: `${g.score}/4 signals, but ${avgText}` };
  if (g.score === 2) return { kind: "wait", label: "Wait", reason: `2/4 signals · ${avgText}` };
  return { kind: "no", label: "No", reason: `${g.score}/4 signals · no bottom yet` };
}

function VerdictCell({ s }: { s: StockRow }) {
  const v = verdictFor(s);
  if (!v) return <td className="sub">—</td>;
  return (
    <td className="verdict-cell">
      <span className={`verdict ${v.kind}`}>{v.label}</span>
      <div className="sub">{v.reason}</div>
      {v.next && <div className="sub next">Next: {v.next}</div>}
    </td>
  );
}

/** One signal cell: ✓/– mark, the current value, and a short note under it. */
function SignalCell({ ok, value, note, title }: { ok: boolean; value: string; note: string; title?: string }) {
  return (
    <td className={`sig ${ok ? "on" : "off"}`} title={title}>
      <div className="val num">
        <span className="mark" aria-hidden="true">{ok ? "✓" : "–"}</span>
        <span className="sr">{ok ? "Met: " : "Not met: "}</span>
        {value}
      </div>
      <div className="sub">{note}</div>
    </td>
  );
}

function SignalCells({ s }: { s: StockRow }) {
  const g = s.signals;
  if (!g || g.base.rangePct === undefined) {
    return (
      <td colSpan={6} className="sub">
        Click &ldquo;Check prices now&rdquo; to calculate signals
      </td>
    );
  }
  const { base, ma, rsi, volume } = g;
  return (
    <>
      <td className={`n score s${g.score}`}>
        <strong className="num">{g.score}/4</strong>
      </td>
      <SignalCell
        ok={base.ok}
        value={`${fmt1(base.rangePct, "%")} range`}
        note={`Low ${base.daysSinceLow}d ago · need ≥15d, ≤8%`}
        title={base.detail}
      />
      <SignalCell
        ok={!!ma.held50}
        value={signed(ma.vs50)}
        note={ma.dma50 != null ? `DMA ${inr.format(ma.dma50)}` : "Not enough data"}
        title={ma.detail}
      />
      <SignalCell
        ok={!!ma.held200}
        value={signed(ma.vs200)}
        note={ma.dma200 != null ? `DMA ${inr.format(ma.dma200)}` : "Not enough data"}
        title={ma.detail}
      />
      <SignalCell
        ok={rsi.ok}
        value={`${fmt1(rsi.value)}${rsi.divergence ? " ↗" : ""}`}
        note={`30d low ${fmt1(rsi.min30d)} · ${rsi.detail}`}
        title={rsi.detail}
      />
      <SignalCell
        ok={volume.ok}
        value={volume.bestMult != null ? `${volume.bestMult.toFixed(1)}×` : "—"}
        note={volume.detail}
        title="Biggest green-day volume vs 20-day average, last 10 days. Need 1.5× within 5% of the 3-month low."
      />
    </>
  );
}

// If the session has expired, go back to the login page.
async function api(input: string, init?: RequestInit): Promise<Response> {
  const res = await fetch(input, init);
  if (res.status === 401) {
    window.location.replace("/login");
    throw new Error("signed out");
  }
  return res;
}

export default function Home() {
  const [stocks, setStocks] = useState<StockRow[]>([]);
  const [alerts, setAlerts] = useState<AlertRow[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [exchanges, setExchanges] = useState<string[]>(["NSE", "BSE"]);
  const [nearLowPct, setNearLowPct] = useState(2);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<Hit[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const [searchState, setSearchState] = useState<"idle" | "searching" | "done" | "error">("idle");
  const searchSeq = useRef(0);
  const [live, setLive] = useState<Record<string, number>>({});
  const [liveSource, setLiveSource] = useState<"upstox" | "yahoo" | null>(null);
  const [liveAt, setLiveAt] = useState<string | null>(null);
  const [upstox, setUpstox] = useState<UpstoxStatus | null>(null);
  const [tokenInput, setTokenInput] = useState("");
  const [showTokenBox, setShowTokenBox] = useState(false);

  const load = useCallback(async () => {
    const res = await api("/api/stocks", { cache: "no-store" });
    const data = await res.json();
    if (!res.ok) {
      setNotice({ text: data.error ?? "Couldn't load your watchlist", bad: true });
    } else {
      setStocks(data.stocks);
      setAlerts(data.alerts);
      if (data.exchanges) setExchanges(data.exchanges);
      if (typeof data.nearLowPct === "number") setNearLowPct(data.nearLowPct);
    }
    setLoaded(true);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  // Live prices: every 5 s from Upstox, or every minute from Yahoo. Paused while the tab is hidden.
  const pollQuotes = useCallback(async () => {
    try {
      const res = await api("/api/quotes", { cache: "no-store" });
      if (!res.ok) return null;
      const data = await res.json();
      setLive(data.prices ?? {});
      setLiveSource(data.source);
      setLiveAt(data.at);
      setUpstox(data.upstox);
      return data.source as "upstox" | "yahoo";
    } catch {
      return null;
    }
  }, []);

  useEffect(() => {
    if (!loaded || stocks.length === 0) return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      const src = document.visibilityState === "visible" ? await pollQuotes() : liveSource;
      if (!stop) timer = setTimeout(tick, src === "upstox" ? LIVE_MS_UPSTOX : LIVE_MS_YAHOO);
    };
    tick();
    const onVis = () => {
      if (document.visibilityState === "visible") {
        clearTimeout(timer);
        tick();
      }
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      stop = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVis);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded, stocks.length, pollQuotes]);

  // Search as you type (debounced)
  useEffect(() => {
    const q = query.trim();
    const seq = ++searchSeq.current;
    if (q.length < 2) {
      setHits([]);
      setSearchState("idle");
      return;
    }
    setSearchState("searching");
    const t = setTimeout(async () => {
      try {
        const res = await api(`/api/search?q=${encodeURIComponent(q)}`);
        const data = await res.json();
        if (seq !== searchSeq.current) return;
        setHits(data.results ?? []);
        setSearchState(res.ok ? "done" : "error");
      } catch {
        if (seq === searchSeq.current) {
          setHits([]);
          setSearchState("error");
        }
      }
    }, 300);
    return () => clearTimeout(t);
  }, [query]);

  async function add(hit: Hit) {
    setBusy(`add:${hit.symbol}`);
    setHits([]);
    setQuery("");
    const res = await api("/api/stocks", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ symbol: hit.symbol, name: hit.name }),
    });
    const data = await res.json();
    setNotice(res.ok ? { text: `Added ${ticker(hit.symbol)} to your watchlist.` } : { text: data.error, bad: true });
    await load();
    setBusy(null);
  }

  async function remove(s: StockRow) {
    if (!confirm(`Remove ${ticker(s.symbol)} from your watchlist?`)) return;
    setBusy(`del:${s.id}`);
    const res = await api(`/api/stocks/${s.id}`, { method: "DELETE" });
    if (!res.ok) setNotice({ text: `Couldn't remove ${ticker(s.symbol)}. Try again.`, bad: true });
    await load();
    setBusy(null);
  }

  async function checkNow() {
    setBusy("check");
    setNotice(null);
    const res = await api("/api/check", { method: "POST" });
    const data = await res.json();
    if (data.error) setNotice({ text: data.error, bad: true });
    else if (data.telegramError) setNotice({ text: `Prices updated, but the Telegram message failed: ${data.telegramError}`, bad: true });
    else {
      const n = data.alerts.length;
      setNotice({
        text: `Checked ${data.checked} stock${data.checked === 1 ? "" : "s"}. ${
          n ? `Sent ${n} alert${n === 1 ? "" : "s"} to Telegram.` : "No new alerts."
        }${data.failed ? ` ${data.failed} couldn't be fetched.` : ""}`,
      });
    }
    await load();
    setBusy(null);
  }

  async function signOut() {
    setBusy("out");
    await fetch("/api/logout", { method: "POST" });
    window.location.replace("/login");
  }

  async function requestUpstox() {
    setBusy("upx");
    const res = await api("/api/upstox/request?force=1", { method: "POST" });
    const data = await res.json();
    setNotice(
      res.ok
        ? { text: "Approval request sent. Approve it on WhatsApp or in the Upstox app, then wait a few seconds." }
        : { text: data.error, bad: true },
    );
    setBusy(null);
  }

  async function saveToken() {
    setBusy("upx");
    const res = await api("/api/upstox/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: tokenInput }),
    });
    const data = await res.json();
    if (res.ok) {
      setTokenInput("");
      setShowTokenBox(false);
      setNotice({ text: "Upstox connected. Prices are now live." });
      await pollQuotes();
    } else setNotice({ text: data.error, bad: true });
    setBusy(null);
  }

  async function testTelegram() {
    setBusy("tg");
    const res = await api("/api/telegram-test", { method: "POST" });
    const data = await res.json();
    setNotice(res.ok ? { text: "Test message sent. Check Telegram." } : { text: data.error, bad: true });
    setBusy(null);
  }

  return (
    <main className="wrap">
      <header className="top">
        <div>
          <h1>Aditya Share Market</h1>
          <p>Telegram alerts when a stock on your list falls to its lowest price in 3 months.</p>
        </div>
        <div className="actions">
          <button onClick={testTelegram} disabled={busy !== null}>
            {busy === "tg" ? "Sending…" : "Send test alert"}
          </button>
          <button className="primary" onClick={checkNow} disabled={busy !== null || stocks.length === 0}>
            {busy === "check" ? "Checking…" : "Check prices now"}
          </button>
          <button onClick={signOut} disabled={busy !== null}>
            Sign out
          </button>
        </div>
      </header>

      {notice && (
        <p className={`notice${notice.bad ? " bad" : ""}`} role="status">
          {notice.text}
        </p>
      )}

      {upstox && (
        <div className={`feed ${liveSource === "upstox" ? "on" : "off"}`} role="status">
          <span className="dot" aria-hidden="true" />
          {liveSource === "upstox" ? (
            <span>
              <b>Live · Upstox</b> real-time prices, refreshing every 5 s
              {liveAt && <> · updated {new Date(liveAt).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata" })}</>}
              {upstox.configured && upstox.expiresAt && (
                <> · token valid until {when.format(new Date(upstox.expiresAt))}</>
              )}
            </span>
          ) : !upstox.configured ? (
            <span>
              <b>Yahoo Finance</b> (up to 15 min delay). Upstox isn&apos;t set up: add UPSTOX_API_KEY and
              UPSTOX_API_SECRET (see README).
            </span>
          ) : (
            <>
              <span>
                <b>Yahoo Finance</b> (up to 15 min delay). Upstox isn&apos;t approved today.
              </span>
              <span className="feed-actions">
                <button onClick={requestUpstox} disabled={busy !== null}>
                  {busy === "upx" ? "Sending…" : "Send Upstox approval request"}
                </button>
                <button className="link" onClick={() => setShowTokenBox((v) => !v)}>
                  Paste token instead
                </button>
              </span>
              {showTokenBox && (
                <form
                  className="token-box"
                  onSubmit={(e) => {
                    e.preventDefault();
                    saveToken();
                  }}
                >
                  <label htmlFor="upx-token" className="sr">Upstox access token</label>
                  <input
                    id="upx-token"
                    type="password"
                    autoComplete="off"
                    placeholder="Access token from Upstox developer dashboard"
                    value={tokenInput}
                    onChange={(e) => setTokenInput(e.target.value)}
                  />
                  <button className="primary" disabled={busy !== null || !tokenInput.trim()}>
                    Save
                  </button>
                </form>
              )}
            </>
          )}
        </div>
      )}

      <div className="search">
        <label htmlFor="q">Add a stock</label>
        <input
          id="q"
          type="search"
          autoComplete="off"
          placeholder="Company name or symbol, e.g. Tata Motors"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => e.key === "Escape" && setHits([])}
        />
        <div className={`hint${searchState === "error" ? " bad" : ""}`} role="status">
          {searchState === "searching"
            ? "Searching…"
            : searchState === "error"
              ? "Search isn't working right now. Make sure the app is running, then try again."
              : searchState === "done" && hits.length === 0
                ? `No ${exchanges.join(" or ")} shares match that.`
                : `${exchanges.join(" and ")} listed shares.`}
        </div>
        {hits.length > 0 && (
          <ul className="results">
            {hits.map((h) => (
              <li key={h.symbol}>
                <button className="hit" onClick={() => add(h)} disabled={busy !== null}>
                  <span>{h.name}</span>
                  <small>
                    {ticker(h.symbol)} {h.exchange}
                  </small>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <section>
        <h2>Watchlist</h2>
        {!loaded && <div className="list empty">Loading your watchlist…</div>}
        {loaded && stocks.length === 0 && (
          <div className="list empty">
            <strong>No stocks yet.</strong>
            Search above to add your first one. You&apos;ll get a Telegram alert when it reaches its 3-month low.
          </div>
        )}
        {stocks.length > 0 && (
          <div className="rule" role="note">
            <strong>Buy rule: never put 100% in at one price near a 52-week low.</strong> Buy in 3 tranches:
            <ol>
              <li><b>30%</b> when valuation looks attractive (below 52-week average) and support holds</li>
              <li><b>30%</b> after a trend reversal above the 50-day moving average</li>
              <li><b>40%</b> once quarterly earnings confirm recovery (check results yourself)</li>
            </ol>
          </div>
        )}
        {stocks.length > 0 && (
          <div className="list table-wrap">
            <table className="stocks">
              <thead>
                <tr>
                  <th scope="col">Stock</th>
                  <th scope="col" title="Buy = 3+ signals and price below 52-week average, in 3 tranches (30% / 30% above 50 DMA / 40% after earnings). Wait = 2 signals, or 3+ but above the average. No = 0–1 signals.">Verdict</th>
                  <th scope="col" className="n">Current price</th>
                  <th scope="col" className="n">52-week low</th>
                  <th scope="col" className="n">52-week average</th>
                  <th scope="col">vs 3-month low</th>
                  <th scope="col" className="n" title="How many of the 4 reversal signals are met (50 or 200 DMA counts as one)">Signals</th>
                  <th scope="col" title="No new 3-month low for 3 weeks, trading in a tight range">Base</th>
                  <th scope="col" title="Price vs 50-day average. ✓ = last 3 closes above it">vs 50 DMA</th>
                  <th scope="col" title="Price vs 200-day average. ✓ = last 3 closes above it">vs 200 DMA</th>
                  <th scope="col" title="14-day RSI. ✓ = dipped below 30 in last 30 days, now back between 30 and 50. ↗ = higher RSI low (divergence)">RSI</th>
                  <th scope="col" title="Biggest green-day volume vs 20-day average in the last 10 days">Volume</th>
                  <th scope="col"><span className="sr">Actions</span></th>
                </tr>
              </thead>
              <tbody>
                {stocks.map((row) => withLive(row, live[row.id])).map((s) => {
                  const w = vs52w(s, nearLowPct);
                  return (
                  <tr key={s.id} className={[s.status ?? "", w.kind ? `w52-${w.kind}` : ""].join(" ").trim()}>
                    <th scope="row" className="who">
                      <strong>
                        {ticker(s.symbol)} <small>{s.exchange}</small>
                      </strong>
                      <span title={s.name ?? ""}>{s.name}</span>
                    </th>
                    <VerdictCell s={s} />
                    <td className="n num strong">
                      {money(s.last_price)}
                      {live[s.id] != null && liveSource === "upstox" && <span className="live-dot" title="Live" />}
                    </td>
                    <td className="n num w52">
                      {money(s.low_52w)}
                      {w.kind === "below" && <div className="w52-tag">At / below 52W low</div>}
                      {w.kind === "near" && <div className="w52-tag">{w.pct!.toFixed(1)}% above 52W low</div>}
                    </td>
                    <td className="n num">{money(s.avg_52w)}</td>
                    <td>
                      <div className={`status ${s.status ?? ""}`}>{statusText(s)}</div>
                      {s.low_3m != null && <div className="sub num">3M low {inr.format(s.low_3m)}</div>}
                    </td>
                    <SignalCells s={s} />
                    <td className="n">
                      <button
                        className="remove"
                        onClick={() => remove(s)}
                        disabled={busy !== null}
                        aria-label={`Remove ${ticker(s.symbol)}`}
                      >
                        Remove
                      </button>
                    </td>
                  </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="alerts">
        <h2>Recent alerts</h2>
        {alerts.length === 0 ? (
          <p className="foot" style={{ marginTop: 0 }}>Alerts sent to Telegram will be listed here.</p>
        ) : (
          <ul>
            {alerts.map((a) => (
              <li key={a.id}>
                <span>
                  <strong>{ticker(a.symbol)}</strong> {a.kind === "at_low" ? "hit its 3-month low" : "came near its 3-month low"} at{" "}
                  <span className="num">{inr.format(a.price)}</span>
                </span>
                <time dateTime={a.created_at}>{when.format(new Date(a.created_at))}</time>
              </li>
            ))}
          </ul>
        )}
      </section>

      <p className="foot">
        Prices from Upstox (real time) when connected, otherwise Yahoo Finance, which can lag by up to 15 minutes.
        Signals and verdicts update with each scheduled check (every 5 minutes in market hours). Not investment advice.
      </p>
    </main>
  );
}
