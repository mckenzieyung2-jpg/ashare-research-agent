const { execFileSync } = require("child_process");
const { getPythonSubprocessEnv } = require("./python_subprocess_env");
const { pythonCommand } = require("./python_exec");
const { runtimePath } = require("./runtime_paths");
const { readJson, writeJsonAtomic } = require("./atomic_json_store");
const { buildPitReleaseAudit } = require("./research/pit_release_audit");

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SYMBOL_RE = /^\d{6}\.(SH|SZ)$/;

function normalizeBaoSymbol(value) {
  const match = String(value || "").trim().toLowerCase().match(/^(sh|sz)\.(\d{6})$/);
  return match ? `${match[2]}.${match[1].toUpperCase()}` : null;
}

function addDays(date, delta) {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

function fetchBaostockUniverse(asOfDate) {
  const script = `
import json, sys
try:
    import baostock as bs
except Exception as e:
    print(json.dumps({"ok": False, "error": f"baostock import failed: {e}"}))
    raise SystemExit(0)
date = sys.argv[1]
lg = bs.login()
if lg is None or lg.error_code != "0":
    print(json.dumps({"ok": False, "error": "baostock login failed"}))
    raise SystemExit(0)
try:
    rs = bs.query_all_stock(date)
    rows = []
    while rs.error_code == "0" and rs.next():
        values = rs.get_row_data()
        rows.append({"code": values[0], "trade_status": values[1], "name": values[2] if len(values) > 2 else None})
    print(json.dumps({"ok": bool(rows), "rows": rows, "error": None if rows else "empty historical universe"}, ensure_ascii=False))
finally:
    bs.logout()
`;
  const stdout = execFileSync(pythonCommand({ preferLocalVenv: true }), ["-c", script, asOfDate], {
    encoding: "utf8", timeout: 30000, maxBuffer: 16 * 1024 * 1024, env: getPythonSubprocessEnv()
  });
  return JSON.parse(stdout.trim().split(/\r?\n/).filter(Boolean).pop());
}

function normalizeMembers(rows) {
  const seen = new Set();
  const members = [];
  for (const row of rows || []) {
    const symbol = normalizeBaoSymbol(row.code);
    if (!symbol || !SYMBOL_RE.test(symbol) || seen.has(symbol)) continue;
    seen.add(symbol);
    members.push({
      symbol,
      name: row.name || null,
      trade_status: String(row.trade_status || ""),
      tradable_on_snapshot_date: String(row.trade_status || "") === "1"
    });
  }
  return members.sort((a, b) => a.symbol.localeCompare(b.symbol));
}

function cachePath(requestedAsOf) {
  return runtimePath("pit_universe", `${requestedAsOf}.json`);
}

function withReleaseAudit(snapshot) {
  if (!snapshot || !Array.isArray(snapshot.members)) return snapshot;
  const source = {
    ...snapshot,
    as_of: snapshot.effective_as_of || snapshot.requested_as_of,
    effective_from: snapshot.effective_as_of || snapshot.requested_as_of,
    release_evidence_required: false
  };
  return {
    ...snapshot,
    release_evidence_status: "not_applicable_membership_snapshot",
    pit_release_audit: buildPitReleaseAudit(source, { require_release_evidence: false })
  };
}

function loadPitUniverse(requestedAsOf, options = {}) {
  if (!DATE_RE.test(String(requestedAsOf || ""))) throw new Error("PIT universe as_of must be YYYY-MM-DD");
  const file = options.cachePath || cachePath(requestedAsOf);
  if (options.refresh !== true) {
    const cached = readJson(file, null);
    if (cached?.requested_as_of === requestedAsOf && Array.isArray(cached.members)) return withReleaseAudit(cached);
  }
  const fetcher = options.fetcher || fetchBaostockUniverse;
  const errors = [];
  for (let offset = 0; offset >= -10; offset -= 1) {
    const effectiveAsOf = addDays(requestedAsOf, offset);
    try {
      const result = fetcher(effectiveAsOf);
      const members = result?.ok ? normalizeMembers(result.rows) : [];
      if (!members.length) {
        errors.push(`${effectiveAsOf}:${result?.error || "empty"}`);
        continue;
      }
      const snapshot = {
        schema: "pit_universe.v1",
        requested_as_of: requestedAsOf,
        effective_as_of: effectiveAsOf,
        generated_at: new Date().toISOString(),
        source: "baostock_query_all_stock",
        point_in_time: true,
        current_constituent_backfill: false,
        member_count: members.length,
        members
      };
      writeJsonAtomic(file, snapshot);
      return withReleaseAudit(snapshot);
    } catch (error) {
      errors.push(`${effectiveAsOf}:${error.message}`);
    }
  }
  throw new Error(`Unable to resolve PIT universe for ${requestedAsOf}: ${errors.join(" | ")}`);
}

function pitUniverseContains(snapshot, symbol) {
  const normalized = String(symbol || "").trim().toUpperCase();
  return Array.isArray(snapshot?.members) && snapshot.members.some((row) => row.symbol === normalized);
}

module.exports = { normalizeBaoSymbol, normalizeMembers, loadPitUniverse, pitUniverseContains, fetchBaostockUniverse, withReleaseAudit };
