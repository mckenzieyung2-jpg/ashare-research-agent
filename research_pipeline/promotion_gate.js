/**
 * Promotion gate — orchestration policy on top of factor_acceptance_gate + RQS (blueprint §6.3).
 */
const config = require("../config.json");
const { isStableVerdict } = require("../research/robustness");
const { getExperiment } = require("./experiment_registry");
const { getHypothesis } = require("./hypothesis_registry");

function resolvePromotionConfig(overrides = {}) {
  const cfg = config.research_pipeline?.promotion_gate || {};
  const o = overrides.promotion_gate || overrides;
  return {
    min_research_quality_score: Number(
      o.min_research_quality_score ?? cfg.min_research_quality_score ?? 65
    ),
    min_samples: Number(o.min_samples ?? cfg.min_samples ?? 30),
    min_rank_ic_ir: Number(o.min_rank_ic_ir ?? cfg.min_rank_ic_ir ?? 0.15),
    reject_on_mock_data: (o.reject_on_mock_data ?? cfg.reject_on_mock_data) !== false,
    reject_on_degraded_data: (o.reject_on_degraded_data ?? cfg.reject_on_degraded_data) !== false,
    reject_unstable_robustness: (o.reject_unstable_robustness ?? cfg.reject_unstable_robustness) !== false,
    reject_severe_overfit: (o.reject_severe_overfit ?? cfg.reject_severe_overfit) !== false,
    require_regime_fit: (o.require_regime_fit ?? cfg.require_regime_fit) !== false,
    allow_soft_reject_promote: (o.allow_soft_reject_promote ?? cfg.allow_soft_reject_promote) === true,
    allow_missing_robustness: (o.allow_missing_robustness ?? cfg.allow_missing_robustness) === true
  };
}

function snapshotFlags(snapshot = {}) {
  return {
    is_mock: snapshot.is_mock === true,
    degraded: snapshot.degraded === true,
    mock_fallback_blocked: snapshot.mock_fallback_blocked === true
  };
}

function classifyOverfitWarning(warning) {
  if (!warning) return "none";
  if (warning === "ic_sign_flip_out_of_sample") return "severe";
  if (warning === "train_much_stronger_than_test_abs_ic") return "moderate";
  return "none";
}

function assessRegimeFit(hypothesis = {}, bundle = {}) {
  const scope = Array.isArray(hypothesis.regime_scope) ? hypothesis.regime_scope : [];
  if (!scope.length) return { fit: true, reason: "no_regime_scope_required" };
  const strat = bundle.regime_stratified || bundle.regime_dependency || null;
  if (!strat || !strat.buckets) return { fit: null, reason: "regime_stratified_missing" };
  const bucketMap = {
    trending_up: "bull",
    sideways: "sideways",
    high_vol_down: "high_vol_down"
  };
  const scopedBuckets = scope.map((r) => bucketMap[r] || r);
  let bestRankIc = null;
  for (const key of scopedBuckets) {
    const b = strat.buckets[key];
    if (b && b.rank_ic != null && Number.isFinite(b.rank_ic)) {
      const abs = Math.abs(b.rank_ic);
      if (bestRankIc == null || abs > bestRankIc) bestRankIc = abs;
    }
  }
  if (bestRankIc == null) return { fit: null, reason: "regime_buckets_empty" };
  return {
    fit: bestRankIc >= 0.01,
    best_rank_ic_in_scope: bestRankIc,
    regime_scope: scope
  };
}

function explainSampleAdequacy(dimensions, cfg) {
  const sa = dimensions.sample_adequacy || {};
  const size = sa.sample_size ?? 0;
  const min = cfg.min_samples;
  if (sa.adequate) {
    return `sample_size=${size} >= min_samples=${min}`;
  }
  return `sample_size=${size} < min_samples=${min} (insufficient)`;
}

function explainRegimeFit(regimeFit, hypothesis = {}) {
  const scope = Array.isArray(hypothesis.regime_scope) ? hypothesis.regime_scope : [];
  if (!scope.length) return "no regime_scope required";
  const fit = regimeFit?.fit;
  const best = regimeFit?.best_rank_ic_in_scope;
  const buckets = scope.join(",");
  if (fit === true) return `regime fit in scope [${buckets}], best_rank_ic=${best}`;
  if (fit === false) return `regime unfit in scope [${buckets}], best_rank_ic=${best}`;
  return `regime fit unknown in scope [${buckets}] (${regimeFit?.reason || "missing data"})`;
}

function median(values) {
  const nums = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!nums.length) return null;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 ? nums[mid] : Number(((nums[mid - 1] + nums[mid]) / 2).toFixed(4));
}

function buildCrossSectionEvidenceFromResults(perSymbolResults = [], hypothesis = {}, cfg = {}) {
  const promoCfg = resolvePromotionConfig(cfg);
  const symbolCount = perSymbolResults.length;
  const scores = perSymbolResults
    .map((p) => p.research_quality_score)
    .filter((v) => Number.isFinite(v));

  let accepted = 0;
  let hard = 0;
  let soft = 0;
  const gate_distribution = { hard: 0, soft: 0, accepted: 0 };
  const regime_fit_distribution = { fit: 0, unfit: 0, unknown: 0, symbols_unfit: [] };
  const rolling_ic_distribution = { below_threshold: 0, stable_ir: 0, min_ir: null, median_ir: null };
  const robustness_distribution = { stable: 0, unstable: 0, missing: 0, verdicts: {} };
  const overfit_distribution = { severe: 0, moderate: 0, none: 0 };
  const sample_adequacy_distribution = { adequate: 0, insufficient: 0, min_sample_size: null };
  const worst_symbols = { hard_reject: [], low_rqs: [], regime_unfit: [] };

  const irValues = [];

  for (const row of perSymbolResults) {
    const g = row.gate || {};
    const bundle = row.bundle || {};
    const dims = collectEvidenceDimensions({
      gate: g,
      bundle,
      hypothesis,
      research_quality_score: row.research_quality_score,
      min_samples: promoCfg.min_samples
    });

    if (g.accepted) {
      accepted += 1;
      gate_distribution.accepted += 1;
    }
    if (g.hard_reject) {
      hard += 1;
      gate_distribution.hard += 1;
      worst_symbols.hard_reject.push(row.symbol);
    }
    if (g.soft_reject) {
      soft += 1;
      gate_distribution.soft += 1;
    }

    const rf = dims.regime_fit;
    if (rf.fit === true) regime_fit_distribution.fit += 1;
    else if (rf.fit === false) {
      regime_fit_distribution.unfit += 1;
      regime_fit_distribution.symbols_unfit.push(row.symbol);
      worst_symbols.regime_unfit.push(row.symbol);
    } else regime_fit_distribution.unknown += 1;

    const ir = dims.rolling_ic.rank_ic_ir;
    if (Number.isFinite(ir)) {
      irValues.push(Math.abs(ir));
      if (Math.abs(ir) >= promoCfg.min_rank_ic_ir) rolling_ic_distribution.stable_ir += 1;
      else rolling_ic_distribution.below_threshold += 1;
    }

    const rob = dims.robustness;
    if (!rob.usable || rob.verdict == null) {
      robustness_distribution.missing += 1;
    } else if (rob.stable) {
      robustness_distribution.stable += 1;
    } else {
      robustness_distribution.unstable += 1;
    }
    if (rob.verdict) {
      robustness_distribution.verdicts[rob.verdict] =
        (robustness_distribution.verdicts[rob.verdict] || 0) + 1;
    }

    const severity = classifyOverfitWarning(dims.overfit.warning);
    overfit_distribution[severity] += 1;

    if (dims.sample_adequacy.adequate) sample_adequacy_distribution.adequate += 1;
    else sample_adequacy_distribution.insufficient += 1;

    const ss = dims.sample_adequacy.sample_size;
    if (Number.isFinite(ss)) {
      if (sample_adequacy_distribution.min_sample_size == null || ss < sample_adequacy_distribution.min_sample_size) {
        sample_adequacy_distribution.min_sample_size = ss;
      }
    }

    if (
      Number.isFinite(row.research_quality_score) &&
      row.research_quality_score < promoCfg.min_research_quality_score
    ) {
      worst_symbols.low_rqs.push(row.symbol);
    }
  }

  if (irValues.length) {
    rolling_ic_distribution.min_ir = Math.min(...irValues);
    rolling_ic_distribution.median_ir = median(irValues);
  }

  const pass_rate = symbolCount > 0 ? Number((accepted / symbolCount).toFixed(4)) : 0;

  return {
    symbol_count: symbolCount,
    pass_rate,
    gate_distribution: {
      ...gate_distribution,
      hard_pct: symbolCount ? Number((gate_distribution.hard / symbolCount).toFixed(4)) : 0,
      soft_pct: symbolCount ? Number((gate_distribution.soft / symbolCount).toFixed(4)) : 0,
      accepted_pct: pass_rate
    },
    research_quality_score: {
      mean: scores.length
        ? Number((scores.reduce((a, b) => a + b, 0) / scores.length).toFixed(2))
        : null,
      min: scores.length ? Math.min(...scores) : null,
      max: scores.length ? Math.max(...scores) : null,
      median: median(scores),
      by_symbol: perSymbolResults.map((p) => ({
        symbol: p.symbol,
        score: p.research_quality_score ?? null
      }))
    },
    regime_fit_distribution,
    rolling_ic_distribution,
    robustness_distribution,
    overfit_distribution,
    sample_adequacy_distribution,
    worst_symbols,
    accepted_count: accepted,
    hard_reject_count: hard,
    soft_reject_count: soft
  };
}

function buildBatchRiskOverview(crossSection = {}, perSymbolResults = []) {
  const parts = [];
  const cs = crossSection;
  if (cs.hard_reject_count > 0) {
    parts.push(`${cs.hard_reject_count}/${cs.symbol_count} symbols hard_reject`);
  }
  if (cs.soft_reject_count > 0) {
    parts.push(`${cs.soft_reject_count}/${cs.symbol_count} symbols soft_reject`);
  }
  if (cs.overfit_distribution?.severe > 0) {
    parts.push(`severe overfit on ${cs.overfit_distribution.severe} symbol(s)`);
  }
  if (cs.regime_fit_distribution?.symbols_unfit?.length) {
    parts.push(`regime unfit on ${cs.regime_fit_distribution.symbols_unfit.join(", ")}`);
  }
  if (cs.robustness_distribution?.unstable > 0) {
    parts.push(`robustness unstable on ${cs.robustness_distribution.unstable} symbol(s)`);
  }
  if (cs.pass_rate != null && cs.pass_rate < 1 && cs.hard_reject_count === 0) {
    parts.push(`pass_rate=${cs.pass_rate} (< 1.0)`);
  }
  if (!parts.length) {
    const failed = perSymbolResults.filter((p) => p.ok === false).length;
    if (failed > 0) parts.push(`${failed} symbol run failure(s)`);
  }
  return parts.length ? parts.join("; ") : "no major batch risks detected";
}

function collectEvidenceDimensions(input = {}) {
  const gate = input.gate || input.factor_acceptance || {};
  const bundle = input.bundle || {};
  const diag = bundle.factor_diagnostics || input.sample_adequacy || {};
  const rolling = bundle.rolling_ic || input.ic_stability || null;
  const robustness = bundle.robustness || null;
  const overfit = bundle.overfit || input.train_test_divergence || null;
  const hypothesis = input.hypothesis || {};
  const snapshot = input.snapshot || input.dataset_snapshot || {};
  const flags = snapshotFlags(snapshot);
  const rqs =
    typeof input.rqs === "number"
      ? input.rqs
      : Number(input.research_quality_score?.score ?? input.research_quality_score ?? NaN);

  const sampleSize = Number(diag.sample_size ?? input.sample_adequacy?.sample_size ?? 0);
  const rankIcIr = rolling?.rank_ic_ir ?? rolling?.ic_ir ?? null;
  const regimeFit = assessRegimeFit(hypothesis, bundle);
  const overfitSeverity = classifyOverfitWarning(overfit?.warning ?? null);

  const dimensions = {
    gate: {
      accepted: gate.accepted === true,
      hard_reject: gate.hard_reject === true,
      soft_reject: gate.soft_reject === true,
      confidence_level: gate.confidence_level ?? null,
      hard_rejection_reasons: gate.hard_rejection_reasons || gate.rejection_reasons || [],
      soft_reject_reasons: gate.soft_reject_reasons || []
    },
    research_quality_score: Number.isFinite(rqs) ? rqs : null,
    sample_adequacy: {
      sample_size: sampleSize,
      adequate: sampleSize > 0 && sampleSize >= Number(input.min_samples ?? 30)
    },
    rolling_ic: {
      usable: rolling?.usable === true,
      rank_ic_ir: rankIcIr
    },
    robustness: {
      usable: robustness?.usable === true,
      verdict: robustness?.verdict ?? null,
      stable: robustness?.usable ? isStableVerdict(robustness.verdict) : null
    },
    overfit: {
      usable: overfit?.usable === true,
      warning: overfit?.warning ?? null,
      severity: overfitSeverity
    },
    regime_fit: regimeFit,
    snapshot_flags: flags
  };

  dimensions.sample_adequacy.explanation = explainSampleAdequacy(dimensions, {
    min_samples: input.min_samples ?? 30
  });
  dimensions.regime_fit.explanation = explainRegimeFit(regimeFit, hypothesis);

  return dimensions;
}

function buildSingleRationale(decision, blocking_risks, required_checks, dimensions, cfg) {
  const parts = [];
  const rqs = dimensions.research_quality_score;

  if (decision === "promote") {
    parts.push(
      `Promotion approved: RQS ${rqs} >= ${cfg.min_research_quality_score}, gate accepted without hard block.`
    );
    if (dimensions.rolling_ic.usable && Number.isFinite(dimensions.rolling_ic.rank_ic_ir)) {
      parts.push(`rolling rank_ic_ir=${dimensions.rolling_ic.rank_ic_ir}.`);
    }
  } else if (decision === "hold") {
    parts.push("Promotion on hold pending additional checks.");
    if (dimensions.overfit.severity === "moderate") {
      parts.push(`Moderate overfit warning: ${dimensions.overfit.warning}.`);
    }
    if (dimensions.regime_fit.fit === null) {
      parts.push(dimensions.regime_fit.explanation || "collect_regime_stratified_data.");
    } else if (dimensions.regime_fit.fit === false) {
      parts.push(dimensions.regime_fit.explanation);
    }
    if (required_checks.length) parts.push(`Required: ${required_checks.slice(0, 4).join("; ")}.`);
  } else {
    parts.push("Promotion rejected.");
    if (blocking_risks.length) parts.push(`Blocking: ${blocking_risks.slice(0, 4).join("; ")}.`);
    if (dimensions.overfit.severity === "severe") {
      parts.push(`Severe overfit: ${dimensions.overfit.warning}.`);
    }
  }

  parts.push(dimensions.sample_adequacy.explanation);
  return parts.join(" ");
}

function buildBatchRationale(decision, blocking_risks, required_checks, crossSection, cfg, batchRiskOverview) {
  const parts = [];
  const cs = crossSection;
  const meanRqs = cs.research_quality_score?.mean;

  parts.push(
    `Batch evaluation across ${cs.symbol_count} symbols: pass_rate=${cs.pass_rate}, mean RQS=${meanRqs}.`
  );

  if (decision === "promote") {
    parts.push("All symbols passed without hard/soft blocks; batch promotion approved.");
  } else if (decision === "hold") {
    parts.push("Batch promotion on hold.");
    if (required_checks.length) parts.push(`Required: ${required_checks.slice(0, 4).join("; ")}.`);
  } else {
    parts.push("Batch promotion rejected.");
    if (blocking_risks.length) parts.push(`Blocking: ${blocking_risks.slice(0, 4).join("; ")}.`);
  }

  if (batchRiskOverview) parts.push(`Risk overview: ${batchRiskOverview}.`);
  return parts.join(" ");
}

function buildRationale(decision, blocking_risks, required_checks, dimensions, cfg) {
  return buildSingleRationale(decision, blocking_risks, required_checks, dimensions, cfg);
}

function evaluatePromotion(input = {}, options = {}) {
  const cfg = resolvePromotionConfig(options);
  const hypothesis = input.hypothesis || {};
  const snapshot = input.snapshot || input.dataset_snapshot || {};
  const aggregate = input.aggregate_summary || input.promotion_evidence?.aggregate || null;
  const batchMode = Boolean(aggregate && aggregate.symbol_count > 1);

  if (batchMode) {
    return evaluateBatchPromotion(input, options);
  }

  const gate = input.gate || input.factor_acceptance || {};
  const bundle = input.bundle || {};
  const dimensions = collectEvidenceDimensions({ ...input, hypothesis, min_samples: cfg.min_samples });
  const blocking_risks = [];
  const required_checks = [];
  const flags = dimensions.snapshot_flags;

  if (cfg.reject_on_mock_data && flags.is_mock) blocking_risks.push("mock_data_in_snapshot");
  if (cfg.reject_on_degraded_data && flags.degraded) blocking_risks.push("degraded_data_in_snapshot");
  if (flags.mock_fallback_blocked) blocking_risks.push("mock_fallback_blocked");
  if (dimensions.gate.hard_reject) {
    blocking_risks.push(...dimensions.gate.hard_rejection_reasons);
    if (!dimensions.gate.hard_rejection_reasons.length) blocking_risks.push("hard_reject");
  }
  if (!dimensions.sample_adequacy.adequate) {
    blocking_risks.push(`insufficient_samples:${dimensions.sample_adequacy.sample_size}<${cfg.min_samples}`);
  }
  if (
    cfg.reject_unstable_robustness &&
    dimensions.robustness.usable &&
    dimensions.robustness.stable === false
  ) {
    blocking_risks.push(`robustness_unstable:${dimensions.robustness.verdict}`);
  }
  if (cfg.reject_severe_overfit && dimensions.overfit.severity === "severe") {
    blocking_risks.push(`severe_overfit:${dimensions.overfit.warning}`);
  }

  const rqs = dimensions.research_quality_score;
  let decision = "reject";
  let next_stage = null;

  const marginalIr =
    dimensions.rolling_ic.usable &&
    Number.isFinite(dimensions.rolling_ic.rank_ic_ir) &&
    Math.abs(dimensions.rolling_ic.rank_ic_ir) >= cfg.min_rank_ic_ir * 0.8 &&
    Math.abs(dimensions.rolling_ic.rank_ic_ir) < cfg.min_rank_ic_ir;

  if (blocking_risks.length > 0) {
    decision = "reject";
  } else if (
    dimensions.gate.accepted === true &&
    !dimensions.gate.soft_reject &&
    Number.isFinite(rqs) &&
    rqs >= cfg.min_research_quality_score
  ) {
    if (dimensions.overfit.severity === "moderate") {
      decision = "hold";
      required_checks.push(`resolve_moderate_overfit:${dimensions.overfit.warning}`);
    } else if (cfg.require_regime_fit && dimensions.regime_fit.fit === false) {
      decision = "hold";
      required_checks.push("improve_regime_scope_fit");
    } else if (cfg.require_regime_fit && dimensions.regime_fit.fit === null) {
      decision = "hold";
      required_checks.push("collect_regime_stratified_data");
    } else if (marginalIr) {
      decision = "hold";
      required_checks.push(`raise_rank_ic_ir_above_${cfg.min_rank_ic_ir}`);
    } else if (
      dimensions.rolling_ic.usable &&
      Number.isFinite(dimensions.rolling_ic.rank_ic_ir) &&
      Math.abs(dimensions.rolling_ic.rank_ic_ir) < cfg.min_rank_ic_ir
    ) {
      decision = "hold";
      required_checks.push(`raise_rank_ic_ir_above_${cfg.min_rank_ic_ir}`);
    } else {
      decision = "promote";
      next_stage = "candidate";
    }
  } else if (dimensions.gate.accepted === true) {
    if (dimensions.overfit.severity === "moderate") {
      decision = "hold";
      required_checks.push(`resolve_moderate_overfit:${dimensions.overfit.warning}`);
    } else if (
      cfg.allow_soft_reject_promote &&
      Number.isFinite(rqs) &&
      rqs >= cfg.min_research_quality_score - 5 &&
      !blocking_risks.length
    ) {
      decision = "promote";
      next_stage = "candidate";
      required_checks.push("soft_reject_override_allowed");
    } else {
      decision = "hold";
      if (dimensions.gate.soft_reject) required_checks.push("resolve_soft_reject_reasons");
      if (Number.isFinite(rqs) && rqs < cfg.min_research_quality_score) {
        required_checks.push(`raise_research_quality_score_above_${cfg.min_research_quality_score}`);
      }
      if (dimensions.regime_fit.fit === false) required_checks.push("improve_regime_scope_fit");
      if (dimensions.regime_fit.fit === null) required_checks.push("collect_regime_stratified_data");
    }
  } else {
    decision = "reject";
    if (!dimensions.gate.accepted) blocking_risks.push("factor_acceptance_not_passed");
  }

  const evidence_summary = dimensions;
  const rationale = buildSingleRationale(decision, blocking_risks, required_checks, dimensions, cfg);

  return {
    decision,
    next_stage,
    blocking_risks,
    required_checks,
    gating_result: {
      ...dimensions,
      min_research_quality_score: cfg.min_research_quality_score,
      batch_mode: false
    },
    rationale,
    evidence_summary
  };
}

function evaluateBatchPromotion(input = {}, options = {}) {
  const cfg = resolvePromotionConfig(options);
  const hypothesis = input.hypothesis || {};
  const perSymbol = input.per_symbol_results || input.promotion_evidence?.per_symbol || [];
  const snapshot = input.snapshot || input.dataset_snapshot || {};
  const aggregate = input.aggregate_summary || {};

  const crossSection =
    input.cross_section_evidence ||
    buildCrossSectionEvidenceFromResults(perSymbol, hypothesis, { promotion_gate: cfg });

  const blocking_risks = [];
  const required_checks = [];
  const flags = snapshotFlags(snapshot);
  const batchRiskOverview = buildBatchRiskOverview(crossSection, perSymbol);

  if (aggregate.failed > 0) {
    blocking_risks.push(`symbol_failures:${aggregate.failed}`);
  }
  if (crossSection.hard_reject_count > 0) {
    blocking_risks.push(`hard_reject_symbols:${crossSection.hard_reject_count}`);
  }
  if (cfg.reject_on_mock_data && flags.is_mock) blocking_risks.push("mock_data_in_snapshot");
  if (cfg.reject_on_degraded_data && flags.degraded) blocking_risks.push("degraded_data_in_snapshot");
  if (
    cfg.reject_unstable_robustness &&
    crossSection.robustness_distribution.unstable > 0
  ) {
    blocking_risks.push(`robustness_unstable:${crossSection.robustness_distribution.unstable}`);
  }
  if (cfg.reject_severe_overfit && crossSection.overfit_distribution.severe > 0) {
    blocking_risks.push(`severe_overfit_symbols:${crossSection.overfit_distribution.severe}`);
  }

  const meanRqs = crossSection.research_quality_score?.mean ?? aggregate.research_quality_score?.mean;
  const passRate = crossSection.pass_rate ?? (aggregate.symbol_count
    ? aggregate.accepted_count / aggregate.symbol_count
    : 0);

  let decision = "reject";
  let next_stage = null;

  const allRobustnessOk =
    crossSection.robustness_distribution.unstable === 0 &&
    (crossSection.robustness_distribution.missing === 0 || cfg.allow_missing_robustness);

  if (blocking_risks.length > 0) {
    decision = "reject";
  } else if (
    passRate === 1 &&
    crossSection.hard_reject_count === 0 &&
    (crossSection.soft_reject_count || 0) === 0 &&
    Number.isFinite(meanRqs) &&
    meanRqs >= cfg.min_research_quality_score &&
    crossSection.overfit_distribution.severe === 0 &&
    crossSection.regime_fit_distribution.unfit === 0 &&
    allRobustnessOk
  ) {
    decision = "promote";
    next_stage = "candidate";
  } else if (crossSection.hard_reject_count === 0 && aggregate.failed === 0) {
    decision = "hold";
    if ((crossSection.soft_reject_count || 0) > 0) {
      required_checks.push("resolve_soft_reject_on_some_symbols");
    }
    if (passRate < 1) required_checks.push(`raise_batch_pass_rate_above_1.0_current_${passRate}`);
    if (Number.isFinite(meanRqs) && meanRqs < cfg.min_research_quality_score) {
      required_checks.push(`raise_batch_mean_rqs_above_${cfg.min_research_quality_score}`);
    }
    if (crossSection.regime_fit_distribution.unfit > 0) {
      required_checks.push("improve_regime_scope_fit_on_unfit_symbols");
    }
    if (crossSection.rolling_ic_distribution.below_threshold > 0) {
      required_checks.push(`raise_batch_rank_ic_ir_above_${cfg.min_rank_ic_ir}`);
    }
    if (crossSection.overfit_distribution.moderate > 0) {
      required_checks.push("resolve_moderate_overfit_on_some_symbols");
    }
  } else {
    decision = "reject";
    if (crossSection.hard_reject_count > 0) blocking_risks.push("batch_hard_reject_present");
  }

  const evidence_summary = {
    batch_mode: true,
    aggregate_summary: aggregate,
    cross_section: crossSection,
    batch_risk_overview: batchRiskOverview,
    per_symbol_decisions: perSymbol.map((p) => ({
      symbol: p.symbol,
      decision: p.symbol_promotion?.decision || null,
      research_quality_score: p.research_quality_score
    })),
    snapshot_flags: flags
  };

  const rationale = buildBatchRationale(
    decision,
    blocking_risks,
    required_checks,
    crossSection,
    cfg,
    batchRiskOverview
  );

  return {
    decision,
    next_stage,
    blocking_risks,
    required_checks,
    gating_result: {
      batch_mode: true,
      aggregate_summary: aggregate,
      cross_section: crossSection,
      min_research_quality_score: cfg.min_research_quality_score
    },
    rationale,
    evidence_summary
  };
}

function promoteHypothesis(hypothesisId, experimentId, options = {}) {
  const hypothesis = getHypothesis(hypothesisId, options);
  if (!hypothesis) throw new Error(`hypothesis not found: ${hypothesisId}`);

  const experiment = getExperiment(experimentId, options);
  if (!experiment) throw new Error(`experiment not found: ${experimentId}`);
  if (experiment.hypothesis_id !== hypothesisId) {
    throw new Error(`experiment ${experimentId} does not belong to hypothesis ${hypothesisId}`);
  }
  if (experiment.status !== "completed") {
    throw new Error(`experiment ${experimentId} is not completed (status=${experiment.status})`);
  }

  const stored = experiment.promotion_decision || {};
  if (stored.decision !== "promote") {
    throw new Error(
      `promotion blocked: experiment decision is "${stored.decision || "unknown"}", not "promote"`
    );
  }
  const replayed = replayPromotionDecision(experiment, hypothesis, options);
  if (replayed.decision !== "promote") {
    throw new Error(
      `promotion blocked: live gate replay is "${replayed.decision}", stored decision was "${stored.decision || "unknown"}"`
    );
  }

  const targetStatus = replayed.next_stage || stored.next_stage || "candidate";
  const { transitionHypothesis } = require("./lifecycle_manager");
  const result = transitionHypothesis(
    hypothesisId,
    targetStatus,
    { type: "promotion", experiment_id: experimentId, replayed_decision: replayed.decision },
    options
  );
  return {
    hypothesis_id: hypothesisId,
    experiment_id: experimentId,
    previous_status: result.previous_status,
    status: result.status,
    promotion_decision: replayed,
    lifecycle_event: result.event
  };
}

function replayPromotionDecision(experiment, hypothesis, options = {}) {
  const evidence = experiment.promotion_evidence || {};
  let snapshot = evidence.snapshot || experiment.snapshot || null;
  if (!snapshot && experiment.dataset_snapshot_id) {
    try {
      const { getDatasetSnapshot } = require("./dataset_snapshot");
      snapshot = getDatasetSnapshot(experiment.dataset_snapshot_id, options) || null;
    } catch (_) {
      snapshot = null;
    }
  }
  const gate =
    evidence.gate ||
    experiment.validation_results?.gate ||
    experiment.per_symbol_results?.[0]?.gate_summary ||
    null;
  const bundle = evidence.bundle || experiment.bundle || null;
  const hasBatch = Boolean(
    experiment.aggregate_summary?.symbol_count > 1 || evidence.aggregate?.symbol_count > 1
  );
  const hasSingleEvidence = Boolean(gate || bundle || Number.isFinite(Number(experiment.research_quality_score)));
  if (!hasBatch && !hasSingleEvidence) {
    throw new Error("promotion blocked: stored decision cannot be re-evaluated (missing evidence)");
  }

  return evaluatePromotion(
    {
      hypothesis,
      snapshot: snapshot || {},
      gate,
      bundle,
      research_quality_score: experiment.research_quality_score,
      aggregate_summary: experiment.aggregate_summary || evidence.aggregate || null,
      cross_section_evidence: evidence.cross_section || experiment.validation_results?.cross_section_summary,
      per_symbol_results: experiment.per_symbol_results || evidence.per_symbol,
      promotion_evidence: evidence
    },
    options
  );
}

module.exports = {
  resolvePromotionConfig,
  collectEvidenceDimensions,
  evaluatePromotion,
  evaluateBatchPromotion,
  promoteHypothesis,
  replayPromotionDecision,
  snapshotFlags,
  assessRegimeFit,
  classifyOverfitWarning,
  buildCrossSectionEvidenceFromResults,
  buildBatchRiskOverview
};
