const crypto = require("crypto");

const SYMBOL_RE = /^\d{6}\.(SH|SZ)$/;

function normalizeSymbol(value) {
  const symbol = String(value || "").trim().toUpperCase();
  return SYMBOL_RE.test(symbol) ? symbol : null;
}

function monthKey(asOf) {
  const value = String(asOf || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new Error("research universe as_of must be YYYY-MM-DD");
  }
  return value.slice(0, 7);
}

function stableHash(value) {
  return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function isEligibleCoreMember(row, policy) {
  const symbol = normalizeSymbol(row?.symbol);
  const quality = Number(row?.data_quality_score ?? row?.data_quality?.score);
  const listedDays = Number(row?.listed_days);
  const turnover = Number(row?.average_turnover_cny ?? row?.avg_turnover_cny);
  const tradable = row?.tradable !== false && String(row?.trade_status ?? "1") !== "0";
  const st = row?.is_st === true || /(?:^|\*)ST/i.test(String(row?.name || ""));
  const lastPrice = Number(row?.last_price ?? row?.close);
  const priceEligible =
    policy.max_price === null ||
    policy.max_price === undefined ||
    (Number.isFinite(lastPrice) && lastPrice <= policy.max_price);
  const constituentEligible =
    policy.require_index_constituent !== true || row?.index_constituent === true;
  return Boolean(
    symbol &&
      tradable &&
      !st &&
      Number.isFinite(listedDays) &&
      listedDays >= policy.min_listed_days &&
      Number.isFinite(turnover) &&
      turnover >= policy.min_average_turnover_cny &&
      Number.isFinite(quality) &&
      quality >= policy.min_data_quality_score &&
      priceEligible &&
      constituentEligible
  );
}

function resolveCorePolicy(options = {}) {
  const rawMaxPrice = options.max_price ?? options.maxPrice;
  return {
    min_listed_days: Math.max(1, Number(options.min_listed_days ?? 500)),
    min_average_turnover_cny: Math.max(0, Number(options.min_average_turnover_cny ?? 100_000_000)),
    min_data_quality_score: Math.max(0, Number(options.min_data_quality_score ?? 85)),
    max_price:
      rawMaxPrice === null || rawMaxPrice === undefined || rawMaxPrice === ""
        ? null
        : Math.max(0, Number(rawMaxPrice)),
    require_index_constituent: options.require_index_constituent === true,
    sector_balanced: options.sector_balanced === true
  };
}

function rankEligibleCoreCandidates(candidates, options = {}) {
  const targetSize = Math.max(1, Number(options.target_size ?? 100));
  const maxSize = Math.max(targetSize, Number(options.max_size ?? 150));
  const policy = resolveCorePolicy(options);
  const ranked = (candidates || [])
    .filter((row) => isEligibleCoreMember(row, policy))
    .map((row) => ({
      symbol: normalizeSymbol(row.symbol),
      name: row.name || null,
      industry: row.industry || null,
      average_turnover_cny: Number(row.average_turnover_cny ?? row.avg_turnover_cny),
      listed_days: Number(row.listed_days),
      data_quality_score: Number(row.data_quality_score ?? row.data_quality?.score),
      last_price: Number.isFinite(Number(row.last_price ?? row.close))
        ? Number(row.last_price ?? row.close)
        : null,
      total_market_cap_cny: Number.isFinite(Number(row.total_market_cap_cny))
        ? Number(row.total_market_cap_cny)
        : null,
      index_constituent: row.index_constituent === true,
      constituent_source: row.constituent_source || null
    }));
  const industryRank = new Map();
  const byIndustry = new Map();
  for (const row of ranked) {
    const industry = row.industry || "未分类";
    if (!byIndustry.has(industry)) byIndustry.set(industry, []);
    byIndustry.get(industry).push(row);
  }
  for (const rows of byIndustry.values()) {
    rows.sort(
      (a, b) =>
        Number(b.total_market_cap_cny || 0) - Number(a.total_market_cap_cny || 0) ||
        b.average_turnover_cny - a.average_turnover_cny ||
        a.symbol.localeCompare(b.symbol)
    );
    rows.forEach((row, index) => industryRank.set(row.symbol, index + 1));
  }
  return ranked
    .map((row) => ({ ...row, industry_leadership_rank: industryRank.get(row.symbol) || null }))
    .sort((a, b) => policy.sector_balanced
      ? a.industry_leadership_rank - b.industry_leadership_rank ||
        Number(b.total_market_cap_cny || 0) - Number(a.total_market_cap_cny || 0) ||
        b.average_turnover_cny - a.average_turnover_cny ||
        a.symbol.localeCompare(b.symbol)
      : b.data_quality_score - a.data_quality_score ||
        b.average_turnover_cny - a.average_turnover_cny ||
        a.symbol.localeCompare(b.symbol))
    .slice(0, maxSize)
    .map((row, index) => ({ ...row, eligibility_rank: index + 1 }));
}

function buildCoreSnapshotResult({
  asOf,
  effectiveFrom,
  targetSize,
  policy,
  members,
  schema = "research_universe.core.v1",
  stabilityPolicy = null,
  turnover = null
}) {
  monthKey(effectiveFrom);
  const rebalanceMonth = monthKey(asOf);
  const identity = {
    rebalance_month: rebalanceMonth,
    policy,
    stability_policy: stabilityPolicy,
    members: members.map((row) => row.symbol)
  };
  return {
    schema,
    as_of: asOf,
    observed_at: asOf,
    released_at: asOf,
    effective_from: effectiveFrom,
    knowledge_cutoff: asOf,
    rebalance_month: rebalanceMonth,
    version_id: `core-${rebalanceMonth}-${stableHash(identity).slice(0, 12)}`,
    point_in_time: true,
    current_overlay_in_historical_membership: false,
    scanner_score_used_for_membership: false,
    target_size: targetSize,
    member_count: members.length,
    policy,
    ...(stabilityPolicy ? { stability_policy: stabilityPolicy } : {}),
    ...(turnover ? { turnover } : {}),
    members
  };
}

function buildCoreResearchPoolSnapshot(candidates, options = {}) {
  const asOf = String(options.as_of || options.asOf || "");
  const effectiveFrom = String(options.effective_from || options.effectiveFrom || asOf);
  const targetSize = Math.max(1, Number(options.target_size ?? 100));
  const policy = {
    ...resolveCorePolicy(options)
  };

  const eligible = rankEligibleCoreCandidates(candidates, options);
  const members = eligible.slice(0, Math.min(targetSize, eligible.length));
  return buildCoreSnapshotResult({
    asOf,
    effectiveFrom,
    targetSize,
    policy,
    members
  });
}

function buildMonthlyCoreResearchUniverse(monthlyCandidates, options = {}) {
  const snapshots = (monthlyCandidates || [])
    .map((entry) =>
      buildCoreResearchPoolSnapshot(entry.candidates || [], {
        ...options,
        as_of: entry.as_of,
        effective_from: entry.effective_from
      })
    )
    .sort((a, b) => a.effective_from.localeCompare(b.effective_from));
  for (let i = 1; i < snapshots.length; i += 1) {
    if (snapshots[i].effective_from <= snapshots[i - 1].effective_from) {
      throw new Error("monthly research universe effective_from dates must be strictly increasing");
    }
  }
  return {
    schema: "research_universe.monthly.v1",
    point_in_time: true,
    scanner_score_used_for_membership: false,
    snapshot_count: snapshots.length,
    first_effective_from: snapshots[0]?.effective_from || null,
    last_effective_from: snapshots.at(-1)?.effective_from || null,
    snapshots
  };
}

function buildStabilizedMonthlyCoreResearchUniverse(monthlyCandidates, options = {}) {
  const entries = (monthlyCandidates || [])
    .slice()
    .sort((a, b) => String(a.effective_from).localeCompare(String(b.effective_from)));
  const targetSize = Math.max(1, Number(options.target_size ?? 100));
  const entryRank = Math.max(targetSize, Math.floor(Number(options.entry_rank ?? targetSize)));
  const exitRank = Math.max(entryRank, Math.floor(Number(options.exit_rank ?? Math.ceil(targetSize * 1.35))));
  const minimumResidenceMonths = Math.max(
    1,
    Math.floor(Number(options.minimum_residence_months ?? 3))
  );
  const maxSize = Math.max(exitRank, Number(options.max_size ?? exitRank));
  const policy = resolveCorePolicy(options);
  const stabilityPolicy = {
    entry_rank: entryRank,
    exit_rank: exitRank,
    minimum_residence_months: minimumResidenceMonths,
    hard_eligibility_overrides_residence: true
  };
  const initialSnapshot =
    options.initial_snapshot && typeof options.initial_snapshot === "object"
      ? JSON.parse(JSON.stringify(options.initial_snapshot))
      : null;
  const tenure = new Map(
    (initialSnapshot?.members || []).map((row) => [
      row.symbol,
      Math.max(1, Number(row.tenure_months ?? 1))
    ])
  );
  const snapshots = initialSnapshot ? [initialSnapshot] : [];

  for (const entry of entries) {
    const asOf = String(entry.as_of || "");
    const effectiveFrom = String(entry.effective_from || "");
    monthKey(asOf);
    monthKey(effectiveFrom);
    if (snapshots.length && effectiveFrom <= snapshots.at(-1).effective_from) {
      throw new Error("monthly research universe effective_from dates must be strictly increasing");
    }

    const ranked = rankEligibleCoreCandidates(entry.candidates || [], {
      ...options,
      target_size: targetSize,
      // Rank the complete eligible set so minimum residence is only overridden
      // by a true hard-eligibility failure, not by falling outside the buffer.
      max_size: Math.max(maxSize, (entry.candidates || []).length)
    });
    const rankBySymbol = new Map(ranked.map((row) => [row.symbol, row]));
    const previous = snapshots.at(-1);
    const previousMembers = previous?.members || [];
    const selected = [];
    const selectedSymbols = new Set();

    if (!previous) {
      for (const row of ranked.slice(0, targetSize)) {
        selected.push({
          ...row,
          previous_rank: null,
          tenure_months: 1,
          membership_action: "initial_entry"
        });
        selectedSymbols.add(row.symbol);
      }
    } else {
      const retentionCandidates = previousMembers
        .map((prior) => {
          const current = rankBySymbol.get(prior.symbol);
          if (!current) return null;
          const priorTenure = Number(tenure.get(prior.symbol) ?? prior.tenure_months ?? 1);
          const protectedByResidence = priorTenure < minimumResidenceMonths;
          const insideExitBuffer = current.eligibility_rank <= exitRank;
          if (!protectedByResidence && !insideExitBuffer) return null;
          return {
            ...current,
            previous_rank: prior.eligibility_rank ?? null,
            tenure_months: priorTenure + 1,
            membership_action: protectedByResidence
              ? "retained_minimum_residence"
              : "retained_exit_buffer",
            protected_by_minimum_residence: protectedByResidence
          };
        })
        .filter(Boolean)
        .sort(
          (a, b) =>
            Number(b.protected_by_minimum_residence) - Number(a.protected_by_minimum_residence) ||
            a.eligibility_rank - b.eligibility_rank ||
            a.symbol.localeCompare(b.symbol)
        );

      for (const row of retentionCandidates.slice(0, targetSize)) {
        selected.push(row);
        selectedSymbols.add(row.symbol);
      }

      const addEntrants = (limitRank, action) => {
        for (const row of ranked) {
          if (selected.length >= targetSize) break;
          if (row.eligibility_rank > limitRank || selectedSymbols.has(row.symbol)) continue;
          selected.push({
            ...row,
            previous_rank: null,
            tenure_months: 1,
            membership_action: action
          });
          selectedSymbols.add(row.symbol);
        }
      };
      addEntrants(entryRank, "entered_rank_threshold");
      addEntrants(maxSize, "entered_capacity_fill");
    }

    const previousSymbols = new Set(previousMembers.map((row) => row.symbol));
    const currentSymbols = new Set(selected.map((row) => row.symbol));
    const entered = [...currentSymbols].filter((symbol) => !previousSymbols.has(symbol));
    const exited = [...previousSymbols].filter((symbol) => !currentSymbols.has(symbol));
    const retained = [...currentSymbols].filter((symbol) => previousSymbols.has(symbol));
    const turnover = {
      entered_count: entered.length,
      exited_count: exited.length,
      retained_count: retained.length,
      churn_rate: previous ? exited.length / Math.max(1, targetSize) : 0,
      entered_symbols: entered,
      exited_symbols: exited
    };

    tenure.clear();
    selected.forEach((row) => tenure.set(row.symbol, row.tenure_months));
    snapshots.push(
      buildCoreSnapshotResult({
        asOf,
        effectiveFrom,
        targetSize,
        policy,
        members: selected,
        schema: "research_universe.core.v2",
        stabilityPolicy,
        turnover
      })
    );
  }

  return {
    schema: "research_universe.monthly.v2",
    point_in_time: true,
    scanner_score_used_for_membership: false,
    stability_policy: stabilityPolicy,
    snapshot_count: snapshots.length,
    first_effective_from: snapshots[0]?.effective_from || null,
    last_effective_from: snapshots.at(-1)?.effective_from || null,
    snapshots
  };
}

function resolveCoreSnapshotForDate(universe, date) {
  const snapshots = Array.isArray(universe?.snapshots)
    ? universe.snapshots
    : universe?.effective_from || universe?.as_of
      ? [universe]
      : [];
  let resolved = null;
  for (const snapshot of snapshots) {
    const effective = snapshot.effective_from || snapshot.as_of;
    if (effective && effective <= date) resolved = snapshot;
    if (effective && effective > date) break;
  }
  return resolved;
}

function buildDynamicOpportunityPoolSnapshot(scanPayload, options = {}) {
  const asOf = String(options.as_of || options.asOf || new Date().toISOString().slice(0, 10));
  const limit = Math.max(1, Number(options.limit ?? 30));
  const rows = Array.isArray(scanPayload?.results) ? scanPayload.results : [];
  const candidates = rows
    .filter((row) => normalizeSymbol(row?.symbol))
    .slice()
    .sort((a, b) => Number(b.final_score ?? -Infinity) - Number(a.final_score ?? -Infinity))
    .slice(0, limit)
    .map((row, index) => ({
      rank: index + 1,
      symbol: normalizeSymbol(row.symbol),
      name: row.name || null,
      scanner_score: Number.isFinite(Number(row.final_score)) ? Number(row.final_score) : null,
      candidate_stage: row.candidate_stage || null,
      chase_risk_level: row.chase_risk_level || null,
      research_gate: row.research_confidence?.gate || row.factor_acceptance?.gate || null
    }));
  return {
    schema: "research_universe.opportunity.v1",
    as_of: asOf,
    generated_at: new Date().toISOString(),
    source: "market_scanner",
    training_membership_effect: "none_until_scheduled_core_rebalance",
    candidate_count: candidates.length,
    candidates
  };
}

function coreMemberSet(snapshot) {
  return new Set((snapshot?.members || []).map((row) => normalizeSymbol(row?.symbol || row)).filter(Boolean));
}

function resolveInferenceUniversePolicy(symbol, coreSnapshot, evidence = {}, options = {}) {
  const normalized = normalizeSymbol(symbol);
  const inCore = normalized ? coreMemberSet(coreSnapshot).has(normalized) : false;
  const historyRows = Number(evidence.history_rows ?? 0);
  const minimumHistoryRows = Math.max(1, Number(options.minimum_history_rows ?? 252));
  const dataQualityScore = Number(evidence.data_quality_score ?? evidence.data_quality?.score);
  const minimumDataQuality = Math.max(0, Number(options.minimum_data_quality_score ?? 75));
  const rawDriftScore = evidence.distribution_drift_score;
  const driftScore =
    rawDriftScore === null || rawDriftScore === undefined || rawDriftScore === ""
      ? null
      : Number(rawDriftScore);
  const maximumDrift = Math.max(0, Number(options.maximum_distribution_drift_score ?? 0.35));
  const requireDriftScore = options.require_distribution_drift_score === true;
  const reasons = [];

  if (!normalized) reasons.push("invalid_symbol");
  if (historyRows < minimumHistoryRows) reasons.push("insufficient_history");
  if (!Number.isFinite(dataQualityScore) || dataQualityScore < minimumDataQuality) {
    reasons.push("data_quality_below_inference_gate");
  }
  if (!inCore && requireDriftScore && !Number.isFinite(driftScore)) {
    reasons.push("distribution_drift_unavailable");
  }
  if (Number.isFinite(driftScore) && driftScore > maximumDrift) reasons.push("distribution_drift_too_high");

  const mlAllowed = reasons.length === 0;
  const confidenceMultiplier = mlAllowed ? (inCore ? 1 : Number(options.out_of_universe_multiplier ?? 0.65)) : 0;
  return {
    schema: "research_universe.inference_policy.v1",
    symbol: normalized,
    core_universe_version: coreSnapshot?.version_id || null,
    in_core_universe: inCore,
    out_of_universe: !inCore,
    ml_prediction_allowed: mlAllowed,
    confidence_multiplier: Math.max(0, Math.min(1, confidenceMultiplier)),
    scanner_only: !mlAllowed,
    evidence: {
      history_rows: historyRows,
      minimum_history_rows: minimumHistoryRows,
      data_quality_score: Number.isFinite(dataQualityScore) ? dataQualityScore : null,
      minimum_data_quality_score: minimumDataQuality,
      distribution_drift_score: Number.isFinite(driftScore) ? driftScore : null,
      maximum_distribution_drift_score: maximumDrift,
      distribution_drift_required: !inCore && requireDriftScore
    },
    reasons
  };
}

module.exports = {
  normalizeSymbol,
  rankEligibleCoreCandidates,
  buildCoreResearchPoolSnapshot,
  buildMonthlyCoreResearchUniverse,
  buildStabilizedMonthlyCoreResearchUniverse,
  resolveCoreSnapshotForDate,
  buildDynamicOpportunityPoolSnapshot,
  resolveInferenceUniversePolicy
};
