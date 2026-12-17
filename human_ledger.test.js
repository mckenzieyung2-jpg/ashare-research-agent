const test = require("node:test");
const assert = require("node:assert/strict");
const { validateHumanTrade, sanitizeScannerSnapshot } = require("./human_ledger");

test("human BUY records sanitized scanner snapshot and warning-only entry audit", () => {
  const row = validateHumanTrade({
    symbol: "600601.SH",
    action: "BUY",
    shares: 100,
    price: 12.34,
    scanner_snapshot: {
      candidate_stage: "watch",
      chase_risk_level: "high",
      chase_risk_score: 72,
      why_not_buy_now: ["await pullback"],
      next_tool: "mtf_signal",
      market_regime: { regime: "high_vol_down", extra: "discard" },
      regime_weight: 0.82,
      factor_hard_reject: true,
      research_confidence: { gate: "hard_reject", score: 18, reasons: ["weak OOS"], private: "discard" },
      arbitrary_payload: "discard"
    }
  });
  assert.equal(row.scanner_snapshot.market_regime, "high_vol_down");
  assert.equal("arbitrary_payload" in row.scanner_snapshot, false);
  assert.equal("private" in row.scanner_snapshot.research_confidence, false);
  assert.equal(row.entry_audit.warning_only, true);
  assert.deepEqual(row.entry_audit.flags.sort(), [
    "chase_entry",
    "entry_after_hard_reject",
    "entry_against_regime",
    "entry_without_confirmation"
  ].sort());
});

test("scanner audit warnings do not reject a human fill", () => {
  assert.doesNotThrow(() => validateHumanTrade({
    symbol: "000783.SZ",
    action: "BUY",
    shares: 100,
    price: 9.87,
    scanner_snapshot: { candidate_stage: "rejected", research_confidence: { gate: "hard_reject", score: 0 } }
  }));
});

test("missing scanner snapshot remains explicit and does not invent warnings", () => {
  const row = validateHumanTrade({ symbol: "000783.SZ", action: "SELL", shares: 100, price: 10.1 });
  assert.equal(row.scanner_snapshot, null);
  assert.deepEqual(row.entry_audit.flags, []);
  assert.equal(sanitizeScannerSnapshot(null), null);
});
