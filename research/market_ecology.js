/**
 * Five-layer market ecology evidence and executable shadow strategy routing.
 *
 * The calculations are deterministic and observability-only. They never alter
 * scanner scores, backtests, parameters, paper state, Human Ledger, or orders.
 */
const crypto = require("crypto");

const SCHEMA = "market_ecology.v2";
const ROUTER_SCHEMA = "strategy_router.v2";

const clamp = (value, min = 0, max = 100) =>
  Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : null;
const round = (value, digits = 1) =>
  Number.isFinite(value) ? Number(value.toFixed(digits)) : null;
const mean = (values) => {
  const xs = values.filter(Number.isFinite);
  return xs.length ? xs.reduce((sum, value) => sum + value, 0) / xs.length : null;
};
const ratio = (rows, predicate) => rows.length ? rows.filter(predicate).length / rows.length : null;
const stddev = (values) => {
  const xs = values.filter(Number.isFinite);
  if (xs.length < 2) return null;
  const avg = mean(xs);
  return Math.sqrt(mean(xs.map((value) => (value - avg) ** 2)));
};

function stableObject(value) {
  if (Array.isArray(value)) return value.map(stableObject);
  if (!value || typeof value !== "object") return value;
  return Object.keys(value).sort().reduce((out, key) => {
    out[key] = stableObject(value[key]);
    return out;
  }, {});
}

function contentHash(value) {
  return crypto.createHash("sha256").update(JSON.stringify(stableObject(value))).digest("hex");
}

function numeric(row, ...paths) {
  for (const path of paths) {
    let value = row;
    for (const part of path.split(".")) value = value?.[part];
    if (Number.isFinite(Number(value))) return Number(value);
  }
  return null;
}

function direction(score, neutralBand = 12) {
  if (!Number.isFinite(score)) return "unknown";
  if (score > neutralBand) return "bullish";
  if (score < -neutralBand) return "bearish";
  return "neutral";
}

function timestamps(options = {}, source = {}) {
  const asOf = options.as_of || new Date().toISOString();
  return {
    observed_at: source.observed_at || source.observedAt || asOf,
    released_at: source.released_at || source.releasedAt || null,
    effective_from: source.effective_from || source.effectiveFrom || asOf,
    as_of: asOf
  };
}

function evidenceDimension({
  key, available, partial = false, score = null, confidence = null, rawMetrics = {},
  sources = [], support = [], contradict = [], missing = [], reason = null, times = {}
}) {
  const finiteScore = Number.isFinite(score) ? round(clamp(score, -100, 100)) : null;
  const status = available ? (partial || missing.length ? "partial" : "available") : "unavailable";
  return {
    key,
    status,
    available: status !== "unavailable",
    direction: direction(finiteScore),
    score: finiteScore,
    confidence: Number.isFinite(confidence) ? round(clamp(confidence, 0, 100)) : null,
    raw_metrics: rawMetrics,
    sources,
    timestamps: times,
    supporting_evidence: support,
    contradicting_evidence: contradict,
    missing_fields: missing,
    reason: status === "unavailable" ? (reason || "evidence_unavailable") : null
  };
}

function buildCoverage(rows, options = {}) {
  const valid = rows.filter((row) => row && !row.skipped);
  const quoted = valid.filter((row) => row.realtime_overlay?.quote_status === "ok").length;
  const sectorRows = valid.filter((row) => row.sector || row.industry).length;
  const returnRows = valid.filter((row) =>
    Number.isFinite(numeric(row, "realtime_overlay.intraday_return_pct", "pct_chg", "recent_return_5d"))
  ).length;
  const minimumRows = Number(options.minimum_usable_rows ?? 8);
  const sampleScore = clamp((valid.length / Math.max(minimumRows, 1)) * 55, 0, 55) || 0;
  const quoteScore = valid.length ? (quoted / valid.length) * 25 : 0;
  const sectorScore = valid.length ? (sectorRows / valid.length) * 10 : 0;
  const returnScore = valid.length ? (returnRows / valid.length) * 10 : 0;
  return {
    input_rows: rows.length,
    usable_rows: valid.length,
    minimum_usable_rows: minimumRows,
    realtime_quote_coverage: valid.length ? round(quoted / valid.length, 4) : null,
    sector_coverage: valid.length ? round(sectorRows / valid.length, 4) : null,
    return_coverage: valid.length ? round(returnRows / valid.length, 4) : null,
    confidence_score: round(clamp(sampleScore + quoteScore + sectorScore + returnScore), 1),
    sufficient: valid.length >= minimumRows,
    limitations: ["cross_sectional_snapshot", "no_order_book_or_tick_level"]
  };
}

function buildRetailSentiment(rows, coverage) {
  const valid = rows.filter((row) => row && !row.skipped);
  const returns = valid.map((row) => numeric(row, "realtime_overlay.intraday_return_pct", "pct_chg")).filter(Number.isFinite);
  const tape = valid.map((row) => numeric(row, "tape_heat_score")).filter(Number.isFinite);
  const chase = valid.map((row) => numeric(row, "chase_risk_score")).filter(Number.isFinite);
  const positiveBreadth = ratio(returns, (value) => value > 0);
  const strongBreadth = ratio(returns, (value) => value >= 3);
  const panicBreadth = ratio(returns, (value) => value <= -3);
  const highChase = ratio(valid, (row) => ["high", "limit_up_blocked"].includes(row.chase_risk_level));
  const extended = ratio(valid, (row) => row.candidate_stage === "extended");
  const confirmation = ratio(valid, (row) => row.candidate_stage === "confirmation");
  const upperShadow = ratio(valid, (row) => numeric(row, "realtime_overlay.upper_shadow_ratio") >= 3);
  const metric = (score, reason = null) => Number.isFinite(score)
    ? { score: round(clamp(score)), available: true }
    : { score: null, available: false, reason };
  return {
    temperature: metric(25 + (positiveBreadth ?? 0.5) * 30 + (mean(tape) ?? 50) * 0.3 + (strongBreadth ?? 0) * 20),
    risk_appetite: metric(20 + (strongBreadth ?? 0) * 45 + (mean(chase) ?? 35) * 0.25 + (confirmation ?? 0) * 25),
    chasing: metric((highChase ?? 0) * 70 + (extended ?? 0) * 30),
    panic: metric((panicBreadth ?? 0) * 80 + ((positiveBreadth == null ? 0.5 : 1 - positiveBreadth) * 20)),
    disagreement: metric((stddev(returns) ?? 0) * 13 + (upperShadow ?? 0) * 25),
    exhaustion: metric((extended ?? 0) * 45 + (highChase ?? 0) * 30 + (upperShadow ?? 0) * 25),
    breadth: {
      positive_ratio: round(positiveBreadth, 4),
      strong_positive_ratio: round(strongBreadth, 4),
      negative_3pct_ratio: round(panicBreadth, 4)
    },
    confidence: coverage.confidence_score
  };
}

function sectorConcentration(rows) {
  const counts = new Map();
  for (const row of rows) {
    const sector = String(row.sector || row.industry || "").trim();
    if (sector) counts.set(sector, (counts.get(sector) || 0) + 1);
  }
  const covered = [...counts.values()].reduce((sum, count) => sum + count, 0);
  if (!covered) return { top_share: null, hhi: null, covered: 0, unique: 0 };
  const shares = [...counts.values()].map((count) => count / covered);
  return { top_share: Math.max(...shares), hhi: shares.reduce((sum, share) => sum + share ** 2, 0), covered, unique: counts.size };
}

function buildSpeculativeCapital(rows, coverage) {
  const valid = rows.filter((row) => row && !row.skipped);
  const ranked = [...valid].sort((a, b) => (numeric(b, "attention_score", "tape_heat_score") || 0) - (numeric(a, "attention_score", "tape_heat_score") || 0));
  const leaders = ranked.slice(0, Math.max(1, Math.min(10, Math.ceil(ranked.length * 0.2))));
  const leaderStrength = clamp(mean(leaders.map((row) => numeric(row, "attention_score", "tape_heat_score", "final_score"))) ?? 0);
  const active = valid.filter((row) => (numeric(row, "tape_heat_score") ?? 0) >= 55);
  const relayRows = active.filter((row) => ["confirmation", "early_watch"].includes(row.candidate_stage));
  const relay = active.length ? clamp((relayRows.length / active.length) * 100) : null;
  const concentration = sectorConcentration(leaders);
  const themeConcentration = concentration.top_share == null ? null : clamp(concentration.top_share * 100);
  const themeDiffusion = concentration.covered === 0 ? null : clamp((concentration.unique / Math.max(leaders.length, 1)) * 100);
  const distribution = clamp(
    (ratio(valid, (row) => row.candidate_stage === "extended") ?? 0) * 55 +
    (ratio(valid, (row) => numeric(row, "realtime_overlay.upper_shadow_ratio") >= 3) ?? 0) * 45
  );
  const value = (score, reason, interpretation = null) => Number.isFinite(score)
    ? { score: round(score), available: true, ...(interpretation ? { interpretation } : {}) }
    : { score: null, available: false, reason };
  return {
    leader_strength: value(leaderStrength),
    relay_willingness: value(relay, "active_candidate_stage_rows_required",
      relay === 0 ? "candidate_stage_proxy_zero_no_confirmation_or_early_watch" : null),
    theme_concentration: value(themeConcentration, "sector_classification_required"),
    theme_diffusion: value(themeDiffusion, "sector_classification_required"),
    distribution_pressure: value(distribution),
    rotation_speed: { score: null, available: false, reason: "prior_scan_snapshots_required" },
    failed_breakout_rate: { score: null, available: false, reason: "board_event_history_required" },
    confidence: coverage.confidence_score
  };
}

function macroDimension(options) {
  const context = options.worldlens_context || {};
  const macro = context.macro_liquidity || context.macroLiquidity;
  if (context.schema !== "worldlens.decision-context.v2" || context.available !== true || !macro || macro.available !== true) {
    return evidenceDimension({
      key: "macro_liquidity", available: false, sources: context.snapshotID ? ["worldlens"] : [],
      missing: ["fred_liquidity", "external_macro_confirmation"],
      reason: context.reason || (context.schema === "worldlens.decision-context.v1" ? "worldlens_v1_has_no_macro_liquidity" : "worldlens_macro_unavailable"),
      times: timestamps(options, { observed_at: context.frozenAt })
    });
  }
  const score = numeric(macro, "score", "liquidity_score");
  return evidenceDimension({
    key: "macro_liquidity", available: Number.isFinite(score), partial: macro.status === "partial",
    score, confidence: numeric(macro, "confidence") ?? numeric(context, "dataQuality.coverage") * 100,
    rawMetrics: macro.raw_metrics || macro.rawMetrics || {}, sources: macro.sources || ["worldlens"],
    support: macro.supporting_evidence || macro.supportingEvidence || [],
    contradict: macro.contradicting_evidence || macro.contradictingEvidence || [],
    missing: macro.missing_fields || macro.missingFields || [], reason: macro.reason,
    times: timestamps(options, macro.timestamps || { observed_at: context.frozenAt })
  });
}

function breadthDimension(rows, coverage, options) {
  const valid = rows.filter((row) => row && !row.skipped);
  const returns = valid.map((row) => numeric(row, "realtime_overlay.intraday_return_pct", "pct_chg")).filter(Number.isFinite);
  if (!coverage.sufficient || !returns.length) {
    return evidenceDimension({ key: "market_breadth", available: false, confidence: coverage.confidence_score,
      rawMetrics: { sample_size: returns.length }, missing: ["broad_market_returns"],
      reason: "insufficient_cross_section", times: timestamps(options) });
  }
  const positive = ratio(returns, (v) => v > 0);
  const strong = ratio(returns, (v) => v >= 3);
  const weak = ratio(returns, (v) => v <= -3);
  const score = ((positive ?? 0.5) - 0.5) * 130 + ((strong ?? 0) - (weak ?? 0)) * 35;
  return evidenceDimension({
    key: "market_breadth", available: true, partial: true, score, confidence: coverage.confidence_score,
    rawMetrics: { sample_size: returns.length, positive_ratio: round(positive, 4), strong_positive_ratio: round(strong, 4),
      negative_3pct_ratio: round(weak, 4), new_high_ratio: null, new_low_ratio: null, turnover_diffusion: null },
    sources: ["gabriella_scan_top", "realtime_quote_overlay"],
    support: score > 12 ? ["advancers_dominate_scan_cross_section"] : [],
    contradict: score < -12 ? ["decliners_dominate_scan_cross_section"] : [],
    missing: ["broad_market_new_high_low", "turnover_diffusion"], times: timestamps(options)
  });
}

function flowDimension(rows, options) {
  const extras = rows.map((row) => row.tech_sentiment_extras).filter(Boolean);
  const etf = extras.map((row) => numeric(row, "etf_flow_score")).filter(Number.isFinite);
  const lhbObserved = extras.filter((row) => row.lhb_on === true).length;
  const supplied = options.flow_evidence || {};
  const margin = numeric(supplied, "margin_balance_change_pct");
  const available = etf.length > 0 || Number.isFinite(margin);
  const score = mean([
    etf.length ? mean(etf) * 100 : null,
    Number.isFinite(margin) ? clamp(margin * 12, -100, 100) : null
  ]);
  return evidenceDimension({
    key: "flow_structure", available, partial: true, score, confidence: available ? 45 : null,
    rawMetrics: { etf_flow_score: etf.length ? round(mean(etf), 4) : null, etf_sample_size: etf.length,
      margin_balance_change_pct: margin, lhb_hit_count: extras.length ? lhbObserved : null,
      passive_active_proxy: supplied.passive_active_proxy ?? null },
    sources: [...new Set(extras.flatMap((row) => row.sources || []))],
    support: Number.isFinite(score) && score > 12 ? ["available_flow_proxies_positive"] : [],
    contradict: Number.isFinite(score) && score < -12 ? ["available_flow_proxies_negative"] : [],
    missing: ["market_wide_etf_flow", "margin_financing"].filter((field) =>
      field === "market_wide_etf_flow" ? !etf.length : !Number.isFinite(margin)),
    reason: available ? null : "flow_sources_unavailable", times: timestamps(options, supplied)
  });
}

function styleDimension(rows, options) {
  const marketRegime = options.market_regime || {};
  const styles = marketRegime.style_regimes || {};
  const entries = Object.entries(styles).filter(([, value]) => value && value.regime);
  const growthBull = numeric(styles, "growth.bull_prob");
  const mainBull = numeric(styles, "main.bull_prob");
  const score = Number.isFinite(growthBull) && Number.isFinite(mainBull) ? (growthBull - mainBull) * 100 : null;
  const sectors = sectorConcentration(rows.filter((row) => row && !row.skipped));
  return evidenceDimension({
    key: "style_rotation", available: entries.length > 0, partial: true, score,
    confidence: entries.length ? Math.min(100, entries.length * 30) : null,
    rawMetrics: { styles, growth_minus_main_bull_probability: round(score, 2),
      sector_count: sectors.unique, sector_top_share: round(sectors.top_share, 4) },
    sources: entries.length ? ["gabriella_multi_benchmark_regime"] : [],
    support: Number.isFinite(score) && score > 12 ? ["growth_outperforming_main_proxy"] : [],
    contradict: Number.isFinite(score) && score < -12 ? ["main_outperforming_growth_proxy"] : [],
    missing: ["value_growth_index_pair", "dividend_technology_pair"], reason: entries.length ? null : "style_benchmarks_unavailable",
    times: timestamps(options)
  });
}

function speculationDimension(capital, retail, options) {
  const chase = retail.chasing.score;
  const leader = capital.leader_strength.score;
  const distribution = capital.distribution_pressure.score;
  const score = mean([leader, chase, distribution]);
  return evidenceDimension({
    key: "speculation_ecology", available: Number.isFinite(score), partial: true, score,
    confidence: capital.confidence, rawMetrics: {
      leader_strength: leader, relay_willingness: capital.relay_willingness.score,
      theme_concentration: capital.theme_concentration.score, theme_diffusion: capital.theme_diffusion.score,
      chase_score: chase, distribution_pressure: distribution, rotation_speed: capital.rotation_speed.score,
      failed_breakout_rate: capital.failed_breakout_rate.score
    },
    sources: ["gabriella_scan_top", "candidate_stage", "realtime_quote_overlay"],
    support: leader >= 65 ? ["leader_attention_strong"] : [],
    contradict: distribution >= 55 ? ["distribution_pressure_high"] : [],
    missing: ["board_height", "failed_breakout_history", "rotation_history"], times: timestamps(options)
  });
}

function classifyState(dimensions, marketRegime, coverage) {
  if (!coverage.sufficient) return "unknown";
  if (marketRegime?.overall?.regime === "high_vol_down" || marketRegime?.regime === "high_vol_down") return "panic_release";
  const speculation = dimensions.speculation_ecology;
  if ((speculation.raw_metrics.distribution_pressure ?? 0) >= 55) return "crowded_distribution";
  if ((speculation.raw_metrics.leader_strength ?? 0) >= 65 && (speculation.raw_metrics.relay_willingness ?? 0) >= 50) return "hot_money_expansion";
  if ((marketRegime?.overall?.regime || marketRegime?.regime) === "trending_up") return "institutional_trend";
  if ((marketRegime?.overall?.regime || marketRegime?.regime) === "sideways") return "mixed_noise";
  return "mixed_noise";
}

function buildMarketEcology(rows = [], options = {}) {
  const coverage = buildCoverage(rows, options);
  const retail = buildRetailSentiment(rows, coverage);
  const capital = buildSpeculativeCapital(rows, coverage);
  const dimensions = {
    macro_liquidity: macroDimension(options),
    market_breadth: breadthDimension(rows, coverage, options),
    flow_structure: flowDimension(rows, options),
    style_rotation: styleDimension(rows, options),
    speculation_ecology: speculationDimension(capital, retail, options)
  };
  const available = Object.values(dimensions).filter((item) => item.available);
  const confidence = available.length
    ? mean(available.map((item) => item.confidence).filter(Number.isFinite))
    : null;
  const directions = new Set(available.map((item) => item.direction).filter((value) => value !== "neutral" && value !== "unknown"));
  const conflicts = directions.has("bullish") && directions.has("bearish")
    ? ["bullish_and_bearish_dimensions_present"]
    : [];
  const state = classifyState(dimensions, options.market_regime, coverage);
  const missing = Object.values(dimensions).flatMap((item) => item.missing_fields.map((field) => `${item.key}:${field}`));
  const base = {
    schema: SCHEMA,
    mode: "shadow_observability",
    as_of: options.as_of || new Date().toISOString(),
    state,
    liquidity_regime: dimensions.macro_liquidity.direction,
    breadth_regime: dimensions.market_breadth.direction,
    flow_regime: dimensions.flow_structure.direction,
    style_regime: dimensions.style_rotation.direction,
    speculation_regime: dimensions.speculation_ecology.direction,
    risk_regime: (dimensions.speculation_ecology.score ?? 0) > 60 ? "crowding_rising" : "normal",
    confidence: round(confidence),
    dimensions,
    conflicts,
    missing_evidence: missing,
    coverage: { ...coverage, dimension_coverage: round(available.length / 5, 4) },
    retail_sentiment: retail,
    speculative_capital: capital,
    drivers: [coverage.sufficient ? `market_state:${state}` : "insufficient_scan_rows", ...conflicts],
    guard: {
      changes_scanner_score: false,
      included_in_alpha_or_backtest: false,
      changes_runtime_parameters: false,
      changes_paper_state: false,
      changes_human_ledger: false,
      autonomous_trading_allowed: false
    }
  };
  const hash = contentHash(base);
  return { ...base, snapshot_id: `eco-${hash.slice(0, 16)}`, snapshot_hash: hash };
}

function buildStrategyRouter(ecology = {}, options = {}) {
  const { buildAdmissionRegimeSelection, buildStrategyRouteDecision, registry } = require("../strategy_admission");
  const admission = buildAdmissionRegimeSelection(options.market_regime);
  const decision = buildStrategyRouteDecision(ecology, options.market_regime, options);
  return {
    schema: ROUTER_SCHEMA,
    mode: "shadow_research_router",
    ecology_state: ecology.state || "unknown",
    primary_style: decision.selected_strategy_id,
    research_priority: decision.eligible_strategy_ids,
    suppressed_styles: [...decision.suppressed_strategy_ids, ...decision.blocked_strategy_ids],
    executable_strategy_ids: registry.strategies.filter((row) => row.strategy_id !== "NO_TRADE").map((row) => row.strategy_id),
    research_only_concepts: registry.research_only_concepts,
    admission_regime_selection: admission,
    route_decision: decision,
    rationale: decision.risk_override.reasons,
    confidence: ecology.confidence ?? null,
    guard: {
      changes_runtime_parameters: false, changes_scanner_score: false, changes_backtest_strategy: false,
      changes_paper_state: false, changes_human_ledger: false, places_orders: false,
      shadow_only: true, human_confirmation_required: true
    }
  };
}

module.exports = {
  SCHEMA, ROUTER_SCHEMA, contentHash, evidenceDimension, buildCoverage,
  buildRetailSentiment, buildSpeculativeCapital, buildMarketEcology, buildStrategyRouter
};
