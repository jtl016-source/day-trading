// StrategyInfoTab — the "Info" tab of the Signals panel (2026-12-19, idea ported from main's
// PR #7, content rewritten for THIS branch's strategy: the fact engine + quality gate).
// Every number on this tab is read from the engine's own constants (FACT_ENGINE_DEFAULTS,
// QUALITY_GATE, DEAD_TAPE_SUPPRESS_MULT), so the tab cannot drift from what actually fires.
// Display only: it imports nothing from market.tsx and runs no engine pass.
import { FACT_ENGINE_DEFAULTS, DEAD_TAPE_SUPPRESS_MULT, DEAD_TAPE_DIR_EXEMPT } from "@shared/fact-engine";
import { QUALITY_GATE } from "@shared/quality-gate";

const C = {
  panel: "#090d14", card: "#0d1420", border: "#1a2535",
  text: "#c8d8e8", muted: "#4a6080", accent: "#42a5f5",
  up: "#26c87a", down: "#ef5350", warn: "#f59e0b",
};
const INTERVALS = ["1m", "5m", "15m", "60m"] as const;

const h2: React.CSSProperties = { fontSize: 12, fontWeight: 700, color: C.accent, textTransform: "uppercase", letterSpacing: "0.06em", margin: "18px 0 8px" };
const p: React.CSSProperties = { fontSize: 12, lineHeight: 1.65, color: C.text, margin: "0 0 8px" };
const th: React.CSSProperties = { textAlign: "left", padding: "5px 8px", color: C.muted, fontWeight: 600, borderBottom: `1px solid ${C.border}` };
const td: React.CSSProperties = { padding: "5px 8px", borderBottom: `1px solid ${C.border}`, color: C.text, verticalAlign: "top" };
const fmt = (n: number, d = 2) => (Number.isFinite(n) ? n.toFixed(d) : "–");

export function StrategyInfoTab() {
  const s = FACT_ENGINE_DEFAULTS;
  const g = QUALITY_GATE;

  const facts: Array<{ name: string; role: string; weight: string; when: string }> = [
    { name: "Vector side entry", role: "Driver", weight: `${s.W_SIDE_ENTRY}`, when: `Price crosses the vector after a ${s.SHELF_MIN_BARS}+ bar shelf. Longs fire on the breakout bar; shorts need ${s.SHORT_CONFIRM_BARS} bearish closes. RTH and ETH.` },
    { name: "Milk zone reaction", role: "Driver (strong = solo)", weight: `${s.W_ZONE_NORMAL} / strong ${s.W_ZONE_STRONG}`, when: `Wick touches the zone and price moves ≥ ${s.ZONE_REACTION_PTS} pts away. Strong = ${s.ZONE_STRONG_MULT}× that move or ${s.ZONE_STRONG_TOUCHES}+ earlier touches. RTH only.` },
    { name: "Yellow Box break", role: s.YELLOWBOX_SOLO ? "Driver (solo on)" : "Driver", weight: `${s.W_YELLOWBOX}`, when: `First close beyond the day's box counts for ${s.YB_BREAK_EVENT_BARS} bars, then re-arms on re-entry.` },
    { name: "Secondary-interval vector", role: "Corroborator", weight: `${s.W_VECTOR_SOFT}`, when: "Another interval's vector agrees. Never vetoes the primary." },
    { name: "Footprint imbalance zone", role: "Corroborator", weight: `${s.W_FOOTPRINT}`, when: "Real MotiveWave footprint only. Support for longs, resistance for shorts." },
    { name: "ICT (sweep, OB, breaker, FVG)", role: "Corroborator", weight: `${s.W_ICT}`, when: "Reaction from an ICT level in the signal direction. RTH, primary interval." },
    { name: "Fractal breakout / FCO", role: "Corroborator", weight: `${s.W_FRACTAL}`, when: "Williams-fractal breakout or a trending chaos oscillator. RTH, primary interval." },
    { name: "Fractal geometry", role: "Corroborator", weight: `${s.W_FRACTAL_GEO}`, when: `Chase or exhaustion warnings count ${s.W_FG_CONTRA} against.` },
    { name: "Chop", role: "Against breakouts", weight: `−${s.W_FRACTAL_CHOP}`, when: "Flat chaos bands or a flat oscillator argue against side entries and box breaks. Zone reactions are untouched." },
  ];

  return (
    <div style={{ flex: 1, overflowY: "auto", padding: "10px 16px 24px", background: C.panel, fontFamily: "'Trebuchet MS', sans-serif" }}>
      <div style={h2}>The entry rule</div>
      <p style={p}>
        The fact engine lists every directional fact on a closed bar, then fires when <b>either</b> a strong milk-zone
        reaction is present (the only solo fire, RTH only), <b>or</b> at least {s.MIN_AGREEING_FACTS} independent facts
        agree with at least one driver among them.
      </p>
      <p style={p}>
        It also needs room to TP1, and the winning side must beat the opposing side plus chop by at least{" "}
        {s.CONTRADICTION_MARGIN}. It never fires both directions on one bar. Each signal is labelled with the exact
        facts it used.
      </p>

      <div style={h2}>Facts</div>
      <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 11 }}>
        <thead><tr><th style={th}>Fact</th><th style={th}>Role</th><th style={th}>Weight</th><th style={th}>When it counts</th></tr></thead>
        <tbody>
          {facts.map((f) => (
            <tr key={f.name}><td style={{ ...td, fontWeight: 600 }}>{f.name}</td><td style={td}>{f.role}</td><td style={td}>{f.weight}</td><td style={{ ...td, color: C.muted }}>{f.when}</td></tr>
          ))}
        </tbody>
      </table>

      <div style={h2}>Quality gate and exits by interval</div>
      <p style={p}>
        A setup class may fire live only if its held-out walk-forward results clear its interval's bar. Signals with{" "}
        {g.rule.MIN_FACTS_OVERRIDE}+ counted facts skip the class gate (that pool: n={g.multiFact.n}, PF{" "}
        {fmt(g.multiFact.pf)}, {fmt(g.multiFact.expectancy)} pts/trade). One target only (TP1-only policy).
      </p>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(220px, 1fr))", gap: 10 }}>
        {INTERVALS.map((iv) => {
          const bar = g.rule.perInterval[iv];
          const classes = Object.entries(g.classes).filter(([k]) => k.endsWith(`@${iv}`));
          const exit = g.exitByClass[`fact-engine@${iv}`];
          return (
            <div key={iv} style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 6, padding: "10px 12px" }}>
              <div style={{ fontSize: 14, fontWeight: 700, color: C.text, marginBottom: 6 }}>{iv}</div>
              {bar && <div style={{ fontSize: 11, color: C.muted, marginBottom: 6 }}>Gate bar: PF ≥ {bar.MIN_PF} and &gt; {bar.MIN_EXPECTANCY_PTS} pts/trade</div>}
              {exit && (
                <div style={{ fontSize: 12, marginBottom: 6 }}>
                  <span style={{ color: C.up }}>TP1 +{exit.tp1}</span>{" · "}<span style={{ color: C.down }}>SL −{exit.sl}</span>
                  <span style={{ color: C.muted, fontSize: 10 }}> (n={exit.n})</span>
                </div>
              )}
              {classes.map(([k, c]) => (
                <div key={k} style={{ fontSize: 11, color: C.text, lineHeight: 1.6 }}>
                  <span style={{ color: c.allowed ? C.up : C.down, fontWeight: 700 }}>{c.allowed ? "ON" : "OFF"}</span>{" "}
                  {k.split("@")[0]} · n={c.n} · PF {c.pf >= 999 ? "no losses" : fmt(c.pf)} · {fmt(c.expectancy)} pts
                  {c.lowConfidence && <span style={{ color: C.warn }}> · thin sample</span>}
                </div>
              ))}
            </div>
          );
        })}
      </div>
      <p style={{ ...p, color: C.muted, fontSize: 11, marginTop: 8 }}>
        Exits shown are the class exits. A fact combination with its own calibration uses that instead, and zone or
        tabletop levels can anchor TP1 closer. Gate data generated {g.generatedAt.slice(0, 10)}.
      </p>

      <div style={h2}>Always-on filters</div>
      <ul style={{ ...p, paddingLeft: 18, listStyle: "disc" }}>
        <li>No new signals after 3:15 PM ET on any interval.</li>
        <li>Cooldown of {s.COOLDOWN_BARS} bars per interval between signals.</li>
        {s.ONE_OPEN_PER_DIRECTION && <li>No new signal in a direction while the engine's previous trade in that direction is still open.</li>}
        <li>Dead tape: skip when the session's range so far is under {DEAD_TAPE_SUPPRESS_MULT}× the median day, unless the session has drifted ≥ {DEAD_TAPE_DIR_EXEMPT}× its range in one direction.</li>
        <li>Overnight (ETH) confluence is {s.ETH_CONFLUENCE ? "on" : "off"}; zone reactions, solo fires and intra-bar fires stay RTH only.</li>
        <li>Open trades carry overnight until TP1 or the stop is hit.</li>
      </ul>
    </div>
  );
}
