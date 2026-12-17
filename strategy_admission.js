const registry = require("./strategy_admission_registry.json");
const { resolveParameterSet } = require("./parameter_registry");

const ELIGIBILITY_SCHEMA = "strategy_regime_eligibility.v1";
const ROUTER_SCHEMA = "strategy_admission_router.v1";

function normalizedRegimeInput(input) {
  const resolved = input?.overall || input || {};
  if (typeof resolved === "string") return { regime: resolved };
  return resolved && typeof resolved === "object" ? resolved : {};
}

function dominantProbability(regime) {
  const entries = [
    ["trending_up", Number(regime.bull_prob)],
    ["sideways", Number(regime.sideways_prob)],
    ["high_vol_down", Number(regime.high_vol_prob)]
  ];
  if (!entries.every(([, value]) => Number.isFinite(value))) return null;
  return entries.sort((a, b) => b[1] - a[1])[0];
}

function resolveRegimeEvidence(input, options = {}) {
  const regime = normalizedRegimeInput(input);
  const label = String(regime.regime || "unknown");
  const allowed = registry.market_regime_policy.allowed_regimes;
  const minimumProbability = Number(
    options.minimum_dominant_probability ?? registry.market_regime_policy.minimum_dominant_probability
  );
  const dominant = dominantProbability(regime);

  if (!allowed.includes(label)) {
    return {
      available: false,
      regime: "unknown",
      evidence_status: "UNAVAILABLE",
      dominant_probability: dominant?.[1] ?? null,
      reason: "market_regime_unknown"
    };
  }
  if (dominant && dominant[1] < minimumProbability) {
    return {
      available: false,
      regime: label,
      evidence_status: "UNAVAILABLE",
      dominant_probability: dominant[1],
      dominant_regime: dominant[0],
      reason: "market_regime_probability_ambiguous"
    };
  }
  return {
    available: true,
    regime: label,
    evidence_status: dominant ? "PROBABILISTIC" : "DETERMINISTIC_LABEL",
    dominant_probability: dominant?.[1] ?? null,
    dominant_regime: dominant?.[0] ?? label,
    reason: dominant ? "market_regime_probability_sufficient" : "market_regime_label_available"
  };
}

function findStrategyProfile(strategyId) {
  return registry.strategies.find((row) => row.strategy_id === strategyId) || null;
}

function executableStrategyIds() {
  return registry.strategies
    .filter((row) => row.strategy_id !== "NO_TRADE" && row.maturity_status !== "research_only")
    .map((row) => row.strategy_id);
}

function resolveValidatedParameterEvidence(strategyId, options = {}) {
  if (strategyId === "NO_TRADE") {
    return { available: true, parameter_set_id: null, parameter_hash: null, status: "system_guard" };
  }
  try {
    const provenance = resolveParameterSet({ strategy: strategyId, regime: options.regime }).provenance || {};
    return {
      available: provenance.parameter_set_status === "validated",
      parameter_set_id: provenance.parameter_set_id ?? null,
      parameter_hash: provenance.parameter_hash ?? null,
      status: provenance.parameter_set_status || "unknown",
      resolution: provenance.resolution || null
    };
  } catch (error) {
    return { available: false, parameter_set_id: null, parameter_hash: null, status: "unavailable", reason: error.message };
  }
}

function evaluateStrategyRegimeEligibility(strategyId, marketRegime, options = {}) {
  const profile = findStrategyProfile(strategyId);
  if (!profile) throw new Error(`Strategy is not registered for admission: ${strategyId}`);
  const evidence = resolveRegimeEvidence(marketRegime, options);
  const base = {
    schema: ELIGIBILITY_SCHEMA,
    strategy_id: strategyId,
    family: profile.strategy_family || profile.family,
    maturity_status: profile.maturity_status,
    regime: evidence.regime,
    regime_evidence: evidence,
    exit_evaluation_enabled: true,
    autonomous_execution_allowed: false
  };

  if (!evidence.available) {
    return {
      ...base,
      selection_status: "UNAVAILABLE",
      new_entry_eligible: null,
      reason_codes: [evidence.reason]
    };
  }
  if (profile.blocked_new_entry_regimes.includes(evidence.regime)) {
    return {
      ...base,
      selection_status: "BLOCKED",
      new_entry_eligible: false,
      reason_codes: ["new_entry_blocked_for_regime", "exit_evaluation_remains_enabled"]
    };
  }
  if (profile.preferred_regimes.includes(evidence.regime)) {
    return {
      ...base,
      selection_status: "PREFERRED",
      new_entry_eligible: true,
      reason_codes: ["strategy_preferred_for_regime"]
    };
  }
  if (profile.eligible_regimes.includes(evidence.regime)) {
    return {
      ...base,
      selection_status: "ELIGIBLE",
      new_entry_eligible: true,
      reason_codes: ["strategy_allowed_but_not_preferred_for_regime"]
    };
  }
  return {
    ...base,
    selection_status: "SUPPRESSED",
    new_entry_eligible: false,
    reason_codes: ["strategy_style_mismatch_for_regime"]
  };
}

function buildAdmissionRegimeSelection(marketRegime, options = {}) {
  const strategyIds = options.strategy_ids || executableStrategyIds();
  const evaluations = strategyIds.map((strategyId) =>
    evaluateStrategyRegimeEligibility(strategyId, marketRegime, options)
  );
  const idsFor = (status) => evaluations
    .filter((row) => row.selection_status === status)
    .map((row) => row.strategy_id);
  const evidence = resolveRegimeEvidence(marketRegime, options);
  return {
    schema: ROUTER_SCHEMA,
    mode: "admission_research_only",
    regime_evidence: evidence,
    preferred_strategy_ids: idsFor("PREFERRED"),
    eligible_strategy_ids: idsFor("ELIGIBLE"),
    suppressed_strategy_ids: idsFor("SUPPRESSED"),
    blocked_strategy_ids: idsFor("BLOCKED"),
    unavailable_strategy_ids: idsFor("UNAVAILABLE"),
    evaluations,
    validation_requirements: {
      fixed_strategy_control_required: true,
      oos_router_comparison_required: true,
      router_selection_is_not_alpha_proof: true
    },
    guard: {
      changes_backtest_strategy_automatically: false,
      changes_runtime_parameters: false,
      changes_scanner_score: false,
      places_orders: false,
      human_confirmation_required: true
    }
  };
}

function buildStrategyRouteDecision(ecology = {}, marketRegime = {}, options = {}) {
  const policy = registry.market_regime_policy;
  const selection = buildAdmissionRegimeSelection(marketRegime, options);
  const dimensions = ecology.dimensions || {};
  const conflicts = Array.isArray(ecology.conflicts) ? ecology.conflicts : [];
  const confidence = Number(ecology.confidence);
  const regime = selection.regime_evidence.regime;
  let policyState = "mixed_or_conflicted";
  const reasons = [];

  if (!selection.regime_evidence.available || !Number.isFinite(confidence) || confidence < policy.minimum_ecology_confidence) {
    policyState = "risk_off";
    reasons.push(!selection.regime_evidence.available ? selection.regime_evidence.reason : "ecology_confidence_below_minimum");
  } else if (regime === "high_vol_down" || dimensions.macro_liquidity?.direction === "bearish") {
    policyState = "risk_off";
    reasons.push(regime === "high_vol_down" ? "high_vol_down_blocks_new_entries" : "macro_liquidity_bearish");
  } else if (conflicts.length) {
    reasons.push("ecology_evidence_conflicted");
  } else if (regime === "trending_up" && dimensions.market_breadth?.direction !== "bearish") {
    policyState = (dimensions.speculation_ecology?.score ?? 0) > 60 ? "crowding_rising" : "trend_expansion";
  } else if (regime === "sideways") {
    policyState = "sideways_balanced";
  }

  const ordered = policy.routes[policyState] || ["NO_TRADE"];
  const permitted = new Set([...selection.preferred_strategy_ids, ...selection.eligible_strategy_ids]);
  const candidate = ordered.find((id) => id !== "NO_TRADE" && permitted.has(id)) || null;
  const finalStrategy = policyState === "risk_off" ? "NO_TRADE" : (candidate || "NO_TRADE");
  if (!candidate && finalStrategy === "NO_TRADE" && !reasons.length) reasons.push("no_registered_strategy_eligible");
  const profile = findStrategyProfile(finalStrategy);
  const parameterSet = resolveValidatedParameterEvidence(finalStrategy, { regime });
  const parameterGatePassed = finalStrategy === "NO_TRADE" || parameterSet.available === true;
  if (finalStrategy !== "NO_TRADE" && !parameterGatePassed) {
    reasons.push("validated_parameter_set_unavailable");
  }
  const routeSeed = JSON.stringify({ snapshot: ecology.snapshot_hash || null, policy: policy.version, finalStrategy, parameterSet });
  const decisionId = require("crypto").createHash("sha256").update(routeSeed).digest("hex");

  return {
    schema: "strategy_route_decision.v1",
    decision_id: decisionId,
    created_at: ecology.as_of || new Date().toISOString(),
    ecology_snapshot_id: ecology.snapshot_id || null,
    ecology_snapshot_hash: ecology.snapshot_hash || null,
    regime_policy_version: policy.version,
    policy_state: policyState,
    eligible_strategy_ids: [...selection.preferred_strategy_ids, ...selection.eligible_strategy_ids],
    preferred_strategy_ids: selection.preferred_strategy_ids,
    suppressed_strategy_ids: selection.suppressed_strategy_ids,
    blocked_strategy_ids: selection.blocked_strategy_ids,
    excluded_strategies: selection.evaluations
      .filter((row) => row.new_entry_eligible !== true)
      .map((row) => ({ strategy_id: row.strategy_id, status: row.selection_status, reasons: row.reason_codes })),
    selected_strategy_id: finalStrategy,
    candidate_strategy_id: candidate,
    parameter_set: parameterSet,
    risk_override: {
      new_entries_allowed: finalStrategy !== "NO_TRADE" && parameterGatePassed,
      position_cap: finalStrategy !== "NO_TRADE" && parameterGatePassed
        ? (profile?.risk_limits?.position_cap ?? 0)
        : 0,
      chase_allowed: profile?.risk_limits?.chase_allowed === true,
      parameter_gate_passed: parameterGatePassed,
      reasons
    },
    conflicts,
    missing_evidence: ecology.missing_evidence || [],
    confidence: Number.isFinite(confidence) ? confidence : null,
    shadow_only: true,
    autonomous_execution_allowed: false,
    human_confirmation_required: true
  };
}

module.exports = {
  ELIGIBILITY_SCHEMA,
  ROUTER_SCHEMA,
  registry,
  executableStrategyIds,
  resolveValidatedParameterEvidence,
  resolveRegimeEvidence,
  evaluateStrategyRegimeEligibility,
  buildAdmissionRegimeSelection,
  buildStrategyRouteDecision
};
