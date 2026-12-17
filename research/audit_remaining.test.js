"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { evaluateFactorAcceptance } = require("./factor_acceptance_gate");
const { collectEvidenceDimensions, evaluatePromotion } = require("../research_pipeline/promotion_gate");
const { redactSecrets } = require("../redact_secrets");
const {
  setPaperTradeContext,
  getPaperTradeContext,
  clearPaperTradeContext,
  syncPaperTradeContextFromIncubation
} = require("../paper_trade_context");
const { checkRisk } = require("../risk_governor");
const { buildCrossSectionalDataset } = require("./cross_sectional_dataset");
const { evaluateExecutableRebalancePortfolio } = require("./cross_sectional_validation");
const { getDataFetchQueue, resetDataFetchQueue } = require("./bridge");
const config = require("../config.json");

test("C3 disabled factor gate cannot accept", () => {
  const gate = evaluateFactorAcceptance(
    {
      factor_diagnostics: { usable: true, sample_size: 80, rank_ic: 0.08, factor_health: "strong" },
      rolling_ic: { usable: true, rank_ic_ir: 0.4 }
    },
    { enabled: false }
  );
  assert.equal(gate.accepted, false);
  assert.equal(gate.hard_reject, true);
  assert.equal(gate.hard_rejection_reasons[0], "factor_acceptance_gate_disabled");
});

test("M5 redactSecrets strips keys and truncates", () => {
  const raw = `error api_key=sk-abcdefghijklmnopqrstuvwxyz1234 DEEPSEEK_API_KEY=secret ${"x".repeat(2500)}`;
  const redacted = redactSecrets(raw, 200);
  assert.equal(redacted.includes("sk-abcdefghijklmnopqrstuvwxyz1234"), false);
  assert.match(redacted, /sk-\[REDACTED\]|\[REDACTED\]/);
  assert.ok(redacted.length <= 260);
  assert.match(redacted, /truncated/);
});

test("M7 paused or expired paper context is not stamped", () => {
  clearPaperTradeContext();
  setPaperTradeContext({
    hypothesis_id: "H1",
    incubation_id: "INC1",
    symbols: ["600519.SH"],
    started_at: new Date().toISOString(),
    status: "paused"
  });
  assert.equal(getPaperTradeContext("600519.SH"), null);
  syncPaperTradeContextFromIncubation({
    incubation_id: "INC1",
    hypothesis_id: "H1",
    symbols: ["600519.SH"],
    started_at: new Date().toISOString(),
    status: "failed"
  });
  assert.equal(getPaperTradeContext("600519.SH"), null);
  setPaperTradeContext({
    hypothesis_id: "H1",
    incubation_id: "INC1",
    symbols: ["600519.SH"],
    started_at: "2020-01-01T00:00:00.000Z",
    expires_at: "2020-01-15T00:00:00.000Z",
    status: "running"
  });
  assert.equal(getPaperTradeContext("600519.SH"), null);
  clearPaperTradeContext();
});

test("M9 dataset documents label vs T+1 execution mismatch", () => {
  const dataset = buildCrossSectionalDataset([], { end_date: "2026-03-01", minimum_cross_section: 2 });
  assert.match(dataset.label_vs_execution_note, /T\+1 open/);
  assert.equal(dataset.label_timing, "T close to T+h close");
  assert.equal(dataset.execution_timing, "T+1 open");
});

test("M10 missing sample_size blocks promotion", () => {
  const dims = collectEvidenceDimensions({
    gate: { accepted: true, hard_reject: false, soft_reject: false },
    bundle: { factor_diagnostics: { usable: true } },
    research_quality_score: { score: 90 },
    snapshot: { is_mock: false, degraded: false }
  });
  assert.equal(dims.sample_adequacy.adequate, false);
  const decision = evaluatePromotion({
    gate: { accepted: true, hard_reject: false, soft_reject: false },
    bundle: {
      factor_diagnostics: { usable: true },
      rolling_ic: { usable: true, rank_ic_ir: 0.25 },
      robustness: { usable: true, verdict: "stable" },
      overfit: { usable: true, warning: null }
    },
    research_quality_score: { score: 90 },
    snapshot: { is_mock: false, degraded: false }
  });
  assert.equal(decision.decision, "reject");
  assert.ok(decision.blocking_risks.some((risk) => String(risk).startsWith("insufficient_samples")));
});

test("L2 config cannot enable margin or short", () => {
  const original = config.allow_margin;
  const order = { action: "BUY", symbol: "600519.SH", shares: 100, price: 10, notional: 1000 };
  const account = { cash: 10000, positions: {}, tradeDates: [] };
  try {
    config.allow_margin = true;
    const denied = checkRisk(order, account, "2026-08-14");
    assert.equal(denied.pass, false);
    assert.ok(denied.reasons.some((reason) => /Margin/.test(reason)));
    assert.equal(denied.checks.noMargin, true);
  } finally {
    config.allow_margin = original;
  }
});

test("M2 data fetch queue is separate from ML heavy queue", () => {
  const queue = resetDataFetchQueue(2);
  assert.equal(queue.concurrency, 2);
  assert.equal(getDataFetchQueue().concurrency, 2);
});
