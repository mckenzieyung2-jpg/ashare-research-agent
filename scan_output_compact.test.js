const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const {
  resolveScanOutputMode,
  compactScanPayload,
  compactBestCandidatesPayload,
  payloadHasFullBundle,
  payloadHasHeavySeries,
  parseScanJsonFromStdout,
  buildWrapperScanResponse
} = require("./scan_output_compact");

function mockFullPayload() {
  const poolContext = {
    schema: "research_universe.candidate_context.v1",
    pool: "core_and_opportunity",
    core_universe_usable: true,
    core_universe_version: "core-2026-07",
    inference_policy: {
      ml_prediction_allowed: true,
      scanner_only: false,
      confidence_multiplier: 1,
      reasons: []
    }
  };
  return {
    mode: "scan_top",
    generated_at: "2026-01-01T00:00:00.000Z",
    scanner_depth: "balanced",
    alpha_validation_level: "balanced",
    summary: {
      scanned: 20,
      valid: 20,
      strong_count: 2,
      watch_count: 3,
      rejected_count: 0,
      current_regime: "sideways",
      top_reject_reasons: [{ reason: "factor_health_weak", count: 2 }]
    },
    universe_meta: {
      scan_performance: { wall_ms: 73000, fetch_ms: 50000, compute_ms: 20000, layered_scan: { enabled: true } },
      funnel: { pre_pool_count: 300, deep_scan_count: 80 },
      dual_pool: {
        schema: "research_universe.dual_pool.v1",
        as_of: "2026-01-01",
        core: { usable: true, version_id: "core-2026-07" },
        counts: { core_and_opportunity: 1, opportunity_only: 0 }
      }
    },
    dual_pool: {
      schema: "research_universe.dual_pool.v1",
      as_of: "2026-01-01",
      policy: { opportunity_changes_training_membership: false },
      core: { usable: true, version_id: "core-2026-07" },
      counts: { core_and_opportunity: 1, opportunity_only: 0 },
      opportunity: {
        schema: "research_universe.opportunity.v1",
        candidates: [{
          rank: 1,
          symbol: "000027.SZ",
          scanner_score: 70,
          pool_context: poolContext
        }]
      },
      compatibility: { existing_candidate_arrays_preserved: true }
    },
    market_ecology: {
      schema: "market_ecology.v1",
      mode: "shadow_observability",
      state: "hot_money_expansion",
      confidence: 82,
      retail_sentiment: { temperature: { score: 68, level: "warm" } },
      speculative_capital: { leader_strength: { score: 75, level: "warm" } },
      coverage: { usable_rows: 20, sufficient: true },
      drivers: ["strong_leader_attention"],
      guard: { changes_scanner_score: false }
    },
    strategy_router: {
      schema: "strategy_router.v1",
      mode: "shadow_research_router",
      ecology_state: "hot_money_expansion",
      primary_style: "event_momentum_with_confirmation",
      research_priority: ["event_momentum_with_confirmation"],
      suppressed_styles: ["unconfirmed_chase"],
      retained_legacy_strategies: ["trend_following", "multi_factor", "mean_reversion"],
      admission_regime_selection: {
        schema: "strategy_admission_router.v1",
        preferred_strategy_ids: ["mean_reversion", "multi_factor"],
        eligible_strategy_ids: [],
        suppressed_strategy_ids: ["breakout"],
        blocked_strategy_ids: [],
        unavailable_strategy_ids: [],
        guard: { places_orders: false }
      },
      guard: { places_orders: false }
    },
    research_queue: [
      {
        rank: 1,
        symbol: "000027.SZ",
        name: "深圳能源",
        candidate_stage: "confirmation",
        final_score: 70,
        early_signal_score: 55,
        chase_risk_score: 30,
        chase_risk_level: "low",
        priority_score: 80,
        queue_tier: "high",
        next_tool: "alpha_research",
        why_research: ["test"],
        why_not_buy_now: ["scan 输出仅为研究排序"],
        blocking_risks: [],
        required_checks: ["alpha_research", "mtf_signal"],
        pool_context: poolContext
      }
    ],
    confirmation_candidates: [
      { symbol: "000027.SZ", name: "深圳能源", final_score: 70, early_signal_score: 55, chase_risk_score: 30, chase_risk_level: "low", candidate_stage: "confirmation", pool_context: poolContext }
    ],
    early_watch_candidates: [],
    extended_candidates: [],
    strong_candidates: [
      {
        symbol: "000027.SZ",
        name: "深圳能源",
        final_score: 70,
        signal: "HOLD",
        validation_layer: "full_validation",
        alpha_scanner: { rolling_ic: { series: Array.from({ length: 200 }, (_, i) => i * 0.001) } },
        alpha_research_bundle: {
          factor_orientation: { rank_ic: 0.03 },
          purged_cv: { folds: Array.from({ length: 20 }, () => ({ ic: 0.01 })) },
          feature_correlation: { matrix: Array.from({ length: 50 }, () => Math.random()) }
        },
        checks: { trend: { a: 1 } },
        indicators: { ema20: 10 },
        primary_reasons: ["ok"],
        primary_risks: ["vol"],
        pool_context: poolContext
      }
    ],
    watch_candidates: [],
    rejected_candidates: [],
    recommendations: [],
    scan_report_text: "【优先研究候选】"
  };
}

describe("scan_output_compact", () => {
  it("defaults output_mode to compact", () => {
    assert.equal(resolveScanOutputMode({}), "compact");
    assert.equal(resolveScanOutputMode({ output_mode: "compact" }), "compact");
    assert.equal(resolveScanOutputMode({ output_mode: "full" }), "full");
    assert.equal(resolveScanOutputMode({ debug: true }), "full");
  });

  it("compact output excludes rolling_ic series and full bundle", () => {
    const full = mockFullPayload();
    assert.equal(payloadHasFullBundle(full), true);
    const compact = compactScanPayload(full);
    assert.equal(compact.output_mode, "compact");
    assert.equal(payloadHasFullBundle(compact), false);
    assert.equal(JSON.stringify(compact).includes('"series"'), false);
    assert.equal(compact.strong_candidates[0].alpha_research_bundle, undefined);
    assert.equal(compact.strong_candidates[0].checks, undefined);
    assert.equal(compact.research_queue.length, 1);
    assert.ok(Array.isArray(compact.confirmation_candidates));
    assert.ok(Array.isArray(compact.early_watch_candidates));
    assert.ok(Array.isArray(compact.extended_candidates));
    assert.equal(compact.confirmation_candidates[0].early_signal_score, 55);
    assert.equal(compact.confirmation_candidates[0].candidate_stage, "confirmation");
    assert.equal(compact.confirmation_candidates[0].pool_context.pool, "core_and_opportunity");
    assert.equal(compact.research_queue[0].pool_context.inference_policy.ml_prediction_allowed, true);
    assert.equal(compact.dual_pool.schema, "research_universe.dual_pool.v1");
    assert.equal(compact.dual_pool.opportunity.candidates[0].pool_context.pool, "core_and_opportunity");
    assert.equal(compact.universe_meta.dual_pool.core.version_id, "core-2026-07");
    assert.equal(compact.market_ecology.state, "hot_money_expansion");
    assert.equal(compact.market_ecology.guard.changes_scanner_score, false);
    assert.equal(compact.strategy_router.primary_style, "event_momentum_with_confirmation");
    assert.ok(compact.strategy_router.retained_legacy_strategies.includes("multi_factor"));
    assert.deepEqual(
      compact.strategy_router.admission_regime_selection,
      full.strategy_router.admission_regime_selection
    );
  });

  it("full mode preserves payload", () => {
    const full = mockFullPayload();
    const out = compactScanPayload(full, { output_mode: "full" });
    assert.equal(out.strong_candidates[0].alpha_research_bundle, full.strong_candidates[0].alpha_research_bundle);
  });

  it("compact payload is much smaller than full", () => {
    const full = mockFullPayload();
    const compact = compactScanPayload(full);
    assert.ok(JSON.stringify(compact).length < JSON.stringify(full).length);
  });

  it("best_candidates defaults compact", () => {
    const full = mockFullPayload();
    const bc = compactBestCandidatesPayload(full, { top_n: 2 });
    assert.equal(bc.output_mode, "compact");
    assert.ok(Array.isArray(bc.research_queue));
    assert.ok(!payloadHasFullBundle(bc));
  });

  it("parseScanJsonFromStdout extracts JSON after report text", () => {
    const body = JSON.stringify({ ok: true, mode: "scan_top", summary: { scanned: 1 } }, null, 2);
    const stdout = `BACKTEST\nreport line\n\n${body}`;
    const parsed = parseScanJsonFromStdout(stdout);
    assert.equal(parsed.mode, "scan_top");
  });

  it("wrapper marks ok scan with long wall_ms as not timed out", () => {
    const full = mockFullPayload();
    const resp = buildWrapperScanResponse("scan_top", {}, { status: 0, error: null, stdout: "", stderr: "" }, full);
    assert.equal(resp.ok, true);
    assert.equal(resp.timed_out, false);
    assert.equal(resp.interpretation_guard.can_say_killed_or_timeout, false);
    assert.match(resp.interpretation_guard.if_slow_but_ok_say || "", /扫描完成/);
    assert.match(resp.duration_note || "", /耗时较长/);
    assert.equal(resp.scan.output_mode, "compact");
    assert.ok(!("stdout" in resp));
  });

  it("wrapper timeout only when spawn timed out", () => {
    const resp = buildWrapperScanResponse(
      "scan_top",
      {},
      { status: null, error: { code: "ETIMEDOUT", message: "timeout" }, stdout: "", stderr: "" },
      null
    );
    assert.equal(resp.ok, false);
    assert.equal(resp.timed_out, true);
    assert.equal(resp.error, "timeout");
    assert.equal(resp.interpretation_guard.can_say_killed_or_timeout, true);
  });

  it("wrapper flags mock or degraded scan payloads for cautious interpretation", () => {
    const full = mockFullPayload();
    full.universe_meta.sector_index = { source: "mock", degraded: true };
    const resp = buildWrapperScanResponse("scan_top", {}, { status: 0, error: null, stdout: "", stderr: "" }, full);
    assert.equal(resp.interpretation_guard.has_mock_or_degraded_data, true);
    assert.match(resp.interpretation_guard.mock_data_rule, /Do not infer sector strength/);
  });

  it("agent guide forbids false timeout claims", () => {
    const guide = fs.readFileSync(path.join(__dirname, "AGENT_MODULES_GUIDE.md"), "utf8");
    assert.match(guide, /禁止误报/);
    assert.match(guide, /timed_out=true/);
    assert.match(guide, /不得.*60.*180/);
  });

  it("compactUniverseMeta exposes snapshot and overlay provenance", () => {
    const { compactScanPayload } = require("./scan_output_compact");
    const full = mockFullPayload();
    full.universe_meta = {
      ...full.universe_meta,
      selected_source: "sina",
      source_origin: "config_default",
      funnel: {
        pre_pool_count: 300,
        deep_scan_count: 80,
        snapshot_source: "akshare_sina_spot",
        snapshot_ok: true
      },
      realtime_overlay: { enabled: true, quote_top_n: 30, quoted: 12, skipped: 18, unavailable: 0 }
    };
    const compact = compactScanPayload(full, {});
    assert.equal(compact.universe_meta.selected_source, "sina");
    assert.equal(compact.universe_meta.funnel.snapshot_source, "akshare_sina_spot");
    assert.equal(compact.universe_meta.scan_performance.realtime_overlay.quoted, 12);
  });

  it("compact row keeps weighted_score_components", () => {
    const full = mockFullPayload();
    full.strong_candidates[0].weighted_score_components = {
      base: { base_signal_score: 64 },
      multipliers: { factor_health_weight: 0.35 },
      major_penalties: ["factor_health_weight=0.35"],
      plain_language: "test"
    };
    const compact = compactScanPayload(full);
    assert.ok(compact.strong_candidates[0].weighted_score_components);
  });

  it("integration: scanner_results full file compacts without series", () => {
    const resultsPath = path.join(__dirname, "scanner_results.json");
    if (!fs.existsSync(resultsPath)) return;
    const full = JSON.parse(fs.readFileSync(resultsPath, "utf8"));
    const compact = compactScanPayload(full, { limit: 5 });
    assert.equal(compact.output_mode, "compact");
    assert.ok(compact.research_queue);
    assert.equal(payloadHasHeavySeries(compact), false);
  });
});
