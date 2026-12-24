// shared/phone-stats.ts — the numbers behind the phone stats app (2026-12-24).
// PURE: no DB, no fs. server/phone-app.ts feeds it signal_history / trade_journal rows.
//
// Signals: points are per contract AFTER a fixed round-trip cost; win rate is by outcome (target hit).
// "live" = fired while the program was running (source live / catchup); "all" adds the backtest rows.
import { isLiveEraSource, normalizeLedgerOutcome } from "./ledger-stats";

/** Round-trip cost in points — the same 1.0 the paper-test recorders use. */
export const PHONE_COST_PTS = 1.0;
/** MES: dollars per point per contract. */
export const DOLLARS_PER_POINT = 5;
export const PERIODS = { "30d": 30, "90d": 90, "1y": 365, all: null } as const;
export type PeriodKey = keyof typeof PERIODS;
export type RecordKey = "live" | "all";
const INTERVALS = ["1m", "5m", "15m", "60m"];
const MAX_CURVE_POINTS = 120;

export interface PhoneSignalRow {
  timestamp: number; interval: string; direction: string; entry: number;
  outcome: string | null; pointsResult: number | null; source: string | null;
}
export interface Bucket { n: number; wins: number; winPct: number | null; net: number; perTrade: number | null }
export interface SignalBlock extends Bucket {
  open: number;
  /** Deepest fall of the running total from its high, in points. */
  maxDrawdown: number;
  byInterval: (Bucket & { key: string })[];
  bySide: (Bucket & { key: string })[];
  /** [epoch seconds, running total after costs], thinned to MAX_CURVE_POINTS. */
  curve: [number, number][];
}

const r2 = (v: number): number => Math.round(v * 100) / 100;
interface Closed { ts: number; interval: string; side: string; win: boolean; net: number }

function bucket(ts: Closed[]): Bucket {
  const n = ts.length, wins = ts.filter(t => t.win).length;
  const net = ts.reduce((a, t) => a + t.net, 0);
  return { n, wins, winPct: n ? r2((100 * wins) / n) : null, net: r2(net), perTrade: n ? r2(net / n) : null };
}

/** Evenly thinned, always keeping the first and last point. */
export function thin<T>(xs: T[], max: number): T[] {
  if (xs.length <= max) return xs;
  return Array.from({ length: max }, (_, i) => xs[Math.round((i * (xs.length - 1)) / (max - 1))]);
}

function block(rows: PhoneSignalRow[]): SignalBlock {
  const closed: Closed[] = [];
  let open = 0;
  for (const r of rows) {
    const o = normalizeLedgerOutcome(r.outcome);
    if (o === "open") { open++; continue; }
    if (r.pointsResult == null || !Number.isFinite(r.pointsResult)) continue; // closed without a recorded result
    closed.push({
      ts: r.timestamp, interval: r.interval, side: r.direction.toLowerCase() === "long" ? "Long" : "Short",
      win: o === "win_tp1" || o === "win_tp2", net: r.pointsResult - PHONE_COST_PTS,
    });
  }
  closed.sort((a, b) => a.ts - b.ts);
  let eq = 0, peak = 0, dd = 0;
  const curve = closed.map((t): [number, number] => {
    eq += t.net; peak = Math.max(peak, eq); dd = Math.max(dd, peak - eq);
    return [t.ts, r2(eq)];
  });
  const split = (keys: string[], of: (t: Closed) => string) =>
    keys.map(key => ({ key, ...bucket(closed.filter(t => of(t) === key)) })).filter(b => b.n > 0);
  return {
    ...bucket(closed), open, maxDrawdown: r2(dd), curve: thin(curve, MAX_CURVE_POINTS),
    byInterval: split(INTERVALS, t => t.interval), bySide: split(["Long", "Short"], t => t.side),
  };
}

export interface PhoneSignals {
  costPts: number; dollarsPerPoint: number;
  blocks: Record<RecordKey, Record<PeriodKey, SignalBlock>>;
  recent: { ts: number; interval: string; side: string; entry: number; outcome: "win" | "loss" | "time" | "open"; net: number | null; live: boolean }[];
}

export function signalStats(rows: PhoneSignalRow[], nowSec: number): PhoneSignals {
  const live = rows.filter(r => isLiveEraSource(r.source));
  const periods = (set: PhoneSignalRow[]) => Object.fromEntries(
    (Object.entries(PERIODS) as [PeriodKey, number | null][]).map(([k, days]) =>
      [k, block(days == null ? set : set.filter(r => r.timestamp >= nowSec - days * 86_400))]),
  ) as Record<PeriodKey, SignalBlock>;
  const recent = [...rows].sort((a, b) => b.timestamp - a.timestamp).slice(0, 15).map(r => {
    const o = normalizeLedgerOutcome(r.outcome);
    const outcome = o === "open" ? "open" as const : o === "loss" ? "loss" as const : o === "eod" ? "time" as const : "win" as const;
    return {
      ts: r.timestamp, interval: r.interval, side: r.direction.toLowerCase() === "long" ? "Long" : "Short", entry: r.entry,
      outcome, net: outcome === "open" || r.pointsResult == null ? null : r2(r.pointsResult - PHONE_COST_PTS), live: isLiveEraSource(r.source),
    };
  });
  return { costPts: PHONE_COST_PTS, dollarsPerPoint: DOLLARS_PER_POINT, blocks: { live: periods(live), all: periods(rows) }, recent };
}

// ── Journal (trades the owner logged) ────────────────────────────────────────
export interface PhoneJournalRow { timestamp: number; symbol: string; direction: string; outcome: string | null; pnlPts: number | null; pnlDollars: number | null }
export function journalStats(rows: PhoneJournalRow[]) {
  const closed = rows.filter(r => r.outcome && r.outcome !== "open");
  const wins = closed.filter(r => r.outcome!.startsWith("win")).length;
  return {
    total: rows.length, closed: closed.length, wins, winPct: closed.length ? r2((100 * wins) / closed.length) : null,
    pnlDollars: r2(closed.reduce((a, r) => a + (r.pnlDollars ?? 0), 0)),
    recent: [...rows].sort((a, b) => b.timestamp - a.timestamp).slice(0, 10)
      .map(r => ({ ts: r.timestamp, symbol: r.symbol, side: r.direction, outcome: r.outcome ?? "open", pts: r.pnlPts, dollars: r.pnlDollars })),
  };
}

// ── Portfolio ────────────────────────────────────────────────────────────────
interface RawHolding { ticker?: unknown; shares?: unknown; costBasis?: unknown; price?: unknown; isCore?: unknown }
/** Totals recomputed here: a holding WITHOUT a price (the quote failed, so the route reports 0) must not
 *  read as a 100% loss. It is listed with no value and left out of the totals. */
export function holdingsStats(raw: { holdings?: RawHolding[]; coreTargetPct?: number }) {
  const list = (raw.holdings ?? []).map(h => {
    const shares = Number(h.shares) || 0, cost = (Number(h.costBasis) || 0) * shares, px = Number(h.price) || 0;
    const value = px > 0 ? px * shares : null;
    return { ticker: String(h.ticker ?? ""), shares, isCore: !!h.isCore, cost: r2(cost), value: value == null ? null : r2(value) };
  });
  const priced = list.filter(h => h.value != null);
  const value = priced.reduce((a, h) => a + h.value!, 0), cost = priced.reduce((a, h) => a + h.cost, 0);
  const core = priced.filter(h => h.isCore).reduce((a, h) => a + h.value!, 0);
  return {
    value: r2(value), pl: r2(value - cost), plPct: cost > 0 ? r2((100 * (value - cost)) / cost) : null,
    corePct: value > 0 ? r2((100 * core) / value) : null, coreTargetPct: raw.coreTargetPct ?? null,
    unpriced: list.length - priced.length,
    list: list.map(h => ({ ...h, weight: value > 0 && h.value != null ? r2((100 * h.value) / value) : null, pl: h.value == null ? null : r2(h.value - h.cost) }))
      .sort((a, b) => (b.value ?? -1) - (a.value ?? -1)),
  };
}
