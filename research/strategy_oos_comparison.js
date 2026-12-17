"use strict";

const crypto = require("crypto");

function stableHash(value) {
  return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function numberAt(value, paths) {
  for (const path of paths) {
    let current = value;
    for (const key of path.split(".")) current = current?.[key];
    const number = Number(current);
    if (Number.isFinite(number)) return number;
  }
  return null;
}

function evidenceIdentity(report) {
  return {
    universe_hash: report?.universe_hash ?? report?.evidence_identity?.universe_hash ?? null,
    dataset_hash: report?.dataset_hash ?? report?.evidence_identity?.dataset_hash ?? null,
    period: report?.period ?? report?.sealed_outer_holdout ?? null,
    execution_hash: report?.execution_hash ?? report?.evidence_identity?.execution_hash ?? null,
    cost_hash: report?.cost_hash ?? report?.evidence_identity?.cost_hash ?? null
  };
}

function assertComparable(fixed, router) {
  const left = evidenceIdentity(fixed);
  const right = evidenceIdentity(router);
  const required = ["universe_hash", "dataset_hash", "execution_hash", "cost_hash"];
  for (const key of required) {
    if (!left[key] || !right[key]) throw new Error(`strategy OOS comparison missing ${key}`);
    if (left[key] !== right[key]) throw new Error(`strategy OOS comparison ${key} mismatch`);
  }
  if (JSON.stringify(left.period) !== JSON.stringify(right.period)) {
    throw new Error("strategy OOS comparison period mismatch");
  }
  return left;
}

function metrics(report) {
  return {
    total_return: numberAt(report, ["metrics.total_return", "total_return", "total_return_pct"]),
    max_drawdown: numberAt(report, ["metrics.max_drawdown", "max_drawdown", "max_drawdown_pct"]),
    sharpe: numberAt(report, ["metrics.sharpe", "sharpe", "sharpe_ratio"]),
    turnover: numberAt(report, ["metrics.turnover", "turnover"]),
    trade_count: numberAt(report, ["metrics.trade_count", "trade_count"]),
    symbol_concentration: numberAt(report, ["concentration.symbol_hhi", "symbol_hhi"]),
    regime_concentration: numberAt(report, ["concentration.regime_hhi", "regime_hhi"])
  };
}

function delta(a, b) {
  return Number.isFinite(a) && Number.isFinite(b) ? Number((b - a).toFixed(8)) : null;
}

function buildStrategyOosComparison({ fixedReport, routerReport, sealedState, protocolHash }) {
  if (!sealedState || !["completed", "completed_reviewed"].includes(sealedState.status)) {
    throw new Error("strategy OOS comparison requires one completed sealed review");
  }
  if (!protocolHash || sealedState.protocol_hash !== protocolHash) {
    throw new Error("strategy OOS comparison protocol hash mismatch");
  }
  const identity = assertComparable(fixedReport, routerReport);
  const fixed = metrics(fixedReport);
  const router = metrics(routerReport);
  const comparison = Object.fromEntries(Object.keys(fixed).map((key) => [key, {
    fixed: fixed[key], router: router[key], delta: delta(fixed[key], router[key])
  }]));
  return {
    schema: "strategy_oos_comparison.v1",
    generated_at: new Date().toISOString(),
    research_only: true,
    sealed_protocol_hash: protocolHash,
    evidence_identity: identity,
    comparison,
    concentration_review_required: true,
    winner_selected: false,
    router_changed: false,
    promotion: {
      automatic: false,
      maximum_status: "experimental_shadow",
      human_review_required: true
    },
    report_hash: stableHash({ protocolHash, identity, comparison })
  };
}

module.exports = { buildStrategyOosComparison, assertComparable, evidenceIdentity };
