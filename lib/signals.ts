// Reversal signals: hints that a falling stock may be bottoming out.
// All computed from daily bars; none of them is a guarantee.

export type SignalBar = { date: Date; open: number; low: number; high: number; close: number; volume: number };

export type Signal = { ok: boolean; detail: string };

export type Signals = {
  score: number; // how many of the four are met
  // stopped making new lows, trading sideways in a tight range
  base: Signal & { rangePct?: number; daysSinceLow?: number };
  // reclaimed and holding above the 50 or 200 DMA
  ma: Signal & { dma50?: number | null; dma200?: number | null; vs50?: number | null; vs200?: number | null; held50?: boolean; held200?: boolean };
  // RSI dipped below 30 and crossed back above, ideally with a higher RSI low
  rsi: Signal & { value?: number; min30d?: number; divergence?: boolean };
  // heavy buying volume on a green day near the low
  volume: Signal & { bestMult?: number | null; bestDate?: string | null; nearLow?: boolean };
};

const BASE_DAYS = 15;          // ~3 weeks of trading
const BASE_MAX_RANGE_PCT = 8;  // high-to-low range allowed in the base
const HOLD_DAYS = 3;           // closes in a row above the DMA to count as "holding"
const RSI_PERIOD = 14;
const RSI_LOOKBACK = 30;       // how recently RSI must have been oversold
const VOL_LOOKBACK = 10;       // how recently the volume spike must have happened
const VOL_MULT = 1.5;          // spike = this many times the 20-day average volume
const NEAR_LOW_PCT = 5;        // spike day must be within this % of the 3-month low

const pct = (n: number) => `${n.toFixed(1)}%`;
const day = (d: Date) => d.toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "Asia/Kolkata" });

function sma(values: number[], period: number, end: number): number | null {
  if (end + 1 < period) return null;
  let sum = 0;
  for (let i = end - period + 1; i <= end; i++) sum += values[i];
  return sum / period;
}

/** Wilder's RSI for every bar (NaN until there is enough history). */
export function rsiSeries(closes: number[], period = RSI_PERIOD): number[] {
  const out = new Array<number>(closes.length).fill(NaN);
  if (closes.length <= period) return out;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const ch = closes[i] - closes[i - 1];
    if (ch > 0) gain += ch;
    else loss -= ch;
  }
  gain /= period;
  loss /= period;
  const rsi = () => (loss === 0 ? 100 : 100 - 100 / (1 + gain / loss));
  out[period] = rsi();
  for (let i = period + 1; i < closes.length; i++) {
    const ch = closes[i] - closes[i - 1];
    gain = (gain * (period - 1) + Math.max(ch, 0)) / period;
    loss = (loss * (period - 1) + Math.max(-ch, 0)) / period;
    out[i] = rsi();
  }
  return out;
}

function baseSignal(bars: SignalBar[], low3m: number): Signals["base"] {
  if (bars.length < BASE_DAYS + 5) return { ok: false, detail: "Not enough history" };
  const recent = bars.slice(-BASE_DAYS);
  const lo = Math.min(...recent.map((b) => b.low));
  const hi = Math.max(...recent.map((b) => b.high));
  const rangePct = ((hi - lo) / lo) * 100;
  // Trading days since the lowest low of the last ~3 months (today included).
  const win = bars.slice(-63);
  let lowIdx = 0;
  for (let i = 0; i < win.length; i++) if (win[i].low <= win[lowIdx].low) lowIdx = i;
  const daysSinceLow = win.length - 1 - lowIdx;
  const vals = { rangePct, daysSinceLow };
  // A 3-month low inside the window means it has not stopped making new lows yet.
  if (lo <= low3m) return { ok: false, detail: `New 3-month low within the last 3 wks`, ...vals };
  if (rangePct > BASE_MAX_RANGE_PCT) return { ok: false, detail: `No new lows, but ${pct(rangePct)} range is wide`, ...vals };
  return { ok: true, detail: `3 wks sideways, ${pct(rangePct)} range`, ...vals };
}

function maSignal(closes: number[]): Signals["ma"] {
  const last = closes.length - 1;
  const held = (period: number) => {
    for (let i = last - HOLD_DAYS + 1; i <= last; i++) {
      const m = sma(closes, period, i);
      if (m == null || closes[i] <= m) return false;
    }
    return true;
  };
  const m50 = sma(closes, 50, last);
  const m200 = sma(closes, 200, last);
  const above50 = held(50);
  const above200 = held(200);
  const gap = (m: number | null) => (m == null ? null : ((closes[last] - m) / m) * 100);
  const vs50 = gap(m50);
  const vs200 = gap(m200);
  const fmt = (v: number | null) => (v == null ? "n/a" : `${v >= 0 ? "+" : ""}${pct(v)}`);
  const detail = `50D ${fmt(vs50)} · 200D ${fmt(vs200)}`;
  const vals = { dma50: m50, dma200: m200, vs50, vs200, held50: above50, held200: above200 };
  if (above200) return { ok: true, detail: `Holding above 200 DMA (${detail})`, ...vals };
  if (above50) return { ok: true, detail: `Holding above 50 DMA (${detail})`, ...vals };
  return { ok: false, detail: `Below DMAs (${detail})`, ...vals };
}

function rsiSignal(bars: SignalBar[]): Signals["rsi"] {
  const rsi = rsiSeries(bars.map((b) => b.close));
  const last = bars.length - 1;
  const now = rsi[last];
  if (!Number.isFinite(now)) return { ok: false, detail: "Not enough history" };

  const from = Math.max(RSI_PERIOD, last - RSI_LOOKBACK);
  let minIdx = from;
  for (let i = from; i <= last; i++) if (rsi[i] < rsi[minIdx]) minIdx = i;
  const minRsi = rsi[minIdx];
  const wasOversold = minRsi < 30;
  const recovered = now >= 30 && now <= 50;

  // Divergence: a later price low at (or below) the oversold low, with a higher RSI.
  let divergence = false;
  if (wasOversold) {
    const refLow = bars[minIdx].low;
    for (let i = minIdx + 3; i <= last; i++) {
      if (bars[i].low <= refLow * 1.02 && rsi[i] > minRsi + 2) {
        divergence = true;
        break;
      }
    }
  }

  const n = now.toFixed(0);
  const vals = { value: now, min30d: minRsi, divergence };
  if (wasOversold && recovered) {
    return {
      ok: true,
      detail: divergence ? `Back above 30 with higher low` : `Back above 30 from ${minRsi.toFixed(0)}`,
      ...vals,
    };
  }
  if (now < 30) return { ok: false, detail: `Still oversold`, ...vals };
  if (wasOversold) return { ok: false, detail: `Bounced past 50 already`, ...vals };
  return { ok: false, detail: `Not oversold recently (low ${minRsi.toFixed(0)})`, ...vals };
}

function volumeSignal(bars: SignalBar[], low3m: number): Signals["volume"] {
  const vols = bars.map((x) => x.volume);
  // Best green day near the low (counts for the signal), and best green day overall (for context).
  let hit: { mult: number; date: Date } | null = null;
  let top: { mult: number; date: Date; nearLow: boolean } | null = null;
  for (let i = Math.max(21, bars.length - VOL_LOOKBACK); i < bars.length; i++) {
    const b = bars[i];
    const green = b.close > b.open && b.close > bars[i - 1].close;
    if (!green || b.volume <= 0) continue;
    const avg = sma(vols, 20, i - 1);
    if (!avg) continue;
    const nearLow = ((b.low - low3m) / low3m) * 100 <= NEAR_LOW_PCT;
    const mult = b.volume / avg;
    if (!top || mult > top.mult) top = { mult, date: b.date, nearLow };
    if (nearLow && mult >= VOL_MULT && (!hit || mult > hit.mult)) hit = { mult, date: b.date };
  }
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  if (hit) {
    return {
      ok: true,
      detail: `Green day ${day(hit.date)} near the low`,
      bestMult: hit.mult,
      bestDate: iso(hit.date),
      nearLow: true,
    };
  }
  if (!top) return { ok: false, detail: `No green days in last ${VOL_LOOKBACK}`, bestMult: null, bestDate: null, nearLow: false };
  return {
    ok: false,
    detail: top.mult >= VOL_MULT ? `Spike ${day(top.date)}, but not near the low` : `Best green day ${day(top.date)}, need ${VOL_MULT}×`,
    bestMult: top.mult,
    bestDate: iso(top.date),
    nearLow: top.nearLow,
  };
}

/** bars: about a year of daily bars, oldest first, last bar = today. low3m: lowest low of the prior 3 months. */
export function computeSignals(bars: SignalBar[], low3m: number): Signals {
  const closes = bars.map((b) => b.close);
  const base = baseSignal(bars, low3m);
  const ma = maSignal(closes);
  const rsi = rsiSignal(bars);
  const volume = volumeSignal(bars, low3m);
  const score = [base, ma, rsi, volume].filter((s) => s.ok).length;
  return { base, ma, rsi, volume, score };
}
