/**
 * P0 conflict audit for scan_top output (read-only analysis).
 * Usage: node scan_audit_verify.js [path/to/scanner_results.json]
 */
const fs = require("fs");
const path = require("path");

const resultsPath =
  process.argv[2] || path.join(__dirname, "scanner_results.json");

function loadPayload() {
  if (!fs.existsSync(resultsPath)) {
    return { error: `missing file: ${resultsPath}` };
  }
  return JSON.parse(fs.readFileSync(resultsPath, "utf8"));
}

function allRows(payload) {
  const sets = [
    payload.results,
    payload.strong_candidates,
    payload.watch_candidates,
    payload.confirmation_candidates,
    payload.early_watch_candidates,
    payload.extended_candidates,
    payload.recommendations
  ];
  const bySym = new Map();
  for (const list of sets) {
    for (const row of list || []) {
      if (row?.symbol && !bySym.has(row.symbol)) bySym.set(row.symbol, row);
    }
  }
  return [...bySym.values()];
}

function audit(payload) {
  const rows = allRows(payload);
  const valid = rows.filter((r) => r && !r.skipped);

  const buyHighChase = valid.filter(
    (r) =>
      r.signal === "BUY" &&
      (r.chase_risk_level === "high" || r.chase_risk_level === "limit_up_blocked")
  );

  const recSyms = new Set((payload.recommendations || []).map((r) => r.symbol));
  const extSyms = new Set((payload.extended_candidates || []).map((r) => r.symbol));
  const recExtOverlap = [...recSyms].filter((s) => extSyms.has(s));

  const skippedConfirm = valid.filter(
    (r) =>
      r.candidate_stage === "confirmation" &&
      r.realtime_overlay?.quote_status === "skipped"
  );

  const tapeChaseMismatch = valid.filter(
    (r) => (r.tape_heat_score || 0) >= 75 && (r.chase_risk_score || 0) < 40
  );

  const confirmLoose = valid.filter(
    (r) =>
      r.candidate_stage === "confirmation" &&
      ((r.chase_risk_score || 0) >= 45 ||
        (r.price_distance_from_ema20 || 0) >= 8 ||
        r.chase_risk_level === "medium")
  );

  return {
    source: resultsPath,
    row_count: valid.length,
    conflicts: {
      signal_buy_and_high_chase: {
        count: buyHighChase.length,
        symbols: buyHighChase.slice(0, 10).map((r) => r.symbol),
        pass: buyHighChase.length === 0
      },
      recommendations_intersect_extended: {
        count: recExtOverlap.length,
        symbols: recExtOverlap,
        pass: recExtOverlap.length === 0
      },
      quote_skipped_and_confirmation: {
        count: skippedConfirm.length,
        symbols: skippedConfirm.slice(0, 10).map((r) => r.symbol),
        pass: skippedConfirm.length === 0
      },
      tape_heat_high_chase_low: {
        count: tapeChaseMismatch.length,
        pass: tapeChaseMismatch.length === 0
      },
      confirmation_loose_chase: {
        count: confirmLoose.length,
        symbols: confirmLoose.slice(0, 10).map((r) => r.symbol),
        pass: confirmLoose.length === 0
      }
    },
    provenance: {
      snapshot_source: payload.universe_meta?.funnel?.snapshot_source ?? null,
      selected_source: payload.universe_meta?.selected_source ?? null,
      realtime_overlay: payload.universe_meta?.realtime_overlay ?? null
    }
  };
}

const payload = loadPayload();
if (payload.error) {
  console.log(JSON.stringify({ ok: false, ...payload }, null, 2));
  process.exit(1);
}
const report = audit(payload);
const allPass = Object.values(report.conflicts).every((c) => c.pass);
console.log(JSON.stringify({ ok: allPass, ...report }, null, 2));
process.exit(allPass ? 0 : 1);
