/**
 * PHONE STATS APP (2026-12-24) — owner: "an iPhone app … just the statistics of the signals and portfolios …
 * an update button that will fetch the data when I press it."
 *
 *   GET /phone/              the app (phone/index.html — one plain file, no build step), added to the Home Screen
 *   GET /phone/api/summary   everything it shows, in one response
 *
 * READ ONLY: no route here writes, arms or orders anything. Everything lives under /phone so a private tunnel
 * can expose just this path (docs/phone-app.md). Requests from the public Cloudflare domain (cf-ray) get a 404.
 *
 * Signals and journal come from the DB. The portfolio and the dip test are read from their own routes over
 * loopback, each on its own time limit: a missing or slow one becomes null and the rest still loads.
 */
import type { Express, Request } from "express";
import path from "path";
import { eq } from "drizzle-orm";
import { db } from "./db";
import { validateSignalRow } from "./signal-guard";
import { signalHistory, tradeJournal } from "@shared/schema";
import { holdingsStats, journalStats, signalStats } from "@shared/phone-stats";

const SYMBOL = "MES";
const SECTION_TIMEOUT_MS = 8_000;
const FILES: Record<string, string> = {
  "index.html": "text/html; charset=utf-8", "sw.js": "text/javascript; charset=utf-8", "manifest.webmanifest": "application/manifest+json",
  "apple-touch-icon.png": "image/png", "icon-192.png": "image/png", "icon-512.png": "image/png", "icon-512-maskable.png": "image/png",
};

/** JSON from one of this server's own GET routes, or null (unknown routes answer with the app's HTML page). */
async function ownRoute(port: number, route: string): Promise<any | null> {
  try {
    const r = await fetch(`http://127.0.0.1:${port}${route}`, { signal: AbortSignal.timeout(SECTION_TIMEOUT_MS) });
    if (!r.ok || !(r.headers.get("content-type") ?? "").includes("json")) return null;
    const j = await r.json();
    return j?.error ? null : j;
  } catch { return null; }
}
/** One failing section must not take the others down. */
function section<T>(name: string, fn: () => T): T | null {
  try { return fn(); } catch (e) { console.warn(`[phone] ${name} failed: ${(e as Error).message}`); return null; }
}

function autopilotStats(cfg: any, acct: any, pos: any) {
  const c = cfg?.config, a = acct?.account;
  if (!c && !a) return null;
  // Named fields only: the config also carries (masked) broker keys, which never leave the PC.
  return {
    mode: c?.mode === "live" ? "live" : "paper", enabled: !!c?.enabled, amount: c?.amountPerRun ?? null, cadence: c?.cadence ?? null, lastRun: c?.lastRunISO ?? null,
    account: a ? { equity: Number(a.equity) || 0, cash: Number(a.cash) || 0 } : null,
    positions: Array.isArray(pos?.positions) ? pos.positions.map((p: any) => ({
      ticker: String(p.ticker), value: Number(p.marketValue) || 0, pl: Number(p.unrealizedPl) || 0,
    })) : null,
  };
}
function dipStats(s: any) {
  if (!s?.check || !s.forward) return null;
  return {
    since: s.registeredDay, verdict: s.check.verdict, reason: s.check.reason ?? null, n: s.forward.n, nextCheckAt: s.check.nextCheckAt ?? null,
    winPct: s.forward.winPct ?? null, perTrade: s.forward.netPerTrade ?? null,
    open: s.open ? { day: s.open.entryDay, price: s.open.entryPrice, pointsNow: s.open.pointsNow ?? null } : null,
    history: s.history?.n ? { n: s.history.n, winPct: s.history.winPct ?? null, perTrade: s.history.netPerTrade ?? null } : null,
  };
}

export async function phoneSummary(port: number, nowMs = Date.now()) {
  const nowSec = Math.floor(nowMs / 1000);
  const [holdings, cfg, acct, pos, dip] = await Promise.all([
    "/api/portfolio/holdings", "/api/portfolio/autopilot/config", "/api/portfolio/autopilot/account", "/api/portfolio/autopilot/positions", "/api/paper-dip/summary",
  ].map(r => ownRoute(port, r)));
  return {
    version: 1, generatedAt: nowMs,
    signals: section("signals", () => signalStats(
      // Same row filter as GET /api/signals/history, so the phone and the terminal count the same signals.
      db.select().from(signalHistory).where(eq(signalHistory.symbol, SYMBOL)).all()
        .filter(r => r.timestamp <= nowSec + 3600 && validateSignalRow(r).ok), nowSec)),
    journal: section("journal", () => journalStats(db.select().from(tradeJournal).all())),
    holdings: holdings && Array.isArray(holdings.holdings) ? holdingsStats(holdings) : null,
    autopilot: autopilotStats(cfg, acct, pos),
    dip: dipStats(dip),
  };
}

export function registerPhoneApp(app: Express): void {
  const dir = path.join(process.cwd(), "phone"); // cwd-resolved like server/db.ts DB_PATH
  app.use("/phone", (req, res, next) => { if (req.headers["cf-ray"]) { res.status(404).end(); return; } next(); });

  app.get("/phone/api/summary", async (req: Request, res) => {
    res.set("Cache-Control", "no-store");
    try { res.json(await phoneSummary(req.socket.localPort!)); }
    catch (e) { res.status(500).json({ error: (e as Error).message }); }
  });
  app.get("/phone", (req, res) => {
    // The page's links are relative, so it must be opened with the trailing slash.
    if (!req.path.endsWith("/")) { res.redirect("phone/"); return; }
    res.set({ "Cache-Control": "no-cache", "Content-Type": FILES["index.html"] }).sendFile("index.html", { root: dir });
  });
  app.get("/phone/:file", (req, res, next) => {
    const type = Object.prototype.hasOwnProperty.call(FILES, req.params.file) ? FILES[req.params.file] : null;
    if (!type) { next(); return; }
    res.set({ "Cache-Control": "no-cache", "Content-Type": type }).sendFile(req.params.file, { root: dir });
  });
}
