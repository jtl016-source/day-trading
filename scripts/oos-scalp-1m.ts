// scripts/oos-scalp-1m.ts — OUT-OF-SAMPLE check of the FROZEN 1m scalp (2026-12-19).
//
// The 1m scalp (OPTIMIZED_EXITS_1M + OPTIMIZED_GATES_1M) was calibrated on
// 2026-09-09..2026-10-07 by scripts/calibrate-scalp.ts and has not been touched
// since. Yahoo serves only the trailing ~30 days of 1m bars, so any run of this
// script after early November scores the scalp on data the calibration never saw.
// NOTHING is tuned here: the shipped config is scored as-is.
//
// Scoring = calibrate-scalp.ts's PESSIMISTIC walk (a bar spanning both TP and SL is
// a LOSS; open at settle = loss), net of several per-trade costs:
//   0.75  pt — the calibration's own assumption
//   0.996 pt — the restore harness convention (0.5 pt slippage + 2 × $1.24 commission)
//   1.25  pt — a stress case
// Pass bar (decided 2026-12-19): net > 0 at 0.996 pt per trade. Below that the scalp
// stays opt-in; above it, it is a candidate to go back on by default.
//
// Usage: npx tsx scripts/oos-scalp-1m.ts [--write-md]
import YahooFinance from "yahoo-finance2";
import { writeFileSync } from "node:fs";
import {
  aggregateToInterval,
  computeEngineSignals,
  detectIctZones,
  isRTH,
  rthSettleOfDay,
  OPTIMIZED_GATES,
  OPTIMIZED_EXITS,
  OPTIMIZED_EXITS_5M,
  OPTIMIZED_EXITS_1M,
  OPTIMIZED_GATES_1M,
  type EngineCandle,
  type EngineGates,
  type EngineSignal,
  type ExitProfile,
} from "../client/src/lib/signal-engine";

const SYMBOL = "MES=F";
const TOTAL_DAYS = 28;
const CALIBRATION_END_SEC = Date.UTC(2026, 9, 8) / 1000; // 2026-10-08 00:00 UTC
const COSTS = [0.75, 0.996, 1.25] as const;
const PASS_COST = 0.996;

async function fetch1m(): Promise<EngineCandle[]> {
  const yf = new YahooFinance({ suppressNotices: ["yahooSurvey"] });
  const now = new Date();
  const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const byTime = new Map<number, EngineCandle>();
  for (let k = TOTAL_DAYS; k > 0; k -= 7) {
    const from = new Date(todayUtc - k * 86400 * 1000);
    const to = k - 7 > 0 ? new Date(todayUtc - (k - 7) * 86400 * 1000) : now;
    const r = await yf.chart(SYMBOL, { period1: from, period2: to, interval: "1m", includePrePost: true });
    for (const q of r.quotes) {
      if (q.open == null || q.high == null || q.low == null || q.close == null) continue;
      const time = Math.floor(new Date(q.date).getTime() / 1000);
      if (time % 60 !== 0) continue;
      byTime.set(time, { time, open: q.open, high: q.high, low: q.low, close: q.close, volume: q.volume ?? 0, rth: isRTH(time) });
    }
    console.log(`  chunk ${from.toISOString().slice(0, 10)} → ${to.toISOString().slice(0, 10)}: ${r.quotes.length} quotes`);
  }
  return [...byTime.values()].sort((a, b) => a.time - b.time);
}

type Walk = { pts: number | null; time: number };
function pessimisticWalk(sorted: EngineCandle[], idxByTime: Map<number, number>, s: EngineSignal, nowSec: number): Walk {
  const i0 = idxByTime.get(s.time);
  if (i0 == null) return { pts: null, time: s.time };
  const isLong = s.direction === "Long";
  let settle = rthSettleOfDay(s.time);
  for (let d = 0; s.time >= settle && d < 4; d++) settle = rthSettleOfDay(s.time + (d + 1) * 86400);
  const risk = Math.abs(s.price - s.sl);
  for (let j = i0 + 1; j < sorted.length; j++) {
    const f = sorted[j];
    if (f.time > settle) break;
    const hitTp1 = isLong ? f.high >= s.tp1 : f.low <= s.tp1;
    const hitTp2 = isLong ? f.high >= s.tp2 : f.low <= s.tp2;
    const hitSl = isLong ? f.low <= s.sl : f.high >= s.sl;
    if (hitSl) return { pts: -risk, time: s.time };
    if (hitTp2) return { pts: Math.abs(s.tp2 - s.price), time: s.time };
    if (hitTp1) return { pts: Math.abs(s.tp1 - s.price), time: s.time };
  }
  return { pts: nowSec > settle ? -risk : null, time: s.time };
}

type Summary = { label: string; n: number; closed: number; days: number; wr: number; gross: number; net: Record<string, number>; withoutBest3: number; halves: [number, number]; worstDay: number };
const etDay = (t: number) => new Date((t - 5 * 3600) * 1000).toISOString().slice(0, 10);

function summarize(label: string, walks: Walk[]): Summary {
  const closed = walks.filter(w => w.pts != null) as Array<{ pts: number; time: number }>;
  const gross = closed.reduce((a, w) => a + w.pts, 0);
  const net: Record<string, number> = {};
  for (const c of COSTS) net[String(c)] = gross - closed.length * c;
  const byDay = new Map<string, number>();
  for (const w of closed) byDay.set(etDay(w.time), (byDay.get(etDay(w.time)) ?? 0) + w.pts - PASS_COST);
  const dayNets = [...byDay.values()].sort((a, b) => b - a);
  const withoutBest3 = dayNets.slice(3).reduce((a, b) => a + b, 0);
  const days = [...byDay.keys()].sort();
  const mid = days[Math.floor(days.length / 2)] ?? "";
  let h1 = 0, h2 = 0;
  for (const w of closed) (etDay(w.time) < mid ? (h1 += w.pts - PASS_COST) : (h2 += w.pts - PASS_COST));
  return {
    label, n: walks.length, closed: closed.length, days: byDay.size,
    wr: closed.length ? (closed.filter(w => w.pts > 0).length / closed.length) * 100 : 0,
    gross, net, withoutBest3, halves: [h1, h2], worstDay: dayNets.length ? dayNets[dayNets.length - 1] : 0,
  };
}

function run(label: string, bars: EngineCandle[], exits: ExitProfile, gates: EngineGates, nowSec: number): Summary {
  const idx = new Map(bars.map((c, i) => [c.time, i] as const));
  const sigs = computeEngineSignals(bars, detectIctZones(bars), exits, "rth", gates, nowSec)
    .filter(s => s.time >= CALIBRATION_END_SEC);
  return summarize(label, sigs.map(s => pessimisticWalk(bars, idx, s, nowSec)));
}

async function main() {
  const nowSec = Math.floor(Date.now() / 1000);
  console.log(`Fetching ${TOTAL_DAYS} days of 1m ${SYMBOL}…`);
  const bars1m = await fetch1m();
  if (!bars1m.length) throw new Error("no 1m bars returned");
  const from = new Date(bars1m[0].time * 1000).toISOString();
  const to = new Date(bars1m[bars1m.length - 1].time * 1000).toISOString();
  console.log(`${bars1m.length} 1m bars, ${from} → ${to}`);
  if (bars1m[0].time < CALIBRATION_END_SEC) console.log("NOTE: window overlaps the calibration month; signals before 2026-10-08 are excluded.");

  const rows = [
    run("1m scalp (frozen)", bars1m, OPTIMIZED_EXITS_1M, OPTIMIZED_GATES_1M, nowSec),
    run("5m (context)", aggregateToInterval(bars1m, 300), OPTIMIZED_EXITS_5M, OPTIMIZED_GATES, nowSec),
    run("15m (context)", aggregateToInterval(bars1m, 900), OPTIMIZED_EXITS, OPTIMIZED_GATES, nowSec),
  ];
  const f = (x: number) => (x >= 0 ? "+" : "") + x.toFixed(1);
  const header = `| Component | Closed | Days | Win % | Gross (pess) | Net @0.75 | Net @0.996 | Net @1.25 | Net/trade @0.996 | H1 / H2 @0.996 | @0.996 w/o best 3 days | Worst day @0.996 |\n|---|---|---|---|---|---|---|---|---|---|---|---|`;
  const lines = rows.map(r => `| ${r.label} | ${r.closed} | ${r.days} | ${r.wr.toFixed(1)} | ${f(r.gross)} | ${f(r.net["0.75"])} | ${f(r.net["0.996"])} | ${f(r.net["1.25"])} | ${r.closed ? f(r.net["0.996"] / r.closed) : "—"} | ${f(r.halves[0])} / ${f(r.halves[1])} | ${f(r.withoutBest3)} | ${f(r.worstDay)} |`);
  const scalp = rows[0];
  const verdict = scalp.closed < 30
    ? `INCONCLUSIVE — only ${scalp.closed} closed scalp trades.`
    : scalp.net["0.996"] > 0 ? "PASS — net positive at 0.996 pt/trade on unseen data." : "FAIL — net negative at 0.996 pt/trade on unseen data.";
  const md = `# 1m scalp out-of-sample check\n\nData: ${bars1m.length} 1m ${SYMBOL} bars (Yahoo), ${from} → ${to}. Signals before 2026-10-08 (the calibration month) excluded. Frozen shipped config, pessimistic walk (same-bar TP+SL = loss).\n\n${header}\n${lines.join("\n")}\n\n**Verdict (bar: 1m scalp net > 0 at 0.996 pt/trade):** ${verdict}\n`;
  console.log("\n" + md);
  if (process.argv.includes("--write-md")) {
    const path = `backtests/MES-scalp-1m-oos-${new Date().toISOString().slice(0, 10)}.md`;
    writeFileSync(path, md);
    console.log(`wrote ${path}`);
  }
}

main().catch(e => { console.error(e); process.exit(1); });
