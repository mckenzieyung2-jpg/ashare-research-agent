/**
 * Replayable base-score contract for the scanner.
 * Default weights remain trend 0.5 / tape heat 0.3 / risk 0.2.
 * This module never changes live ranking, the Strategy Router, or orders.
 */
const crypto = require("crypto");

const SCHEMA = "scanner_score_contract.v1";
const COMPARISON_SCHEMA = "scanner_score_pit_comparison.v1";
const COMPARISON_SET_SCHEMA = "scanner_score_pit_comparison_set.v1";
const WEIGHT_KEYS = ["trend", "tape_heat", "risk"];
const DEFAULT_WEIGHTS = Object.freeze({ trend: 0.5, tape_heat: 0.3, risk: 0.2 });

function weightsHash(weights) {
  const payload = JSON.stringify({
    trend: weights.trend,
    tape_heat: weights.tape_heat,
    risk: weights.risk
  });
  return crypto.createHash("sha256").update(payload).digest("hex").slice(0, 16);
}

function parseWeights(value) {
  if (!value || typeof value !== "object") return null;
  const raw = value.weights && typeof value.weights === "object" ? value.weights : value;
  if (!WEIGHT_KEYS.every((key) => Object.prototype.hasOwnProperty.call(raw, key))) return null;
  const weights = {};
  let sum = 0;
  for (const key of WEIGHT_KEYS) {
    const number = Number(raw[key]);
    if (!Number.isFinite(number) || number < 0) return null;
    weights[key] = number;
    sum += number;
  }
  if (Math.abs(sum - 1) > 1e-6) return null;
  return weights;
}

function finalizeContract(weights, weightsSource) {
  const hash = weightsHash(weights);
  return {
    schema: SCHEMA,
    contract_id: `${SCHEMA}:${hash}`,
    weights: { ...weights },
    weights_hash: hash,
    weights_source: weightsSource,
    applied_to: "base_signal_score",
    ranking_authority: "scanner_score_contract",
    router_writeback: false,
    shadow_only: true
  };
}

function resolveScoreContract(input) {
  if (input == null) return finalizeContract(DEFAULT_WEIGHTS, "default");
  const parsed = parseWeights(input);
  if (!parsed) return finalizeContract(DEFAULT_WEIGHTS, "default_invalid_config");
  return finalizeContract(parsed, "configured");
}

function contractProvenance(contract) {
  const resolved = contract && contract.schema === SCHEMA && contract.weights_hash
    ? contract
    : resolveScoreContract(contract);
  return {
    schema: SCHEMA,
    contract_id: resolved.contract_id,
    weights: { ...resolved.weights },
    weights_hash: resolved.weights_hash,
    weights_source: resolved.weights_source,
    applied_to: "base_signal_score",
    ranking_authority: "scanner_score_contract",
    router_writeback: false,
    shadow_only: true
  };
}

function computeBaseSignalScore(trend, tapeHeat, risk, contract) {
  const resolved = contract && contract.weights ? contract : resolveScoreContract(contract);
  const weights = resolved.weights;
  return Math.round(
    Number(trend) * weights.trend + Number(tapeHeat) * weights.tape_heat + Number(risk) * weights.risk
  );
}

function finiteScore(value) {
  if (value == null || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function memberSymbols(snapshot) {
  const rows = Array.isArray(snapshot?.members)
    ? snapshot.members
    : Array.isArray(snapshot?.symbols)
      ? snapshot.symbols
      : [];
  const symbols = [];
  for (const row of rows) {
    const symbol = String(row && row.symbol ? row.symbol : row || "").trim().toUpperCase();
    if (symbol) symbols.push(symbol);
  }
  return symbols;
}

function snapshotList(input = {}) {
  if (Array.isArray(input.universes)) return input.universes;
  if (Array.isArray(input.universe)) return input.universe;
  return input.universe ? [input.universe] : [];
}

function rankRows(rows, field) {
  const sorted = [...rows].sort((a, b) => {
    if (b[field] !== a[field]) return b[field] - a[field];
    return String(a.symbol).localeCompare(String(b.symbol));
  });
  const rank = new Map();
  sorted.forEach((row, index) => rank.set(row.symbol, index + 1));
  return { sorted, rank };
}

function spearman(rankA, rankB, symbols) {
  const count = symbols.length;
  if (count < 2) return null;
  let sum = 0;
  for (const symbol of symbols) {
    const delta = rankA.get(symbol) - rankB.get(symbol);
    sum += delta * delta;
  }
  return Number((1 - (6 * sum) / (count * (count * count - 1))).toFixed(6));
}

function compareOneSnapshot(snapshot, rows, active, candidate) {
  const symbols = memberSymbols(snapshot);
  const provenance = {
    schema: snapshot?.schema || null,
    requested_as_of: snapshot?.requested_as_of || snapshot?.effective_as_of || snapshot?.as_of || null,
    effective_as_of: snapshot?.effective_as_of || snapshot?.as_of || snapshot?.requested_as_of || null,
    member_count: symbols.length
  };
  const shared = {
    schema: COMPARISON_SCHEMA,
    shadow_only: true,
    ranking_changed: false,
    router_writeback: false,
    admission_decision_eligible: false,
    promotion_eligible: false,
    universe: provenance,
    active_contract: contractProvenance(active),
    candidate_contract: candidate ? contractProvenance(candidate) : null,
    candidate_status: candidate ? "configured" : "not_requested"
  };
  if (!symbols.length) {
    return {
      ...shared,
      status: "withheld",
      reason: "pit_universe_members_missing",
      coverage: { input_rows: rows.length, compared: 0, missing_component_scores: 0, out_of_universe: 0 },
      rank_overlap: null
    };
  }

  const members = new Set(symbols);
  const compared = [];
  let missing = 0;
  let outOfUniverse = 0;
  for (const row of rows) {
    const symbol = String(row?.symbol || "").trim().toUpperCase();
    if (!symbol || !members.has(symbol)) {
      if (symbol) outOfUniverse += 1;
      continue;
    }
    const trend = finiteScore(row.trend_score);
    const tape = finiteScore(row.tape_heat_score);
    const risk = finiteScore(row.risk_score);
    if (trend == null || tape == null || risk == null) {
      missing += 1;
      continue;
    }
    compared.push({
      symbol,
      active_base_signal_score: computeBaseSignalScore(trend, tape, risk, active),
      candidate_base_signal_score: candidate ? computeBaseSignalScore(trend, tape, risk, candidate) : null
    });
  }

  const coverage = {
    input_rows: rows.length,
    compared: compared.length,
    missing_component_scores: missing,
    out_of_universe: outOfUniverse
  };
  if (!compared.length) {
    return {
      ...shared,
      status: "withheld",
      reason: "component_scores_missing",
      coverage,
      rank_overlap: null
    };
  }
  if (!candidate) {
    return {
      ...shared,
      status: "active_only",
      reason: "candidate_weights_not_requested",
      coverage,
      rows: compared,
      rank_overlap: null
    };
  }

  const activeRank = rankRows(compared, "active_base_signal_score");
  const candidateRank = rankRows(compared, "candidate_base_signal_score");
  const topK = Math.min(10, compared.length);
  const activeTop = new Set(activeRank.sorted.slice(0, topK).map((row) => row.symbol));
  const candidateTop = new Set(candidateRank.sorted.slice(0, topK).map((row) => row.symbol));
  let intersection = 0;
  for (const symbol of activeTop) if (candidateTop.has(symbol)) intersection += 1;
  let maxDelta = 0;
  for (const row of compared) {
    maxDelta = Math.max(maxDelta, Math.abs(row.active_base_signal_score - row.candidate_base_signal_score));
  }
  return {
    ...shared,
    status: "compared",
    reason: "read_only_base_score_comparison",
    coverage,
    rows: compared,
    rank_overlap: {
      top_k: topK,
      top_k_intersection: intersection,
      top_k_overlap: Number((intersection / topK).toFixed(6)),
      spearman: spearman(activeRank.rank, candidateRank.rank, compared.map((row) => row.symbol)),
      max_abs_base_score_delta: maxDelta
    }
  };
}

function compareScoreContractOnPitUniverse(input = {}) {
  const rows = Array.isArray(input.rows) ? input.rows : [];
  const active = resolveScoreContract(input.contract || input.active_weights || input.active_contract);
  const candidateInput = input.candidate_weights || input.candidate_contract || null;
  let candidate = null;
  let candidateStatus = "not_requested";
  if (candidateInput) {
    const parsed = parseWeights(candidateInput);
    if (!parsed) candidateStatus = "invalid_weights";
    else {
      candidate = finalizeContract(parsed, "configured");
      candidateStatus = "configured";
    }
  }
  const snapshots = snapshotList(input);
  if (!snapshots.length) {
    return {
      schema: COMPARISON_SCHEMA,
      status: "withheld",
      reason: "pit_universe_missing",
      shadow_only: true,
      ranking_changed: false,
      router_writeback: false,
      admission_decision_eligible: false,
      promotion_eligible: false,
      active_contract: contractProvenance(active),
      candidate_contract: null,
      candidate_status: candidateStatus,
      coverage: { input_rows: rows.length, compared: 0, missing_component_scores: 0, out_of_universe: 0 },
      rank_overlap: null
    };
  }
  const comparisons = snapshots.map((snapshot) => {
    const report = compareOneSnapshot(snapshot, rows, active, candidate);
    if (candidateStatus === "invalid_weights") {
      return { ...report, candidate_status: "invalid_weights", candidate_contract: null };
    }
    return report;
  });
  if (comparisons.length === 1) return comparisons[0];
  return {
    schema: COMPARISON_SET_SCHEMA,
    shadow_only: true,
    ranking_changed: false,
    router_writeback: false,
    admission_decision_eligible: false,
    promotion_eligible: false,
    month_count: comparisons.length,
    months: comparisons
  };
}

module.exports = {
  SCHEMA,
  COMPARISON_SCHEMA,
  DEFAULT_WEIGHTS,
  parseWeights,
  resolveScoreContract,
  contractProvenance,
  computeBaseSignalScore,
  compareScoreContractOnPitUniverse
};
