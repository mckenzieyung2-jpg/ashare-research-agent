"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { buildReview } = require("./outcomes");
const { appendSignals, readSession } = require("./journal");
const { fromScannerFull, validateInput } = require("./normalize");

function bar(session, open, high, low, close, extra = {}) {
  return {
    session,
    open_time: `${session}T09:30:00+08:00`,
    close_time: `${session}T15:00:00+08:00`,
    open, high, low, close,
    volume: 100,
    ...extra
  };
}

function acceptanceInput(overrides = {}) {
  const sessions = ["2026-05-08", "2026-05-11", "2026-05-12", "2026-05-13", "2026-05-14", "2026-05-15"];
  const pathBars = [
    bar(sessions[0], 100, 100, 100, 100),
    bar(sessions[1], 100, 102, 99, 101),
    bar(sessions[2], 101, 103, 97, 99),
    bar(sessions[3], 100, 106, 100, 104),
    bar(sessions[4], 104, 105, 101, 103),
    bar(sessions[5], 103, 108, 102, 105)
  ];
  return {
    schema_version: "signal_review.input.v1",
    as_of: "2026-05-15T16:00:00+08:00",
    synthetic: true,
    symbol: "SYNTHETIC",
    snapshot_id: "acceptance",
    source: "fixture",
    price_basis: "synthetic-unadjusted",
    calendar: sessions,
    provenance: { capture: "replayed", known_time_evidence: true, calendar_id: "XSHG-test" },
    bars: pathBars,
    signals: [{
      signal_id: "sig-1",
      symbol: "SYNTHETIC",
      channel: "production",
      kind: "support",
      event_time: "2026-05-01T15:00:00+08:00",
      known_time: "2026-05-08T15:00:00+08:00",
      data_cutoff: "2026-05-08T15:00:00+08:00",
      model_version: "v1",
      score: null,
      zone_id: "z1"
    }],
    zones: [{
      zone_id: "z1",
      lower: 99,
      upper: 101,
      known_time: "2026-05-08T15:00:00+08:00",
      invalidated_at: null
    }],
    ...overrides
  };
}

function near(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} ~= ${expected}`);
}

describe("signal review outcomes", () => {
  it("computes the reference five-day path from the known close", () => {
    const built = buildReview(acceptanceInput(), { mode: "review", asOf: "2026-05-15T16:00:00+08:00" });
    assert.equal(built.ok, true);
    const row = built.review.outcomes[0];
    assert.equal(row.p0, 100);
    near(row.r1.value, 0.01);
    near(row.r3.value, 0.04);
    near(row.r5.value, 0.05);
    near(row.mfe_5, 0.08);
    near(row.mae_5, -0.03);
  });

  it("keeps MFE at zero when every high is below P0", () => {
    const input = acceptanceInput();
    input.bars = input.bars.map((item, index) => index === 0 ? item : { ...item, open: 95, high: 96, low: 90, close: 95 });
    const row = buildReview(input, { mode: "review" }).review.outcomes[0];
    assert.equal(row.mfe_5, 0);
  });

  it("does not shift a later bar into a missing session", () => {
    const input = acceptanceInput();
    input.bars = input.bars.filter((item) => item.session !== "2026-05-13");
    const row = buildReview(input, { mode: "review" }).review.outcomes[0];
    assert.equal(row.r3.value, null);
    assert.equal(row.r3.reason, "missing_bar");
    assert.equal(row.r3.session, "2026-05-13");
    assert.equal(row.mfe_5, null);
  });

  it("leaves R5 and final MFE pending when only three sessions have finished", () => {
    const input = acceptanceInput({ as_of: "2026-05-13T16:00:00+08:00" });
    const row = buildReview(input, { mode: "review", asOf: input.as_of }).review.outcomes[0];
    near(row.r1.value, 0.01);
    near(row.r3.value, 0.04);
    assert.equal(row.r5.status, "pending");
    assert.equal(row.mfe_5, null);
    assert.equal(row.mfe_5_reason, "pending");
    assert.equal(row.mae_5, null);
    assert.ok(row.observed_sessions >= 3);
  });

  it("uses trading sessions across a weekend", () => {
    const input = acceptanceInput();
    input.calendar = ["2026-05-08", "2026-05-11", "2026-05-12", "2026-05-13", "2026-05-14", "2026-05-15"];
    const row = buildReview(input, { mode: "review" }).review.outcomes[0];
    assert.equal(row.r1.session, "2026-05-11");
  });

  it("marks same-day stop and target as ambiguous", () => {
    const input = acceptanceInput();
    input.signals[0].stop_price = 99;
    input.signals[0].target_price = 102;
    const row = buildReview(input, { mode: "review" }).review.outcomes[0];
    assert.equal(row.touch.status, "ambiguous");
    assert.equal(row.touch.session, "2026-05-11");
  });

  it("does not change an earlier as-of when future bars are appended", () => {
    const early = acceptanceInput({ as_of: "2026-05-13T16:00:00+08:00" });
    const later = acceptanceInput();
    later.bars.push(bar("2026-05-18", 110, 120, 100, 115));
    later.calendar.push("2026-05-18");
    const a = buildReview(early, { mode: "review", asOf: early.as_of }).review.outcomes[0];
    const b = buildReview(later, { mode: "review", asOf: early.as_of }).review.outcomes[0];
    assert.deepEqual(a, b);
  });

  it("hides outcomes in as-known mode", () => {
    const built = buildReview(acceptanceInput(), { mode: "as-known", asOf: "2026-05-08T16:00:00+08:00" });
    assert.equal(built.review.outcomes.length, 0);
    assert.equal(built.review.post_hoc, false);
    assert.ok(built.review.input.bars.every((item) => item.session <= "2026-05-08"));
  });

  it("rejects compact scanner output and keeps full coverage counts", () => {
    const compact = fromScannerFull({ compact: true, candidates: [{ symbol: "600519.SH" }] });
    assert.equal(compact.ok, false);
    const full = fromScannerFull({
      limit: 1,
      evaluated: [
        { symbol: "600519.SH", event_time: "2026-05-08T15:00:00+08:00", known_time: "2026-05-08T15:00:00+08:00", score: 1 },
        { symbol: "000001.SZ" }
      ]
    });
    assert.equal(full.coverage.evaluated_count, 2);
    assert.equal(full.coverage.recorded_count, 1);
    assert.equal(full.coverage.display_limit, 1);
  });

  it("does not duplicate a journal rerun and does not rewrite a changed identity", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "signal-review-"));
    const input = acceptanceInput();
    const meta = { capture: "replayed", tradable: true };
    const first = appendSignals(input, meta, dir);
    const second = appendSignals(input, meta, dir);
    assert.equal(first.appended.length > 0, true);
    assert.equal(second.appended.length, 0);
    assert.ok(second.unchanged.includes("sig-1"));
    const changed = acceptanceInput();
    changed.signals[0].score = 0.2;
    appendSignals(changed, meta, dir);
    const lines = readSession(dir, "2026-05-08").filter((row) => row.record_type !== "zone" && row.signal_id === "sig-1");
    assert.equal(lines.length, 2);
    assert.equal(lines[1].supersedes_id, lines[0].record_id);
    const validation = validateInput(input);
    assert.equal(validation.ok, true);
  });

  it("reports recall unavailable without a reference set", () => {
    const built = buildReview(acceptanceInput(), { mode: "review" });
    assert.equal(built.review.labels.recall, "unavailable");
  });
});
