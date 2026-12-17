/**
 * ML Alpha Portfolio — multi-symbol research aggregation (BACKTEST / RESEARCH ONLY).
 * No trading signals; cross-sectional forecast comparison only.
 */
const config = require("../config.json");
const { round } = require("./utils");
const {
  BANNER,
  runMlAlphaEngine,
  buildMlAlphaTextSummary
} = require("./ml_alpha_engine");

const ALLOCATION_STRATEGIES = new Set(["equal", "risk_parity", "momentum"]);

function resolvePortfolioConfig(overrides = {}) {
  const base = config.ml_alpha?.portfolio || {};
  const o = overrides || {};
  return {
    allocation: String(o.allocation || o.allocation_strategy || base.allocation || "equal"),
    max_symbols: Number(o.max_symbols ?? base.max_symbols ?? 10),
    min_quality_score: Number(o.min_quality_score ?? base.min_quality_score ?? 0.5),
    // Governance invariant: callers cannot bypass the quality gate for portfolio ranking/weights.
    require_quality_gate: true
  };
}

function computePortfolioWeights(members, strategy) {
  const usable = members.filter((m) =>
    m.ok &&
    Number.isFinite(m.predicted_return_5d) &&
    m.quality_gate?.analytic_weight_eligible === true
  );
  if (!usable.length) return {};

  if (strategy === "equal") {
    const w = 1 / usable.length;
    return Object.fromEntries(usable.map((m) => [m.symbol, round(w, 6)]));
  }

  if (strategy === "risk_parity") {
    const inv = usable.map((m) => {
      const rmse = m.metrics?.test?.rmse;
      return { symbol: m.symbol, score: Number.isFinite(rmse) && rmse > 0 ? 1 / rmse : 1 };
    });
    const sum = inv.reduce((a, b) => a + b.score, 0) || 1;
    return Object.fromEntries(inv.map((x) => [x.symbol, round(x.score / sum, 6)]));
  }

  // momentum: weight by positive predicted return (research ranking, not trade sizing)
  const mom = usable.map((m) => ({
    symbol: m.symbol,
    score: Math.max(0, m.predicted_return_5d)
  }));
  const sum = mom.reduce((a, b) => a + b.score, 0);
  if (sum <= 1e-12) {
    const w = 1 / usable.length;
    return Object.fromEntries(usable.map((m) => [m.symbol, round(w, 6)]));
  }
  return Object.fromEntries(mom.map((x) => [x.symbol, round(x.score / sum, 6)]));
}

function buildCrossSection(members) {
  return members
    .filter((m) => m.ok)
    .map((m) => ({
      symbol: m.symbol,
      predicted_return_5d: m.predicted_return_5d,
      predicted_return_5d_pct: Number.isFinite(m.predicted_return_5d)
        ? `${(m.predicted_return_5d * 100).toFixed(2)}%`
        : null,
      model_quality_score: m.model_quality_score,
      test_r2: m.metrics?.test?.r2 ?? null,
      test_rmse: m.metrics?.test?.rmse ?? null,
      test_rank_ic: m.metrics?.test?.rank_ic ?? null
    }))
    .sort((a, b) => (b.predicted_return_5d || 0) - (a.predicted_return_5d || 0));
}

function buildPortfolioSummary(report) {
  const top = (report.cross_section || []).slice(0, 3);
  const topStr = top.map((r) => `${r.symbol}:${r.predicted_return_5d_pct || "n/a"}`).join(", ");
  return (
    `${BANNER} | portfolio ${report.symbols.length} symbols ` +
    `(${report.allocation_strategy}): top forecasts ${topStr || "n/a"}`
  );
}

function compactMlAlphaPortfolioOutput(full) {
  if (!full || !full.ok) return full;
  return {
    ok: true,
    banner: BANNER,
    simulation_only: true,
    summary: full.summary,
    symbols: full.symbols,
    allocation_strategy: full.allocation_strategy,
    weights: full.weights,
    cross_section: full.cross_section,
    aggregate_feature_importance: full.aggregate_feature_importance,
    member_count: full.member_count,
    failed: full.failed
  };
}

async function runMlAlphaPortfolio(symbols, options = {}) {
  const pcfg = resolvePortfolioConfig(options);
  const list = [...new Set((symbols || []).map((s) => String(s).trim()).filter(Boolean))].slice(
    0,
    pcfg.max_symbols
  );
  if (list.length < 2) {
    return {
      ok: false,
      banner: BANNER,
      simulation_only: true,
      error: "portfolio_requires_at_least_2_symbols",
      symbols: list
    };
  }
  if (!ALLOCATION_STRATEGIES.has(pcfg.allocation)) {
    return {
      ok: false,
      banner: BANNER,
      simulation_only: true,
      error: "invalid_allocation_strategy",
      allowed: [...ALLOCATION_STRATEGIES]
    };
  }

  const members = [];
  const failed = [];
  for (const symbol of list) {
    const result = await runMlAlphaEngine(symbol, options);
    if (result.ok) {
      if (result.quality_gate?.accepted !== true) {
        failed.push({
          symbol,
          error: "model_quality_gate_rejected",
          model_quality_score: result.model_quality_score,
          quality_status: result.quality_gate?.quality_status || "missing",
          validation_failures: result.quality_gate?.validation_failures || [],
          missing_evidence: result.quality_gate?.missing_evidence || []
        });
        continue;
      }
      if (
        pcfg.min_quality_score > 0 &&
        Number.isFinite(result.model_quality_score) &&
        result.model_quality_score < pcfg.min_quality_score
      ) {
        failed.push({ symbol, error: "below_min_quality_score", model_quality_score: result.model_quality_score });
      } else {
        members.push(result);
      }
    } else {
      failed.push({ symbol, error: result.error || "ml_alpha_failed" });
    }
  }

  if (!members.length) {
    return {
      ok: false,
      banner: BANNER,
      simulation_only: true,
      error: "no_usable_portfolio_members",
      symbols: list,
      failed
    };
  }

  const weights = computePortfolioWeights(members, pcfg.allocation);
  const cross_section = buildCrossSection(members);

  const importanceBuckets = {};
  for (const m of members) {
    for (const item of m.feature_importance || []) {
      if (!importanceBuckets[item.feature]) {
        importanceBuckets[item.feature] = { gain: [], split: [] };
      }
      importanceBuckets[item.feature].gain.push(item.gain || 0);
      importanceBuckets[item.feature].split.push(item.split || 0);
    }
  }
  const aggregate_feature_importance = Object.entries(importanceBuckets)
    .map(([feature, v]) => ({
      feature,
      avg_gain: round(v.gain.reduce((a, b) => a + b, 0) / v.gain.length, 6),
      avg_split: round(v.split.reduce((a, b) => a + b, 0) / v.split.length, 2),
      symbol_count: v.gain.length
    }))
    .sort((a, b) => b.avg_gain - a.avg_gain);

  const report = {
    ok: true,
    banner: BANNER,
    simulation_only: true,
    symbols: list,
    allocation_strategy: pcfg.allocation,
    weights,
    cross_section,
    aggregate_feature_importance: aggregate_feature_importance.slice(0, 20),
    member_count: members.length,
    failed,
    members: members.map((m) => ({
      symbol: m.symbol,
      summary: buildMlAlphaTextSummary(m.prediction_report),
      predicted_return_5d: m.predicted_return_5d,
      model_quality_score: m.model_quality_score,
      quality_gate: m.quality_gate,
      metrics: m.metrics,
      feature_importance: m.feature_importance,
      walk_forward_summary: m.walk_forward?.summary || m.prediction_report?.walk_forward_summary,
      optuna: m.optuna || null
    })),
    disclaimer: "Research-only cross-sectional return forecasts; weights are analytic only, not trade sizing."
  };
  report.summary = buildPortfolioSummary(report);
  return report;
}

module.exports = {
  ALLOCATION_STRATEGIES,
  resolvePortfolioConfig,
  computePortfolioWeights,
  runMlAlphaPortfolio,
  buildPortfolioSummary,
  compactMlAlphaPortfolioOutput
};
