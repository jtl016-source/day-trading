import type { Express } from "express";
import type { Server } from "http";
import fs from "fs";
import path from "path";
import os from "os";
import { execFile } from "child_process";
import Anthropic from "@anthropic-ai/sdk";
import { cacheGet, cacheSet, cacheInvalidate, cacheFlushAll, TTL } from "./cache";
import { XMLParser } from "fast-xml-parser";
import YahooFinance from "yahoo-finance2";
import { db, sqliteRaw } from "./db";
import { QUALITY_GATE } from "@shared/quality-gate"; // RISK DISPLAY: held-out combo verdicts for /api/risk/combo-stats
import { medianSessionDayRangeFromDb } from "@shared/day-range-median"; // RISK DISPLAY: dead-tape baseline (shared with the harness)
import { artifactsDir } from "@shared/artifacts-dir"; // BAXTER_ARTIFACTS_DIR (2026-08-02): standing-artifacts location
import { cachedCandles, downloadStatus, newsArticles, appSettings, signalHistory, discordMessages, discordSignals, tradeJournal } from "@shared/schema";
import { normalizeSymbol } from "@shared/symbol";
import { validateBar } from "@shared/bar-time"; // WRITE-GUARD: grid/ghost/malformed candle filter
import { isOutcomeTransitionAllowed, normalizeSignalSource, isLiveSourceCollision, type SignalSource } from "@shared/outcome-resolver"; // OUTCOME-GUARD + SOURCE-GUARD: immutability matrices (2026-07-31)
import { eq, and, sql, gte, lte, asc, desc } from "drizzle-orm";
import { getLatestBar, getLatestBar1m, getLastTickPrice, getFeedStatus, reloadAll, getMemBars } from "./mw-reader";
import { reconnectMWStudies } from "./live-bars";
import { broadcastOrderCommand, isOrderCommandSocketOpen, getMWSyncStatus, broadcast } from "./live-bars";
import { getCompleteness, requestFullResync, requestReconcile, getAuditStaleness, isSessionOpen } from "./gap-audit"; // MW-SYNC (v2): backfill completeness / gap reporting + full-history reconcile + targeted phantom reconcile + audit staleness + session gate
import { deriveRange } from "./derive-bars"; // 1M-DERIVE: on-demand re-derive of 5m/15m/60m from 1m
import { startYahooLiveFallback, getYahooLiveStatus } from "./yahoo-live"; // YAHOO-FALLBACK: continuous 1m live-poll while no MW study is connected
import { startContractGuard, contractGuardStatus, isMwOffContract, translationActive, frontMonthOffset } from "./contract-guard"; // CONTRACT GUARD (2026-09-17): MW authoritative only while it matches Yahoo's front month
import { orderContractGateReason } from "./live-bars";
import { repairRollMismatch } from "./roll-repair"; // CONTRACT GUARD: heal a window two contract months interleaved
import { getYellowboxDayZones } from "./yellowbox"; // YELLOW-BOX: per-trading-day walk-forward zone endpoint
import { resolveServeWindow, rowCapCheckNeeded, applyRowCapFloor, serveCacheKey, resolveDayZonesWindow, SERVE_ROW_CAP } from "./serve-window"; // SERVE WINDOW (2026-09-24): hard span/row caps for cached-continuous + day-zones
import { registerPmlTml } from "./pml-tml"; // PML/TML: live options-exposure money lines (guide-study mission)
import { registerCloseEstimate } from "./close-estimate"; // CLOSE-EST (2026-08-09 study session): EOD close-estimate zone, display-only
import { getSchedulerStatus } from "./scheduler"; // SCHEDULER (2026-08-02): job status for /api/mw/sync-status
import { registerLedger } from "./ledger"; // FORWARD-VALIDATION LEDGER (2026-08-02): live-vs-backtest drift endpoints + ALERT notifier
import { registerJournal } from "./journal"; // TRADING JOURNAL (2026-08-07): daily review reports + distilled lessons, read-only
import { parseMWML, parseScreenshot, parsePDF } from "./zone-parser";
import { startDiscordReader, stopDiscordReader, getDiscordReaderStatus, deepBackReadAll, reparseAllZones } from "./discord-reader";
import { alertMuteReason, windowsForDay, allWindows, blackoutReason, calendarCovers, loadNewsCalendar, newsCalendarHealth, etDateOf, etWallToUnix } from "./news-blackout"; // 2026-10-01 R2a/R3
import { tradeSettings, pushTokens, registerPushToken, getCurrentTrade, setCurrentTrade, clearCurrentTrade, getActiveTrades, tryClaimOrder, positionGateReason, oppositeDirectionGateReason, netContractsGateReason, apexGuardReason, apexGuardState, orderHoursGateReason, resetApexGuard , inferTradeStatus } from "./trade-state";
import { notifyTradeEvent } from "./trade-notify"; // NOTIFY (2026-08-04): alert when an order can't be placed at all
import { validateSignalRow } from "./signal-guard"; // SIGNAL-INTEGRITY: server-side rule backstop (C1/C2)
import { writeSignalRows, orderSignalGateReason, type SignalWriteRow } from "./fire-admission"; // FIRE ADMISSION (2026-09-24): cross-writer cooldown/one-open choke point + guarded upsert (+ 2026-09-25 order gate)
import { loadPriorFires } from "./catchup"; // B5 (2026-09-25): the tab's engine seed = the server writers' seed (GET /api/signals/prior-fires)
import { getCachedDays } from "./day-cache"; // PERF (2026-07-30): incremental cached-days aggregate (replaces the 3.2s window-fn query)
import { parseZonesFromMessage } from "./discord-zone-parser";
import { learner } from "./discord-learner";

const yahooFinance = new YahooFinance({ suppressNotices: ["yahooSurvey"] });

// Discord webhook — loaded from DB at startup so signals work before client reconnects.
// Uses the already-imported db/appSettings/eq (better-sqlite3 `.all()` is synchronous) so this
// stays a plain top-level statement — no top-level `await`, which esbuild's cjs bundle rejects.
let memDiscordWebhook = "";
try {
  const rows = db.select().from(appSettings).where(eq(appSettings.key, "discord_webhook")).all() as any[];
  if (rows[0]?.value) { memDiscordWebhook = rows[0].value; console.log("[discord] Loaded webhook from DB"); }
} catch { /* non-fatal */ }

const MARKETDATA_BASE = "https://api.marketdata.app/v1";
const LIVE_DATA_KEY = process.env.LIVE_DATA;

async function mdFetch(path: string): Promise<any> {
  if (!LIVE_DATA_KEY) return null;
  const resp = await fetch(`${MARKETDATA_BASE}${path}`, {
    headers: { Authorization: `Bearer ${LIVE_DATA_KEY}` },
  });
  if (!resp.ok) return null;
  return resp.json();
}

async function fetchMarketDataQuote(symbol: string): Promise<any | null> {
  const data = await mdFetch(`/stocks/quotes/${symbol}/?52week=true`);
  if (!data || data.s !== "ok") return null;
  const i = 0;
  return {
    symbol,
    regularMarketPrice: data.last?.[i],
    regularMarketChange: data.change?.[i],
    regularMarketChangePercent: data.changepct?.[i] != null ? data.changepct[i] * 100 : undefined,
    regularMarketVolume: data.volume?.[i],
    regularMarketDayHigh: data.high?.[i] ?? undefined,
    regularMarketDayLow: data.low?.[i] ?? undefined,
    regularMarketOpen: data.open?.[i] ?? undefined,
    regularMarketPreviousClose: data.prevClose?.[i] ?? undefined,
    bid: data.bid?.[i],
    ask: data.ask?.[i],
    bidSize: data.bidSize?.[i],
    askSize: data.askSize?.[i],
    fiftyTwoWeekHigh: data["52weekHigh"]?.[i],
    fiftyTwoWeekLow: data["52weekLow"]?.[i],
    regularMarketTime: data.updated?.[i] ? new Date(data.updated[i] * 1000).toISOString() : undefined,
    fullExchangeName: "MarketData.app",
    shortName: symbol,
    marketState: "REGULAR",
  };
}

async function fetchMarketDataCandles(symbol: string, resolution: string, from: Date, to: Date): Promise<any[]> {
  const fromTs = Math.floor(from.getTime() / 1000);
  const toTs = Math.floor(to.getTime() / 1000);
  const data = await mdFetch(`/stocks/candles/${resolution}/${symbol}/?from=${fromTs}&to=${toTs}`);
  if (!data || data.s !== "ok" || !data.t) return [];
  const candles: any[] = [];
  for (let i = 0; i < data.t.length; i++) {
    if (data.o[i] == null || data.c[i] == null) continue;
    candles.push({
      time: data.t[i],
      open: data.o[i],
      high: data.h[i],
      low: data.l[i],
      close: data.c[i],
      volume: data.v?.[i] ?? 0,
      rth: isRTH(data.t[i]),
    });
  }
  return candles;
}

const POPULAR_SYMBOLS = {
  stocks: [
    { symbol: "AAPL", name: "Apple Inc." },
    { symbol: "MSFT", name: "Microsoft Corp." },
    { symbol: "GOOGL", name: "Alphabet Inc." },
    { symbol: "AMZN", name: "Amazon.com Inc." },
    { symbol: "TSLA", name: "Tesla Inc." },
    { symbol: "NVDA", name: "NVIDIA Corp." },
    { symbol: "META", name: "Meta Platforms" },
    { symbol: "NFLX", name: "Netflix Inc." },
    { symbol: "JPM", name: "JPMorgan Chase" },
    { symbol: "BAC", name: "Bank of America" },
  ],
  etfs: [
    { symbol: "SPY", name: "SPDR S&P 500 ETF" },
    { symbol: "QQQ", name: "Invesco QQQ Trust" },
    { symbol: "DIA", name: "SPDR Dow Jones ETF" },
    { symbol: "IWM", name: "iShares Russell 2000" },
    { symbol: "GLD", name: "SPDR Gold Shares" },
    { symbol: "TLT", name: "iShares 20+ Yr Treasury" },
    { symbol: "XLF", name: "Financial Select SPDR" },
    { symbol: "XLE", name: "Energy Select SPDR" },
  ],
  futures: [
    { symbol: "MES",  name: "Micro E-mini S&P 500 (Live)" },
    { symbol: "ES=F", name: "S&P 500 Futures" },
    { symbol: "NQ=F", name: "NASDAQ 100 Futures" },
    { symbol: "YM=F", name: "Dow Jones Futures" },
    { symbol: "CL=F", name: "Crude Oil Futures" },
    { symbol: "GC=F", name: "Gold Futures" },
    { symbol: "SI=F", name: "Silver Futures" },
    { symbol: "NG=F", name: "Natural Gas Futures" },
  ],
  indices: [
    { symbol: "^GSPC", name: "S&P 500 Index" },
    { symbol: "^IXIC", name: "NASDAQ Composite" },
    { symbol: "^DJI", name: "Dow Jones Industrial" },
    { symbol: "^VIX", name: "CBOE Volatility Index" },
    { symbol: "^RUT", name: "Russell 2000 Index" },
  ],
};

// ET (America/New_York) UTC offset, memoized per UTC-day. An Intl call PER candle is the
// dominant cost when building a continuous-candle response (thousands of bars → seconds of
// CPU, which timed out mobile clients). We do one Intl lookup per calendar day, cache it, then
// derive ET hour/minute/weekday with pure arithmetic. Offsets only change twice a year, so a
// per-day granularity is exact except across the ~02:00 DST switch (irrelevant to RTH hours).
const _etTzFmt = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", timeZoneName: "short" });
const _etOffCache = new Map<number, number>(); // utcDay → offset MINUTES (EST=-300, EDT=-240)
function etOffsetMin(timestampSec: number): number {
  const day = Math.floor(timestampSec / 86400);
  let off = _etOffCache.get(day);
  if (off === undefined) {
    const tz = _etTzFmt.formatToParts(new Date(timestampSec * 1000)).find(p => p.type === "timeZoneName")?.value;
    off = tz === "EST" ? -300 : -240;
    if (_etOffCache.size > 4000) _etOffCache.clear(); // bound memory
    _etOffCache.set(day, off);
  }
  return off;
}

/**
 * Determine if a UTC timestamp is within Regular Trading Hours (RTH): Mon–Fri 9:30 AM – 5:00 PM ET.
 * DST-correct via the memoized ET offset, ~200x cheaper than an Intl call per candle.
 */
function isRTH(timestampSec: number): boolean {
  const etSec = timestampSec + etOffsetMin(timestampSec) * 60;
  const etDow = ((Math.floor(etSec / 86400) % 7) + 4) % 7; // 0=Sun; 1970-01-01 (epoch) was a Thursday
  if (etDow === 0 || etDow === 6) return false;
  const etMin = ((Math.floor(etSec / 60) % 1440) + 1440) % 1440;
  return etMin >= 9 * 60 + 30 && etMin < 17 * 60; // 9:30 AM – 5:00 PM ET
}

// CME ES/MES is CLOSED on the weekend (Fri 5:00 PM ET → Sun 6:00 PM ET) and during the daily
// 5:00–6:00 PM ET maintenance halt. Any bar timestamped inside those windows is phantom/corrupt
// (e.g. Yahoo returns a handful of low-volume Saturday bars) and must never reach the chart — a
// single isolated closed-session bar surrounded by gaps renders as a "thin vertical line" spike.
function isMarketClosed(timestampSec: number): boolean {
  const etSec = timestampSec + etOffsetMin(timestampSec) * 60;
  const etDow = ((Math.floor(etSec / 86400) % 7) + 4) % 7; // 0=Sun … 6=Sat
  const etMin = ((Math.floor(etSec / 60) % 1440) + 1440) % 1440;
  if (etDow === 6) return true;                 // Saturday — fully closed
  if (etDow === 5) return etMin >= 17 * 60;     // Friday after 5:00 PM ET
  if (etDow === 0) return etMin < 18 * 60;      // Sunday before 6:00 PM ET
  return etMin >= 17 * 60 && etMin < 18 * 60;   // Mon–Thu daily maintenance halt
}

/**
 * Minimal bar shape the spike filters operate on. Generic so both the DB-row path
 * (mapped candles) and the in-memory MinBar path can share the same logic — the
 * only fields that matter for spike detection are OHLC + volume + time.
 */
type SpikeBar = { open: number; high: number; low: number; close: number; volume: number | null; time: number };

/**
 * Drop a bar whose price track is displaced from its neighbours — a candle that jumped
 * away and came right back. `isSpikeBar` (H-L range vs close) can't see this: a 20pt
 * displaced body on a ~7500 instrument is only ~0.27%, nowhere near the 0.5-2.5% range
 * thresholds, so it passes. A real move never fully retraces to its neighbours in one bar.
 * Compared to `dropWickSpikes` this catches a displaced whole PRICE LEVEL (not a lone wick,
 * which `dropWickSpikes` handles).
 *
 * TWO mechanisms, in order:
 *
 * (1) WINDOWED-MAJORITY CLUSTERING (primary). A naive single-pass "is my body above BOTH
 *     immediate neighbours" test fails on the DENSE INTERLEAVED-PHANTOM pattern documented
 *     on 2026-03-17: a wrong-contract feed bleeds in on alternating-ish minutes, producing
 *     two interwoven price series ~90-100pt apart (real ~6744-53, phantom ~6798-6853). With
 *     pairwise comparison the phantoms SHIELD EACH OTHER — a phantom whose immediate neighbour
 *     is also a phantom looks "consistent" and survives, and worse, once a phantom survives it
 *     can make the adjacent REAL bar look like the outlier and get it dropped instead. Pure
 *     neighbour comparison can't resolve this because it trusts a single neighbour's implicit
 *     classification. Instead, for each low-confidence candidate we take a window of nearby
 *     bars, cluster their CLOSE prices into price tracks (within `clusterTol`), and find the
 *     majority track. A bar off the dominant track whose OWN cluster is a tiny minority (a
 *     lone/near-lone print) is the phantom — regardless of what its immediate neighbour is.
 *     The dominant track is picked by TOTAL VOLUME (not count): real bars trade, phantoms are
 *     thin single prints, so several interleaved phantom RUNS (2026-03-19) still can't out-vote
 *     the real track. Bars proven ON the dominant-volume track are marked CONFIRMED so the
 *     pairwise cleanup can't later re-drop them (protects real high-volume run bars).
 *
 * (2) PAIRWISE DISPLACED-BODY (secondary cleanup, multi-pass). The original test: a body
 *     wholly above/below both surviving neighbour closes. Catches the sparse-region displaced
 *     body the windowed pass skips for lack of context, plus the 2026-07-02T11:40Z V743 case.
 *     Skips CONFIRMED bars. Runs on the survivors of pass (1); multi-pass so newly-isolated
 *     bars get re-judged.
 */
function dropIsolatedSpikes<T extends SpikeBar>(bars: T[]): T[] {
  if (bars.length < 3) return bars;

  const VOL_HARD_FLOOR = 500;   // at/above this a bar is a real move — never a low-vol phantom
  const WINDOW = 9;             // bars considered around the candidate (±4)
  const HALF = Math.floor(WINDOW / 2);

  // Two closes belong to the same price track if within this tolerance. Consecutive real
  // 1m/5m bars drift a few points; a wrong-contract phantom sits ~90-100pt away. Scale with
  // price (0.15% ≈ 10pt at 6750) but floor at 12pt so ordinary volatility never splits a
  // continuous trend into separate clusters.
  const clusterTol = (px: number) => Math.max(12, px * 0.0015);

  const isKept = new Array(bars.length).fill(true);
  // Bars the windowed pass proves are on the dominant-volume track — the pairwise cleanup must
  // not second-guess these (protects real high-volume run bars whose neighbours got thinned).
  const confirmed = new Array(bars.length).fill(false);

  // A large TIME gap means bars across it are legitimately at a different level (session
  // reopen, weekend) — don't let the far side vote on this candidate. Infer the bar interval
  // from the minimum array-adjacent dt, treat > 4x that as a boundary the window won't cross.
  let minDt = Infinity;
  for (let i = 1; i < bars.length; i++) {
    const dt = bars[i].time - bars[i - 1].time;
    if (dt > 0 && dt < minDt) minDt = dt;
  }
  if (!isFinite(minDt) || minDt <= 0) minDt = 60;
  const GAP_DT = minDt * 4;

  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    const vol = b.volume ?? 0;
    // NOTE: no high-volume skip here. High-vol bars ARE evaluated so a genuine high-vol run bar
    // gets CONFIRMED on the anchor track (protecting it from the pairwise cleanup); a high-vol
    // bar that is a lone singleton far off the dominant track is still a phantom (wrong-contract
    // bleed can carry real-looking volume).

    // Gather window neighbours: array-adjacent, still-kept, not across a time gap from i.
    const win: T[] = [];
    for (let j = i - 1, steps = 0; j >= 0 && steps < HALF + 2; j--) {
      if (!isKept[j]) continue;
      if (bars[j + 1].time - bars[j].time > GAP_DT) break; // time gap between j and j+1
      win.push(bars[j]);
      steps++;
    }
    for (let j = i + 1, steps = 0; j < bars.length && steps < HALF + 2; j++) {
      if (bars[j].time - bars[j - 1].time > GAP_DT) break;
      win.push(bars[j]);
      steps++;
    }
    if (win.length < 4) continue; // too little context (sparse/thin region) — leave to pass (2)

    // Cluster candidate + neighbour closes greedily. Each cluster tracks count (n), close-sum
    // (its centre), and total VOLUME. The real price track is the one carrying the most VOLUME
    // — a far more reliable anchor than bare count when several phantom RUNS interleave with the
    // real track (2026-03-19: a ~6583 real track vol 28-32 interwoven with ~6634 and ~6686
    // phantom runs of vol 2-17 — no cluster is a count-majority, but the real one dominates vol).
    const tol = clusterTol(b.close);
    const clusters: { sum: number; n: number; vol: number }[] = [];
    const place = (px: number, v: number) => {
      for (const c of clusters) {
        if (Math.abs(px - c.sum / c.n) <= tol) { c.sum += px; c.n++; c.vol += v; return c; }
      }
      const c = { sum: px, n: 1, vol: v };
      clusters.push(c);
      return c;
    };
    const ownCluster = place(b.close, vol);
    for (const n of win) place(n.close, n.volume ?? 0);

    const total = win.length + 1;
    let anchor = clusters[0];
    for (const c of clusters) if (c.vol > anchor.vol) anchor = c;
    // Candidate is ON the dominant-volume track — confirm it real so the pairwise cleanup below
    // can't later drop it. This protects a genuine high-volume RUN bar whose immediate
    // neighbours were thinned by isSpikeBar (2026-02-20T15:03 MES 1m V11838, mid-rally: its body
    // sits above the two surviving neighbour closes and the naive pairwise test would flag it,
    // but the window shows it's squarely on the dominant-volume track).
    if (ownCluster === anchor || Math.abs(b.close - anchor.sum / anchor.n) <= tol) {
      confirmed[i] = true;
      continue;
    }

    // Off the dominant track. Two PHANTOM signatures — drop on either:
    //  (i)  own cluster is a tiny minority (lone/near-lone print) — catches interleaved phantoms
    //       AND a lone high-vol wrong-contract print (a real fast move is never this isolated
    //       against a full window of the dominant track), OR
    //  (ii) own cluster carries far less volume than the anchor AND the candidate is ABSOLUTELY
    //       thin (vol < floor) — a systematically-thin displaced run. The ABSOLUTE floor is
    //       load-bearing: without it a legit price level sitting just before a giant-volume
    //       news/settlement bar (which becomes the anchor) would be misread as a phantom run.
    const VOL_ABS_FLOOR = 100;
    const anchorMedVol = anchor.vol / anchor.n;
    const tinyCluster = ownCluster.n <= Math.max(1, Math.floor(total / 3));
    const thinDisplaced = vol < VOL_ABS_FLOOR && ownCluster.vol < 0.5 * anchor.vol && vol < 0.5 * anchorMedVol;
    if (tinyCluster || thinDisplaced) {
      isKept[i] = false;
    }
  }

  // (2) Pairwise displaced-body cleanup on the survivors — multi-pass, early-stop.
  let cur = bars.filter((_, i) => isKept[i]);
  const confirmedSet = new WeakSet<object>(bars.filter((_, i) => confirmed[i]) as object[]);
  for (let pass = 0; pass < 4; pass++) {
    const kept: T[] = [];
    let dropped = 0;
    for (let i = 0; i < cur.length; i++) {
      const b = cur[i];
      const prev = kept.length ? kept[kept.length - 1] : undefined;
      const next = cur[i + 1];
      // Skip bars the windowed pass confirmed on the dominant-volume track — never re-drop them.
      if (prev && next && !confirmedSet.has(b as object)) {
        const lo = Math.min(prev.close, next.close);
        const hi = Math.max(prev.close, next.close);
        // Tolerance scales with price — 0.1% or 8pt, whichever is larger.
        const tol = Math.max(8, b.close * 0.001);
        const bodyLow = Math.min(b.open, b.close);
        const bodyHigh = Math.max(b.open, b.close);
        // Entire body sits above both neighbour closes, or below both.
        if (bodyLow > hi + tol || bodyHigh < lo - tol) { dropped++; continue; }
      }
      kept.push(b);
    }
    cur = kept;
    if (dropped === 0) break;
  }
  return cur;
}

/**
 * Drop a low-volume LONE-WICK spike: a bar whose HIGH or LOW pokes out beyond a local
 * high/low envelope built from its temporal neighbours, when volume says it can't be a
 * real move. This is the primary glitch filter — the concrete case it targets is the
 * 2026-07-02T11:40Z MES 5m bar `O7561.5 H7563.5 L7560.75 C7563` sitting among ~7546-47
 * bars: a ~15pt displaced spike that `isSpikeBar` misses (range/close ≈ 0.037%) and
 * `dropIsolatedSpikes` misses too (its BODY overlaps the neighbours, only the wick pokes).
 *
 * Discriminator is VOLUME — true glitches are near-zero volume; real news/settlement
 * moves are V400+. We NEVER drop a bar on displacement alone.
 *
 * Envelope is TWO-SIDED with NO interval/adjacency gating: up to 3 already-kept bars
 * before + up to 3 raw bars after. An earlier version gated neighbours to within ~3x the
 * inferred bar interval to avoid flagging real session-gap/weekend-reopen bars — but that
 * also let deep-overnight / holiday phantoms through, because the DB has GENUINE gaps in
 * low-liquidity periods so their neighbours were "too far" and never compared. Union of
 * both: no time gating, but volume is the guard against dropping a legitimate reopen.
 *
 * Two independent drop tests per low-poke candidate:
 *   (1) relative/absolute low volume + extreme pokes out of the envelope, OR
 *   (2) "lone wick" — the extreme pokes out but the BODY stays inside the envelope
 *       (a spike that returned), dropped regardless of the relative-volume test, UNLESS
 *       volume clears a hard floor that guarantees a real move.
 *
 * Multi-pass: interleaved phantoms shield each other on pass 1 and only become isolated
 * once the outer ones are gone. Iterate a few passes, stop early when a pass drops nothing.
 */
function dropWickSpikes<T extends SpikeBar>(bars: T[]): T[] {
  if (bars.length < 3) return bars;

  const VOL_ABS_FLOOR = 100;        // volume below this is "low" on its own
  const VOL_REL_FRAC = 0.15;        // ...or below 15% of the local median volume
  const VOL_HARD_FLOOR = 500;       // volume at/above this is ALWAYS a real move — never dropped
  const LONE_WICK_HARD_FLOOR = 500; // lone-wick test is skipped above this volume too

  const median = (xs: number[]): number => {
    if (!xs.length) return 0;
    const s = [...xs].sort((a, b) => a - b);
    const m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  };

  let cur = bars;
  for (let pass = 0; pass < 4; pass++) {
    const kept: T[] = [];
    let dropped = 0;

    for (let i = 0; i < cur.length; i++) {
      const b = cur[i];
      const vol = b.volume ?? 0;

      // High-volume bars are always real moves — never candidates.
      if (vol >= VOL_HARD_FLOOR) { kept.push(b); continue; }

      // Neighbour envelope: up to 3 already-kept before + up to 3 raw after. No time gating.
      const before = kept.slice(-3);
      const after = cur.slice(i + 1, i + 4);
      const neigh = [...before, ...after];
      if (neigh.length < 2) { kept.push(b); continue; }

      const envHigh = Math.max(...neigh.map(n => n.high));
      const envLow = Math.min(...neigh.map(n => n.low));
      // Tighter tolerance for already-low-volume candidates (<100). A 2026-07-02 audit found
      // ~100 isolated single-print glitches (volume 2-97, median ~15-20, scattered across 9
      // months of history) whose poke was 6-8pt — just under the flat 8pt floor, so they slipped
      // through. A real MES print is never the ONLY trade in a whole bucket while ALSO displaced
      // several points from neighbours, so tightening here is low-risk. Unchanged for vol>=100.
      const tol = vol < 100 ? Math.max(5, b.close * 0.0007) : Math.max(8, b.close * 0.001);

      const pokesHigh = b.high > envHigh + tol;
      const pokesLow = b.low < envLow - tol;
      if (!pokesHigh && !pokesLow) { kept.push(b); continue; }

      // Volume context.
      const medVol = median(neigh.map(n => n.volume ?? 0));
      const lowVol = vol < VOL_ABS_FLOOR || (medVol > 0 && vol < VOL_REL_FRAC * medVol);

      // Test (2) — lone wick: extreme pokes but the BODY stays inside the envelope.
      const bodyLow = Math.min(b.open, b.close);
      const bodyHigh = Math.max(b.open, b.close);
      const bodyInside = bodyLow >= envLow - tol && bodyHigh <= envHigh + tol;
      const loneWick = bodyInside && vol < LONE_WICK_HARD_FLOOR;

      // Test (1) — displaced extreme with genuinely low volume.
      if ((lowVol && (pokesHigh || pokesLow)) || loneWick) {
        dropped++;
        continue;
      }
      kept.push(b);
    }

    cur = kept;
    if (dropped === 0) break;
  }
  return cur;
}

/**
 * Drop any COMPLETED bar with volume 0/null outright — no poke/envelope test needed.
 * MES is a heavily-traded micro future; a genuinely completed bar with zero contracts
 * traded across the whole bucket is never real market data (it's a placeholder written
 * while a data source was catching up, e.g. during a resync gap). `dropWickSpikes` only
 * catches a zero-volume bar when it POKES relative to its neighbours — but most zero-vol
 * bars sit in multi-bar RUNS where every neighbour is ALSO zero-vol, so nothing pokes and
 * they all sail through undetected (found via a 2026-07-02 audit: 1,338 such 1m bars
 * across 272 runs, only ~60 of which happened to poke and get caught). Exempts the LAST
 * bar in the array — that's always the current forming/most-recent bar, which can
 * legitimately show volume 0 for a moment before the next tick/relay update lands.
 */
function dropCompletedGhostBars<T extends SpikeBar>(bars: T[]): T[] {
  if (bars.length < 2) return bars;
  const lastIdx = bars.length - 1;
  return bars.filter((b, i) => i === lastIdx || (b.volume != null && b.volume !== 0));
}

function mapQuotes(quotes: any[]): any[] {
  return quotes
    .filter((q: any) => q.open != null && q.close != null && q.high != null && q.low != null)
    .map((q: any) => {
      const timeSec = Math.floor(new Date(q.date).getTime() / 1000);
      return {
        time: timeSec,
        open: q.open,
        high: q.high,
        low: q.low,
        close: q.close,
        volume: q.volume ?? 0,
        rth: isRTH(timeSec),
      };
    });
}

/** Fetch a single chart chunk from Yahoo Finance */
async function fetchChunk(symbol: string, period1: Date, period2: Date, interval: string): Promise<any[]> {
  try {
    const result = await yahooFinance.chart(symbol, {
      period1,
      period2,
      interval: interval as any,
    });
    return mapQuotes(result.quotes || []);
  } catch {
    return [];
  }
}

// ── Yahoo Finance backfill ───────────────────────────────────────────────────
// Maps short internal symbols to Yahoo Finance continuous-contract tickers.
function toYahooSymbol(sym: string): string {
  const MAP: Record<string, string> = {
    // Micro contracts → use the standard contract for Yahoo Finance (same price, 1/10 size)
    MES: "ES=F", MNQ: "NQ=F", MYM: "YM=F", M2K: "RTY=F", MCL: "CL=F", MGC: "GC=F",
    // Standard contracts
    ES: "ES=F", NQ: "NQ=F", YM: "YM=F", RTY: "RTY=F", CL: "CL=F", GC: "GC=F",
  };
  return MAP[sym.toUpperCase()] ?? sym;
}

// Fetches up to 720 days of 60m bars + 59 days of 5m/15m bars from Yahoo Finance
// Upserts into cached_candles. Default `overwrite=false` → ON CONFLICT DO NOTHING (auto-startup
// run never clobbers live MW relay data). `overwrite=true` → ON CONFLICT DO UPDATE so Yahoo becomes
// authoritative for its available range (60d for 5m/15m, ~720d for 60m) — used to repair corrupt /
// wrong-contract bars. Returns total bars fetched + written.
export async function yahooBackfillSymbol(symbol: string, overwrite = false): Promise<number> {
  const ySym  = toYahooSymbol(symbol);
  const now   = new Date();
  const nowMs = now.getTime();
  let totalInserted = 0;
  // WRITE-GUARD (root cause of the off-grid snapshot rows): Yahoo's chart API appends the current
  // FORMING bar as the last quote, stamped at `regularMarketTime` — the wall-clock SECOND of the
  // fetch, not a bucket boundary — with volume 0 and O=H=L=C≈last price. Unfiltered, every server
  // startup wrote one such row per (ES,MES)×(5,15,60). validateBar rejects off-grid timestamps,
  // ghost (V0) bars, and malformed OHLC before anything reaches the DB; the db.ts trigger is the
  // backstop. Dropped rows are counted + logged so a fingerprint change is visible.
  const upsert = async (vals: any[], resSec: number) => {
    // isSessionOpen also drops CLOSED-session bars Yahoo emits (e.g. low-volume 17:00 ET
    // maintenance-hour 60m prints) — on-grid with V>0, so validateBar alone passes them.
    const clean = vals.filter(v => isSessionOpen(v.timestamp) && validateBar(
      { open: v.open, high: v.high, low: v.low, close: v.close, volume: v.volume, time: v.timestamp },
      { resSec },
    ));
    if (clean.length < vals.length) {
      console.log(`[yahoo-backfill] ${symbol} res=${resSec / 60}m dropped ${vals.length - clean.length} invalid/off-grid/forming rows (write guard)`);
    }
    for (let i = 0; i < clean.length; i += 500) {
      const chunk = clean.slice(i, i + 500);
      if (chunk.length === 0) continue;
      if (overwrite) {
        await db.insert(cachedCandles).values(chunk).onConflictDoUpdate({
          target: [cachedCandles.symbol, cachedCandles.resolution, cachedCandles.timestamp],
          set: { open: sql`excluded.open`, high: sql`excluded.high`, low: sql`excluded.low`, close: sql`excluded.close`, volume: sql`excluded.volume` },
        });
      } else {
        await db.insert(cachedCandles).values(chunk).onConflictDoNothing();
      }
    }
  };

  const CHUNK_DAYS = 240;
  const MAX_DAYS   = 720;

  // Helper: fetch with logging so failures are visible in the server console.
  async function fetchLogged(sym: string, from: Date, to: Date, interval: string): Promise<any[]> {
    try {
      const bars = await fetchChunk(sym, from, to, interval);
      console.log(`[yahoo-backfill] ${symbol} ${interval} ${from.toISOString().slice(0,10)}→${to.toISOString().slice(0,10)}: ${bars.length} bars`);
      return bars;
    } catch (e: any) {
      console.error(`[yahoo-backfill] ${symbol} ${interval} fetch error: ${e?.message}`);
      return [];
    }
  }

  // 60m – fetch up to 720 days in 240-day chunks (newest → oldest)
  for (let offset = 0; offset < MAX_DAYS; offset += CHUNK_DAYS) {
    const chunkTo   = new Date(nowMs - offset * 86_400_000);
    const chunkFrom = new Date(nowMs - Math.min(offset + CHUNK_DAYS, MAX_DAYS) * 86_400_000);
    const bars = await fetchLogged(ySym, chunkFrom, chunkTo, "60m");
    if (bars.length) {
      const vals = bars.map((b: any) => ({
        symbol, resolution: "60",
        timestamp: b.time, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume ?? 0,
      }));
      await upsert(vals, 3600);
      totalInserted += bars.length;
    }
  }

  // 5m and 15m – last 59 days (Yahoo's intraday limit for both)
  for (const { res, yInterval } of [{ res: "5", yInterval: "5m" }, { res: "15", yInterval: "15m" }]) {
    const fromTs = new Date(nowMs - 59 * 86_400_000);
    const bars   = await fetchLogged(ySym, fromTs, now, yInterval);
    if (bars.length) {
      const vals = bars.map((b: any) => ({
        symbol, resolution: res,
        timestamp: b.time, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume ?? 0,
      }));
      await upsert(vals, parseInt(res, 10) * 60);
      totalInserted += bars.length;
    }
  }

  if (totalInserted > 0) cacheInvalidate(symbol);
  return totalInserted;
}

/** Fetch all available intraday data, respecting Yahoo Finance limits */
async function fetchContinuousHistory(symbol: string, interval: string): Promise<any[]> {
  const now = new Date();

  if (interval === "60m") {
    // 60m supports up to 730 days — fetch full 200-day range in one request
    const period1 = new Date(now);
    period1.setDate(period1.getDate() - 200);
    return fetchChunk(symbol, period1, now, "60m");
  }

  // 15m: Yahoo Finance only supports the most recent 60 days
  // We cannot go further back without a third-party data provider
  const period1 = new Date(now);
  period1.setDate(period1.getDate() - 59);
  return fetchChunk(symbol, period1, now, "15m");
}

export async function registerRoutes(
  httpServer: Server,
  app: Express
): Promise<Server> {
  // ── PUBLIC-EDGE GATE (2026-08-04) ────────────────────────────────────────────
  // trading.jacksonlems.com is served by a Cloudflare Tunnel terminating on this box.
  // Tunnel-originated requests carry Cloudflare headers (cf-ray); those MUST present the
  // API key (X-Api-Key header, or ?key= for WebView/WS clients that can't set headers).
  // Direct LAN/localhost traffic (no cf-ray — the PC terminal, MW studies, scripts) passes
  // untouched. The old public domain exposed the unauthenticated trade-execution API to
  // the whole internet — that must never happen again. Key: TRADING_API_KEY in .env.
  const PUBLIC_API_KEY = (process.env.TRADING_API_KEY ?? "").trim();
  // Cookie unlock (2026-08-05): browsers can't send X-Api-Key — the /unlock page sets an
  // HttpOnly cookie once per device so the WEB terminal works through the domain too.
  const hasUnlockCookie = (cookieHeader: string | undefined): boolean =>
    !!PUBLIC_API_KEY && !!cookieHeader && cookieHeader.split(";").some(c => c.trim() === `tk=${PUBLIC_API_KEY}`);
  // READS OPEN / WRITES GATED (2026-08-05, USER-APPROVED in chat): the terminal "just
  // loads" through the domain — GET/HEAD data flows without any unlock. Every MUTATION
  // (trade execute, settings, scheduler triggers, journal writes …) still requires the
  // key or the /unlock cookie. Trade-off accepted explicitly by the user: the URL reveals
  // charts/signals/history read-only; it can never ACT on the account.
  app.use("/api", (req, res, next) => {
    if (!req.headers["cf-ray"]) { next(); return; }
    if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") { next(); return; }
    if (!PUBLIC_API_KEY) { res.status(503).json({ error: "public writes disabled (TRADING_API_KEY unset)" }); return; }
    const presented = (req.headers["x-api-key"] as string | undefined) ?? (req.query.key as string | undefined);
    if (presented === PUBLIC_API_KEY || hasUnlockCookie(req.headers.cookie)) { next(); return; }
    res.status(401).json({ error: "unauthorized" });
  });

  // GET /unlock — minimal key-entry page (deliberately ungated; reveals nothing).
  // POST sets the HttpOnly cookie and bounces to the terminal. Key never appears in a URL.
  app.get("/unlock", (_req, res) => {
    res.type("html").send(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
<body style="background:#0a0c12;color:#e8eaf0;font-family:system-ui;display:flex;align-items:center;justify-content:center;height:100vh;margin:0">
<form method="POST" action="/unlock" style="text-align:center">
  <h2 style="font-weight:600">Trading Terminal</h2>
  <input name="key" type="password" placeholder="access key" autofocus
    style="padding:10px 14px;border-radius:8px;border:1px solid #2dd4bf55;background:#11141d;color:#e8eaf0;width:260px;font-size:16px">
  <button style="padding:10px 18px;border-radius:8px;border:0;background:#2dd4bf;color:#04211c;font-weight:700;margin-left:8px;font-size:16px">Unlock</button>
</form></body>`);
  });
  app.post("/unlock", (req, res) => {
    const key = String((req.body as any)?.key ?? "").trim();
    if (PUBLIC_API_KEY && key === PUBLIC_API_KEY) {
      res.setHeader("Set-Cookie", `tk=${PUBLIC_API_KEY}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=31536000`);
      res.redirect("/");
      return;
    }
    res.status(401).type("html").send(`<!doctype html><body style="background:#0a0c12;color:#ef5350;font-family:system-ui;text-align:center;padding-top:40vh">Wrong key. <a href="/unlock" style="color:#2dd4bf">Try again</a></body>`);
  });

  app.get("/api/market/symbols", (_req, res) => {
    res.json(POPULAR_SYMBOLS);
  });

  // YELLOW-BOX: per-trading-day walk-forward Yellow Box zones whose Globex session intersects
  // [fromTs, toTs]. Completed days are served from the immutable yellowbox_day_zones cache (sub-ms);
  // today's box is recomputed on request. Uses the shared derivation core — identical to the renderer.
  app.get("/api/yellowbox/day-zones", (req, res) => {
    try {
      const sym = normalizeSymbol(String(req.query.symbol ?? "MES"));
      const nowSec = Math.floor(Date.now() / 1000);
      // SERVE WINDOW (2026-09-24): the span is capped (DAY_ZONES_MAX_SPAN_DAYS) — the web page's
      // first-render 2019 window walked 1837 days here (7.7 s of main thread). NaN / negative
      // bounds fall back to the defaults instead of reaching the walker.
      const w = resolveDayZonesWindow({ fromTs: req.query.fromTs, toTs: req.query.toTs }, nowSec);
      const result = getYellowboxDayZones(db.$client as any, sym, w.fromTs, w.toTs, nowSec);
      res.json(w.capped ? { ...result, capped: true, servedFrom: w.servedFrom } : result);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // PML/TML: LIVE-ONLY Peak/Trough Money Lines from the options chain (^SPX → SPY×10),
  // mapped to futures points. 3-min cache; no historical options data exists, so these are
  // terminal reference lines + live-edge backtestable:false facts — never in any backtest.
  registerPmlTml(app, db.$client as any);

  // CLOSE-EST: EOD close-estimate zone (Fractal Exchange "END OF DAY CLOSE VALUES" method,
  // 2026-08-09 study session) — est close-high = running HOD − avg green-day pullback, est
  // close-low = running LOD + avg red-day bounce, OPEN = reversion target. Display-only:
  // shared derivation over spike-filtered 5m bars, 60s cache, never an engine/backtest input.
  registerCloseEstimate(app, db.$client as any);

  // FORWARD-VALIDATION LEDGER: GET /api/ledger/{expectation,status,summary} + the 15-min
  // server-side ALERT check (one Discord message per ET day, transition-only).
  registerLedger(app);
  registerJournal(app); // TRADING JOURNAL (2026-08-07): /api/journal/days | /report/:date | /lessons

  // Dump raw bytes of the last tick record so we can verify the binary format
  app.get("/api/admin/tick-debug", (_req, res) => {
    const instrDir = path.join(
      process.env.USERPROFILE ?? "C:\\Users\\jacks",
      "AppData", "Roaming", "MotiveWave", "historical_data", "RITHMIC", "MESM6.CME"
    );
    let entries: string[];
    try { entries = fs.readdirSync(instrDir); } catch (e: any) { res.json({ error: e.message }); return; }
    const tickFiles = entries.filter(f => f.endsWith(".tick_data")).sort().slice(-5);
    const results = tickFiles.map(f => {
      const fp = path.join(instrDir, f);
      try {
        const st = fs.statSync(fp);
        const HEADER = 86, RECORD = 45;
        const nRec = Math.floor((st.size - HEADER) / RECORD);
        if (nRec < 1) return { file: f, size: st.size, mtime: st.mtime, error: "no complete records" };
        const buf = Buffer.allocUnsafe(RECORD);
        const fd = fs.openSync(fp, "r");
        fs.readSync(fd, buf, 0, RECORD, HEADER + (nRec - 1) * RECORD);
        fs.closeSync(fd);
        // Interpret every possible 4-byte float32BE and 8-byte float64BE in the record
        const floats: Record<string, number> = {};
        for (let i = 0; i <= RECORD - 4; i++) floats[`f32_off${i}`] = buf.readFloatBE(i);
        const doubles: Record<string, number> = {};
        for (let i = 0; i <= RECORD - 8; i++) doubles[`f64_off${i}`] = buf.readDoubleBE(i);
        return { file: f, size: st.size, mtime: st.mtime, nRec, hex: buf.toString("hex"), floats, doubles };
      } catch (e: any) { return { file: f, error: e.message }; }
    });
    res.json(results);
  });

  // Force-reload all MW bar files from disk into the DB.
  // Blocks until reload completes (same as PC) so data is guaranteed fresh when the
  // client's query invalidation refetches. Hard-capped at 45s so the spinner always stops.
  app.post("/api/admin/reload-mw", async (_req, res) => {
    // 1. Re-read MW bar/tick files from disk → upsert into DB.
    try {
      const TIMEOUT_MS = 45_000;
      const deadline = new Promise<void>((_, reject) =>
        setTimeout(() => reject(new Error("timeout")), TIMEOUT_MS)
      );
      await Promise.race([reloadAll(), deadline]);
    } catch (err: any) {
      if (err.message !== "timeout") {
        console.error("[reload-mw] reload error:", err.message);
      }
    }
    cacheFlushAll(); // flush AFTER reload so the client's refetch gets fresh DB data

    // 2. Terminate connected MW study WS connections.
    //    Studies reconnect automatically and re-send a full bulk_bars dump on reconnect,
    //    which gives the browser the exact data MW is currently showing.
    reconnectMWStudies();

    res.json({ ok: true, message: "MW data reloaded" });
  });

  // Live candles for stocks/ETFs from MarketData.app — called every 5s by the client
  // Returns the last N 5-min candles including the currently forming one
  app.get("/api/live/candles/:symbol", async (req, res) => {
    const sym = req.params.symbol.toUpperCase();
    const resolution = (req.query.res as string) || "5";
    const mdRes = resolution === "1" ? "1" : resolution === "60" ? "H" : "5";
    try {
      // Fetch last 2 hours of candles so the current forming candle is included
      const now = Math.floor(Date.now() / 1000);
      const from = now - 2 * 3600;
      const data = await mdFetch(`/stocks/candles/${mdRes}/${sym}/?from=${from}&to=${now}`);
      if (!data || data.s !== "ok" || !data.t?.length) {
        res.json({ candles: [] });
        return;
      }
      const candles = data.t.map((t: number, i: number) => ({
        time: t,
        open:   data.o[i],
        high:   data.h[i],
        low:    data.l[i],
        close:  data.c[i],
        volume: data.v?.[i] ?? 0,
        rth:    isRTH(t),
      }));
      res.json({ candles });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Latest live bar for futures — ?res=1 for 1-min, default 5-min
  app.get("/api/live/bar/:symbol", (req, res) => {
    const sym = normalizeSymbol(req.params.symbol);
    const resolution = req.query.res === "1" ? "1" : "5";
    // CONTRACT GUARD (2026-09-17): mw-reader's in-memory bars / last tick stay in MotiveWave's
    // OWN basis (raw — the basis brackets are worked in). This route feeds CHARTS (the hidden
    // engine page's 1s poll, the iPhone's 4s last-candle pin), so while MW is on the wrong
    // month it serves the front-month-equivalent values (raw + measured spread), or nothing
    // at all while no trusted offset exists (roll pending) — never a raw wrong-month print.
    const off = sym === "MES" && isMwOffContract();
    if (off && !translationActive()) { res.json({ bar: null, price: null, stale: true }); return; }
    // NO LIVE TICKS (2026-09-23, MotiveWave closed for good): mw-reader's last tick price is
    // then a parked seed (the newest MW tick file — days old) and its bar-boundary timer keeps
    // rolling EMPTY buckets at that price, so the bar carries a CURRENT timeSec with a price
    // tens of points off the market (observed: 7711.25 vs 7765.75). Every consumer already
    // handles {stale:true} (added for the contract guard); the phone's 4 s pin, which only
    // checks the bucket age, would otherwise paint the parked price onto the newest candle.
    // Live = a tick within the last 60 s (getFeedStatus); halts and weekends are stale too.
    if (getFeedStatus(sym) !== "live") { res.json({ bar: null, price: null, stale: true, reason: "no live ticks" }); return; }
    const o = off ? frontMonthOffset() : 0;
    const rawBar = resolution === "1" ? getLatestBar1m(sym) : getLatestBar(sym);
    const bar = rawBar && o
      ? { ...rawBar, open: rawBar.open + o, high: rawBar.high + o, low: rawBar.low + o, close: rawBar.close + o, provisional: true }
      : rawBar;
    const rawPrice = getLastTickPrice(sym);
    res.json({ bar, price: rawPrice != null ? rawPrice + o : null, ...(o ? { rawPrice, offsetPts: o } : {}) });
  });

  app.get("/api/market/quote/:symbol", async (req, res) => {
    const { symbol } = req.params;
    try {
      if (LIVE_DATA_KEY && !symbol.endsWith("=F") && !symbol.startsWith("^")) {
        const mdQuote = await fetchMarketDataQuote(symbol);
        if (mdQuote) {
          res.json(mdQuote);
          return;
        }
      }
      const quote = await yahooFinance.quote(symbol);
      res.json(quote);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  /** Today's intraday data with full ETH+RTH */
  app.get("/api/market/intraday/:symbol/:interval", async (req, res) => {
    const { symbol, interval } = req.params;
    const iv = interval === "60m" ? "60m" : "15m";
    try {
      const now = new Date();
      const start = new Date();
      const isFutures = symbol.endsWith("=F");
      const isIndex = symbol.startsWith("^");

      if (LIVE_DATA_KEY && !isFutures && !isIndex) {
        start.setHours(0, 0, 0, 0);
        const mdResolution = iv === "60m" ? "H" : "15";
        const mdCandles = await fetchMarketDataCandles(symbol, mdResolution, start, now);
        if (mdCandles.length > 0) {
          const mdQuote = await fetchMarketDataQuote(symbol);
          res.json({
            symbol,
            interval: iv,
            meta: {
              regularMarketPrice: mdQuote?.regularMarketPrice,
              previousClose: mdQuote?.regularMarketPreviousClose,
              currency: "USD",
              exchangeName: "MarketData.app",
            },
            candles: mdCandles,
          });
          return;
        }
      }

      if (isFutures) {
        start.setDate(start.getDate() - 1);
        start.setHours(17, 0, 0, 0);
      } else {
        start.setHours(0, 0, 0, 0);
      }

      const result = await yahooFinance.chart(symbol, {
        period1: start,
        period2: now,
        interval: iv as any,
      });

      const candles = mapQuotes(result.quotes || []);

      res.json({
        symbol,
        interval: iv,
        meta: {
          regularMarketPrice: result.meta?.regularMarketPrice,
          previousClose: result.meta?.previousClose ?? result.meta?.chartPreviousClose,
          currency: result.meta?.currency,
          exchangeName: result.meta?.exchangeName,
        },
        candles,
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  /** Daily summary for past 200 trading days (for the timeline scrubber) */
  app.get("/api/market/historical-days/:symbol", async (req, res) => {
    const { symbol } = req.params;
    try {
      const now = new Date();
      const period1 = new Date(now);
      period1.setDate(period1.getDate() - 280);

      const result = await yahooFinance.chart(symbol, {
        period1,
        period2: now,
        interval: "1d" as any,
      });

      const days = (result.quotes || [])
        .filter((q: any) => q.open != null && q.close != null)
        .map((q: any) => {
          const d = new Date(q.date);
          return {
            date: d.toISOString().split("T")[0],
            open: q.open,
            high: q.high,
            low: q.low,
            close: q.close,
            volume: q.volume,
          };
        })
        .slice(-200)
        .reverse();

      res.json({ symbol, days });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  /** Continuous 200-day intraday history — all ETH+RTH, no gaps between days */
  app.get("/api/market/historical-continuous/:symbol/:interval", async (req, res) => {
    const { symbol, interval } = req.params;
    const iv = interval === "60m" ? "60m" : "15m";
    try {
      const candles = await fetchContinuousHistory(symbol, iv);
      res.json({ symbol, interval: iv, candles });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── MW live candle export ─────────────────────────────────────────────────
  // Summary: what symbols/resolutions are in cached_candles with bar counts
  app.get("/api/data/mw-summary", async (_req, res) => {
    try {
      const rows = db.$client.prepare(`
        SELECT symbol, resolution,
               COUNT(*) AS bar_count,
               MIN(timestamp) AS first_bar,
               MAX(timestamp) AS last_bar
        FROM cached_candles
        GROUP BY symbol, resolution
        ORDER BY symbol, resolution
      `).all();
      res.json({ rows });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // CSV download for a symbol + resolution from cached_candles
  app.get("/api/data/mw-export/:symbol/:resolution", async (req, res) => {
    try {
      const sym = req.params.symbol.toUpperCase();
      const resolution = req.params.resolution;
      const rows = await db
        .select()
        .from(cachedCandles)
        .where(and(eq(cachedCandles.symbol, sym), eq(cachedCandles.resolution, resolution)))
        .orderBy(asc(cachedCandles.timestamp));
      if (!rows.length) { res.status(404).json({ error: "No data found" }); return; }
      const lines = [
        "timestamp,datetime_utc,open,high,low,close,volume",
        ...rows.map(r =>
          `${r.timestamp},${new Date(r.timestamp * 1000).toISOString()},${r.open},${r.high},${r.low},${r.close},${r.volume}`
        ),
      ];
      res.setHeader("Content-Type", "text/csv");
      res.setHeader("Content-Disposition", `attachment; filename="${sym}_${resolution}m_mw.csv"`);
      res.send(lines.join("\n"));
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  const POLYGON_KEY = process.env.MASSIVE_API_CODE;
  const POLYGON_BASE = "https://api.polygon.io";

  app.get("/api/data/status/:symbol", async (req, res) => {
    const { symbol } = req.params;
    try {
      const rows = await db.select().from(downloadStatus).where(eq(downloadStatus.symbol, symbol.toUpperCase()));
      const totalBars = await db.select({ count: sql<number>`SUM(bar_count)` }).from(downloadStatus)
        .where(and(eq(downloadStatus.symbol, symbol.toUpperCase()), eq(downloadStatus.status, "done")));
      // AUDIT FIX (2026-08-12): `to_timestamp()` is Postgres — this DB is SQLite (the route
      // 500'd since the migration). SQLite spelling of the same day-count:
      const totalDays = await db.select({ count: sql<number>`COUNT(DISTINCT DATE(timestamp, 'unixepoch'))` })
        .from(cachedCandles)
        .where(and(eq(cachedCandles.symbol, symbol.toUpperCase()), eq(cachedCandles.resolution, "5")));
      res.json({
        symbol: symbol.toUpperCase(),
        months: rows,
        totalBars: Number(totalBars[0]?.count ?? 0),
        totalDays: Number(totalDays[0]?.count ?? 0),
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get("/api/data/verify-key", async (_req, res) => {
    if (!POLYGON_KEY) {
      res.json({ valid: false, message: "No API key configured" });
      return;
    }
    try {
      const resp = await fetch(`${POLYGON_BASE}/v2/aggs/ticker/AAPL/range/1/day/2024-01-02/2024-01-03?apiKey=${POLYGON_KEY}`);
      if (resp.ok) {
        res.json({ valid: true, message: "Polygon.io API key verified" });
      } else {
        res.json({ valid: false, message: `API returned ${resp.status}` });
      }
    } catch (err: any) {
      res.json({ valid: false, message: err.message });
    }
  });

  app.post("/api/data/download", async (req, res) => {
    const { symbol, year, month, resolution } = req.body;
    if (!POLYGON_KEY) {
      res.status(400).json({ error: "No Polygon.io API key configured" });
      return;
    }
    if (!symbol || year == null || month == null) {
      res.status(400).json({ error: "symbol, year, month required" });
      return;
    }

    const sym = symbol.toUpperCase();
    const resolutions = resolution ? [resolution] : ["5", "60"];
    const monthStr = String(month).padStart(2, "0");
    const startDate = `${year}-${monthStr}-01`;
    const lastDay = new Date(year, month, 0).getDate();
    const endDate = `${year}-${monthStr}-${String(lastDay).padStart(2, "0")}`;

    try {
      await db.insert(downloadStatus).values({
        symbol: sym, year, month, status: "downloading", barCount: 0,
      }).onConflictDoUpdate({
        target: [downloadStatus.symbol, downloadStatus.year, downloadStatus.month],
        set: { status: "downloading", barCount: 0, updatedAt: new Date().toISOString() },
      });

      let totalInserted = 0;

      for (const res of resolutions) {
        const multiplier = res === "5" ? 5 : 60;
        const timespan = "minute";

        let allResults: any[] = [];
        let nextUrl: string | null = `${POLYGON_BASE}/v2/aggs/ticker/${sym}/range/${multiplier}/${timespan}/${startDate}/${endDate}?adjusted=true&sort=asc&limit=50000&apiKey=${POLYGON_KEY}`;

        while (nextUrl) {
          const resp: Response = await fetch(nextUrl);
          if (!resp.ok) {
            const text = await resp.text();
            throw new Error(`Polygon API error ${resp.status}: ${text}`);
          }
          const data: any = await resp.json();
          if (data.results && data.results.length > 0) {
            allResults = allResults.concat(data.results);
          }
          nextUrl = data.next_url ? `${data.next_url}&apiKey=${POLYGON_KEY}` : null;
        }

        if (allResults.length > 0) {
          const batchSize = 500;
          for (let i = 0; i < allResults.length; i += batchSize) {
            const batch = allResults.slice(i, i + batchSize);
            const values = batch.map((r: any) => ({
              symbol: sym,
              resolution: res,
              timestamp: Math.floor(r.t / 1000),
              open: r.o,
              high: r.h,
              low: r.l,
              close: r.c,
              volume: Math.round(r.v || 0),
            }));
            await db.insert(cachedCandles).values(values).onConflictDoNothing();
          }
          totalInserted += allResults.length;
        }
      }

      await db.insert(downloadStatus).values({
        symbol: sym, year, month, status: "done", barCount: totalInserted,
      }).onConflictDoUpdate({
        target: [downloadStatus.symbol, downloadStatus.year, downloadStatus.month],
        set: { status: "done", barCount: totalInserted, updatedAt: new Date().toISOString() },
      });

      res.json({ success: true, symbol: sym, year, month, bars: totalInserted });
    } catch (err: any) {
      await db.insert(downloadStatus).values({
        symbol: sym, year, month, status: "error", barCount: 0,
      }).onConflictDoUpdate({
        target: [downloadStatus.symbol, downloadStatus.year, downloadStatus.month],
        set: { status: "error", barCount: 0, updatedAt: new Date().toISOString() },
      });
      res.status(500).json({ error: err.message });
    }
  });

  app.get("/api/data/candles/:symbol/:resolution", async (req, res) => {
    const { symbol, resolution } = req.params;
    const { from, to } = req.query;
    const sym = symbol.toUpperCase();
    const cacheKey = `${sym}:candles:${resolution}:${from ?? ""}:${to ?? ""}`;
    const cached = cacheGet<object>(cacheKey);
    if (cached) { res.json(cached); return; }
    try {
      let query = db.select().from(cachedCandles)
        .where(and(
          eq(cachedCandles.symbol, sym),
          eq(cachedCandles.resolution, resolution),
          ...(from ? [gte(cachedCandles.timestamp, Number(from))] : []),
          ...(to ? [lte(cachedCandles.timestamp, Number(to))] : []),
        ))
        .orderBy(asc(cachedCandles.timestamp));

      const rows = await query;
      const candles = rows.map(r => ({
        time: r.timestamp,
        open: r.open,
        high: r.high,
        low: r.low,
        close: r.close,
        volume: r.volume,
        rth: isRTH(r.timestamp),
      }));
      const result = { symbol: sym, resolution, candles };
      cacheSet(cacheKey, result, TTL.candles);
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get("/api/data/daily-summary/:symbol", async (req, res) => {
    const { symbol } = req.params;
    const sym = symbol.toUpperCase();
    const cacheKey = `${sym}:daily-summary`;
    const cached = cacheGet<object>(cacheKey);
    if (cached) { res.json(cached); return; }
    try {
      const rows = db.$client.prepare(`
        SELECT
          DATE(datetime(timestamp, 'unixepoch')) as date,
          COUNT(*) as bars,
          MIN(open) as day_open,
          MAX(high) as high,
          MIN(low) as low,
          SUM(volume) as volume
        FROM cached_candles
        WHERE symbol = ? AND resolution = '5'
          AND timestamp BETWEEN 1262304000 AND ?
        GROUP BY DATE(datetime(timestamp, 'unixepoch'))
        ORDER BY date DESC
        LIMIT 2000
      `).all(sym, Math.floor(Date.now() / 1000) + 36 * 3600);
      const result = { symbol: sym, days: rows };
      cacheSet(cacheKey, result, TTL.days);
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get("/api/data/cached-continuous/:symbol/:interval", async (req, res) => {
    const { symbol, interval } = req.params;
    const sym = normalizeSymbol(symbol);
    const resolution = interval === "60m" ? "60" : interval === "1m" ? "1" : "5";

    // SERVING BOUND: the MW deep resync grew the store to millions of rows (MES 1m alone is
    // ~2.4M back to 2019). An unbounded read+filter+JSON-serialize of them is tens of seconds of
    // blocking CPU on the single-threaded server, starving EVERY other request (observed: 8.6s
    // for a trivial endpoint; charts "not loading").
    // SERVE WINDOW (2026-09-24 — "the chart isn't loading correctly"): the row cap used to run
    // ONLY when the request had no `from`, so any explicit deep `from` (the web page's first
    // render asked for from=2019-08-04: 248 MB / ~20 s, twice) or a negative one bypassed it.
    // Now every request is clamped by server/serve-window.ts (pure + unit-tested in
    // scripts/cached-continuous-cap.test.ts): a hard per-resolution SPAN cap (1m/5m 150 d —
    // floored at the server engines' 90-cached-day self-fetch window —, 15m 400 d, 60m ∞;
    // `?full=1` lifts it for 15m/60m only), the row cap on top for whatever stays open, NaN /
    // negative from → absent, `to` clamped to now + 36 h and CEILED to the hour. The response
    // echoes {capped, servedFrom}; `servedFloorTs` (the terminal's seam field) = servedFrom.
    const nowSecSW = Math.floor(Date.now() / 1000);
    let sw = resolveServeWindow({ interval, from: req.query.from, to: req.query.to, full: req.query.full }, nowSecSW);
    if (rowCapCheckNeeded(sw)) {
      const capRow = db.$client.prepare(
        `SELECT timestamp FROM cached_candles WHERE symbol=? AND resolution=? ORDER BY timestamp DESC LIMIT 1 OFFSET ?`,
      ).get(sym, sw.rowRes, SERVE_ROW_CAP[sw.rowRes] - 1) as { timestamp: number } | undefined;
      sw = applyRowCapFloor(sw, capRow?.timestamp); // serve at most the newest `cap` rows
    }
    // Query bounds. fromN is already floored to the hour (2026-09-18 shared-body rule: serving
    // ≤1h more history is harmless — every consumer merges by time); toN is the hour-CEILED
    // upper bound, a superset of the caller's own `to`.
    const fromN = sw.fromQ;
    const toN = sw.toQ;
    const servedFloorTs: number | null = sw.servedFrom; // the seam the client annotates = what is actually served
    const capped = sw.capped;

    // SHARED-RESPONSE CACHE (2026-09-18 — "laggy / trouble staying live"): every consumer sends
    // from = now − N days computed to the SECOND, so the key changed on every call and the cache
    // never hit: each tab's 15 s reconcile, each hidden engine page's four 90-day windows and the
    // server live-engine's four 90-day windows (the 1m one is ~8.8 MB) were each a fresh SQLite
    // read + filter chain + JSON.stringify on the single server thread — measured p90 7.6 s on a
    // pure in-memory route while they queued. (1) `from` is floored to the hour for BOTH the
    // query and the key, and (2) the cache stores the SERIALIZED body, so N consumers inside the
    // TTL cost one read + one stringify instead of N. (2026-09-24) The key is built from EXACTLY
    // the SQL bounds (fromN, toN) + the capped flag — the old key rounded `to` while the query
    // used the exact value, so a caller could be handed a body built for an earlier `to`.
    const cacheKey = serveCacheKey(sym, sw);
    const cachedBody = cacheGet<string>(cacheKey);
    if (cachedBody) { res.type("application/json").send(cachedBody); return; }

    // Max H-L spread (fraction of close) before a bar is treated as a corrupt spike.
    // Float32 corruptions are typically 10x+ off from real price (e.g. 512 or 8192 instead of ~5800).
    // Thresholds are raised to allow real news-event bars (1m flash crashes, 60m trend days).
    const spikeThreshold = interval === "1m" ? 0.025 : interval === "5m" ? 0.040 : interval === "15m" ? 0.050 : 0.070;
    function isSpikeBar(o: number, h: number, l: number, c: number): boolean {
      // Malformed OHLCV (impossible values)
      if (h < l || o > h || o < l || c > h || c < l || c <= 0) return true;
      const range = h - l;
      // Large absolute range
      if (range / c > spikeThreshold) return true;
      // Gap-bar artifact: O≈H and L≈C (bearish session gap) or O≈L and H≈C (bullish session gap).
      // These bars span an overnight gap — they appear as tall full-body bars and corrupt
      // Lowest(low,20). Only flag when the range is GENUINELY LARGE (a real gap). The old
      // `> 0.001` (0.1%) gate dropped legitimate strong directional candles — e.g. a ~12pt
      // 15m breakout that opens at its low and closes at its high (a normal marubozu). Gate
      // on half the spike threshold so only abnormally tall full-body bars are rejected.
      if (range / c > spikeThreshold * 0.5) {
        if ((Math.abs(o - h) < 0.5 && Math.abs(l - c) < 0.5) ||
            (Math.abs(o - l) < 0.5 && Math.abs(h - c) < 0.5)) return true;
      }
      return false;
    }

    // Helper: convert MinBar[] to the candle shape the client expects
    function memBarsToCandles(bars: { timeSec: number; open: number; high: number; low: number; close: number; volume: number }[]) {
      return dropWickSpikes(dropIsolatedSpikes(dropCompletedGhostBars(bars
        .filter(b => (!fromN || b.timeSec >= fromN) && b.timeSec <= toN)
        .filter(b => !(b.high === b.low)) // flat zero-range = no-body "dash" bar
        .filter(b => !isSpikeBar(b.open, b.high, b.low, b.close))
        .filter(b => !isMarketClosed(b.timeSec))
        .map(b => ({ time: b.timeSec, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume, rth: isRTH(b.timeSec) })))));
    }

    // MW-RECONCILE: the timestamp (epoch sec) at/after which this (SYM:RES) is MW-authoritative.
    // sync_state.earliest_ts is the provider's proven earliest bar; every stored bar at/after it
    // came from MW's getBars backfill (validated + validateBar-guarded on ingest) and has already
    // been reconcile-deleted against MW. Those bars must be served AS-IS — the heavy heuristic
    // filters (dropWickSpikes/dropIsolatedSpikes/dropCompletedGhostBars) were built for the OLD
    // untrusted stitched pipeline and risk dropping thin-but-real overnight MW bars. We keep only
    // the malformed-guard (isSpikeBar) + always-closed (isMarketClosed) + flat/off-grid guards on
    // MW-covered bars; older-than-coverage bars keep the FULL chain (they predate MW authority).
    function mwCoverageTs(res: string): number {
      try {
        const r = db.$client.prepare(
          `SELECT earliest_ts FROM sync_state WHERE symbol=? AND resolution=?`,
        ).get(sym, res) as { earliest_ts: number | null } | undefined;
        return r?.earliest_ts ?? Infinity; // no sync_state → treat nothing as MW-covered (full filter)
      } catch { return Infinity; }
    }

    /**
     * Apply the serve-time filter chain with MW-coverage gating. Bars whose timestamp is
     * >= coverTs bypass the heavy heuristic filters (serve every MW bar); older bars get the
     * full chain. Runs the heavy filters ONLY over the older subset, then merges (time order).
     */
    function serveFilter<T extends { time: number; open: number; high: number; low: number; close: number; volume: number | null }>(
      mapped: T[], coverTs: number,
    ): T[] {
      const covered: T[] = [], older: T[] = [];
      for (const b of mapped) (b.time >= coverTs ? covered : older).push(b);
      const olderClean = dropWickSpikes(dropIsolatedSpikes(dropCompletedGhostBars(older)));
      if (covered.length === 0) return olderClean;
      const merged = olderClean.concat(covered);
      merged.sort((a, b) => a.time - b.time);
      return merged;
    }

    try {
      // For 15m: try "15" first, fall back to "5"
      const resolutionsToTry = interval === "15m" ? ["15", "5"] : [resolution];
      let rows: { symbol: string; resolution: string; timestamp: number; open: number; high: number; low: number; close: number; volume: number | null }[] = [];
      let usedRes = resolution;

      for (const r of resolutionsToTry) {
        const conditions = [
          eq(cachedCandles.symbol, sym),
          eq(cachedCandles.resolution, r),
          ...(fromN ? [gte(cachedCandles.timestamp, fromN)] : []),
          lte(cachedCandles.timestamp, toN),
        ];
        void conditions; // (drizzle conditions kept for reference — the raw read below is the same WHERE)
        // Raw prepared read (2026-09-18): the drizzle select mapped every one of ~86k rows of a
        // 90-day 1m window through its ORM layer; better-sqlite3's .all() returns the same
        // columns several times faster on this hot path. Same WHERE / ORDER BY.
        rows = db.$client.prepare(
          `SELECT symbol, resolution, timestamp, open, high, low, close, volume FROM cached_candles
            WHERE symbol=? AND resolution=? AND timestamp>=? AND timestamp<=? ORDER BY timestamp ASC`,
        ).all(sym, r, fromN || 0, toN) as typeof rows;
        if (rows.length > 0) { usedRes = r; break; }
      }

      if (rows.length > 0) {
        // Real bars sit exactly on the resolution boundary (e.g. 5m → timestamp % 300 === 0). Bars
        // at odd seconds are foreign-source artifacts — typically a zero-range / volume-0 single
        // print that renders as a "no-body dash" candle. Drop anything off the bucket grid.
        const resSec = (parseInt(usedRes, 10) || 5) * 60;
        // MW-RECONCILE: gate the heavy heuristic filters behind MW coverage — bars newer than the
        // provider's earliest bar are MW-authoritative and served as-is (only cheap malformed/
        // closed/flat/off-grid guards apply); older bars keep the full heuristic chain.
        // dropWickSpikes runs BEFORE any 15m aggregation so a glitchy 5m wick can't corrupt the
        // aggregated 15m high/low.
        const coverTs = mwCoverageTs(usedRes);
        let candles = serveFilter(rows
          .filter(r => r.timestamp % resSec === 0)
          .filter(r => !(r.high === r.low)) // flat zero-range = no-body "dash" bar (drop regardless of volume — no real MES bar is perfectly flat)
          .filter(r => !isSpikeBar(r.open, r.high, r.low, r.close))
          .filter(r => !isMarketClosed(r.timestamp))
          .map(r => ({ time: r.timestamp, open: r.open, high: r.high, low: r.low, close: r.close, volume: r.volume, rth: isRTH(r.timestamp) })), coverTs);

        // 15m fallback: when native 15m bars are absent and we fell back to 5m rows, the client
        // receives raw 5m bars for a 15m chart request. Its `isAligned` filter would keep ONLY
        // bars sitting on 15m boundaries (the first 5m sub-bar of each 15m period), not proper
        // aggregated 15m OHLCV. Aggregate server-side so the chart sees correct 15m bars.
        if (interval === "15m" && usedRes === "5") {
          const agg = new Map<number, typeof candles[0]>();
          for (const c of candles) {
            const t = Math.floor(c.time / 900) * 900;
            const ex = agg.get(t);
            if (!ex) { agg.set(t, { ...c, time: t }); }
            else {
              ex.high   = Math.max(ex.high, c.high);
              ex.low    = Math.min(ex.low,  c.low);
              ex.close  = c.close;
              ex.volume = (ex.volume ?? 0) + (c.volume ?? 0);
              if (!ex.rth && c.rth) ex.rth = c.rth;
            }
          }
          candles = [...agg.values()].sort((a, b) => a.time - b.time);
        }

        const body = JSON.stringify({ symbol: sym, interval, candles, source: "cached", resolution: usedRes, servedFloorTs, capped, servedFrom: servedFloorTs });
        // Only share-cache the windows that ARE shared (reconciles, the engines' 90-day windows).
        // A deep-history load (no `from`: 17–25 MB) has exactly one consumer — holding it would
        // just pin tens of MB for nothing.
        if (body.length <= 12_000_000) cacheSet(cacheKey, body, TTL.continuous);
        res.type("application/json").send(body);
        return;
      }

      // DB empty — try in-memory MW bars before giving up
      const memRes = interval === "15m" ? ["5"] : [resolution];
      for (const r of memRes) {
        let memCandles = memBarsToCandles(getMemBars(sym, r));
        // Same 15m fallback aggregation for the memory path
        if (memCandles.length > 0 && interval === "15m" && r === "5") {
          const agg = new Map<number, typeof memCandles[0]>();
          for (const c of memCandles) {
            const t = Math.floor(c.time / 900) * 900;
            const ex = agg.get(t);
            if (!ex) { agg.set(t, { ...c, time: t }); }
            else {
              ex.high   = Math.max(ex.high, c.high);
              ex.low    = Math.min(ex.low,  c.low);
              ex.close  = c.close;
              ex.volume = (ex.volume ?? 0) + (c.volume ?? 0);
              if (!ex.rth && c.rth) ex.rth = c.rth;
            }
          }
          memCandles = [...agg.values()].sort((a, b) => a.time - b.time);
        }
        if (memCandles.length > 0) {
          res.json({ symbol: sym, interval, candles: memCandles, source: "memory", resolution: r, capped, servedFrom: servedFloorTs });
          return;
        }
      }

      // No futures data anywhere
      const isFuturesSym = /^(ES|NQ|YM|CL|GC|SI|NG|MES|MNQ|RTY)[A-Z]?\d*$/i.test(sym) || sym.endsWith("=F");
      if (isFuturesSym) { res.json({ symbol: sym, interval, candles: [], source: "none" }); return; }

      const yahooInterval = interval === "60m" ? "60m" : "15m";
      const yahooCandles = await fetchContinuousHistory(sym, yahooInterval).catch(() => []);
      res.json({ symbol: sym, interval, candles: yahooCandles, source: yahooCandles.length > 0 ? "yahoo" : "none" });
    } catch (err: any) {
      // DB quota / connection failure — serve from in-memory MW bars
      const memRes = interval === "15m" ? ["5"] : [resolution];
      for (const r of memRes) {
        const memCandles = memBarsToCandles(getMemBars(sym, r));
        if (memCandles.length > 0) {
          res.json({ symbol: sym, interval, candles: memCandles, source: "memory", resolution: r, capped, servedFrom: servedFloorTs });
          return;
        }
      }
      res.status(500).json({ error: err.message });
    }
  });

  app.get("/api/data/cached-days/:symbol", async (req, res) => {
    const { symbol } = req.params;
    const sym = symbol.toUpperCase();

    // Build days from in-memory 5m bars — used as primary source when DB is unavailable
    function daysFromMem() {
      const bars = getMemBars(sym, "5");
      if (!bars.length) return null;
      const dayMap = new Map<string, { open: number; high: number; low: number; close: number; volume: number }>();
      for (const b of bars) {
        const date = new Date(b.timeSec * 1000).toISOString().split("T")[0];
        const ex = dayMap.get(date);
        if (!ex) { dayMap.set(date, { open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume }); }
        else { ex.high = Math.max(ex.high, b.high); ex.low = Math.min(ex.low, b.low); ex.close = b.close; ex.volume += b.volume; }
      }
      return [...dayMap.entries()].map(([date, d]) => ({ date, ...d })).sort((a, b) => a.date.localeCompare(b.date));
    }

    try {
      // PERF (2026-07-30): the old window-function query here (per-row DATE(datetime()) over
      // ~700k rows) blocked the event loop for ~3.2s on EVERY call — the single biggest source
      // of app-wide lag (ticks, signal GETs and page loads all queued behind it). Replaced by
      // the incremental day-aggregate cache in server/day-cache.ts (~2ms steady-state, identical
      // rows). Invalidation: broadcast("data_updated") → invalidateDayCache.
      const days = getCachedDays(sym);

      if (days.length > 0) {
        res.json({ symbol: sym, days });
        return;
      }
      // DB empty — fall back to memory
      const memDays = daysFromMem();
      res.json({ symbol: sym, days: memDays ?? [] });
    } catch (err: any) {
      // DB quota / connection error — serve from memory
      const memDays = daysFromMem();
      if (memDays?.length) { res.json({ symbol: sym, days: memDays }); return; }
      res.status(500).json({ error: err.message });
    }
  });


  // ── Full dataset export: all candles + signals for a symbol (JSON) ──────────
  // DATA PAGE FIX: Single-file snapshot that can be re-imported to restore exact
  // chart + signal state. Keyed by symbol+resolution so the import can reconstruct
  // the data store precisely. Signals are included so re-import re-locks all levels.
  app.get("/api/data/export-full/:symbol", async (req, res) => {
    const sym = req.params.symbol.toUpperCase();
    try {
      // Fetch all resolutions for this symbol
      const candles = await db.select().from(cachedCandles)
        .where(eq(cachedCandles.symbol, sym))
        .orderBy(asc(cachedCandles.timestamp));

      // Fetch all stored signals for this symbol (all intervals)
      const signals = await db.select().from(signalHistory)
        .where(eq(signalHistory.symbol, sym));

      const exportData = {
        exportVersion: 1,
        exportedAt: new Date().toISOString(),
        symbol: sym,
        candles: candles.map(c => ({
          symbol:    c.symbol,
          interval:  c.resolution === "1" ? "1m" : c.resolution === "5" ? "5m" : c.resolution === "60" ? "60m" : `${c.resolution}m`,
          resolution: c.resolution,
          timestamp: c.timestamp,
          open:      c.open,
          high:      c.high,
          low:       c.low,
          close:     c.close,
          volume:    c.volume,
        })),
        signals: signals.map(s => ({
          symbol:      s.symbol,
          interval:    s.interval,
          timestamp:   s.timestamp,
          direction:   s.direction,
          riskLevel:   s.riskLevel,
          signalType:  s.signalType,
          entry:       s.entry,
          tp1:         s.tp1,
          tp2:         s.tp2,
          sl:          s.sl,
          outcome:     s.outcome,
          patternBars: s.patternBars,
          status:      s.outcome ?? "active",
        })),
      };

      res.setHeader("Content-Type", "application/json");
      res.setHeader("Content-Disposition", `attachment; filename="${sym}_full_export.json"`);
      res.json(exportData);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── Full dataset import: restore candles + signals from a prior export ───────
  // DATA PAGE FIX: Re-upload an export file to restore exact chart + signal state.
  // Uses onConflictDoNothing so existing data is never overwritten — new candles
  // are APPENDED, matching the "never replace, always append" requirement.
  app.post("/api/data/import-full", async (req, res) => {
    try {
      const body = req.body as {
        exportVersion?: number;
        symbol?: string;
        candles?: Array<{
          symbol: string; resolution: string; timestamp: number;
          open: number; high: number; low: number; close: number; volume?: number;
        }>;
        signals?: Array<{
          symbol: string; interval: string; timestamp: number; direction: string;
          riskLevel: string; signalType?: string; entry: number;
          tp1: number; tp2: number; sl: number; outcome?: string; patternBars?: number;
        }>;
      };

      if (!body?.candles || !Array.isArray(body.candles)) {
        res.status(400).json({ error: "Invalid export file: missing candles array" });
        return;
      }

      let candlesInserted = 0, signalsInserted = 0;
      const CHUNK = 500;

      // Validate + insert candles — APPEND only (onConflictDoNothing).
      // WRITE-GUARD: also drop rows whose timestamp is off the resolution grid, in JS, so the
      // db.ts trigger (which abandons the remainder of a multi-row INSERT) never truncates a batch.
      const validCandles = body.candles.filter(c => {
        if (!(c.symbol && c.timestamp > 0 && c.open > 0 && c.high > 0 && c.low > 0 && c.close > 0 &&
              c.high >= c.low && Number.isFinite(c.open) && Number.isFinite(c.close))) return false;
        const resNum = parseInt(String(c.resolution).replace("m", ""), 10);
        if (Number.isFinite(resNum) && resNum > 0 && c.timestamp % (resNum * 60) !== 0) return false; // off-grid
        return true;
      });
      const candlesSkipped = body.candles.length - validCandles.length;
      if (candlesSkipped > 0) console.log(`[import-full] skipped ${candlesSkipped} invalid/off-grid candle rows`);
      for (let i = 0; i < validCandles.length; i += CHUNK) {
        const chunk = validCandles.slice(i, i + CHUNK);
        const values = chunk.map(c => ({
          symbol:     c.symbol.toUpperCase(),
          resolution: c.resolution.replace("m", ""),
          timestamp:  c.timestamp,
          open:       c.open,
          high:       c.high,
          low:        c.low,
          close:      c.close,
          volume:     c.volume ?? 0,
        }));
        await db.insert(cachedCandles).values(values).onConflictDoNothing();
        candlesInserted += chunk.length;
      }

      // Validate + insert signals — onConflictDoNothing (never overwrite stored locks).
      // SIGNAL-INTEGRITY (C1): every imported row must pass the SAME rule backstop as
      // POST /api/signals/history (finite prices, known interval/direction, session-legal
      // close time, non-empty label, engine signalType). Invalid rows are skipped + counted.
      let signalsSkipped = 0;
      if (Array.isArray(body.signals)) {
        const basicOk = body.signals.filter(s =>
          s.symbol && s.interval && s.timestamp > 0 && s.direction &&
          s.entry > 0 && s.tp1 > 0 && (s.tp2 == null || s.tp2 > 0) && s.sl > 0 // TP1-ONLY: null tp2 legal
        );
        const validSignals = basicOk.filter(s => validateSignalRow({
          timestamp: s.timestamp, interval: s.interval, direction: s.direction,
          entry: s.entry, tp1: s.tp1, tp2: s.tp2, sl: s.sl,
          signalType: s.signalType ?? null, label: (s as any).label ?? null,
        }).ok);
        signalsSkipped = body.signals.length - validSignals.length;
        for (let i = 0; i < validSignals.length; i += CHUNK) {
          const chunk = validSignals.slice(i, i + CHUNK);
          const values = chunk.map(s => ({
            symbol:      s.symbol.toUpperCase(),
            interval:    s.interval,
            timestamp:   s.timestamp,
            direction:   s.direction,
            riskLevel:   s.riskLevel ?? "safe",
            signalType:  s.signalType ?? null,
            entry:       s.entry,
            tp1:         s.tp1,
            tp2:         s.tp2,
            sl:          s.sl,
            outcome:     s.outcome ?? null,
            patternBars: s.patternBars ?? null,
            label:       (s as any).label ?? null, // FACT-ENGINE: keep the fact-list label on import
            confirmations: (s as any).confirmations ?? null,
            footprintReading: (s as any).footprintReading ?? null,
            updatedAt:   new Date().toISOString(),
          }));
          await db.insert(signalHistory).values(values).onConflictDoNothing();
          signalsInserted += chunk.length;
        }
      }

      res.json({ ok: true, candlesInserted, signalsInserted, signalsSkipped });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── MW CSV import helpers ─────────────────────────────────────────────────
  function parseMWVolume(s: string): number {
    const t = s.trim();
    if (t.toUpperCase().endsWith("K")) return Math.round(parseFloat(t) * 1000);
    if (t.toUpperCase().endsWith("M")) return Math.round(parseFloat(t) * 1_000_000);
    return parseInt(t) || 0;
  }

  function parseMWCsvText(csvText: string, symbolOverride: string): {
    symbol: string; resolution: string;
    bars: Array<{ timestamp: number; open: number; high: number; low: number; close: number; volume: number }>;
  } {
    const lines = csvText.trim().split(/\r?\n/).filter(l => l.trim());
    if (lines.length < 2) throw new Error("CSV too short");

    const header = lines[0].split(",").map(h => h.trim().toLowerCase());
    const isUnixFmt = header[0] === "timestamp"; // HistoryDumper format
    const bars: Array<{ timestamp: number; open: number; high: number; low: number; close: number; volume: number }> = [];

    for (let i = 1; i < lines.length; i++) {
      const cols = lines[i].split(",").map(c => c.trim());
      if (cols.length < 5) continue;
      let ts: number;
      if (isUnixFmt) {
        ts = parseInt(cols[0]);
      } else {
        // MW manual export: "DD/MM/YYYY HH:MM:SS"
        const parts = cols[0].trim().split(" ");
        if (parts.length < 2) continue;
        const [day, month, year] = parts[0].split("/");
        const time = parts[1];
        const mNum = parseInt(month);
        const etOff = (mNum >= 3 && mNum <= 11) ? -4 : -5;
        const sign = etOff < 0 ? "-" : "+";
        const absOff = String(Math.abs(etOff)).padStart(2, "0");
        const iso = `${year}-${month.padStart(2,"0")}-${day.padStart(2,"0")}T${time}${sign}${absOff}:00`;
        ts = Math.floor(new Date(iso).getTime() / 1000);
      }
      if (!ts || isNaN(ts) || ts <= 0) continue;
      const o = parseFloat(cols[1]), h = parseFloat(cols[2]);
      const l = parseFloat(cols[3]), c = parseFloat(cols[4]);
      const v = isUnixFmt ? (parseInt(cols[5]) || 0) : parseMWVolume(cols[5] ?? "0");
      if (isNaN(o) || isNaN(h) || isNaN(l) || isNaN(c) || h < l || o <= 0) continue;
      bars.push({ timestamp: ts, open: o, high: h, low: l, close: c, volume: v });
    }

    if (bars.length < 2) throw new Error("Not enough valid bars after parsing");
    bars.sort((a, b) => a.timestamp - b.timestamp);

    // Infer resolution from smallest delta between consecutive bars
    const deltas: number[] = [];
    for (let i = 1; i < Math.min(bars.length, 20); i++) {
      const d = bars[i].timestamp - bars[i - 1].timestamp;
      if (d > 0) deltas.push(d);
    }
    const minDelta = Math.min(...deltas);
    let resolution = "5";
    if (minDelta <= 65) resolution = "1";
    else if (minDelta <= 310) resolution = "5";
    else if (minDelta <= 920) resolution = "15";
    else resolution = "60";

    return { symbol: symbolOverride, resolution, bars };
  }

  // POST /api/data/import-csv — upload MW CSV text (manual export or HistoryDumper output)
  app.post("/api/data/import-csv", async (req, res) => {
    try {
      const { csv, symbol } = req.body as { csv: string; symbol: string };
      if (!csv || !symbol) { res.status(400).json({ error: "csv and symbol required" }); return; }

      const sym = symbol.replace(/[HMUZ]\d{1,2}$/, "").toUpperCase(); // strip contract month
      const { resolution, bars: rawBars } = parseMWCsvText(csv, sym);

      // WRITE-GUARD: drop off-grid rows in JS so the DB trigger (which abandons the REMAINDER of a
      // multi-row INSERT) never truncates a batch mid-way. Skips are counted, not silent.
      const gridSec = parseInt(resolution, 10) * 60;
      const bars = rawBars.filter(b => b.timestamp % gridSec === 0);
      const offGridSkipped = rawBars.length - bars.length;
      if (offGridSkipped > 0) console.log(`[import-csv] ${sym} res=${resolution}: skipped ${offGridSkipped} off-grid rows`);

      const CHUNK = 500;
      let inserted = 0;
      for (let i = 0; i < bars.length; i += CHUNK) {
        const chunk = bars.slice(i, i + CHUNK);
        const rows = chunk.map(b => ({
          symbol: sym, resolution,
          timestamp: b.timestamp,
          open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume,
        }));
        await db.insert(cachedCandles).values(rows).onConflictDoUpdate({
          target: [cachedCandles.symbol, cachedCandles.resolution, cachedCandles.timestamp],
          set: { open: sql`excluded.open`, high: sql`excluded.high`, low: sql`excluded.low`, close: sql`excluded.close`, volume: sql`excluded.volume` },
        });
        inserted += chunk.length;
      }

      res.json({ success: true, symbol: sym, resolution, bars: inserted });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // POST /api/data/import-mw-dump — read CSV written by HistoryDumper study from disk
  app.post("/api/data/import-mw-dump", async (req, res) => {
    try {
      const { symbol } = req.body as { symbol: string };
      if (!symbol) { res.status(400).json({ error: "symbol required" }); return; }

      const sym = symbol.replace(/[HMUZ]\d{1,2}$/, "").toUpperCase();
      const mwExtDir = path.join(process.env.USERPROFILE ?? "C:\\Users\\jacks", "MotiveWave Extensions");

      // Find any dump file for this symbol (any resolution)
      const files = fs.existsSync(mwExtDir)
        ? fs.readdirSync(mwExtDir).filter(f => f.startsWith(`dump_${symbol}`) && f.endsWith(".csv"))
        : [];

      if (files.length === 0) {
        res.status(404).json({ error: `No dump file found for ${symbol} in ${mwExtDir}. Apply the HistoryDumper study to a MW chart first.` });
        return;
      }

      let totalInserted = 0;
      const results: Array<{ file: string; bars: number; resolution: string }> = [];

      for (const file of files) {
        const csvText = fs.readFileSync(path.join(mwExtDir, file), "utf-8");
        const { resolution, bars: rawBars } = parseMWCsvText(csvText, sym);
        // WRITE-GUARD: pre-filter off-grid rows (see import-csv note — protects batch tails).
        const gridSec = parseInt(resolution, 10) * 60;
        const bars = rawBars.filter(b => b.timestamp % gridSec === 0);
        if (bars.length < rawBars.length) console.log(`[import-mw-dump] ${sym} res=${resolution}: skipped ${rawBars.length - bars.length} off-grid rows`);
        const CHUNK = 500;
        for (let i = 0; i < bars.length; i += CHUNK) {
          const chunk = bars.slice(i, i + CHUNK);
          const rows = chunk.map(b => ({
            symbol: sym, resolution,
            timestamp: b.timestamp,
            open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume,
          }));
          await db.insert(cachedCandles).values(rows).onConflictDoUpdate({
            target: [cachedCandles.symbol, cachedCandles.resolution, cachedCandles.timestamp],
            set: { open: sql`excluded.open`, high: sql`excluded.high`, low: sql`excluded.low`, close: sql`excluded.close`, volume: sql`excluded.volume` },
          });
        }
        totalInserted += bars.length;
        results.push({ file, bars: bars.length, resolution });
      }

      res.json({ success: true, symbol: sym, totalBars: totalInserted, files: results });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.delete("/api/data/clear/:symbol", async (req, res) => {
    const { symbol } = req.params;
    try {
      await db.delete(cachedCandles).where(eq(cachedCandles.symbol, symbol.toUpperCase()));
      await db.delete(downloadStatus).where(eq(downloadStatus.symbol, symbol.toUpperCase()));
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  const GNEWS_KEY = process.env.LIVE_NEWS;
  const GNEWS_BASE = "https://gnews.io/api/v4";

  const NEWS_CATEGORIES = [
    { category: "fed_policy", query: '"federal reserve" OR "interest rate" OR "rate cut" OR "rate hike" OR "FOMC"', label: "Fed & Monetary Policy" },
    { category: "market_crash", query: '"stock market crash" OR "market selloff" OR "bear market" OR "market correction"', label: "Market Crashes & Corrections" },
    { category: "market_rally", query: '"stock market rally" OR "bull market" OR "record high" OR "market surge"', label: "Market Rallies" },
    { category: "inflation", query: '"inflation" OR "CPI" OR "consumer price" OR "price index"', label: "Inflation & CPI" },
    { category: "geopolitical", query: '"trade war" OR "tariff" OR "sanctions" OR "geopolitical" OR "war"', label: "Geopolitical Events" },
    { category: "earnings", query: '"earnings report" OR "earnings miss" OR "earnings beat" OR "revenue guidance"', label: "Earnings & Corporate" },
    { category: "recession", query: '"recession" OR "GDP" OR "unemployment" OR "jobs report" OR "economic slowdown"', label: "Recession & Economy" },
    { category: "crypto", query: '"bitcoin" OR "crypto crash" OR "cryptocurrency" OR "ethereum"', label: "Crypto Markets" },
  ];

  app.get("/api/news/categories", (_req, res) => {
    res.json(NEWS_CATEGORIES.map((c) => ({ category: c.category, label: c.label })));
  });

  app.get("/api/news/articles", async (req, res) => {
    try {
      const category = req.query.category as string | undefined;
      const limit = Math.min(Number(req.query.limit) || 100, 500);

      let query = db.select().from(newsArticles).orderBy(desc(newsArticles.publishedAt)).limit(limit);
      if (category && category !== "all") {
        query = query.where(eq(newsArticles.category, category)) as any;
      }

      const articles = await query;
      res.json({ articles, total: articles.length });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── Scrolling news ticker — free RSS aggregation (no API key) ───────────────
  // Pulls market-relevant headlines from named sources, upserts into news_articles
  // (so it survives feed outages), and returns the newest N. Cached 10 min.
  const RSS_FEEDS: { name: string; url: string }[] = [
    { name: "Yahoo Finance", url: "https://finance.yahoo.com/news/rssindex" },
    { name: "NYT Business",   url: "https://rss.nytimes.com/services/xml/rss/nyt/Business.xml" },
    { name: "NYT Economy",    url: "https://rss.nytimes.com/services/xml/rss/nyt/Economy.xml" },
    { name: "WSJ Markets",    url: "https://feeds.a.dj.com/rss/RSSMarketsMain.xml" },
    { name: "CNBC",           url: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=20910258" },
    { name: "MarketWatch",    url: "https://feeds.content.dowjones.io/public/rss/mw_topstories" },
    { name: "Reuters",        url: "https://news.google.com/rss/search?q=when:1d+site:reuters.com+markets&hl=en-US&gl=US&ceid=US:en" },
    { name: "Morning Brew",   url: "https://news.google.com/rss/search?q=site:morningbrew.com+when:3d&hl=en-US&gl=US&ceid=US:en" },
    { name: "Berkshire Hathaway", url: "https://news.google.com/rss/search?q=%22Berkshire+Hathaway%22+when:7d&hl=en-US&gl=US&ceid=US:en" },
  ];
  const _rssParser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@_", processEntities: true });
  const _txt = (v: any): string => {
    if (v == null) return "";
    if (typeof v === "string") return v;
    if (typeof v === "object") return _txt(v["#text"] ?? v["@_href"] ?? "");
    return String(v);
  };
  const _clean = (s: string) => s.replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim();

  app.get("/api/news/ticker", async (req, res) => {
    const limit = Math.min(Number(req.query.limit) || 40, 100);
    const cacheKey = "news:ticker";
    const cached = cacheGet<object>(cacheKey);
    if (cached) { res.json(cached); return; }

    const serveFromDb = async () => {
      const rows = await db.select().from(newsArticles).orderBy(desc(newsArticles.publishedAt)).limit(limit);
      return { articles: rows };
    };

    try {
      const collected: { title: string; url: string; source: string; publishedAt: string }[] = [];
      await Promise.allSettled(RSS_FEEDS.map(async (feed) => {
        try {
          const r = await fetch(feed.url, {
            headers: { "User-Agent": "Mozilla/5.0 (BaxterTerminal news ticker)" },
            signal: AbortSignal.timeout(7000),
          });
          if (!r.ok) return;
          const doc: any = _rssParser.parse(await r.text());
          const rawItems = doc?.rss?.channel?.item ?? doc?.feed?.entry ?? [];
          const items = Array.isArray(rawItems) ? rawItems : [rawItems];
          for (const it of items.slice(0, 12)) {
            const title = _clean(_txt(it?.title));
            const url = _txt(it?.link?.["@_href"] ?? it?.link);
            if (!title || !url) continue;
            const src = it?.source ? _clean(_txt(it.source)) || feed.name : feed.name;
            const pub = it?.pubDate ?? it?.published ?? it?.updated ?? null;
            const d = pub ? new Date(pub) : new Date();
            collected.push({
              title, url: url.trim(), source: src,
              publishedAt: isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString(),
            });
          }
        } catch { /* skip this feed */ }
      }));

      // Upsert (url is unique) so the ticker survives a later feed outage.
      for (const a of collected) {
        try {
          await db.insert(newsArticles).values({
            title: a.title, description: null, content: null, url: a.url,
            source: a.source, imageUrl: null, publishedAt: a.publishedAt,
            category: "ticker", searchQuery: "rss",
          }).onConflictDoNothing();
        } catch { /* ignore single-row failure */ }
      }

      const result = await serveFromDb();
      cacheSet(cacheKey, result, 600); // 10 min
      res.json(result);
    } catch (err: any) {
      // Feed/network failure → serve whatever's already stored.
      try { res.json(await serveFromDb()); }
      catch { res.status(500).json({ error: err?.message ?? String(err) }); }
    }
  });

  app.post("/api/news/fetch", async (req, res) => {
    if (!GNEWS_KEY) {
      return res.status(400).json({ error: "LIVE_NEWS API key not configured" });
    }

    try {
      const { categories: reqCategories } = req.body;
      const categoriesToFetch = reqCategories
        ? NEWS_CATEGORIES.filter((c) => reqCategories.includes(c.category))
        : NEWS_CATEGORIES;

      let totalInserted = 0;
      const errors: string[] = [];

      for (const cat of categoriesToFetch) {
        try {
          const url = `${GNEWS_BASE}/search?q=${encodeURIComponent(cat.query)}&lang=en&max=10&sortby=relevance&apikey=${GNEWS_KEY}`;
          const resp = await fetch(url);
          if (!resp.ok) {
            errors.push(`${cat.category}: HTTP ${resp.status}`);
            continue;
          }
          const data = await resp.json();
          if (!data.articles?.length) continue;

          for (const article of data.articles) {
            try {
              await db.insert(newsArticles).values({
                title: article.title,
                description: article.description || null,
                content: article.content || null,
                url: article.url,
                source: article.source?.name || null,
                imageUrl: article.image || null,
                publishedAt: new Date(article.publishedAt).toISOString(),
                category: cat.category,
                searchQuery: cat.query.slice(0, 200),
              }).onConflictDoNothing();
              totalInserted++;
            } catch {}
          }

          await new Promise((r) => setTimeout(r, 250));
        } catch (err: any) {
          errors.push(`${cat.category}: ${err.message}`);
        }
      }

      res.json({ success: true, inserted: totalInserted, errors: errors.length > 0 ? errors : undefined });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/news/fetch-historical", async (req, res) => {
    if (!GNEWS_KEY) {
      return res.status(400).json({ error: "LIVE_NEWS API key not configured" });
    }

    try {
      const { fromDate, toDate } = req.body;

      const historicalQueries = [
        { category: "fed_policy", query: '"federal reserve" OR "interest rate cut" OR "FOMC decision"' },
        { category: "market_crash", query: '"stock market crash" OR "market selloff" OR "bear market"' },
        { category: "market_rally", query: '"stock market rally" OR "record high" OR "bull run"' },
        { category: "inflation", query: '"inflation rate" OR "CPI report" OR "consumer prices"' },
        { category: "geopolitical", query: '"trade war" OR "tariff" OR "sanctions"' },
        { category: "recession", query: '"recession" OR "GDP report" OR "jobs report"' },
      ];

      let totalInserted = 0;
      const errors: string[] = [];

      for (const cat of historicalQueries) {
        try {
          let url = `${GNEWS_BASE}/search?q=${encodeURIComponent(cat.query)}&lang=en&max=10&sortby=relevance&apikey=${GNEWS_KEY}`;
          if (fromDate) url += `&from=${fromDate}`;
          if (toDate) url += `&to=${toDate}`;

          const resp = await fetch(url);
          if (!resp.ok) {
            errors.push(`${cat.category}: HTTP ${resp.status}`);
            continue;
          }
          const data = await resp.json();
          if (!data.articles?.length) continue;

          for (const article of data.articles) {
            try {
              await db.insert(newsArticles).values({
                title: article.title,
                description: article.description || null,
                content: article.content || null,
                url: article.url,
                source: article.source?.name || null,
                imageUrl: article.image || null,
                publishedAt: new Date(article.publishedAt).toISOString(),
                category: cat.category,
                searchQuery: cat.query.slice(0, 200),
              }).onConflictDoNothing();
              totalInserted++;
            } catch {}
          }

          await new Promise((r) => setTimeout(r, 250));
        } catch (err: any) {
          errors.push(`${cat.category}: ${err.message}`);
        }
      }

      res.json({ success: true, inserted: totalInserted, errors: errors.length > 0 ? errors : undefined });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── Zone file upload — parses .mwml or screenshot and returns zone bands ──────
  app.post("/api/zones/parse", async (req, res) => {
    try {
      const { filename, data, mediaType, visibleHigh, visibleLow } = req.body as {
        filename:    string;
        data:        string;   // base64
        mediaType:   string;
        visibleHigh?: number;
        visibleLow?:  number;
      };
      if (!filename || !data) { res.status(400).json({ error: "filename and data required" }); return; }

      const ext = filename.split(".").pop()?.toLowerCase() ?? "";
      let zones;

      if (ext === "mwml" || ext === "xml") {
        const xml = Buffer.from(data, "base64").toString("utf-8");
        console.log(`[zone-parser] parsing ${filename} (${xml.length} chars)`);
        console.log(`[zone-parser] XML preview: ${xml.slice(0, 400).replace(/\n/g, " ")}`);
        zones = parseMWML(xml);
        console.log(`[zone-parser] found ${zones.length} zones`);
        if (zones.length > 0) console.log("[zone-parser] first zone:", JSON.stringify(zones[0]));
        // Return xmlSnippet for client-side debugging when nothing is found
        if (zones.length === 0) {
          res.json({ zones, count: 0, xmlSnippet: xml.slice(0, 800) });
          return;
        }
      } else if (["png","jpg","jpeg","webp","gif"].includes(ext)) {
        const mime = ext === "jpg" ? "image/jpeg"
                   : ext === "gif" ? "image/gif"
                   : ext === "webp" ? "image/webp"
                   : "image/png";
        zones = await parseScreenshot(data, mime as any, visibleHigh, visibleLow);
      } else if (ext === "pdf") {
        zones = await parsePDF(data, visibleHigh, visibleLow);
      } else {
        res.status(400).json({ error: "Unsupported file type. Use .mwml, .xml, .png, .jpg, .webp, or .pdf" });
        return;
      }

      res.json({ zones, count: zones.length });
    } catch (err: any) {
      const msg = err?.message ?? String(err) ?? "unknown error";
      console.error("[zone-parser]", msg);
      res.status(500).json({ error: msg });
    }
  });

  // ── AI Trade Learning System ──────────────────────────────────────────────────

  const LEARNINGS_PATH = path.join(process.cwd(), "LEARNINGS.md");

  // GET /api/learnings — return full LEARNINGS.md content
  app.get("/api/learnings", (_req, res) => {
    try {
      const content = fs.existsSync(LEARNINGS_PATH)
        ? fs.readFileSync(LEARNINGS_PATH, "utf-8")
        : "";
      res.json({ content });
    } catch {
      res.json({ content: "" });
    }
  });

  // POST /api/learnings/append — append a new dated trade-lesson entry
  app.post("/api/learnings/append", (req, res) => {
    const { entry } = req.body as { entry?: string };
    if (!entry?.trim()) { res.status(400).json({ error: "entry required" }); return; }
    try {
      const existing = fs.existsSync(LEARNINGS_PATH)
        ? fs.readFileSync(LEARNINGS_PATH, "utf-8")
        : "";
      const date  = new Date().toISOString().slice(0, 10);
      const block = `\n**${date} — AI Trade Analysis**\n${entry.trim()}\n`;
      // Insert into the Session Log section if it exists, else append at end
      const updated = existing.includes("## Session Log")
        ? existing.replace("## Session Log", `## Session Log\n${block}`)
        : existing + "\n" + block;
      fs.writeFileSync(LEARNINGS_PATH, updated, "utf-8");
      res.json({ ok: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // POST /api/ai/teach-signal — Claude analyzes a single annotated bad trade and returns a lesson
  app.post("/api/ai/teach-signal", async (req, res) => {
    const { signal, note } = req.body as {
      signal: {
        time: number; direction: string; riskLevel: string; interval: string;
        price: number; tp1: number; sl: number; outcome: string;
        milkOk: boolean; bodyOk: boolean; secondaryVecOk: boolean;
        rth: boolean; reclassifyReason?: string;
      };
      note: string;
    };
    if (!note?.trim()) { res.status(400).json({ error: "note required" }); return; }

    const existing = fs.existsSync(LEARNINGS_PATH)
      ? fs.readFileSync(LEARNINGS_PATH, "utf-8")
      : "";

    const timeLabel = new Date(signal.time * 1000).toLocaleString("en-US", {
      timeZone: "America/New_York", weekday: "short", month: "short", day: "numeric",
      hour: "2-digit", minute: "2-digit", hour12: false,
    });
    const confirmations = [
      "Primary Vector ✓",
      signal.milkOk          ? "Milk Zone ✓"       : "Milk Zone ✗",
      signal.bodyOk          ? "Bullish Body ✓"     : "Bullish Body ✗",
      signal.secondaryVecOk  ? "Secondary TF Vec ✓" : "Secondary TF Vec ✗",
    ].join(" | ");

    const prompt = [
      `You are a professional day-trading coach for the Milk Yellow Box + Vector strategy on ES/MES futures.`,
      ``,
      `A trader just marked the following signal as a bad trade and explained why. Analyze it and generate ONE specific, actionable learning rule.`,
      ``,
      `TRADE:`,
      `- Time: ${timeLabel} ET (${signal.rth ? "RTH" : "ETH"})`,
      `- Direction: ${signal.direction} | Interval: ${signal.interval} | Risk level: ${signal.riskLevel}`,
      `- Entry: ${signal.price.toFixed(2)} | TP1: ${signal.tp1.toFixed(2)} | Stop: ${signal.sl.toFixed(2)}`,
      `- Stop distance: ${Math.abs(signal.sl - signal.price).toFixed(2)} pts`,
      `- Outcome: ${signal.outcome}`,
      `- Confirmations: ${confirmations}`,
      signal.reclassifyReason ? `- Reclassify warning: ${signal.reclassifyReason}` : "",
      ``,
      `TRADER'S NOTE: "${note.trim()}"`,
      ``,
      existing.trim()
        ? `EXISTING LEARNINGS (do NOT repeat or contradict these):\n${existing.slice(0, 2000)}\n`
        : "",
      `Based on this single trade and the trader's note, return EXACTLY ONE learning in this format:`,
      `- **[Short pattern name]**: [one sentence — what happened and why it fails]`,
      `  - Action: [concrete rule — specific enough to code into a filter, e.g. "Skip ${signal.riskLevel} signals in the first 15 min of RTH when body confirmation is absent"]`,
      `  - Confidence: low (single observation — needs more data to confirm)`,
      ``,
      `Start directly with the bullet. No preamble.`,
    ].filter(Boolean).join("\n");

    try {
      const anthropic = new Anthropic();
      const message = await anthropic.messages.create({
        model: "claude-sonnet-4-6",
        max_tokens: 400,
        messages: [{ role: "user", content: prompt }],
      });
      const lesson = (message.content[0] as { type: string; text: string }).text?.trim() ?? "";

      // Auto-save lesson to LEARNINGS.md
      const date    = new Date().toISOString().slice(0, 10);
      const block   = `\n**${date} — Taught by User**\n${lesson}\n`;
      const updated = existing.includes("## Session Log")
        ? existing.replace("## Session Log", `## Session Log\n${block}`)
        : existing + "\n" + block;
      fs.writeFileSync(LEARNINGS_PATH, updated, "utf-8");

      res.json({ lesson });
    } catch (err: any) {
      console.error("[teach-signal]", err.message);
      res.status(500).json({ error: err.message });
    }
  });

  // POST /api/ai/analyze-trades — Claude AI analyzes signal performance and returns lessons
  app.post("/api/ai/analyze-trades", async (req, res) => {
    const body = req.body as {
      symbol:       string;
      interval:     string;
      riskLevel:    string;
      totalSignals: number;
      decidedCount: number;
      winRate:      number | null;
      totalPnlPts:  number; // renamed 2026-07-13 (was the same P&L sum under the retired scoring name)
      bySession:    { rth: { wins: number; total: number }; eth: { wins: number; total: number } };
      byDirection:  { long: { wins: number; total: number }; short: { wins: number; total: number } };
      byConfluence: { two: { wins: number; total: number }; one: { wins: number; total: number } };
      byHour:       Array<{ label: string; wins: number; total: number }>;
      badTrades:    Array<{ time: number; conditions: string; reason: string }>;
      recentWinRate: number | null;
      existingLessons: string;
    };

    const wr  = (w: number, t: number) => t > 0 ? `${Math.round(w/t*100)}% (${w}/${t})` : "n/a";
    const lines: string[] = [
      `You are a professional day-trading coach analyzing performance data for the Milk Yellow Box + Vector strategy on ${body.symbol} ${body.interval} futures.`,
      ``,
      `STRATEGY: Signals fire when price enters a zone (FVG/Order Block/Structural) aligned with the Vector line direction. Three risk tiers: safe (body confirmation + 3 most recent zones), risky (body confirmation, up to 5 zones), riskiest (vector direction only).`,
      ``,
      `PERFORMANCE SUMMARY (${body.riskLevel} tier, ${body.symbol} ${body.interval}):`,
      `- Total signals: ${body.totalSignals} | Decided: ${body.decidedCount} | Win rate: ${body.winRate != null ? body.winRate + "%" : "n/a"} | Total pts: ${(body.totalPnlPts ?? 0).toFixed(1)}`,
      `- RTH session: ${wr(body.bySession.rth.wins, body.bySession.rth.total)}`,
      `- ETH session: ${wr(body.bySession.eth.wins, body.bySession.eth.total)}`,
      `- Long signals: ${wr(body.byDirection.long.wins, body.byDirection.long.total)}`,
      `- Short signals: ${wr(body.byDirection.short.wins, body.byDirection.short.total)}`,
      `- 2/2 confluence: ${wr(body.byConfluence.two.wins, body.byConfluence.two.total)}`,
      `- 1/2 confluence: ${wr(body.byConfluence.one.wins, body.byConfluence.one.total)}`,
      `- Recent (last 20): ${body.recentWinRate != null ? body.recentWinRate + "%" : "n/a"}`,
      ``,
      `WIN RATE BY HOUR (ET):`,
      ...body.byHour.map(h => `  ${h.label}: ${wr(h.wins, h.total)}`),
      ``,
    ];

    if (body.badTrades.length > 0) {
      lines.push(`USER-MARKED BAD TRADES (${body.badTrades.length} trades the user identified as mistakes):`);
      for (const bt of body.badTrades.slice(0, 20)) {
        lines.push(`  - ${bt.conditions} | Reason: "${bt.reason || "no reason given"}"`);
      }
      lines.push(``);
    }

    if (body.existingLessons.trim()) {
      lines.push(`EXISTING LEARNINGS (do NOT repeat these):`);
      lines.push(body.existingLessons);
      lines.push(``);
    }

    lines.push(
      `Based on this data, identify the 3–5 most impactful patterns for improving trade selection. Focus only on patterns supported by the numbers above. Be specific about which conditions to avoid or require.`,
      ``,
      `Format your response as EXACTLY this structure (for writing to LEARNINGS.md):`,
      `- **[Pattern name]**: [1 sentence description of the pattern and the data behind it]`,
      `  - Action: [specific rule to apply — e.g., "Skip signals in first 30 min of RTH (9:30–10am ET)"]`,
      `  - Confidence: [high / medium / low based on sample size]`,
      ``,
      `Do not include introductory text. Start directly with the first bullet point.`,
    );

    try {
      const anthropic = new Anthropic();
      const message = await anthropic.messages.create({
        model:      "claude-opus-4-6",
        max_tokens: 1200,
        messages:   [{ role: "user", content: lines.join("\n") }],
      });
      const text = (message.content[0] as { type: string; text: string }).text ?? "";
      res.json({ lessons: text });
    } catch (err: any) {
      console.error("[ai-analyze]", err.message);
      res.status(500).json({ error: err.message });
    }
  });

  // ── ML: signal classifier (Section 4) ────────────────────────────────────
  // All ML commands delegate to ml/signal_classifier.py via child_process.
  const { execFile } = await import("child_process");
  const ML_SCRIPT    = path.join(process.cwd(), "ml", "signal_classifier.py");
  const ZONE_SCRIPT  = path.join(process.cwd(), "ml", "zone_classifier.py");

  function runPython(script: string, args: string[]): Promise<any> {
    return new Promise((resolve) => {
      execFile("python", [script, ...args], { timeout: 30_000 }, (err, stdout, stderr) => {
        if (err) { resolve({ error: stderr || err.message }); return; }
        try { resolve(JSON.parse(stdout.trim())); }
        catch { resolve({ error: "invalid JSON from python: " + stdout.slice(0, 200) }); }
      });
    });
  }

  // Log a new signal's features for future training
  app.post("/api/ml/log-signal", async (req, res) => {
    const result = await runPython(ML_SCRIPT, ["log", JSON.stringify(req.body)]);
    res.json(result);
  });

  // Label a signal as good (1) or bad (0)
  app.post("/api/ml/label", async (req, res) => {
    const { id, outcome } = req.body as { id: number; outcome: string };
    if (id == null || outcome == null) { res.status(400).json({ error: "id and outcome required" }); return; }
    const result = await runPython(ML_SCRIPT, ["label", String(id), outcome]);
    res.json(result);
  });

  // Get ML prediction score for a candidate signal
  app.post("/api/ml/predict", async (req, res) => {
    const result = await runPython(ML_SCRIPT, ["predict", JSON.stringify(req.body)]);
    res.json(result);
  });

  // Retrain the classifier with all labeled signals
  app.post("/api/ml/retrain", async (req, res) => {
    const result = await runPython(ML_SCRIPT, ["retrain"]);
    res.json(result);
  });

  // Stats: labeled/unlabeled counts
  app.get("/api/ml/stats", async (req, res) => {
    const result = await runPython(ML_SCRIPT, ["stats"]);
    res.json(result);
  });

  // ── ML: zone classifier (Section 6) ──────────────────────────────────────

  // Extract zones from .mwml files
  app.post("/api/ml/zones/extract", async (req, res) => {
    const dir = (req.body as any).dir ?? "C:/Users/jacks/Downloads";
    const result = await runPython(ZONE_SCRIPT, ["extract", dir]);
    res.json(result);
  });

  // Enrich zones with DB features + labels
  app.post("/api/ml/zones/features", async (req, res) => {
    const symbol = (req.body as any).symbol ?? "MES";
    const result = await runPython(ZONE_SCRIPT, ["features", symbol]);
    res.json(result);
  });

  // Train zone classifier
  app.post("/api/ml/zones/train", async (req, res) => {
    const result = await runPython(ZONE_SCRIPT, ["train"]);
    res.json(result);
  });

  // Zone classifier stats
  app.get("/api/ml/zones/stats", async (req, res) => {
    const result = await runPython(ZONE_SCRIPT, ["stats"]);
    res.json(result);
  });

  // Return ML-scored strong zones for chart overlay
  // Returns {zones: [{from_ts, to_ts, top, bottom, is_bull, score}]}
  app.get("/api/ml/zones/strong", async (req, res) => {
    const minScore = req.query.min_score ?? "0.60";
    const fromTs   = req.query.from_ts   ?? "0";
    const toTs     = req.query.to_ts     ?? "9999999999";
    const result = await runPython(ZONE_SCRIPT, ["strong", String(minScore), String(fromTs), String(toTs)]);
    res.json(result);
  });

  // ── Strategy config (exit_strategy_calibration.json) ────────────────────────
  const STRATEGY_CONFIG_PATH = path.join(process.cwd(), "exit_strategy_calibration.json");

  // GET /api/strategy/config — return current exit strategy calibration
  app.get("/api/strategy/config", (_req, res) => {
    try {
      const data = fs.existsSync(STRATEGY_CONFIG_PATH)
        ? JSON.parse(fs.readFileSync(STRATEGY_CONFIG_PATH, "utf-8"))
        : {};
      res.json(data);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // PUT /api/strategy/config — save updated exit strategy parameters
  app.put("/api/strategy/config", (req, res) => {
    try {
      const body = req.body;
      if (!body || typeof body !== "object") {
        res.status(400).json({ error: "body must be a JSON object" });
        return;
      }
      fs.writeFileSync(STRATEGY_CONFIG_PATH, JSON.stringify(body, null, 2), "utf-8");
      res.json({ ok: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // POST /api/monte-carlo/calibrate — run exit_strategy.py calibrate for a symbol
  app.post("/api/monte-carlo/calibrate", async (req, res) => {
    const { symbol = "MES", resolution = "5" } = req.body as { symbol?: string; resolution?: string };
    const scriptPath = path.join(process.cwd(), "exit_strategy.py");
    if (!fs.existsSync(scriptPath)) {
      res.status(404).json({ error: "exit_strategy.py not found in project root" });
      return;
    }
    const result = await runPython(scriptPath, ["calibrate", "--symbol", symbol, "--resolution", resolution]);
    res.json(result);
  });

  // ── Discord Alert routes ──────────────────────────────────────────────────

  // GET /api/discord/settings — return saved webhook URL
  app.get("/api/discord/settings", async (_req, res) => {
    let webhook = memDiscordWebhook;
    try {
      const rows = await db.select().from(appSettings).where(eq(appSettings.key, "discord_webhook"));
      webhook = rows[0]?.value ?? memDiscordWebhook;
      if (webhook) memDiscordWebhook = webhook;
    } catch { /* DB unavailable — use in-memory store */ }
    res.json({ webhook });
  });

  // POST /api/discord/settings — save webhook URL
  app.post("/api/discord/settings", async (req, res) => {
    const { webhook } = req.body as { webhook?: string };
    const cleaned = (webhook ?? "").trim();
    if (!cleaned) {
      res.status(400).json({ error: "Webhook URL is required." });
      return;
    }
    memDiscordWebhook = cleaned;
    try {
      await db.insert(appSettings)
        .values({ key: "discord_webhook", value: cleaned })
        .onConflictDoUpdate({ target: appSettings.key, set: { value: cleaned } });
    } catch { /* DB unavailable — in-memory store is the fallback */ }
    res.json({ ok: true, webhook: cleaned });
  });

  // DELETE /api/discord/settings — remove saved webhook
  app.delete("/api/discord/settings", async (_req, res) => {
    memDiscordWebhook = "";
    try {
      await db.delete(appSettings).where(eq(appSettings.key, "discord_webhook"));
    } catch { /* ignore */ }
    res.json({ ok: true });
  });

  // POST /api/discord/send — send a signal alert to Discord
  app.post("/api/discord/send", async (req, res) => {
    // ALERT MUTES (2026-10-01, owner-approved R2a + R3): an overnight (ETH-close) fire is
    // record-only unless tradeSettings.ethAlertsEnabled; a fire closing inside a scheduled-news
    // blackout is muted while newsBlackoutEnabled. Classified at the bar CLOSE in
    // America/New_York (server/news-blackout.ts alertMuteReason). `time` = the fire bar's open
    // (unix sec); an alert without one is classified at now. Muted = 200 {ok:true, muted}.
    {
      const b = (req.body ?? {}) as { time?: number; interval?: string };
      const muted = alertMuteReason(
        { timestampSec: Number.isFinite(Number(b.time)) ? Number(b.time) : null, interval: b.interval },
        { ethAlertsEnabled: tradeSettings.ethAlertsEnabled, newsBlackoutEnabled: tradeSettings.newsBlackoutEnabled },
      );
      if (muted) { res.json({ ok: true, muted }); return; }
    }
    const webhook = memDiscordWebhook || await (async () => {
      try {
        const rows = await db.select().from(appSettings).where(eq(appSettings.key, "discord_webhook"));
        return rows[0]?.value ?? "";
      } catch { return ""; }
    })();
    if (!webhook) {
      res.status(400).json({ error: "No Discord webhook configured." });
      return;
    }
    const { direction, interval, riskLevel, price, tp1, tp2, sl, symbol, label, suggestedContracts } = req.body as {
      direction: string; interval: string; riskLevel: string;
      price: number; tp1: number; tp2: number | null; sl: number; symbol: string;
      label?: string; // FACT-ENGINE (D5): composite fact-list label — alerts must say WHY they fired
      suggestedContracts?: number | null; // POSITION SIZING (2026-08-02): combo-tier suggested size (display-only)
    };
    const arrow = direction === "Long" ? "▲" : "▼";
    const rl    = (riskLevel ?? "").toUpperCase();
    const factLine = label && String(label).trim() ? `\nFacts: ${String(label).trim()}` : "";
    // POSITION SIZING (2026-08-02): suggested size rides along on every signal alert (2 = the
    // combo's held-out record is PROVEN, PF >= 1.3 on an adequate sample; 1 = everything else).
    const sizeLine = Number.isFinite(suggestedContracts as number) && (suggestedContracts as number) >= 1
      ? `\nSuggested size: ${Math.floor(suggestedContracts as number)} contract${Math.floor(suggestedContracts as number) === 1 ? "" : "s"}${Math.floor(suggestedContracts as number) >= 2 ? " (proven setup)" : ""}`
      : "";
    // TP1-ONLY (2026-08-13): one target on post-policy alerts — "TP" only when tp2 is null.
    const tpPart = tp2 != null
      ? `TP1: \`${Number(tp1).toFixed(2)}\`  TP2: \`${Number(tp2).toFixed(2)}\``
      : `TP: \`${Number(tp1).toFixed(2)}\``;
    const content = `${arrow} **${direction.toUpperCase()} ${symbol ?? "MES"} ${interval}** | Risk: ${rl}${factLine}${sizeLine}\nEntry: \`${Number(price).toFixed(2)}\`  ${tpPart}  SL: \`${Number(sl).toFixed(2)}\``;
    try {
      const r = await fetch(webhook, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content }),
      });
      if (!r.ok) { res.status(502).json({ error: `Discord returned ${r.status}` }); return; }
      res.json({ ok: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // POST /api/discord/test — send a test message to verify the webhook works
  app.post("/api/discord/test", async (req, res) => {
    const webhook = ((req.body as any)?.webhook || memDiscordWebhook)?.trim();
    if (!webhook) { res.status(400).json({ error: "No webhook URL provided." }); return; }
    try {
      const r = await fetch(webhook, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "✅ **Milks Yellow Box** — Discord alerts are working! You'll see signal notifications here when they fire." }),
      });
      if (!r.ok) { res.status(502).json({ error: `Discord returned ${r.status} — check the webhook URL is valid` }); return; }
      res.json({ ok: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── Auto Trade routes ─────────────────────────────────────────────────────

  // GET /api/trade/status — is AutoTrader Java study connected?
  // no-store: this is polled every few seconds — an ETag/304 makes clients that gate on res.ok
  // skip the update and show a stale "disconnected" even though the study is connected.
  app.get("/api/trade/status", (_req, res) => {
    res.set("Cache-Control", "no-store");
    res.json({ connected: isOrderCommandSocketOpen() });
  });

  // GET /api/trade/current — returns the active trade (with live price auto-status) or null
  app.get("/api/trade/current", (_req, res) => {
    res.set("Cache-Control", "no-store"); // polled — never serve a 304 (see /status note)
    let trade = getCurrentTrade();
    if (trade && trade.status === 'open') {
      // NO LIVE TICKS (2026-09-23): a parked seed price must not judge an open trade's TP/SL
      // (same rule as /api/live/bar) — the status simply stays as it is until ticks flow.
      const livePrice = getFeedStatus(trade.symbol) === "live" ? getLastTickPrice(trade.symbol) : null;
      if (livePrice != null && livePrice > 0) {
        // ONE inference (2026-09-18): this route carried its own copy of the TP/SL touch test,
        // which would have shown a phantom tp1_hit/sl_hit whenever the bracket and the price are
        // in different contract bases. trade-state's inferTradeStatus is the shared rule — it
        // is TP1-only-safe (never compares against a null tp2) AND honours the wrong-basis
        // freeze (MW off-contract, or a trade that lived through a mismatch → stays "open").
        const newStatus = inferTradeStatus(trade, livePrice);
        if (newStatus !== trade.status) {
          setCurrentTrade({ ...trade, status: newStatus });
          trade = getCurrentTrade();
        }
      }
    }
    res.json({ trade });
  });

  // POST /api/trade/current/clear — clears the active trade
  app.post("/api/trade/current/clear", (_req, res) => {
    clearCurrentTrade();
    res.json({ ok: true });
  });

  // SERVING SEAM helper: oldest timestamp /api/data/cached-continuous will actually serve for
  // (symbol, resolution) under its per-resolution row cap — null when the store fits under the cap.
  function servedFloorFor(symbol: string, resolution: string): { cap: number; servedFloorTs: number | null } {
    const SERVE_CAP: Record<string, number> = { "1": 250_000, "5": 500_000, "15": 200_000, "60": 60_000 };
    const cap = SERVE_CAP[resolution] ?? 250_000;
    const capRow = db.$client.prepare(
      `SELECT timestamp FROM cached_candles WHERE symbol=? AND resolution=? ORDER BY timestamp DESC LIMIT 1 OFFSET ?`,
    ).get(symbol, resolution, cap - 1) as { timestamp: number } | undefined;
    return { cap, servedFloorTs: capRow?.timestamp ?? null };
  }

  app.get("/api/mw/sync-status", (_req, res) => {
    // AUDIT-WATCHDOG: expose per-(symbol,resolution) audit staleness + recent write-guard rejects
    // so a frozen gap-audit (last_audit_ts not advancing) is visible without reading server logs.
    let rejects: { total: number; lastHour: number } = { total: 0, lastHour: 0 };
    try {
      const nowSec = Math.floor(Date.now() / 1000);
      rejects = {
        total: (db.$client.prepare(`SELECT COUNT(*) n FROM candle_write_rejects`).get() as any).n,
        lastHour: (db.$client.prepare(`SELECT COUNT(*) n FROM candle_write_rejects WHERE seen_at >= ?`).get(nowSec - 3600) as any).n,
      };
    } catch { /* table missing on a pre-migration DB — non-fatal */ }
    // YAHOO-FALLBACK: feed_status provenance — "mw-live" (MW study connected) | "yahoo-fallback"
    // (no MW; the 1m live-poll is delivering, ~1min delayed) | "stale" (neither). yahooLive
    // carries poller detail (cycles / lastOkAgeSec / totalInserted / lastError).
    // SCHEDULER (2026-08-02): last catch-up / weekly-regen / digest status + flags + locks.
    // CONTRACT GUARD (2026-09-17): contractGuard.offContract = MW chart on a different month than
    // Yahoo's front month (MW quarantined, Yahoo driving, orders blocked) — the header badge reads it.
    res.json({ ...getMWSyncStatus(), ...getYahooLiveStatus(), contractGuard: contractGuardStatus(), audit: getAuditStaleness(), candleWriteRejects: rejects, scheduler: getSchedulerStatus() });
  });

  // MW-SYNC (v2): per (symbol, resolution) backfill completeness — stored vs expected bars + gaps.
  // Includes `servedFloorTs` (the serving-cap seam) so the client can annotate capped history.
  app.get("/api/data/gaps/:symbol/:resolution", (req, res) => {
    try {
      const symbol = String(req.params.symbol || "").toUpperCase();
      const resolution = String(req.params.resolution || "").replace("m", "");
      if (!symbol || !resolution) { res.status(400).json({ error: "symbol/resolution required" }); return; }
      res.json({ ...getCompleteness(symbol, resolution), ...servedFloorFor(symbol, resolution) });
    } catch (e: any) {
      res.status(500).json({ error: e?.message ?? "gap audit failed" });
    }
  });

  // SERVING SEAM: lightweight per-(symbol,resolution) serving-range descriptor for the client —
  // { cap, servedFloorTs, earliestTs, latestTs, total }. servedFloorTs is null when uncapped.
  app.get("/api/data/served-range/:symbol/:resolution", (req, res) => {
    try {
      const symbol = normalizeSymbol(String(req.params.symbol || ""));
      const resolution = String(req.params.resolution || "").replace("m", "");
      if (!symbol || !resolution) { res.status(400).json({ error: "symbol/resolution required" }); return; }
      const bounds = db.$client.prepare(
        `SELECT MIN(timestamp) mn, MAX(timestamp) mx, COUNT(*) n FROM cached_candles WHERE symbol=? AND resolution=?`,
      ).get(symbol, resolution) as { mn: number | null; mx: number | null; n: number };
      res.json({
        symbol, resolution,
        ...servedFloorFor(symbol, resolution),
        earliestTs: bounds.mn, latestTs: bounds.mx, total: bounds.n,
      });
    } catch (e: any) {
      res.status(500).json({ error: e?.message ?? "served-range failed" });
    }
  });

  // MW-SYNC (v2): clear retryable unfillable ranges (e.g. transient no-data) so the auditor re-asks.
  app.delete("/api/data/unfillable/:symbol/:resolution", (req, res) => {
    try {
      const symbol = String(req.params.symbol || "").toUpperCase();
      const resolution = String(req.params.resolution || "").replace("m", "");
      const info = db.$client.prepare(
        `DELETE FROM unfillable_ranges WHERE symbol = ? AND resolution = ? AND reason IN ('no_data','yahoo_no_data')`
      ).run(symbol, resolution);
      res.json({ ok: true, cleared: info.changes });
    } catch (e: any) {
      res.status(500).json({ error: e?.message ?? "clear failed" });
    }
  });

  // MW-RECONCILE: request a one-time FULL-history reconciliation + backfill for (SYM:RES).
  // Sweeps [provider-earliest .. now] in reconcile-enabled chunks so the whole MW-covered range
  // is made bar-for-bar identical (phantoms deleted, holes filled) once the study is connected.
  app.post("/api/data/full-resync/:symbol/:resolution", (req, res) => {
    try {
      const symbol = String(req.params.symbol || "").toUpperCase();
      const resolution = String(req.params.resolution || "").replace("m", "");
      // Clear retryable no_data so wrongly-marked holes get re-requested during the sweep.
      db.$client.prepare(
        `DELETE FROM unfillable_ranges WHERE symbol=? AND resolution=? AND reason IN ('no_data','yahoo_no_data')`,
      ).run(symbol, resolution);
      const ranNow = requestFullResync(symbol, resolution);
      res.json({ ok: true, ranImmediately: ranNow, pending: !ranNow });
    } catch (e: any) {
      res.status(500).json({ error: e?.message ?? "resync failed" });
    }
  });

  // 1M-DERIVE phantom-heal: force targeted reconcile backfills over specific 1m ranges (the ~106
  // 15m/60m buckets whose 1m carries residual +60pt phantom prints). Body: {ranges:[{fromTs,toTs}]}.
  // When MW's 1m study answers, reconcileRange overwrites/deletes the phantom prints and the
  // derivation hook re-derives the affected higher-TF buckets. Epoch SECONDS.
  app.post("/api/data/reconcile-ranges/:symbol/:resolution", (req, res) => {
    try {
      const symbol = String(req.params.symbol || "").toUpperCase();
      const resolution = String(req.params.resolution || "").replace("m", "");
      const ranges = Array.isArray(req.body?.ranges) ? req.body.ranges : [];
      const clean = ranges
        .map((r: any) => ({ fromTs: Number(r.fromTs), toTs: Number(r.toTs) }))
        .filter((r: any) => Number.isFinite(r.fromTs) && Number.isFinite(r.toTs) && r.toTs >= r.fromTs);
      const ranNow = requestReconcile(symbol, resolution, clean);
      res.json({ ok: true, ranges: clean.length, ranImmediately: ranNow, pending: !ranNow });
    } catch (e: any) {
      res.status(500).json({ error: e?.message ?? "reconcile-ranges failed" });
    }
  });

  // 1M-DERIVE: on-demand re-derive of 5m/15m/60m from 1m over [from,to] (epoch seconds). Used to
  // rebuild derived rows without a full sweep. Body/query: from,to. Defaults to full 1m coverage.
  app.post("/api/data/derive/:symbol", (req, res) => {
    try {
      const symbol = String(req.params.symbol || "").toUpperCase();
      const bounds = db.$client.prepare(
        `SELECT MIN(timestamp) AS mn, MAX(timestamp) AS mx FROM cached_candles WHERE symbol=? AND resolution='1'`,
      ).get(symbol) as { mn: number | null; mx: number | null };
      const from = Number(req.query.from ?? req.body?.from ?? bounds.mn ?? 0);
      const to = Number(req.query.to ?? req.body?.to ?? bounds.mx ?? 0);
      const result = deriveRange(symbol, from, to);
      res.json({ ok: true, symbol, from, to, result });
    } catch (e: any) {
      res.status(500).json({ error: e?.message ?? "derive failed" });
    }
  });

  // MW-RECONCILE: one-time direct cleanup of rows at ALWAYS-closed timestamps (Saturday, Fri>17ET,
  // Sun<18ET, the 17-18ET daily maintenance halt). No real bar can exist at these times, so this is
  // safe across ALL history independent of MW retention. Counts + deletes per (SYM:RES). Uses the
  // SAME isMarketClosed classifier the serving path uses. Pass ?dryRun=1 to only count.
  app.post("/api/data/purge-closed", (req, res) => {
    try {
      const dryRun = String(req.query.dryRun ?? "") === "1";
      const symbols = ["MES", "ES"];
      const resolutions = ["1", "5", "15", "60"];
      const report: Array<{ symbol: string; resolution: string; closed: number; deleted: number }> = [];
      const delStmt = db.$client.prepare(
        `DELETE FROM cached_candles WHERE symbol=? AND resolution=? AND timestamp=?`,
      );
      for (const symbol of symbols) {
        for (const resolution of resolutions) {
          const all = db.$client.prepare(
            `SELECT timestamp FROM cached_candles WHERE symbol=? AND resolution=?`,
          ).all(symbol, resolution) as { timestamp: number }[];
          const closed = all.filter(r => isMarketClosed(r.timestamp)).map(r => r.timestamp);
          if (closed.length === 0) continue;
          let deleted = 0;
          if (!dryRun) {
            const tx = db.$client.transaction((ts: number[]) => { for (const t of ts) deleted += delStmt.run(symbol, resolution, t).changes; });
            tx(closed);
            console.log(`[routes] purge-closed ${symbol}:${resolution} deleted ${deleted} always-closed rows`);
          }
          report.push({ symbol, resolution, closed: closed.length, deleted });
        }
      }
      res.json({ ok: true, dryRun, report });
    } catch (e: any) {
      res.status(500).json({ error: e?.message ?? "purge failed" });
    }
  });

  // PROGRAM-BACKUP: mirror the project SOURCE into the user's Desktop backup folder
  // ("DAY TRADING PC - DO NOT TOUCH\Milks-Yellow-Box-Strategy"). Robocopy /MIR keeps the
  // destination an exact up-to-date copy on every press of the in-app "Back Up Program"
  // button. Heavy/rebuildable/runtime items are excluded: node_modules (npm install
  // restores it), .git (versioned in the main folder + GitHub), the live DB + WAL/SHM and
  // its multi-GB .backup files (the DB has its own snapshot flow), logs, build output.
  // /XD-excluded dirs are also left untouched in the DESTINATION, so the old data/ copy
  // already sitting in the backup folder survives mirroring. Exit codes 0-7 = success
  // (robocopy uses a bitmask; >=8 is a real failure).
  app.post("/api/backup/program", (_req, res) => {
    const src = process.cwd();
    const dest = process.env.PROGRAM_BACKUP_DIR
      // Default follows whoever runs the server (the old PC's user was "Jackson"; the 2026-12-19
      // main PC's is "jacks"), so the backup lands on THIS machine's Desktop.
      ?? path.join(os.homedir(), "OneDrive", "Desktop", "DAY TRADING PC - DO NOT TOUCH", "Milks-Yellow-Box-Strategy");
    const args = [
      src, dest, "/MIR", "/R:1", "/W:1", "/NFL", "/NDL", "/NP", "/NJH",
      "/XD", "node_modules", ".git", "data", "dist", "__pycache__", ".expo", ".local", ".vite", "out",
      "/XF", "*.log", "*.db", "*.db-wal", "*.db-shm", "*.db.backup*", "*.bak", "*.corrupted*",
    ];
    execFile("robocopy", args, { windowsHide: true, maxBuffer: 32 * 1024 * 1024 }, (err, stdout) => {
      const code = err && typeof (err as any).code === "number" ? (err as any).code : 0;
      if (code >= 8) {
        console.error(`[backup] program backup FAILED (robocopy exit ${code})`);
        res.status(500).json({ ok: false, code, error: "robocopy failed" });
        return;
      }
      // Robocopy summary: " Files :   copied  skipped ..." — pull the copied count for the toast.
      let copied: number | null = null;
      const m = /Files\s*:\s*\d+\s+(\d+)/.exec(stdout ?? "");
      if (m) copied = parseInt(m[1], 10);
      try {
        fs.writeFileSync(path.join(dest, "BACKUP_MANIFEST.txt"),
          `Program backup of ${src}\nUpdated: ${new Date().toISOString()}\n` +
          `Restore: copy folder back, then 'npm install' and 'npm run dev'.\n`);
      } catch { /* manifest is best-effort */ }
      console.log(`[backup] program mirrored to backup folder (exit ${code}${copied != null ? `, ${copied} files copied` : ""})`);
      res.json({ ok: true, code, copied, changed: code !== 0 });
    });
  });

  // GET /api/trade/settings — current auto-trade config
  app.get("/api/trade/settings", (_req, res) => {
    res.json(tradeSettings);
  });

  // GET /api/news/blackouts?date=YYYY-MM-DD[&all=1] — SCHEDULED-NEWS BLACKOUT (2026-10-01 R3):
  // the ET day's derived windows (default: today ET), the day's events still to print (today
  // only), whether the calendar covers the date, and the order/alert switches. `all=1` adds
  // every window the calendar defines (client row badging). Read-only; data/news-calendar.json.
  app.get("/api/news/blackouts", (req, res) => {
    const nowSec = Math.floor(Date.now() / 1000);
    const today = etDateOf(nowSec);
    const q = String(req.query.date ?? "").trim();
    if (q && !/^\d{4}-\d{2}-\d{2}$/.test(q)) { res.status(400).json({ error: "date must be YYYY-MM-DD" }); return; }
    const date = q || today;
    const cal = loadNewsCalendar();
    const windows = windowsForDay(date);
    const upcoming = date === today && cal
      ? cal.events
          .filter(e => e && e.date === today)
          .map(e => ({ ...e, atSec: etWallToUnix(e.date, e.timeET) }))
          .filter(e => e.atSec != null && (e.atSec as number) >= nowSec)
          .sort((a, b) => (a.atSec as number) - (b.atSec as number))
      : [];
    res.set("Cache-Control", "no-store");
    res.json({
      date, today, covered: calendarCovers(date), calendarWindow: cal?.window ?? null,
      partialThrough: typeof cal?.partialThrough === "string" ? cal.partialThrough : null,
      calendarHealth: newsCalendarHealth(today, cal),
      newsBlackoutEnabled: tradeSettings.newsBlackoutEnabled !== false,
      ethAlertsEnabled: tradeSettings.ethAlertsEnabled === true,
      activeNow: blackoutReason(nowSec),
      windows, upcoming,
      ...(String(req.query.all ?? "") === "1" ? { allWindows: allWindows() } : {}),
    });
  });

  // MULTI-TRADE VISIBILITY + MANUAL RESET (2026-08-14, the phantom-5m-Long lesson): see every
  // active record the gates consult, and clear them when MW reality diverges (user is flat
  // but a record lingers). Clearing NEVER touches MW orders — it only resets our bookkeeping.
  app.get("/api/trade/actives", (_req, res) => {
    res.set("Cache-Control", "no-store");
    // 2026-08-18: expose the Apex-guard tracker so the guard's view of the day is inspectable.
    res.json({ actives: getActiveTrades(), apexGuard: apexGuardState() });
  });
  app.post("/api/trade/actives/clear", (_req, res) => {
    clearCurrentTrade();
    res.json({ ok: true, cleared: true });
  });
  // GUARD RESET (2026-08-20): zero today's Apex-guard tracker — for mornings after an
  // overnight SIM session booked losses into it (the server can't see which account MW
  // points at). The account's REAL headroom lives in RTrader; verify there before trusting
  // a fresh tracker.
  app.post("/api/trade/guard/reset", (_req, res) => {
    res.json({ ok: true, guard: resetApexGuard() });
  });

  // POST /api/trade/settings — update full config (persisted in-memory until server restart)
  app.post("/api/trade/settings", (req, res) => {
    const body = req.body as Partial<typeof tradeSettings>;
    const prevEnabled = tradeSettings.enabled;
    if (typeof body.enabled === "boolean") tradeSettings.enabled = body.enabled;
    if (typeof body.contracts === "number" && body.contracts >= 1) tradeSettings.contracts = Math.floor(body.contracts);
    if (typeof body.tp1Only === "boolean") tradeSettings.tp1Only = body.tp1Only;
    if (body.direction === "both" || body.direction === "long" || body.direction === "short") tradeSettings.direction = body.direction;
    if (body.contractType === "MES" || body.contractType === "ES") tradeSettings.contractType = body.contractType;
    if (Array.isArray(body.riskLevels)) tradeSettings.riskLevels = body.riskLevels;
    if (Array.isArray(body.intervals)) tradeSettings.intervals = body.intervals;
    if (['current','tight','standard','wide'].includes(body.exitStrategy as string)) tradeSettings.exitStrategy = body.exitStrategy as typeof tradeSettings.exitStrategy;
    // SIGNAL-INTEGRITY (A4): push alerts for third-party Discord-parsed signals — default OFF.
    if (typeof body.discordPushEnabled === "boolean") tradeSettings.discordPushEnabled = body.discordPushEnabled;
    // ONE-POSITION GATE toggle (2026-08-14): default OFF by user decision; flip-able anytime.
    if (typeof body.positionGate === "boolean") tradeSettings.positionGate = body.positionGate;
    // SAME-DIRECTION-ONLY toggle (2026-08-14): default ON by user refinement.
    if (typeof body.sameDirectionOnly === "boolean") tradeSettings.sameDirectionOnly = body.sameDirectionOnly;
    // APEX GUARDS (2026-08-18): total-exposure cap + trailing-threshold order pause.
    if (Number.isFinite(Number(body.maxNetContracts))) tradeSettings.maxNetContracts = Math.floor(Number(body.maxNetContracts));
    if (typeof body.apexGuardEnabled === "boolean") tradeSettings.apexGuardEnabled = body.apexGuardEnabled;
    if (Number.isFinite(Number(body.apexHeadroomDollars)) && Number(body.apexHeadroomDollars) > 0) tradeSettings.apexHeadroomDollars = Number(body.apexHeadroomDollars);
    if (Number.isFinite(Number(body.apexGuardMarginDollars)) && Number(body.apexGuardMarginDollars) >= 0) tradeSettings.apexGuardMarginDollars = Number(body.apexGuardMarginDollars);
    // APEX 25K (2026-10-01): account carry-over + daily loss pause (0 = off). The profile tag is
    // code-owned (never accepted from a client) — every persist below stamps the current one.
    if (typeof body.apexGuardCarryOver === "boolean") tradeSettings.apexGuardCarryOver = body.apexGuardCarryOver;
    if (Number.isFinite(Number(body.apexDailyLossLimitDollars)) && Number(body.apexDailyLossLimitDollars) >= 0) tradeSettings.apexDailyLossLimitDollars = Number(body.apexDailyLossLimitDollars);
    // LATE ENTRY AT LEVEL (2026-08-20): see trade-state.ts docs.
    if (typeof body.lateEntryEnabled === "boolean") tradeSettings.lateEntryEnabled = body.lateEntryEnabled;
    if (Number.isFinite(Number(body.lateEntryTolerancePts)) && Number(body.lateEntryTolerancePts) > 0) tradeSettings.lateEntryTolerancePts = Number(body.lateEntryTolerancePts);
    if (Number.isFinite(Number(body.lateEntryMaxAgeMin)) && Number(body.lateEntryMaxAgeMin) > 0) tradeSettings.lateEntryMaxAgeMin = Math.floor(Number(body.lateEntryMaxAgeMin));
    // ORDER-HOURS WINDOW (2026-08-20): validate HH:MM shape; malformed entries dropped.
    if (typeof body.orderHoursEnabled === "boolean") tradeSettings.orderHoursEnabled = body.orderHoursEnabled;
    if (Array.isArray(body.orderWindows)) {
      const ok = (s: unknown): s is string => typeof s === "string" && /^\d{1,2}:\d{2}$/.test(s);
      tradeSettings.orderWindows = body.orderWindows
        .filter((w: { start?: unknown; end?: unknown }) => w && ok(w.start) && ok(w.end))
        .map((w: { start: string; end: string }) => ({ start: w.start, end: w.end }));
    }
    // ALERT MUTE + NEWS BLACKOUT switches (2026-10-01 R2a / R3) — booleans only.
    if (typeof body.ethAlertsEnabled === "boolean") tradeSettings.ethAlertsEnabled = body.ethAlertsEnabled;
    if (typeof body.newsBlackoutEnabled === "boolean") tradeSettings.newsBlackoutEnabled = body.newsBlackoutEnabled;
    // Broadcast the FULL auto-trade config so the (hidden) MarketPage engine and any other
    // clients mirror it live — this is how the terminal drives which interval/tiers auto-trade
    // (the engine fires on these, not on its own stale client-side filters). Always broadcast
    // so interval/direction/tier changes propagate, not just enable/disable.
    void prevEnabled;
    // PERSIST (2026-08-04): settings survive restarts (a reboot silently reset contracts to 1
    // and intervals to all-four — twice in one day). The arm switch is deliberately NOT
    // restored at boot: every restart comes back DISARMED (see trade-state.ts hydration).
    try {
      db.$client.prepare(
        `INSERT INTO app_settings (key, value) VALUES ('trade_settings', ?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
      ).run(JSON.stringify(tradeSettings));
    } catch (e: any) { console.error(`[trade-settings] persist failed: ${e?.message}`); }
    broadcast({
      type: "auto_trade_state",
      enabled: tradeSettings.enabled,
      intervals: tradeSettings.intervals,
      riskLevels: tradeSettings.riskLevels,
      direction: tradeSettings.direction,
      contracts: tradeSettings.contracts,
      contractType: tradeSettings.contractType,
      tp1Only: tradeSettings.tp1Only,
    });
    res.json({ ok: true, settings: tradeSettings });
  });

  // POST /api/push-token — register an Expo push token from the mobile app.
  // PERSISTED (2026-08-04): survives server restarts via the push_tokens table.
  app.post("/api/push-token", (req, res) => {
    const { token, platform } = req.body as { token?: string; platform?: string };
    if (typeof token === "string" && token.startsWith("ExponentPushToken[")) {
      registerPushToken(token, platform);
      res.json({ ok: true, registered: pushTokens.size });
    } else {
      res.status(400).json({ error: "Invalid push token format" });
    }
  });

  // POST /api/trade/reset-flag — unstick tradeInProgress on the Java side
  app.post("/api/trade/reset-flag", (_req, res) => {
    const sent = broadcastOrderCommand({ type: "reset_flag" });
    if (!sent) {
      res.status(503).json({ error: "AutoTrader not connected" });
      return;
    }
    res.json({ ok: true });
  });

  // POST /api/trade/execute — place an order from a fired signal
  app.post("/api/trade/execute", (req, res) => {
    // (Trailer params DELETED 2026-07-13 per spec rule 12 — no trailer fields are parsed or
    //  forwarded. mw-study/AutoTrader.java still declares them but is a compiled jar; with no
    //  params forwarded its trailer branch is inert.)
    const { symbol, direction, interval, riskLevel, price, tp1, tp2, sl, contracts, tp1Only, sizeByComboTier, fireTs } = req.body as {
      symbol: string; direction: string; interval: string; riskLevel: string;
      price: number; tp1: number; tp2: number | null; sl: number; contracts?: number; tp1Only?: boolean;
      /** ONE ORDER AUTHORITY (2026-08-13): the signal's fire-bar time — claimed in trade-state's
       *  registry so this route and the server live engine can never both order one signal. */
      fireTs?: number;
      // POSITION SIZING (2026-08-02, explicit OPT-IN — default OFF in the client): when true,
      // the client's `contracts` IS the engine's combo-tier suggested size and wins over the
      // stored tradeSettings.contracts for THIS order only. Absent/false = unchanged behavior.
      sizeByComboTier?: boolean;
    };
    if (!direction || !price || !sl) {
      res.status(400).json({ error: "Missing required fields: direction, price, sl" });
      return;
    }
    // TP1-ONLY policy (2026-08-13): tp2 null is legal and FORCES tp1Only — the MW bracket still
    // needs a numeric TP2 leg, so it mirrors TP1 (inert: the study exits everything at TP1).
    if (!tp1 || tp1 === price || (tp2 != null && tp2 === price)) {
      res.status(400).json({ error: `Invalid TP levels: tp1=${tp1} tp2=${tp2} entry=${price} — order rejected` });
      return;
    }
    const effTp1Only = tp1Only === true || tp2 == null;
    const effTp2 = tp2 ?? tp1;
    // ONE-POSITION GATE — a SETTING, default OFF (2026-08-14 user decision: "nothing
    // blocking any trades"; netting/stacking consequences stated and accepted). Same gate
    // as the server live engine when enabled.
    if (tradeSettings.positionGate) {
      const gateReason = positionGateReason(getLastTickPrice(symbol ?? "MES"));
      if (gateReason) {
        res.json({ ok: false, blocked: true, error: `Order withheld: ${gateReason}` });
        return;
      }
    }
    // SAME-DIRECTION-ONLY GATE — default ON (2026-08-14 user refinement: "if a long is active
    // and a short comes dont fire and vise versa"). Same-direction signals stack freely.
    if (tradeSettings.sameDirectionOnly) {
      const dirGate = oppositeDirectionGateReason(direction, getLastTickPrice(symbol ?? "MES"));
      if (dirGate) {
        res.json({ ok: false, blocked: true, error: `Order withheld: ${dirGate}` });
        return;
      }
    }
    // ORDER-HOURS WINDOW (2026-08-20 ETH-study ship): same clock gate as the live engine.
    {
      const hoursGate = orderHoursGateReason(Math.floor(Date.now() / 1000));
      if (hoursGate) { res.json({ ok: false, blocked: true, error: `Order withheld: ${hoursGate}` }); return; }
    }
    // CONTRACT GUARD (2026-09-17): same gate as the server live engine — never work a bracket on
    // a chart that is 60+ pts from the series it was priced on.
    {
      const contractGate = orderContractGateReason();
      if (contractGate) { res.json({ ok: false, blocked: true, error: `Order withheld: ${contractGate}` }); return; }
    }
    // APEX GUARDS (2026-08-18 — after the 12:22 PM Rithmic auto-liquidation): total-exposure
    // cap + trailing-threshold order pause. Same gates as the server live engine.
    {
      const guardContracts = Math.max(1, Math.floor(Number(
        (sizeByComboTier === true ? contracts : undefined) ?? tradeSettings.contracts ?? contracts ?? 1)));
      const capGate = netContractsGateReason(guardContracts, getLastTickPrice(symbol ?? "MES"));
      if (capGate) { res.json({ ok: false, blocked: true, error: `Order withheld: ${capGate}` }); return; }
      const apexGate = apexGuardReason(getLastTickPrice(symbol ?? "MES"));
      if (apexGate) { res.json({ ok: false, blocked: true, error: `Order withheld: ${apexGate}` }); return; }
    }
    // ORDER ADMISSION (2026-09-25, B5): a fire-identified order must be a STORED signal — a fire
    // POST /api/signals/history refused (cross-writer cooldown / open trade) is never ordered.
    // Checked BEFORE the claim so a refused fire cannot burn the key. Test orders (no fireTs) pass.
    if (Number.isFinite(fireTs as number)) {
      const admissionGate = orderSignalGateReason({ interval, fireTs: fireTs as number, direction });
      if (admissionGate) {
        console.warn(`[trade/execute] withheld: ${admissionGate}`);
        res.json({ ok: false, blocked: true, error: `Order withheld: ${admissionGate}` });
        return;
      }
    }
    // ONE ORDER AUTHORITY (2026-08-13): claim before broadcasting — if the server live engine
    // (or another tab) already ordered this signal, this call is a clean no-op success.
    if (Number.isFinite(fireTs as number)) {
      const claimKey = `MES|${interval}|${Math.floor(fireTs as number)}|${direction}`;
      if (!tryClaimOrder(claimKey)) {
        res.json({ ok: true, deduped: true, note: "order already placed for this signal (server live engine or another tab)" });
        return;
      }
    }
    // Contract count is the user's AUTHORITATIVE setting (tradeSettings.contracts, kept in sync
    // by both the terminal AutoTrader card and the classic page). Use it directly rather than
    // whatever the firing client sent — that eliminates any "fired the wrong amount" race where
    // the engine's in-memory value lagged a just-changed setting.
    // POSITION SIZING (2026-08-02): with the user's explicit "Size by combo tier" opt-in the
    // firing client sends sizeByComboTier:true + the tier-suggested count — that count wins for
    // this order. Otherwise (default) the stored setting stays authoritative exactly as before.
    const orderContracts = Math.max(1, Math.floor(Number(
      (sizeByComboTier === true ? contracts : undefined) ?? tradeSettings.contracts ?? contracts ?? 1)));
    const sent = broadcastOrderCommand({
      type: "order_command",
      symbol: symbol ?? "MES",
      direction,
      interval,
      riskLevel,
      price: Number(price),
      tp1: Number(tp1),
      tp2: Number(effTp2),
      sl: Number(sl),
      contracts: orderContracts,
      tp1Only: effTp1Only,
    });
    if (!sent) {
      // NOTIFY (2026-08-04): a signal that fires with NO study connected is a silent no-trade —
      // exactly the failure the user must hear about immediately.
      notifyTradeEvent({ type: "order_error", error: `order NOT placed — AutoTrader study not connected (${direction} ${symbol ?? "MES"} @ ${price})` });
      res.status(503).json({ error: "AutoTrader study not connected. Load it on a chart in MotiveWave." });
      return;
    }
    setCurrentTrade({
      symbol: symbol ?? "MES",
      direction: direction as 'Long' | 'Short',
      interval,
      riskLevel,
      entry: Number(price),
      tp1: Number(tp1),
      tp2: tp2 == null ? null : Number(tp2),
      sl: Number(sl),
      contracts: orderContracts,
      tp1Only: effTp1Only,
      firedAt: Math.floor(Date.now() / 1000),
      status: 'open',
    });
    // Notify all clients (incl. the terminal) so they can show a visible "order placed" toast —
    // the engine's own toast renders in the hidden MarketPage and is never seen on the terminal.
    broadcast({
      type: "auto_trade_fired",
      symbol: symbol ?? "MES",
      direction,
      interval,
      price: Number(price),
      contracts: orderContracts,
    });
    res.json({ ok: true });
  });

  // Auto-start discord reader from saved settings
  try {
    const [tokenRow] = await db.select().from(appSettings).where(eq(appSettings.key, "discord_reader_token"));
    const [guildRow] = await db.select().from(appSettings).where(eq(appSettings.key, "discord_reader_guild"));
    if (tokenRow?.value && guildRow?.value) {
      startDiscordReader(tokenRow.value, guildRow.value).catch((e) =>
        console.warn("[discord-reader] Auto-start failed:", e.message)
      );
      console.log("[discord-reader] Auto-started from saved settings");
    }
  } catch { /* non-fatal */ }

  // ── Discord Reader routes ─────────────────────────────────────────────────

  // GET /api/discord-reader/settings — status + channel list (token never sent to browser)
  app.get("/api/discord-reader/settings", (_req, res) => {
    const st = getDiscordReaderStatus();
    res.json({ running: st.running, guildId: st.guildId, guildName: st.guildName, channels: st.channels });
  });

  // POST /api/discord-reader/settings — save token + guild ID, (re)start reader
  app.post("/api/discord-reader/settings", async (req, res) => {
    const { token: t, guildId } = req.body as { token?: string; guildId?: string };
    if (!guildId?.trim()) { res.status(400).json({ error: "Server (guild) ID is required." }); return; }
    // Strip surrounding quotes users sometimes accidentally paste with the token
    const cleanToken = t?.trim().replace(/^["']+|["']+$/g, "");
    const cleanGuild = guildId.trim().replace(/^["']+|["']+$/g, "");
    try {
      await db.insert(appSettings).values({ key: "discord_reader_guild", value: cleanGuild })
        .onConflictDoUpdate({ target: appSettings.key, set: { value: cleanGuild } });
      if (cleanToken) {
        await db.insert(appSettings).values({ key: "discord_reader_token", value: cleanToken })
          .onConflictDoUpdate({ target: appSettings.key, set: { value: cleanToken } });
      }
      const [tokenRow] = await db.select().from(appSettings).where(eq(appSettings.key, "discord_reader_token"));
      const activeToken = cleanToken || tokenRow?.value;
      if (!activeToken) { res.status(400).json({ error: "No token provided and none saved." }); return; }
      await startDiscordReader(activeToken, cleanGuild);
      res.json({ ok: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // DELETE /api/discord-reader/settings — clear config, stop reader
  app.delete("/api/discord-reader/settings", async (_req, res) => {
    stopDiscordReader();
    try {
      await db.delete(appSettings).where(eq(appSettings.key, "discord_reader_token"));
      await db.delete(appSettings).where(eq(appSettings.key, "discord_reader_guild"));
    } catch {}
    res.json({ ok: true });
  });

  // GET /api/discord-reader/messages — paginated message history (newest first)
  // ?limit=100&before=<postedAt unix>&channel_id=<id>
  app.get("/api/discord-reader/messages", async (req, res) => {
    const limit     = Math.min(Number(req.query.limit) || 100, 500);
    const beforeTs  = req.query.before     ? Number(req.query.before) : undefined;
    const channelId = req.query.channel_id as string | undefined;
    try {
      const conditions = [];
      if (beforeTs)  conditions.push(lte(discordMessages.postedAt, beforeTs - 1));
      if (channelId) conditions.push(eq(discordMessages.channelId, channelId));
      const msgs = await db.select().from(discordMessages)
        .where(conditions.length ? and(...conditions) : undefined)
        .orderBy(desc(discordMessages.postedAt))
        .limit(limit);
      res.json({ messages: msgs, hasMore: msgs.length === limit });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // POST /api/discord-reader/test — verify token + guild ID work
  app.post("/api/discord-reader/test", async (req, res) => {
    const { token: t, guildId } = req.body as { token?: string; guildId?: string };
    if (!guildId?.trim()) { res.status(400).json({ error: "guildId required" }); return; }
    const cleanToken = t?.trim().replace(/^["']+|["']+$/g, "");
    const cleanGuild = guildId.trim().replace(/^["']+|["']+$/g, "");
    try {
      const [tokenRow] = await db.select().from(appSettings).where(eq(appSettings.key, "discord_reader_token"));
      const activeToken = cleanToken || tokenRow?.value;
      if (!activeToken) { res.status(400).json({ error: "No token available — paste one in settings." }); return; }
      const r = await fetch(`https://discord.com/api/v9/guilds/${cleanGuild}`, {
        headers: { Authorization: activeToken },
      });
      if (!r.ok) {
        res.status(502).json({ error: `Discord returned ${r.status} — check your token and server ID` });
        return;
      }
      const data = await r.json();
      res.json({ ok: true, guildName: data.name });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── Discord signal + learner routes ──────────────────────────────────────

  // GET /api/discord-reader/signals — list parsed signals (newest first, optional ?limit=)
  app.get("/api/discord-reader/signals", async (req, res) => {
    const limit = Math.min(Number(req.query.limit) || 100, 500);
    try {
      const rows = await db.select().from(discordSignals)
        .orderBy(desc(discordSignals.createdAt))
        .limit(limit);
      res.json({ signals: rows });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // POST /api/discord-reader/signals/:id/outcome — record result of a signal
  // body: { outcome: "tp1_hit" | "tp2_hit" | "tp3_hit" | "sl_hit" | "manual_close" }
  app.post("/api/discord-reader/signals/:id/outcome", async (req, res) => {
    const id      = Number(req.params.id);
    const outcome = (req.body as any)?.outcome as string | undefined;
    const VALID   = ["tp1_hit","tp2_hit","tp3_hit","sl_hit","manual_close"];
    if (!outcome || !VALID.includes(outcome)) {
      res.status(400).json({ error: `outcome must be one of: ${VALID.join(", ")}` });
      return;
    }
    try {
      db.$client.prepare(`UPDATE discord_signals SET outcome=? WHERE id=?`).run(outcome, id);
      await learner.onOutcome(); // recompute stats
      res.json({ ok: true });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // GET /api/discord-reader/stats — author and channel win-rate summary
  app.get("/api/discord-reader/stats", (_req, res) => {
    res.json(learner.summary());
  });

  // POST /api/discord-reader/auto-trade — enable / disable auto-execution
  // body: { enabled: boolean }
  app.post("/api/discord-reader/auto-trade", (req, res) => {
    const { enabled } = req.body as { enabled?: boolean };
    if (typeof enabled !== "boolean") {
      res.status(400).json({ error: "enabled (boolean) required" });
      return;
    }
    tradeSettings.enabled = enabled;
    console.log(`[discord-reader] auto-trade ${enabled ? "ENABLED" : "DISABLED"}`);
    res.json({ ok: true, autoTrade: enabled });
  });

  // GET /api/discord-reader/auto-trade — current status
  app.get("/api/discord-reader/auto-trade", (_req, res) => {
    res.json({ autoTrade: tradeSettings.enabled });
  });

  // GET /api/discord-reader/message-count — total messages + per-channel breakdown
  app.get("/api/discord-reader/message-count", (_req, res) => {
    try {
      const row = db.$client.prepare(`SELECT COUNT(*) as n FROM discord_messages`).get() as any;
      res.json({ total: row.n });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // POST /api/discord-reader/full-history — fetch ALL historical messages from every channel
  app.post("/api/discord-reader/full-history", async (_req, res) => {
    // Respond immediately; run in background
    res.json({ ok: true, message: "Deep backread started in background" });
    deepBackReadAll().catch(e => console.error("[discord-reader] deep backread error:", e.message));
  });

  // POST /api/discord-reader/reparse-zones — re-parse zones from all stored messages
  app.post("/api/discord-reader/reparse-zones", (_req, res) => {
    try {
      const n = reparseAllZones();
      console.log(`[discord-reader] zone re-parse: ${n} zones written`);
      res.json({ ok: true, zonesWritten: n });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // GET /api/discord-zones — zone levels extracted from Discord messages
  app.get("/api/discord-zones", (req, res) => {
    const fromTs = req.query.from_ts ? Number(req.query.from_ts) : 0;
    const toTs   = req.query.to_ts   ? Number(req.query.to_ts)   : 9_999_999_999;
    const symbol = (req.query.symbol as string | undefined)?.toUpperCase() ?? "MES";
    try {
      const rows = db.$client.prepare(`
        SELECT id, message_id, channel_name, author_name, posted_at,
               zone_type, label_raw, top, bottom, is_bull, symbol, raw
        FROM discord_zones
        WHERE symbol = ? AND posted_at >= ? AND posted_at <= ?
        ORDER BY posted_at ASC
      `).all(symbol, fromTs, toTs) as any[];
      res.json({ zones: rows.map(z => ({ ...z, is_bull: z.is_bull === 1 })) });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // POST /api/discord-zones/paste — parse pasted Milk pre-market text into zones for today
  app.post("/api/discord-zones/paste", (req, res) => {
    const { text, symbol, channel } = req.body as { text?: string; symbol?: string; channel?: string };
    if (!text?.trim()) { res.status(400).json({ error: "text is required" }); return; }
    const sym      = (symbol ?? "MES").toUpperCase();
    const postedAt = Math.floor(Date.now() / 1000);
    const msgId    = `paste_${postedAt}`;
    const channelName = channel ?? "manual-paste";
    try {
      const zones = parseZonesFromMessage({
        messageId:   msgId,
        text:        text.trim(),
        authorName:  "manual-paste",
        channelName,
        postedAt,
      }).map(z => ({ ...z, symbol: sym }));
      const stmt = db.$client.prepare(`
        INSERT OR REPLACE INTO discord_zones
          (message_id, channel_name, author_name, posted_at, zone_type, label_raw, top, bottom, is_bull, symbol, raw)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)
      `);
      for (const z of zones) {
        stmt.run(z.messageId, z.channelName, z.authorName, z.postedAt,
          z.zoneType, z.labelRaw, z.top, z.bottom, z.isBull ? 1 : 0, z.symbol, z.raw);
      }
      res.json({ ok: true, zonesFound: zones.length, zones });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // DELETE /api/discord-zones/paste — clear all manual-paste zones for today
  app.delete("/api/discord-zones/paste", (req, res) => {
    const sym = ((req.query.symbol as string | undefined) ?? "MES").toUpperCase();
    const todayStart = Math.floor(Date.now() / 1000 / 86400) * 86400;
    try {
      const r = db.$client.prepare(`
        DELETE FROM discord_zones
        WHERE symbol = ? AND author_name = 'manual-paste' AND posted_at >= ?
      `).run(sym, todayStart);
      res.json({ ok: true, deleted: (r as any).changes ?? 0 });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  // Tables are created in db.ts on startup — no need to recreate here

  // Strip contract codes so "MES1!", "MESM6", "MES" all normalize to "MES".
  // Removes non-letter chars, then strips a trailing month-code letter (H/M/U/Z).
  function normalizeSignalSymbol(raw: string): string {
    return raw.replace(/[^A-Za-z]/g, '').replace(/[HMUZ]$/i, '').toUpperCase();
  }

  // RISK DISPLAY (2026-07-30): normalize the posted riskFlags into the stored JSON string —
  // an array of strings serializes; a string must already parse to an array of strings;
  // anything else → NULL (the upsert's COALESCE then keeps any stored value).
  function normalizeRiskFlags(raw: unknown): string | null {
    if (Array.isArray(raw) && raw.every(x => typeof x === "string")) return JSON.stringify(raw);
    if (typeof raw === "string") {
      try {
        const p = JSON.parse(raw);
        if (Array.isArray(p) && p.every((x: unknown) => typeof x === "string")) return JSON.stringify(p);
      } catch { /* fall through */ }
    }
    return null;
  }

  // ── GET /api/risk/combo-stats — DISPLAY-ONLY risk info backing store (2026-07-30) ──────
  // Serves everything the client needs to render a signal's "track record" + risk warnings:
  //   heldOut    — shared/quality-gate.ts comboClasses (the walk-forward held-out verdicts;
  //                the PRIMARY basis for the tier wording)
  //   realized   — per combo@interval AND all-interval combo stats over the standing
  //                fact-engine-backtest-results.json signals (SECONDARY basis; {} if the
  //                JSON is absent — degrade gracefully, never 500)
  //   medianDayRange — the dead-tape baseline, computed by the SAME shared implementation
  //                the harness uses (shared/day-range-median.ts); the live adapter passes it
  //                into the engine so live dead-tape flags match a later regen's byte-for-byte.
  // Cheap: computed lazily on first request, cached 10 minutes.
  interface RealizedCell { n: number; closed: number; wins: number; winPct: number | null; pf: number | null; expectancy: number | null }
  let riskStatsCache: { at: number; payload: Record<string, unknown> } | null = null;
  app.get("/api/risk/combo-stats", (_req, res) => {
    try {
      const nowMs = Date.now();
      if (riskStatsCache && nowMs - riskStatsCache.at < 10 * 60 * 1000) {
        return res.json(riskStatsCache.payload);
      }
      // Realized stats from the standing results JSON (optional — absence is not an error).
      const realized: Record<string, RealizedCell> = {};
      let realizedSource: Record<string, unknown> | null = null;
      // cwd-resolved like server/db.ts DB_PATH (dev tsx + prod dist both launch from the
      // project root; __dirname is NOT defined under tsx ESM — it 500'd this route on boot).
      // BAXTER_ARTIFACTS_DIR (2026-08-02): the ops-owned artifacts dir wins when set; cwd stays
      // the fallback (dev tsx + prod dist both launch from the project root).
      const candidates = [
        path.join(artifactsDir(process.cwd()), "fact-engine-backtest-results.json"),
        path.join(process.cwd(), "fact-engine-backtest-results.json"),
      ];
      const resultsPath = candidates.find(p => fs.existsSync(p));
      if (resultsPath) {
        try {
          const doc = JSON.parse(fs.readFileSync(resultsPath, "utf-8")) as {
            meta?: { generatedAt?: string; windowFromKey?: string; windowToKey?: string };
            signals?: Array<{ combo?: string; interval?: string; outcome?: string; pointsResult?: number | null }>;
          };
          const groups = new Map<string, Array<{ outcome: string; pts: number | null }>>();
          for (const s of doc.signals ?? []) {
            if (!s.combo || !s.interval) continue;
            const rec = { outcome: s.outcome ?? "open", pts: typeof s.pointsResult === "number" ? s.pointsResult : null };
            for (const k of [`${s.combo}@${s.interval}`, s.combo]) {
              const arr = groups.get(k);
              if (arr) arr.push(rec); else groups.set(k, [rec]);
            }
          }
          const rnd = (v: number): number => Math.round(v * 100) / 100;
          for (const [k, arr] of groups) {
            const closedRows = arr.filter(r => r.outcome !== "open" && r.pts != null);
            const wins = closedRows.filter(r => r.outcome === "tp1" || r.outcome === "tp2").length;
            const pts = closedRows.map(r => r.pts as number);
            const gw = pts.filter(v => v > 0).reduce((a, b) => a + b, 0);
            const gl = pts.filter(v => v < 0).reduce((a, b) => a + b, 0);
            const closed = closedRows.length;
            realized[k] = {
              n: arr.length, closed, wins,
              winPct: closed ? rnd(100 * wins / closed) : null,
              pf: gl < 0 ? rnd(gw / -gl) : (gw > 0 ? 999 : null),
              expectancy: closed ? rnd(pts.reduce((a, b) => a + b, 0) / closed) : null,
            };
          }
          realizedSource = {
            file: path.basename(resultsPath),
            generatedAt: doc.meta?.generatedAt ?? null,
            windowFromKey: doc.meta?.windowFromKey ?? null,
            windowToKey: doc.meta?.windowToKey ?? null,
            signals: (doc.signals ?? []).length,
          };
        } catch (e) {
          console.warn(`[risk] combo-stats: failed to parse ${resultsPath}: ${(e as Error).message}`);
        }
      }
      // Dead-tape baseline — the SHARED implementation (harness parity; see day-range-median.ts).
      // windowFromKey mirrors the harness's WINDOW_START_KEY; the results JSON's own key wins
      // when present (they are the same constant unless the harness const moves first).
      const windowFromKey = (realizedSource?.windowFromKey as string | undefined) ?? "2026-04-15";
      const drm = medianSessionDayRangeFromDb(sqliteRaw, "MES", windowFromKey, Math.floor(nowMs / 1000));
      const payload: Record<string, unknown> = {
        generatedAt: new Date(nowMs).toISOString(),
        heldOut: QUALITY_GATE.comboClasses ?? {},
        gateGeneratedAt: QUALITY_GATE.generatedAt,
        thresholds: { provenPF: 1.3, passingPF: 1.05, minNAtInterval: 20, minNAllInterval: 15 },
        realized, realizedSource,
        medianDayRange: drm.median, medianDays: drm.nDays, windowFromKey: drm.windowFromKey,
      };
      riskStatsCache = { at: nowMs, payload };
      res.json(payload);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // GET /api/signals/history/:symbol/:interval — load persisted signal locks
  // GET /api/signals/prior-fires/:symbol — CROSS-WRITER SEED for the browser tab (2026-09-25, B5):
  // exactly catchup.ts loadPriorFires (last 3 days + still-open rows within 14 days, per interval)
  // — the same stored fires the catch-up pass and the live engine hand runFactEngine as
  // priorFires, so the tab's replay shares their cooldown cursor / open-trade state. NULL levels
  // serialize as null (the client maps them back to NaN = cooldown-only).
  app.get("/api/signals/prior-fires/:symbol", (req, res) => {
    try {
      const nowSec = Math.floor(Date.now() / 1000);
      res.json({ nowSec, priors: loadPriorFires(nowSec, normalizeSignalSymbol(req.params.symbol)) });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get("/api/signals/history/:symbol/:interval", async (req, res) => {
    const sym = normalizeSignalSymbol(req.params.symbol);
    const iv  = req.params.interval;
    try {
      // Never return FUTURE-dated rows — corrupt signals stamped days ahead (e.g. Jun 17 when
      // it's the 9th) otherwise pollute every client. Cap at now + 1h (clock-skew tolerance).
      const maxTs = Math.floor(Date.now() / 1000) + 3600;
      // PERF (2026-07-30): optional `?since=<unixSec>` lower bound — clients that filter to a
      // loaded-range cutoff anyway (useTerminalData, SignalsView date-browse) pass it so the 1m
      // interval doesn't ship its full ~2MB history on every fetch. Absent param = full history
      // (unchanged behavior for market.tsx locks, iPhone, scripts).
      const sinceRaw = Number(req.query.since as string | undefined);
      const conds = [
        eq(signalHistory.symbol, sym),
        eq(signalHistory.interval, iv),
        lte(signalHistory.timestamp, maxTs),
      ];
      if (Number.isFinite(sinceRaw)) conds.push(gte(signalHistory.timestamp, Math.floor(sinceRaw)));
      const rows = await db.select().from(signalHistory).where(and(...conds));
      // SIGNAL-INTEGRITY (C2): the SAME rule filter as the write path, applied at read time so
      // EVERY consumer (terminal chart, Signals tab, date-browse, iPhone) is covered server-side —
      // legacy/violating rows can never reach a client even if they exist in the DB.
      res.json({ signals: rows.filter(r => validateSignalRow(r).ok) });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // POST /api/signals/history — bulk upsert signal records
  app.post("/api/signals/history", async (req, res) => {
    const { signals } = req.body as {
      signals: Array<{
        symbol: string; interval: string; timestamp: number; direction: string;
        riskLevel: string; signalType?: string; entry: number;
        tp1: number; tp2: number; sl: number; outcome?: string; patternBars?: number;
        footprintReading?: string; // FOOTPRINT-STRATEGY: JSON FootprintReading
        confirmations?: string; // PARITY: JSON {milkOk, milkPts, vecOk, secondaryVecOk}
        label?: string; // FACT-ENGINE: composite fact-list label
        // BACKTEST-GRADE EXIT DETAIL (2026-07-29): nullable — present on resolved trades.
        exitPrice?: number | null; exitTs?: number | null; pointsResult?: number | null;
        mae?: number | null; mfe?: number | null; barsToExit?: number | null;
        // RISK DISPLAY (2026-07-30): display-only — canonical combo key + risk-flag array
        // (accepted as an array OR a pre-serialized JSON string; stored as a JSON string).
        comboKey?: string | null; riskFlags?: string[] | string | null;
        // POSITION SIZING (2026-08-02): engine-suggested contract count (combo tier; display/
        // config-only — additive, COALESCE-guarded like comboKey).
        suggestedContracts?: number | null;
        shadowTags?: string[] | string | null; // SHADOW TAGS (2026-10-01, record-only) — normalized in writeSignalRows
        // SOURCE PROVENANCE (2026-07-31): 'live' (market.tsx fire/outcome update — permanent)
        // | 'regen' (harness --persist) | absent/other → NULL (legacy, treated as regen).
        source?: string | null;
      }>;
    };
    if (!Array.isArray(signals) || !signals.length) {
      res.json({ ok: true, inserted: 0, skipped: 0 });
      return;
    }
    try {
      const allValues = signals.map(s => ({
        symbol:           normalizeSignalSymbol(s.symbol),
        interval:         s.interval,
        timestamp:        s.timestamp,
        direction:        s.direction,
        riskLevel:        s.riskLevel,
        signalType:       s.signalType ?? null,
        entry:            s.entry,
        tp1:              s.tp1,
        tp2:              s.tp2,
        sl:               s.sl,
        outcome:          s.outcome ?? null,
        patternBars:      s.patternBars ?? null,
        footprintReading: s.footprintReading ?? null, // FOOTPRINT-STRATEGY:
        confirmations:    s.confirmations ?? null, // PARITY: confirmation breakdown for iPhone chips
        label:            s.label ?? null, // FACT-ENGINE: composite fact-list label
        // BACKTEST-GRADE EXIT DETAIL (2026-07-29): finite numbers only — anything else stays NULL
        // so the COALESCE guards below can never be bypassed by NaN/string garbage.
        exitPrice:        Number.isFinite(s.exitPrice as number) ? (s.exitPrice as number) : null,
        exitTs:           Number.isFinite(s.exitTs as number) ? (s.exitTs as number) : null,
        pointsResult:     Number.isFinite(s.pointsResult as number) ? (s.pointsResult as number) : null,
        mae:              Number.isFinite(s.mae as number) ? (s.mae as number) : null,
        mfe:              Number.isFinite(s.mfe as number) ? (s.mfe as number) : null,
        barsToExit:       Number.isFinite(s.barsToExit as number) ? (s.barsToExit as number) : null,
        // RISK DISPLAY (2026-07-30): combo key as a plain string; risk flags normalized to a
        // JSON string array (array input serialized; a string input must already parse to an
        // array of strings — anything else stays NULL so COALESCE keeps stored values).
        comboKey:         typeof s.comboKey === "string" && s.comboKey.length ? s.comboKey : null,
        riskFlags:        normalizeRiskFlags(s.riskFlags),
        // POSITION SIZING (2026-08-02): positive integers only — anything else stays NULL so
        // the COALESCE guard below keeps stored values.
        suggestedContracts: Number.isFinite(s.suggestedContracts as number) && (s.suggestedContracts as number) >= 1
          ? Math.floor(s.suggestedContracts as number) : null,
        shadowTags:       s.shadowTags ?? null, // SHADOW TAGS (2026-10-01): writeSignalRows normalizes (non-array → NULL, COALESCE keeps stored)
        // SOURCE-GUARD (2026-07-31): 'live' | 'regen' via the shared normalizer; anything else
        // is NULL (legacy client = regen-treated) — EXCEPT 'catchup' (SCHEDULER 2026-08-02):
        // the intraday catch-up pass stamps its back-filled rows 'catchup'. Catchup is
        // REGEN-CLASS under every standing rule (non-live ⇒ collides whole against stored
        // 'live' rows below; --persist's non-live window wipe replaces it) but stays
        // distinguishable in the DB. Accepted route-side only — the shared enum is unchanged.
        source:           s.source === "catchup" ? "catchup" : normalizeSignalSource(s.source),
        updatedAt:        new Date().toISOString(),
      }));
      // SIGNAL-INTEGRITY (C1): server-side rule backstop at WRITE time — reject non-finite prices,
      // unknown interval/direction, session-illegal close times (break/weekend/15:15/ETH-purity),
      // empty labels, and signalTypes outside the engine's set. Invalid rows are skipped + counted.
      // STALE-ROW BACKSTOP (2026-07-29): also reject rows fired more than 120 days ago — a tab
      // recomputing over deep history must never re-pollute signal_history with pre-window rows
      // (the 3-month --persist window regen, ~105 days deep, passes with margin). NOT added to
      // validateSignalRow: that validator also read-filters and runs on synthetic test fixtures.
      const staleFloorTs = Math.floor(Date.now() / 1000) - 120 * 86400;
      const values = allValues.filter(v => v.timestamp >= staleFloorTs && validateSignalRow(v).ok);
      const skipped = allValues.length - values.length;
      if (!values.length) {
        res.json({ ok: true, inserted: 0, skipped });
        return;
      }
      // ── GUARDED WRITE (moved to server/fire-admission.ts writeSignalRows 2026-09-24 so it is
      // testable against a temp DB — logic verbatim) ─────────────────────────────────────
      //   • OUTCOME IMMUTABILITY GUARD (2026-07-31): first-touch outcome matrix, pre-pass + SQL CASE.
      //   • SOURCE-GUARD (2026-07-31): a stored 'live' row hit by a non-live write = collision, dropped whole.
      //   • FIRE ADMISSION (2026-09-24, B1): a NEW key from a live-path writer ('live' | 'catchup')
      //     is refused when a same-interval row lies within COOLDOWN_BARS × barSec (either side,
      //     either direction) or a same-direction row is still open at its entry — the three
      //     writers' phase-shifted replays can no longer union past the engine's own rules.
      //   • PROVENANCE (2026-09-24, B2): a conflict write keeps the stored row's source; updated_at
      //     moves only on a real change (a tab re-post relabelled catch-up rows 'live' forever).
      const { accepted, effective, freshInserts, collisionKeys, admissionRejected } = await writeSignalRows(values as SignalWriteRow[]);
      if (!accepted.length) {
        res.json({ ok: true, inserted: 0, skipped, collisions: collisionKeys.length, collisionKeys, fresh: 0, admissionRejected: admissionRejected.length, admissionKeys: admissionRejected });
        return;
      }
      // Push signal_new to all connected clients so consumers update immediately instead of
      // waiting for the next bar_complete (up to 15 minutes on a 15m chart).
      // PERF (2026-07-30): the message now CARRIES the upserted rows (`rows`) so web clients
      // apply them incrementally instead of refetching the whole endpoint (the 1m interval is a
      // ~2MB response — every live fire used to trigger a full re-download + re-filter in every
      // open tab). Payload stays backward compatible: old consumers (iPhone) read only
      // symbol/interval and refetch as before.
      // OUTCOME-GUARD: broadcast the EFFECTIVE rows (rejected transitions carry the stored
      // outcome/exit fields) so incremental tab updates can never display a rejected flip.
      const bySymIv = new Map<string, typeof effective>();
      for (const v of effective) {
        const key = `${v.symbol}|${v.interval}`;
        const arr = bySymIv.get(key);
        if (arr) arr.push(v); else bySymIv.set(key, [v]);
      }
      for (const [key, rows] of bySymIv) {
        const [symbol, interval] = key.split("|");
        broadcast({ type: "signal_new", symbol, interval, rows });
      }
      // `inserted` = rows written (fresh + conflict updates, the historical meaning); `fresh` = new
      // keys only; `admissionKeys` = new fires refused by admission (the live engine never orders them).
      res.json({ ok: true, inserted: accepted.length, skipped, collisions: collisionKeys.length, collisionKeys, fresh: freshInserts, admissionRejected: admissionRejected.length, admissionKeys: admissionRejected });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // DELETE /api/signals/history — retract a persisted forming-bar (intra-candle) signal whose
  // reaction cancelled before the bar closed (B2). Keyed by the natural unique index
  // (symbol, interval, timestamp, direction). Broadcasts `signal_removed` so every consumer
  // (terminal chart + Signals tab) drops the retracted signal immediately.
  app.delete("/api/signals/history", async (req, res) => {
    const { symbol, interval, timestamp, direction } = req.body as {
      symbol?: string; interval?: string; timestamp?: number; direction?: string;
    };
    if (!symbol || !interval || !Number.isFinite(timestamp) || !direction) {
      res.status(400).json({ error: "symbol, interval, timestamp, direction required" });
      return;
    }
    try {
      const sym = normalizeSignalSymbol(symbol);
      const result = await db.delete(signalHistory).where(and(
        eq(signalHistory.symbol, sym),
        eq(signalHistory.interval, interval),
        eq(signalHistory.timestamp, timestamp as number),
        eq(signalHistory.direction, direction),
      ));
      const deleted = Number((result as any)?.changes ?? 0);
      if (deleted > 0) broadcast({ type: "signal_removed", symbol: sym, interval, timestamp, direction });
      res.json({ ok: true, deleted });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // POST /api/signals/resync-broadcast — admin nudge fired by the regen harness AFTER a bulk
  // --persist wipe+reinsert of signal_history (2026-07-30). Incremental WS updates cannot convey
  // a mass replacement: the wipe runs on the harness's OWN DB connection (no signal_removed per
  // row) and signal_new broadcasts are additive-only, so open tabs keep pre-regen rows forever.
  // Broadcasts `signals_resync`; useTerminalData/SignalsView answer with a FULL signals refetch.
  // Guarded/no-op-safe: broadcast() is a no-op with no WS server or zero clients, and a spurious
  // call only costs each client one refetch of an endpoint it polls anyway.
  app.post("/api/signals/resync-broadcast", (req, res) => {
    const symRaw = (req.body as { symbol?: string } | undefined)?.symbol;
    const symbol = typeof symRaw === "string" && symRaw.trim() ? normalizeSignalSymbol(symRaw) : undefined;
    broadcast({ type: "signals_resync", ...(symbol ? { symbol } : {}) });
    res.json({ ok: true, ...(symbol ? { symbol } : {}) });
  });

  // ── Live Edits — Claude-powered in-app code editor ───────────────────────
  // POST /api/live-edit  body: { prompt: string, files?: string[] }
  // Reads source files, asks Claude to return search/replace edits, applies them to disk.
  const EDITABLE_DIRS = [
    path.join(process.cwd(), "client", "src"),
    path.join(process.cwd(), "server"),
    path.join(process.cwd(), "shared"),
  ];

  app.post("/api/live-edit", async (req, res) => {
    try {
      const { prompt: userPrompt, files: reqFiles } = req.body ?? {} as { prompt?: string; files?: string[] };
      if (!userPrompt?.trim()) { res.status(400).json({ error: "prompt required" }); return; }

      const editableDirs = EDITABLE_DIRS.map(d => path.resolve(d));

      const defaultFiles = ["shared/schema.ts"];
      const filesToRead = (reqFiles && reqFiles.length ? reqFiles : defaultFiles)
        .filter((f: string) => {
          const abs = path.resolve(process.cwd(), f);
          return editableDirs.some(d => abs.startsWith(d)) && fs.existsSync(abs);
        });

      const fileContents: string[] = [];
      for (const f of filesToRead) {
        // Send the FULL file — no truncation. Claude needs the exact text to generate matching search strings.
        const raw = fs.readFileSync(path.resolve(process.cwd(), f), "utf-8");
        fileContents.push(`=== FILE: ${f} ===\n${raw}`);
      }

      const systemPrompt = `You are a code editor for a React/TypeScript/Express trading app.
Return ONLY a raw JSON object — absolutely no markdown, no code fences, no prose before or after.

{
  "edits": [
    { "file": "relative/path/to/file", "search": "exact verbatim substring", "replace": "new content" }
  ],
  "explanation": "plain English: what the app now does differently (not technical, for a non-developer)"
}

Critical rules:
- "search" must be a verbatim substring that exists in the file EXACTLY as shown — copy it character for character
- Keep search strings 20-100 chars, long enough to be unique in the file
- Multiple changes = multiple edit objects
- Deletion = empty string for replace
- Never wrap the JSON in code fences or add any text outside the JSON object
- NEVER modify the DrawingTool type definition — it is a shared contract used across many files and changing it breaks the app`;

      const anthropic = new Anthropic();
      const message = await anthropic.messages.create({
        model: "claude-sonnet-4-6",
        max_tokens: 4096,
        system: systemPrompt,
        messages: [{
          role: "user",
          content: fileContents.length
            ? `Source files:\n\n${fileContents.join("\n\n")}\n\n---\nEdit request: ${userPrompt.trim()}`
            : `Edit request: ${userPrompt.trim()}\n\nNo file context was provided. Infer the correct file path from the edit description.`,
        }],
      });

      const rawText = (message.content.find((b: any) => b.type === "text") as any)?.text ?? "";

      // JSON extraction — string-aware depth counter so {} inside Claude's search strings
      // (which contain real code) never confuse the parser
      function extractJsonObject(text: string): string | null {
        // 1. Direct parse — fastest path when Claude returns clean JSON
        try { JSON.parse(text.trim()); return text.trim(); } catch {}
        // 2. Strip ```json … ``` fences
        const stripped = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```\s*$/i, "").trim();
        try { JSON.parse(stripped); return stripped; } catch {}
        // 3. String-aware brace scanner: tracks whether we're inside a JSON string so that
        //    { and } characters inside "search" values don't throw off the depth count
        for (let i = 0; i < text.length; i++) {
          if (text[i] !== "{") continue;
          let depth = 0, inStr = false, esc = false;
          for (let j = i; j < text.length; j++) {
            const c = text[j];
            if (esc)          { esc = false; continue; }
            if (c === "\\" && inStr) { esc = true;  continue; }
            if (c === '"')    { inStr = !inStr; continue; }
            if (inStr)        continue;
            if (c === "{")    depth++;
            else if (c === "}") {
              depth--;
              if (depth === 0) {
                const candidate = text.slice(i, j + 1);
                try { JSON.parse(candidate); return candidate; } catch {}
                break; // this start position didn't work; try next {
              }
            }
          }
        }
        return null;
      }

      const jsonStr = extractJsonObject(rawText);
      if (!jsonStr) {
        res.status(500).json({ error: `Claude didn't return valid JSON. Response was: "${rawText.slice(0, 300)}"` });
        return;
      }

      let parsed: { edits: Array<{ file: string; search: string; replace: string }>; explanation: string };
      try { parsed = JSON.parse(jsonStr); }
      catch (e: any) {
        res.status(500).json({ error: `Failed to parse response: ${(e as Error).message}` });
        return;
      }

      const applied: string[] = [];
      const errors:  string[] = [];

      for (const edit of (parsed.edits ?? [])) {
        const abs = path.resolve(process.cwd(), edit.file);
        if (!editableDirs.some(d => abs.startsWith(d))) {
          errors.push(`Blocked: "${edit.file}" is outside allowed directories`); continue;
        }
        if (!fs.existsSync(abs)) { errors.push(`File not found: ${edit.file}`); continue; }
        // Normalize line endings so Windows CRLF files match LF search strings from Claude
        const content = fs.readFileSync(abs, "utf-8").replace(/\r\n/g, "\n");
        const search  = edit.search.replace(/\r\n/g, "\n");
        const replace = edit.replace.replace(/\r\n/g, "\n");
        if (!content.includes(search)) {
          const preview = search.slice(0, 60).replace(/\n/g, "↵");
          errors.push(`Text not found in ${edit.file}: "${preview}…" — rephrase your request or be more specific`); continue;
        }
        const updated = content.replace(search, replace);
        // Guard: never silently break the DrawingTool type contract
        if (edit.file.includes("CandlestickChart")) {
          const dtLine = 'export type DrawingTool =';
          const origDt = content.split("\n").find(l => l.includes(dtLine)) ?? "";
          const newDt  = updated.split("\n").find(l => l.includes(dtLine)) ?? "";
          const required = ['"cursor"', '"pan"', '"detail"'];
          const missing = required.filter(v => origDt.includes(v) && !newDt.includes(v));
          if (missing.length) {
            errors.push(`Blocked: edit removes ${missing.join(", ")} from DrawingTool — those values are used throughout the app`); continue;
          }
        }
        fs.writeFileSync(abs, updated, "utf-8");
        applied.push(edit.file);
      }

      res.json({ ok: true, explanation: parsed.explanation ?? "Done", applied, errors: errors.length ? errors : undefined });

    } catch (err: any) {
      res.status(500).json({ error: String(err?.message ?? err) });
    }
  });

  // ── Strategy Guard routes ─────────────────────────────────────────────────
  // AUDIT FIX (2026-08-12): `require()` is undefined under tsx ESM — both routes 500'd on
  // ReferenceErrors (market.tsx consumes /api/strategies). Lazy-load via dynamic import.
  app.get("/api/strategies", async (_req, res) => {
    try {
      const { strategyGuard } = await import("./strategy-guard");
      res.json({ strategies: strategyGuard.getAll(), status: strategyGuard.getStatus() });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.post("/api/strategies/check-mention", async (req, res) => {
    try {
      const { detectStrategyMention } = await import("./strategy-aware-middleware");
      const { prompt } = req.body ?? {};
      if (!prompt) return res.json({ triggered: false, matchedStrategies: [] });
      res.json(detectStrategyMention(String(prompt)));
    } catch (err: any) { res.status(500).json({ error: err.message }); }
  });

  app.post("/api/strategies/:id/update", (req, res) => {
    const { strategyGuard } = require("./strategy-guard");
    const { id } = req.params;
    const { content } = req.body ?? {};
    if (!content) return res.status(400).json({ ok: false, error: "Missing content" });
    const result = strategyGuard.authorizedUpdate(id, content);
    res.json(result);
  });

  // ── Signal label routes (ML training data from user feedback) ────────────────
  // POST /api/signals/label — save user feedback on a single signal
  app.post("/api/signals/label", (req, res) => {
    const { key, time, direction, riskLevel, outcome, isBad, reason, note } = req.body as {
      key: string; time: number; direction: string; riskLevel: string;
      outcome?: string; isBad?: boolean; reason?: string; note?: string;
    };
    if (!key || !time || !direction || !riskLevel) {
      res.status(400).json({ error: "Missing required fields" }); return;
    }
    try {
      db.$client.prepare(`
        INSERT OR REPLACE INTO signal_labels
          (signal_key, signal_time, direction, risk_level, outcome, is_bad, reason, note, labeled_at)
        VALUES (?,?,?,?,?,?,?,?,datetime('now'))
      `).run(key, time, direction, riskLevel, outcome ?? 'Open', isBad ? 1 : 0, reason ?? null, note ?? null);
      res.json({ ok: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // GET /api/signals/labels — return all saved labels (for ML training)
  app.get("/api/signals/labels", (_req, res) => {
    try {
      const rows = db.$client.prepare(
        `SELECT * FROM signal_labels ORDER BY labeled_at DESC`
      ).all();
      res.json({ labels: rows });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // GET /api/signals/win-rates — data-driven win rates by (riskLevel, direction) from labeled signals
  app.get("/api/signals/win-rates", (_req, res) => {
    try {
      const rows = db.$client.prepare(`
        SELECT risk_level, direction,
               COUNT(*) as total,
               SUM(CASE WHEN outcome IN ('TP1','TP2','Win') AND is_bad=0 THEN 1 ELSE 0 END) as wins
        FROM signal_labels
        WHERE outcome != 'Open'
        GROUP BY risk_level, direction
      `).all() as { risk_level: string; direction: string; total: number; wins: number }[];
      const winRates: Record<string, { winRate: number; sampleCount: number }> = {};
      for (const r of rows) {
        winRates[`${r.risk_level}:${r.direction}`] = {
          winRate: r.total > 0 ? r.wins / r.total : 0,
          sampleCount: r.total,
        };
      }
      res.json({ winRates });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── Learning engine routes ─────────────────────────────────────────────────
  // SIGNAL-INTEGRITY (A1, 2026-07-14): backfillSignals is DELETED. It regenerated signal_history
  // rows with the RETIRED close-vs-vector model (cooldown 10, fixed 8/16/5 exits, signalType
  // "confluence", NULL label, no 15:15 gate) — a fabrication path reachable from three UI buttons.
  // The route stays as a deprecation stub so old clients don't 404; it writes NOTHING.
  // shared/fact-engine.ts is the ONLY legitimate signal source.
  app.post("/api/learn/backfill", async (_req, res) => {
    res.json({ inserted: 0, skipped: 0, deprecated: true, note: "backfill retired — signals come only from the fact engine" });
  });

  app.post("/api/learn/run", async (_req, res) => {
    try {
      const { runLearningSession } = await import("./learn-engine");
      const log = await runLearningSession();
      res.json(log);
    } catch (err: any) {
      res.status(500).json({ error: String(err?.message ?? err) });
    }
  });

  app.get("/api/learn/last", async (_req, res) => {
    try {
      const { learningSessions } = await import("@shared/schema");
      const row = db.select().from(learningSessions).orderBy(desc(learningSessions.id)).limit(1).get() as any;
      if (!row) return res.json(null);
      res.json({ ...row, summary: row.summary ? JSON.parse(row.summary) : null });
    } catch (err: any) {
      res.status(500).json({ error: String(err?.message ?? err) });
    }
  });

  app.get("/api/learn/history", async (_req, res) => {
    try {
      const { learningSessions } = await import("@shared/schema");
      const rows = db.select().from(learningSessions).orderBy(desc(learningSessions.id)).limit(20).all() as any[];
      res.json(rows.map((r: any) => ({ ...r, summary: r.summary ? JSON.parse(r.summary) : null })));
    } catch (err: any) {
      res.status(500).json({ error: String(err?.message ?? err) });
    }
  });

  // ── Footprint API ─────────────────────────────────────────────────────────── // FOOTPRINT-STRATEGY:
  app.get("/api/footprint/history/:symbol/:interval", async (req, res) => { // FOOTPRINT-STRATEGY:
    try { // FOOTPRINT-STRATEGY:
      const { getAllCandles, getActivePreview, loadPersistedCandles } = await import("./footprint-engine"); // FOOTPRINT-STRATEGY:
      const sym = req.params.symbol.toUpperCase(); // FOOTPRINT-STRATEGY:
      const iv  = req.params.interval; // FOOTPRINT-STRATEGY:
      const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? ""), 10) || 600, 1), 5000); // FOOTPRINT-STRATEGY:
      // Merge DB-persisted history (older sessions, survives restarts + the 50-cap) with the live
      // in-memory tail (recent candles) and the current forming preview. In-memory wins on time
      // collisions because it's fresher; dedupe by time, then sort ascending. // FOOTPRINT-STRATEGY:
      const byTime = new Map<number, any>(); // FOOTPRINT-STRATEGY:
      for (const c of loadPersistedCandles(sym, iv, limit)) byTime.set(c.time, c); // FOOTPRINT-STRATEGY:
      for (const c of getAllCandles(sym, iv)) byTime.set(c.time, c); // FOOTPRINT-STRATEGY:
      const preview = getActivePreview(sym, iv); // FOOTPRINT-STRATEGY: current in-progress bucket
      if (preview) byTime.set(preview.time, preview); // FOOTPRINT-STRATEGY:
      const result = [...byTime.values()].sort((a, b) => a.time - b.time); // FOOTPRINT-STRATEGY:
      res.json(result); // FOOTPRINT-STRATEGY:
    } catch (err: any) { // FOOTPRINT-STRATEGY:
      res.status(500).json({ error: err.message }); // FOOTPRINT-STRATEGY:
    } // FOOTPRINT-STRATEGY:
  }); // FOOTPRINT-STRATEGY:

  app.get("/api/footprint/latest/:symbol/:interval", async (req, res) => { // FOOTPRINT-STRATEGY:
    try { // FOOTPRINT-STRATEGY:
      const { getLatestCandle } = await import("./footprint-engine"); // FOOTPRINT-STRATEGY:
      const candle = getLatestCandle(req.params.symbol.toUpperCase(), req.params.interval); // FOOTPRINT-STRATEGY:
      res.json(candle ?? null); // FOOTPRINT-STRATEGY:
    } catch (err: any) { // FOOTPRINT-STRATEGY:
      res.status(500).json({ error: err.message }); // FOOTPRINT-STRATEGY:
    } // FOOTPRINT-STRATEGY:
  }); // FOOTPRINT-STRATEGY:

  app.get("/api/footprint/candle/:symbol/:interval/:timestamp", async (req, res) => { // FOOTPRINT-STRATEGY:
    try { // FOOTPRINT-STRATEGY:
      const { getAllCandles } = await import("./footprint-engine"); // FOOTPRINT-STRATEGY:
      const ts = parseInt(req.params.timestamp, 10); // FOOTPRINT-STRATEGY:
      const candles = getAllCandles(req.params.symbol.toUpperCase(), req.params.interval); // FOOTPRINT-STRATEGY:
      const candle = candles.find(c => c.time === ts) ?? null; // FOOTPRINT-STRATEGY:
      res.json(candle); // FOOTPRINT-STRATEGY:
    } catch (err: any) { // FOOTPRINT-STRATEGY:
      res.status(500).json({ error: err.message }); // FOOTPRINT-STRATEGY:
    } // FOOTPRINT-STRATEGY:
  }); // FOOTPRINT-STRATEGY:

  // ── Strategy Proposals API ─────────────────────────────────────────────── // SELF-LEARNING:
  app.get("/api/learn/proposals", async (_req, res) => { // SELF-LEARNING:
    try { // SELF-LEARNING:
      const { strategyProposals } = await import("@shared/schema"); // SELF-LEARNING:
      const rows = db.select().from(strategyProposals).orderBy(desc(strategyProposals.id)).all(); // SELF-LEARNING:
      res.json(rows); // SELF-LEARNING:
    } catch (err: any) { res.status(500).json({ error: err.message }); } // SELF-LEARNING:
  }); // SELF-LEARNING:

  app.post("/api/learn/proposals/generate", async (_req, res) => { // SELF-LEARNING:
    try { // SELF-LEARNING:
      const { runLearningSession, generateStrategyProposals } = await import("./learn-engine"); // SELF-LEARNING:
      const { strategyProposals: spTable } = await import("@shared/schema"); // SELF-LEARNING:
      const log = await runLearningSession(); // SELF-LEARNING:
      const proposals = generateStrategyProposals(log); // SELF-LEARNING:
      for (const p of proposals) { // SELF-LEARNING:
        db.insert(spTable).values({ // SELF-LEARNING:
          strategyId: p.strategyId, ruleKey: p.ruleKey, // SELF-LEARNING:
          proposedChange: p.proposedChange, rationale: p.rationale, // SELF-LEARNING:
          samplesUsed: p.samplesUsed, confidence: p.confidence, // SELF-LEARNING:
          currentValue: p.currentValue, proposedValue: p.proposedValue, // SELF-LEARNING:
          status: "pending", // SELF-LEARNING:
        }).onConflictDoNothing().run(); // SELF-LEARNING:
      } // SELF-LEARNING:
      res.json({ generated: proposals.length, proposals }); // SELF-LEARNING:
    } catch (err: any) { res.status(500).json({ error: err.message }); } // SELF-LEARNING:
  }); // SELF-LEARNING:

  app.post("/api/learn/proposals/:id/approve", async (req, res) => { // SELF-LEARNING:
    try { // SELF-LEARNING:
      const id = parseInt(req.params.id, 10); // SELF-LEARNING:
      const { strategyProposals: spTable } = await import("@shared/schema"); // SELF-LEARNING:
      const row = db.select().from(spTable).where(eq(spTable.id, id)).get() as any; // SELF-LEARNING:
      if (!row) { res.status(404).json({ error: "Not found" }); return; } // SELF-LEARNING:
      // Wire to strategyGuard.authorizedUpdate if strategy JSON exists
      try { // SELF-LEARNING:
        const { strategyGuard: guard } = await import("./strategy-guard"); // SELF-LEARNING:
        const stratPath = `strategies/${row.strategyId}/strategy.json`; // SELF-LEARNING:
        const fs = await import("fs"); // SELF-LEARNING:
        if (fs.existsSync(stratPath)) { // SELF-LEARNING:
          const current = JSON.parse(fs.readFileSync(stratPath, "utf8")); // SELF-LEARNING:
          current[row.ruleKey] = row.proposedValue; // SELF-LEARNING:
          current.updatedAt = new Date().toISOString(); // SELF-LEARNING:
          guard.authorizedUpdate(row.strategyId, current); // SELF-LEARNING:
        } // SELF-LEARNING:
      } catch {} // SELF-LEARNING: guard update best-effort — proposal still approved even if file write fails
      db.$client.prepare(`UPDATE strategy_proposals SET status='approved', reviewed_at=datetime('now') WHERE id=?`).run(id); // SELF-LEARNING:
      res.json({ ok: true }); // SELF-LEARNING:
    } catch (err: any) { res.status(500).json({ error: err.message }); } // SELF-LEARNING:
  }); // SELF-LEARNING:

  app.post("/api/learn/proposals/:id/reject", async (req, res) => { // SELF-LEARNING:
    try { // SELF-LEARNING:
      const id = parseInt(req.params.id, 10); // SELF-LEARNING:
      db.$client.prepare(`UPDATE strategy_proposals SET status='rejected', reviewed_at=datetime('now') WHERE id=?`).run(id); // SELF-LEARNING:
      res.json({ ok: true }); // SELF-LEARNING:
    } catch (err: any) { res.status(500).json({ error: err.message }); } // SELF-LEARNING:
  }); // SELF-LEARNING:

  // POST /api/learn/adjustments — accept backtest signal adjustments and store notes for learning
  app.post("/api/learn/adjustments", async (req, res) => {
    try {
      const { adjustments } = req.body as { adjustments: Array<{ time: number; direction: string; price: number; tier: string; outcome: string; note: string; noteType: string; symbol: string; interval: string }> };
      if (!Array.isArray(adjustments) || adjustments.length === 0) {
        res.json({ ok: true, stored: 0 });
        return;
      }
      // Append to LEARNINGS.md so the learn engine picks up the patterns
      const fs = await import("fs");
      const path = await import("path");
      const learningsPath = path.join(process.cwd(), "LEARNINGS.md");
      const today = new Date().toISOString().slice(0, 10);
      const lines: string[] = [`\n## [${today}] — Backtest Adjustments (${adjustments.length} signals)\n`];
      // Group by noteType
      const misses  = adjustments.filter(a => a.noteType === "miss");
      const caution = adjustments.filter(a => a.noteType === "caution");
      if (misses.length) {
        lines.push(`**Missed / Stopped Out (${misses.length})**`);
        const counts: Record<string, number> = {};
        misses.forEach(a => { counts[a.note] = (counts[a.note] ?? 0) + 1; });
        Object.entries(counts).sort((a, b) => b[1] - a[1]).forEach(([note, cnt]) => {
          lines.push(`- ${note} (×${cnt})`);
        });
      }
      if (caution.length) {
        lines.push(`**Caution / Partial (${caution.length})**`);
        const counts: Record<string, number> = {};
        caution.forEach(a => { counts[a.note] = (counts[a.note] ?? 0) + 1; });
        Object.entries(counts).sort((a, b) => b[1] - a[1]).forEach(([note, cnt]) => {
          lines.push(`- ${note} (×${cnt})`);
        });
      }
      lines.push("");
      const existing = fs.existsSync(learningsPath) ? fs.readFileSync(learningsPath, "utf8") : "";
      fs.writeFileSync(learningsPath, existing + lines.join("\n"), "utf8");
      res.json({ ok: true, stored: adjustments.length });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── Trade Journal ───────────────────────────────────────────────────────────
  app.get("/api/journal", (_req, res) => {
    const entries = db.select().from(tradeJournal).orderBy(desc(tradeJournal.timestamp)).all();
    res.json(entries);
  });

  app.get("/api/journal/stats", (_req, res) => {
    const entries = db.select().from(tradeJournal).orderBy(asc(tradeJournal.timestamp)).all() as any[];
    const closed  = entries.filter((e: any) => e.outcome && e.outcome !== "open");
    const wins    = closed.filter((e: any) => (e.outcome as string).startsWith("win"));
    const losses  = closed.filter((e: any) => e.outcome === "loss");
    const byEmotion: Record<string, { count: number; wins: number; losses: number }> = {};
    for (const e of closed) {
      const em = (e.emotion_state ?? "calm") as string;
      if (!byEmotion[em]) byEmotion[em] = { count: 0, wins: 0, losses: 0 };
      byEmotion[em].count++;
      if ((e.outcome as string).startsWith("win")) byEmotion[em].wins++;
      if (e.outcome === "loss") byEmotion[em].losses++;
    }
    const byPlan: Record<string, { count: number; wins: number }> = {};
    for (const e of closed) {
      const k = e.followed_plan ? "followed" : "deviated";
      if (!byPlan[k]) byPlan[k] = { count: 0, wins: 0 };
      byPlan[k].count++;
      if ((e.outcome as string).startsWith("win")) byPlan[k].wins++;
    }
    const totalPnl = entries.reduce((acc: number, e: any) => acc + (e.pnl_dollars ?? 0), 0);
    res.json({
      total:           entries.length,
      closed:          closed.length,
      wins:            wins.length,
      losses:          losses.length,
      winRate:         closed.length > 0 ? wins.length / closed.length : 0,
      totalPnlDollars: totalPnl,
      byEmotion,
      byPlan,
    });
  });

  app.post("/api/journal", (req, res) => {
    const { timestamp, symbol, direction, signalId, entryPrice, exitPrice, outcome, pnlPts, pnlDollars, riskLevel, followedPlan, emotionState, setupType, notes, errorMade } = req.body;
    if (!timestamp || !direction || entryPrice == null) {
      res.status(400).json({ error: "timestamp, direction, entryPrice are required" }); return;
    }
    const entry = db.insert(tradeJournal).values({
      timestamp:    parseInt(String(timestamp)),
      symbol:       symbol ?? "MES",
      direction,
      signalId:     signalId != null ? parseInt(String(signalId)) : null,
      entryPrice:   parseFloat(String(entryPrice)),
      exitPrice:    exitPrice != null ? parseFloat(String(exitPrice)) : null,
      outcome:      outcome ?? null,
      pnlPts:       pnlPts != null ? parseFloat(String(pnlPts)) : null,
      pnlDollars:   pnlDollars != null ? parseFloat(String(pnlDollars)) : null,
      riskLevel:    riskLevel ?? "safe",
      followedPlan: followedPlan ? 1 : 0,
      emotionState: emotionState ?? "calm",
      setupType:    setupType ?? null,
      notes:        notes ?? null,
      errorMade:    errorMade ?? null,
    }).returning().get();
    res.json(entry);
  });

  app.put("/api/journal/:id", (req, res) => {
    const id = parseInt(req.params.id, 10);
    const { exitPrice, outcome, pnlPts, pnlDollars, followedPlan, emotionState, notes, errorMade, setupType } = req.body;
    const patch: Record<string, any> = {};
    if (exitPrice   !== undefined) patch.exitPrice   = exitPrice != null ? parseFloat(String(exitPrice)) : null;
    if (outcome     !== undefined) patch.outcome     = outcome;
    if (pnlPts      !== undefined) patch.pnlPts      = pnlPts != null ? parseFloat(String(pnlPts)) : null;
    if (pnlDollars  !== undefined) patch.pnlDollars  = pnlDollars != null ? parseFloat(String(pnlDollars)) : null;
    if (followedPlan!== undefined) patch.followedPlan= followedPlan ? 1 : 0;
    if (emotionState!== undefined) patch.emotionState= emotionState;
    if (notes       !== undefined) patch.notes       = notes;
    if (errorMade   !== undefined) patch.errorMade   = errorMade;
    if (setupType   !== undefined) patch.setupType   = setupType;
    if (Object.keys(patch).length) db.update(tradeJournal).set(patch).where(eq(tradeJournal.id, id)).run();
    res.json({ success: true });
  });

  app.delete("/api/journal/:id", (req, res) => {
    const id = parseInt(req.params.id, 10);
    db.delete(tradeJournal).where(eq(tradeJournal.id, id)).run();
    res.json({ success: true });
  });

  app.get("/api/footprint/reading/:signalId", async (req, res) => { // FOOTPRINT-STRATEGY:
    try { // FOOTPRINT-STRATEGY:
      const id = parseInt(req.params.signalId, 10); // FOOTPRINT-STRATEGY:
      const row = db.select({ footprintReading: signalHistory.footprintReading }) // FOOTPRINT-STRATEGY:
        .from(signalHistory).where(eq(signalHistory.id, id)).get() as any; // FOOTPRINT-STRATEGY:
      if (!row) { res.status(404).json(null); return; } // FOOTPRINT-STRATEGY:
      res.json(row.footprintReading ? JSON.parse(row.footprintReading) : null); // FOOTPRINT-STRATEGY:
    } catch (err: any) { // FOOTPRINT-STRATEGY:
      res.status(500).json({ error: err.message }); // FOOTPRINT-STRATEGY:
    } // FOOTPRINT-STRATEGY:
  }); // FOOTPRINT-STRATEGY:

  // GET /api/mc-calibration — return exit_strategy_calibration.json for the MC tab
  app.get("/api/mc-calibration", (_req, res) => {
    // AUDIT FIX (2026-08-12): `__dirname` is undefined under tsx ESM — the route 500'd on a
    // ReferenceError before it could return its documented null. cwd is the canonical root
    // (boot guard) — the only sensible candidate.
    const candidates = [
      path.join(process.cwd(), "exit_strategy_calibration.json"),
    ];
    const filePath = candidates.find(p => fs.existsSync(p));
    if (!filePath) {
      return res.json(null);
    }
    try {
      const data = JSON.parse(fs.readFileSync(filePath, "utf-8"));
      res.json(data);
    } catch (e: any) {
      res.status(500).json({ error: "Failed to parse calibration: " + e.message });
    }
  });

  // On-demand Yahoo Finance historical backfill.
  // POST /api/data/yahoo-backfill  body: { symbol: "MES" }
  // Returns { ok, symbol, inserted }.  Uses ON CONFLICT DO NOTHING so MW data is never overwritten.
  app.post("/api/data/yahoo-backfill", async (req, res) => {
    const sym = ((req.body?.symbol as string) || "MES").toUpperCase();
    const overwrite = req.body?.overwrite === true; // true → Yahoo overwrites existing bars (repair)
    try {
      const inserted = await yahooBackfillSymbol(sym, overwrite);
      res.json({ ok: true, symbol: sym, overwrite, inserted });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Auto-run Yahoo backfill for MES and ES on every server startup.
  // Runs in the background — does not block server ready.
  // ON CONFLICT DO NOTHING means re-running is cheap once the DB is populated.
  for (const sym of ["MES", "ES"]) {
    yahooBackfillSymbol(sym)
      .then(n => { if (n > 0) console.log(`[yahoo-backfill] ${sym}: +${n} bars`); })
      .catch(err => console.error(`[yahoo-backfill] ${sym} error:`, err?.message ?? err));
  }

  // YAHOO-FALLBACK: continuous ES=F 1m live-poll while NO MW study connection exists — keeps
  // MES candles advancing (~1min delayed) + the engine evaluating when MotiveWave is closed.
  // Yields to MW the moment any study connects (server/yahoo-live.ts).
  startYahooLiveFallback().catch(err => console.error("[yahoo-live] failed to arm:", err?.message ?? err));
  // CONTRACT GUARD (2026-09-17): pairs MW's 1m closes with Yahoo's front month; a constant
  // ≥10-pt offset = wrong contract month → MW quarantined, Yahoo drives, orders blocked.
  try { startContractGuard(); } catch (err: any) { console.error("[contract-guard] failed to arm:", err?.message ?? err); }

  // CONTRACT GUARD: heal a window two contract months interleaved (the 2026-09-14→17 incident).
  // Body {fromTs?: epochSec, apply?: boolean}. apply defaults FALSE (dry run) — look first.
  app.post("/api/data/roll-mismatch-repair", async (req, res) => {
    try {
      const body = (req.body ?? {}) as { fromTs?: number; apply?: boolean };
      const report = await repairRollMismatch({ fromTs: Number.isFinite(body.fromTs) ? Number(body.fromTs) : undefined, apply: body.apply === true });
      res.json(report);
    } catch (e: any) {
      res.status(500).json({ error: e?.message ?? String(e) });
    }
  });

  return httpServer;
}
