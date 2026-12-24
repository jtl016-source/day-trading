// scripts/phone-app.test.ts — phone stats app: the pure numbers, then the real routes over HTTP
// against a throwaway DB (DB_PATH is set before server/db is imported).
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import express from "express";
import { holdingsStats, journalStats, signalStats, thin, type PhoneSignalRow } from "../shared/phone-stats";

let passed = 0;
const test = async (name: string, fn: () => void | Promise<void>) => { await fn(); passed++; console.log(`  ok  ${name}`); };
const NOW = Math.floor(Date.UTC(2026, 11, 23, 20, 0) / 1000), DAY = 86_400;
const sig = (o: Partial<PhoneSignalRow>): PhoneSignalRow => ({ timestamp: NOW - DAY, interval: "5m", direction: "Long", entry: 6900, outcome: "win_tp1", pointsResult: 4, source: "live", ...o });

async function main() {
  await test("points are after the 1.0 cost, drawdown follows time order", () => {
    const b = signalStats([sig({ timestamp: NOW - 10, pointsResult: 6 }), sig({ timestamp: NOW - 30, pointsResult: 4 }), sig({ timestamp: NOW - 20, outcome: "loss", pointsResult: -4, direction: "short" })], NOW).blocks.live.all;
    assert.equal(b.n, 3); assert.equal(b.wins, 2); assert.equal(b.net, 3); assert.equal(b.perTrade, 1); assert.equal(b.winPct, 66.67);
    assert.deepEqual(b.curve.map(p => p[1]), [3, -2, 3]);
    assert.equal(b.maxDrawdown, 5);
    assert.deepEqual(b.bySide.map(s => [s.key, s.n, s.net]), [["Long", 2, 8], ["Short", 1, -5]]);
  });
  await test("live excludes backtest and unlabelled rows; all keeps them", () => {
    const s = signalStats([sig({}), sig({ source: "catchup" }), sig({ source: "regen" }), sig({ source: null })], NOW).blocks;
    assert.equal(s.live.all.n, 2); assert.equal(s.all.all.n, 4);
  });
  await test("periods cut by fire time", () => {
    const s = signalStats([5, 60, 200, 900].map(d => sig({ timestamp: NOW - d * DAY })), NOW).blocks.live;
    assert.deepEqual([s["30d"].n, s["90d"].n, s["1y"].n, s.all.n], [1, 2, 3, 4]);
  });
  await test("open and result-less rows never count as finished", () => {
    const s = signalStats([sig({ outcome: "open", pointsResult: null }), sig({ outcome: null, pointsResult: null }), sig({ outcome: "win_tp1", pointsResult: null })], NOW);
    assert.equal(s.blocks.live.all.n, 0); assert.equal(s.blocks.live.all.open, 2); assert.equal(s.blocks.live.all.winPct, null);
    assert.equal(s.recent[0].net, null);
  });
  await test("thin keeps both ends", () => {
    const t = thin(Array.from({ length: 4000 }, (_, i) => i), 120);
    assert.equal(t.length, 120); assert.equal(t[0], 0); assert.equal(t[119], 3999);
  });
  await test("a holding without a price is not a 100% loss", () => {
    const h = holdingsStats({ holdings: [{ ticker: "VOO", shares: 2, costBasis: 500, price: 600, isCore: true }, { ticker: "QQQ", shares: 1, costBasis: 400, price: 0 }], coreTargetPct: 70 });
    assert.equal(h.value, 1200); assert.equal(h.pl, 200); assert.equal(h.plPct, 20); assert.equal(h.unpriced, 1); assert.equal(h.corePct, 100);
    assert.equal(h.list[1].value, null); assert.equal(h.list[1].pl, null);
  });
  await test("journal totals", () => {
    const j = journalStats([
      { timestamp: 1, symbol: "MES", direction: "Long", outcome: "win_tp1", pnlPts: 4, pnlDollars: 20 },
      { timestamp: 2, symbol: "MES", direction: "Short", outcome: "loss", pnlPts: -5, pnlDollars: -25 },
      { timestamp: 3, symbol: "MES", direction: "Long", outcome: null, pnlPts: null, pnlDollars: null }]);
    assert.equal(j.total, 3); assert.equal(j.closed, 2); assert.equal(j.winPct, 50); assert.equal(j.pnlDollars, -5); assert.equal(j.recent[0].outcome, "open");
  });

  // ── routes ──
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "phone-app-"));
  process.env.DB_PATH = path.join(tmp, "app.db");
  const { db } = await import("../server/db");
  const { registerPhoneApp } = await import("../server/phone-app");
  // Two legal rows (Tue 10:00 ET) and one the shared validator rejects (no label).
  const ts = Date.UTC(2026, 11, 22, 15, 0) / 1000;
  const ins = db.$client.prepare(`INSERT INTO signal_history (symbol, interval, timestamp, direction, risk_level, signal_type, entry, tp1, sl, outcome, points_result, label, source) VALUES ('MES','5m',?,?,'safe','fact-engine',6900,6904,6896,?,?,?,'live')`);
  ins.run(ts, "Long", "win_tp1", 4, "Vector"); ins.run(ts + 300, "Short", "loss", -4, "Vector"); ins.run(ts + 600, "Long", "win_tp1", 4, "");
  const app = express();
  app.get("/api/portfolio/holdings", (_q, r) => { r.json({ holdings: [{ ticker: "VOO", shares: 1, costBasis: 500, price: 600 }], coreTargetPct: 70 }); });
  app.get("/api/portfolio/autopilot/config", (_q, r) => { r.json({ config: { mode: "paper", enabled: true, amountPerRun: 50, cadence: "weekly", keyIdMasked: "PK…SECRET" } }); });
  registerPhoneApp(app);
  app.use((_q, r) => { r.type("html").send("<!doctype html>catch-all"); }); // like vite: unknown routes answer with HTML
  const srv = http.createServer(app);
  await new Promise<void>(r => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  try {
    await test("summary: DB rows through the shared validator, missing sections are null", async () => {
      const r = await fetch(`${base}/phone/api/summary`); const j: any = await r.json();
      assert.equal(r.headers.get("cache-control"), "no-store");
      assert.equal(j.signals.blocks.all.all.n, 2); assert.equal(j.holdings.value, 600); assert.equal(j.dip, null);
      assert.equal(j.autopilot.amount, 50); assert.equal(j.autopilot.account, null);
      assert.ok(!JSON.stringify(j).includes("SECRET"));
    });
    await test("page, slash redirect, assets", async () => {
      const r = await fetch(`${base}/phone`, { redirect: "manual" });
      assert.equal(r.status, 302); assert.equal(new URL(r.headers.get("location")!, `${base}/phone`).pathname, "/phone/");
      assert.match(await (await fetch(`${base}/phone/`)).text(), /Trading stats/);
      for (const f of ["sw.js", "manifest.webmanifest", "icon-192.png"]) assert.doesNotMatch((await fetch(`${base}/phone/${f}`)).headers.get("content-type")!, /html/);
      assert.match(await (await fetch(`${base}/phone/..%2fpackage.json`)).text(), /catch-all/);
    });
    await test("nothing is served through the public domain", async () => {
      for (const p of ["/phone/", "/phone/api/summary"]) assert.equal((await fetch(base + p, { headers: { "cf-ray": "x" } })).status, 404);
    });
  } finally { srv.close(); srv.closeAllConnections(); db.$client.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
  console.log(`phone-app: ${passed} passed`);
}
main().then(() => process.exit(0), e => { console.error(e); process.exit(1); });
