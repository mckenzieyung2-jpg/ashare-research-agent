/** Sealed research decisions, PIT-safe settlement memory and decision-quality evaluation. */
const fs = require("fs");
const path = require("path");
const {
  resolveArtifactsRoot,
  atomicWriteJson,
  readJsonFile,
  hashPayloadFull
} = require("./artifact_store");
const { getExperiment } = require("./experiment_registry");
const { validateCommitteeSummary } = require("./evidence_contracts");

function decisionsDir(options = {}) { return path.join(resolveArtifactsRoot(options), "research_decisions"); }
function settlementsDir(options = {}) { return path.join(resolveArtifactsRoot(options), "decision_settlements"); }
function decisionPath(id, options = {}) { return path.join(decisionsDir(options), `${id}.json`); }
function settlementPath(id, options = {}) { return path.join(settlementsDir(options), `${id}.json`); }

function listJson(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((name) => name.endsWith(".json"))
    .map((name) => readJsonFile(path.join(dir, name), null)).filter(Boolean);
}

function sealResearchDecision(input = {}, options = {}) {
  if (input.confirm !== true) throw new Error("sealing requires confirm=true from an explicit human action");
  const experiment = getExperiment(input.experiment_id, options);
  if (!experiment || experiment.status !== "completed") throw new Error("only a completed experiment can be sealed");
  const bundle = experiment.evidence_bundle;
  const summary = input.committee_summary || experiment.committee_summary;
  if (!bundle || !summary) throw new Error("sealing requires evidence_bundle and committee_summary");
  validateCommitteeSummary(summary, bundle);
  const sealedAt = input.sealed_at || new Date().toISOString();
  const horizon = Number(input.horizon_trading_days || 5);
  if (!Number.isInteger(horizon) || horizon < 1 || horizon > 252) throw new Error("horizon_trading_days must be 1..252");
  const core = {
    schema: "research_decision.v1",
    experiment_id: experiment.experiment_id,
    hypothesis_id: experiment.hypothesis_id,
    evidence_bundle_hash: bundle.bundle_hash,
    committee_summary_hash: hashPayloadFull(summary),
    symbols: experiment.symbols || [],
    as_of: input.as_of || experiment.date_range?.end_date || sealedAt.slice(0, 10),
    sealed_at: sealedAt,
    horizon_trading_days: horizon,
    benchmark: String(input.benchmark || "000300.SH").toUpperCase(),
    verdict: summary.verdict,
    confidence: summary.confidence,
    unknowns: summary.unknowns || [],
    boundary: summary.boundary
  };
  const decision_hash = hashPayloadFull(core);
  const decision_id = `RDEC_${decision_hash.slice(0, 20).toUpperCase()}`;
  const record = {
    ...core,
    decision_id,
    decision_hash,
    status: "pending_settlement",
    immutable: true,
    state_history: [
      { status: "draft", at: sealedAt },
      { status: "sealed", at: sealedAt },
      { status: "pending_settlement", at: sealedAt }
    ]
  };
  const filePath = decisionPath(decision_id, options);
  const existing = readJsonFile(filePath, null);
  if (existing && existing.decision_hash !== decision_hash) throw new Error(`immutable decision collision: ${decision_id}`);
  if (!existing) atomicWriteJson(filePath, record);
  return existing || record;
}

function tradingDate(value) { return String(value || "").slice(0, 10); }

function closeSeries(bars = []) {
  return bars.map((bar) => ({ date: tradingDate(bar.date || bar.trade_date || bar.datetime), close: Number(bar.close) }))
    .filter((row) => row.date && Number.isFinite(row.close) && row.close > 0)
    .sort((a, b) => a.date.localeCompare(b.date));
}

function computeReturnFromBars(bars, asOf, horizon) {
  const rows = closeSeries(bars);
  const startIndex = rows.findIndex((row) => row.date >= tradingDate(asOf));
  if (startIndex < 0 || startIndex + horizon >= rows.length) return null;
  const start = rows[startIndex];
  const end = rows[startIndex + horizon];
  return { start_date: start.date, end_date: end.date, start_close: start.close, end_close: end.close, return: end.close / start.close - 1 };
}

async function defaultBarsResolver(symbol, decision, options = {}) {
  const { loadBarsSession } = require("../research/bars_session");
  const start = new Date(`${decision.as_of}T00:00:00Z`);
  const end = new Date(start.getTime() + Math.max(45, decision.horizon_trading_days * 3) * 86400000);
  const session = await loadBarsSession({ symbol, startDate: decision.as_of, endDate: end.toISOString().slice(0, 10), useCase: "backtest" });
  return session.bars || [];
}

async function settleResearchDecision(decisionId, options = {}) {
  const decision = readJsonFile(decisionPath(decisionId, options), null);
  if (!decision) throw new Error(`decision not found: ${decisionId}`);
  const existing = readJsonFile(settlementPath(decisionId, options), null);
  if (existing) return existing;
  const resolver = options.barsResolver || defaultBarsResolver;
  const rows = [];
  let benchmarkResult = null;
  try {
    benchmarkResult = computeReturnFromBars(await resolver(decision.benchmark, decision, options), decision.as_of, decision.horizon_trading_days);
  } catch (_) { benchmarkResult = null; }
  for (const symbol of decision.symbols) {
    try {
      const result = computeReturnFromBars(await resolver(symbol, decision, options), decision.as_of, decision.horizon_trading_days);
      rows.push({ symbol, status: result ? "resolved" : "unavailable", ...result, benchmark_return: benchmarkResult?.return ?? null, excess_return: result && benchmarkResult ? result.return - benchmarkResult.return : null });
    } catch (err) {
      rows.push({ symbol, status: "unavailable", error: err.message || String(err), return: null, excess_return: null });
    }
  }
  const resolved = rows.filter((row) => row.status === "resolved");
  const status = !resolved.length ? "unavailable" : resolved.length === rows.length ? "resolved" : "inconclusive";
  const knownAt = options.known_at || new Date().toISOString();
  const record = {
    schema: "research_decision_settlement.v1",
    decision_id: decisionId,
    decision_hash: decision.decision_hash,
    status,
    known_at: knownAt,
    benchmark: decision.benchmark,
    benchmark_result: benchmarkResult,
    outcomes: rows,
    reflection: options.reflection || null,
    deterministic_metrics_locked: true
  };
  record.settlement_hash = hashPayloadFull(record);
  atomicWriteJson(settlementPath(decisionId, options), record);
  return record;
}

function evaluateDecisions(filters = {}, options = {}) {
  const asOf = filters.as_of ? new Date(filters.as_of).toISOString() : null;
  const decisionRows = listJson(decisionsDir(options)).filter((row) => !filters.hypothesis_id || row.hypothesis_id === filters.hypothesis_id);
  const decisions = new Map(decisionRows.map((row) => [row.decision_id, row]));
  const settlements = listJson(settlementsDir(options)).filter((row) => decisions.has(row.decision_id) && (!asOf || row.known_at <= asOf));
  const outcomes = settlements.flatMap((settlement) => (settlement.outcomes || []).filter((row) => row.status === "resolved").map((row) => ({ ...row, decision: decisions.get(settlement.decision_id), known_at: settlement.known_at })));
  const directional = outcomes.filter((row) => ["support", "oppose"].includes(row.decision?.verdict) && Number.isFinite(row.excess_return));
  const hits = directional.filter((row) => row.decision.verdict === "support" ? row.excess_return > 0 : row.excess_return < 0).length;
  const mean = (values) => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
  return {
    schema: "decision_evaluation.v1",
    as_of: asOf,
    hypothesis_id: filters.hypothesis_id || null,
    settlement_count: settlements.length,
    resolved_outcome_count: outcomes.length,
    directional_count: directional.length,
    directional_hit_rate: directional.length ? hits / directional.length : null,
    mean_raw_return: mean(outcomes.map((row) => row.return).filter(Number.isFinite)),
    mean_excess_return: mean(outcomes.map((row) => row.excess_return).filter(Number.isFinite)),
    coverage_rate: settlements.length ? outcomes.length / settlements.reduce((sum, row) => sum + (row.outcomes || []).length, 0) : null,
    execution_simulation: false,
    mutates_strategy_or_ledger: false
  };
}

function getDecisionMemory(asOf, options = {}) {
  const cutoff = new Date(asOf).toISOString();
  return listJson(settlementsDir(options)).filter((row) => row.known_at <= cutoff).sort((a, b) => a.known_at.localeCompare(b.known_at));
}

module.exports = {
  decisionsDir,
  settlementsDir,
  sealResearchDecision,
  settleResearchDecision,
  evaluateDecisions,
  getDecisionMemory,
  computeReturnFromBars
};
