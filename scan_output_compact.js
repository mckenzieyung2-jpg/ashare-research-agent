/**
 * Compact scan_top / best_candidates output for agent consumption — strips heavy series/bundles.
 */

const HEAVY_KEYS = new Set([
  "alpha_scanner",
  "alpha_research_bundle",
  "checks",
  "indicators",
  "multimodal_snapshot",
  "alpha_multimodal",
  "score_components",
  "research_quality_components",
  "value_score_components",
  "factor_diagnostics",
  "results"
]);

function buildAnalysisScope(payload = {}) {
  const rows = [].concat(payload.recommendations || [], payload.strong_candidates || [], payload.watch_candidates || []);
  const fundamentalsParticipated = rows.some((row) => row && row.value_score_components != null);
  return {
    schema: "ashare.scan_analysis_scope.v1",
    score_interpretation: "technical_and_market_activity_screening",
    is_fundamental_company_quality_score: false,
    fundamentals_participated_in_current_score: fundamentalsParticipated,
    current_run_note: fundamentalsParticipated ? "Mixed screening score, not a company-quality conclusion." : "No fundamental fields participate in this run's score.",
    required_follow_up: ["alpha_research", "mtf_signal"],
    decision_rule: "Do not describe scan ranking as company quality or a buy conclusion."
  };
}

function resolveScanOutputMode(options = {}) {
  if (options.debug === true || options.debug === "true") return "full";
  const raw = options.output_mode ?? options.outputMode;
  if (raw != null && String(raw).trim().toLowerCase() === "full") return "full";
  return "compact";
}

function compactScanRow(row, rank) {
  if (!row || typeof row !== "object") return null;
  const fa = row.factor_acceptance;
  let factorAcceptance = fa;
  if (typeof fa === "object" && fa !== null) {
    factorAcceptance = {
      accepted: fa.accepted ?? null,
      hard_reject: fa.hard_reject ?? null,
      soft_reject: fa.soft_reject ?? null
    };
  }
  return {
    rank: rank ?? row.rank ?? null,
    symbol: row.symbol ?? null,
    name: row.name ?? null,
    final_score: row.final_score ?? null,
    early_signal_score: row.early_signal_score ?? null,
    chase_risk_score: row.chase_risk_score ?? null,
    chase_risk_level: row.chase_risk_level ?? null,
    realtime_overheat_penalty: row.realtime_overheat_penalty ?? null,
    candidate_stage: row.candidate_stage ?? null,
    realtime_overlay_score: row.realtime_overlay_score ?? null,
    attention_score: row.attention_score ?? null,
    realtime_overlay: row.realtime_overlay ?? null,
    signal: row.signal ?? null,
    close: row.close ?? null,
    candidate_type: row.candidate_type ?? null,
    watch_level: row.watch_level ?? null,
    validation_layer: row.validation_layer ?? null,
    decision_tier: row.decision_tier ?? null,
    queue_tier: row.queue_tier ?? null,
    trend_score: row.trend_score ?? null,
    tape_heat_score: row.tape_heat_score ?? null,
    news_sentiment_score: row.news_sentiment_score ?? null,
    risk_score: row.risk_score ?? null,
    research_quality_score: row.research_quality_score ?? null,
    data_quality_score: row.data_quality_score ?? row.data_quality?.score ?? null,
    factor_health: row.factor_health ?? row.factor_diagnostics?.factor_health ?? null,
    rank_ic: row.rank_ic ?? null,
    factor_acceptance: factorAcceptance ?? row.factor_acceptance ?? null,
    soft_reject_reasons: row.soft_reject_reasons ?? [],
    hard_rejection_reasons: row.hard_reject_reasons ?? row.hard_rejection_reasons ?? [],
    why: row.primary_reasons ?? row.why ?? [],
    cautions: row.primary_risks ?? row.cautions ?? [],
    next_tool: row.next_tool ?? null,
    suggested_next_step: row.suggested_next_step ?? null,
    pool_context: row.pool_context ?? null,
    weighted_score_components:
      row.weighted_score_components ?? row.score_breakdown?.weighted_score_components ?? null
  };
}

function compactSummary(summary = {}, payload = {}) {
  return {
    scanned: summary.scanned ?? null,
    valid: summary.valid ?? null,
    candidates: summary.candidates ?? summary.strong_count ?? null,
    strong_count: summary.strong_count ?? null,
    watch_count: summary.watch_count ?? null,
    rejected_count: summary.rejected_count ?? null,
    current_regime: summary.current_regime ?? payload.market_regime?.overall?.regime ?? payload.market_regime?.regime ?? null,
    regime_probs: summary.regime_probs ?? null,
    regime_hints: summary.regime_hints ?? null,
    top_reject_reasons: summary.top_reject_reasons ?? payload.diagnostics?.top_reject_reasons ?? [],
    research_queue_note: summary.research_queue_note ?? null
  };
}

function compactMarketEcology(ecology = null) {
  if (!ecology || typeof ecology !== "object" || !ecology.schema) return null;
  return {
    schema: ecology.schema,
    mode: ecology.mode ?? null,
    as_of: ecology.as_of ?? null,
    state: ecology.state ?? null,
    confidence: ecology.confidence ?? null,
    snapshot_id: ecology.snapshot_id ?? null,
    snapshot_hash: ecology.snapshot_hash ?? null,
    dimensions: ecology.dimensions ?? null,
    conflicts: ecology.conflicts ?? [],
    missing_evidence: ecology.missing_evidence ?? [],
    retail_sentiment: ecology.retail_sentiment ?? null,
    speculative_capital: ecology.speculative_capital ?? null,
    coverage: ecology.coverage ?? null,
    drivers: ecology.drivers ?? [],
    guard: ecology.guard ?? null
  };
}

function compactStrategyRouter(router = null) {
  if (!router || typeof router !== "object" || !router.schema) return null;
  return {
    schema: router.schema,
    mode: router.mode ?? null,
    ecology_state: router.ecology_state ?? null,
    primary_style: router.primary_style ?? null,
    research_priority: router.research_priority ?? [],
    suppressed_styles: router.suppressed_styles ?? [],
    retained_legacy_strategies: router.retained_legacy_strategies ?? [],
    executable_strategy_ids: router.executable_strategy_ids ?? [],
    research_only_concepts: router.research_only_concepts ?? [],
    route_decision: router.route_decision ?? null,
    admission_regime_selection: router.admission_regime_selection ?? null,
    rationale: router.rationale ?? [],
    confidence: router.confidence ?? null,
    guard: router.guard ?? null
  };
}

function compactDualPool(dualPool = {}) {
  if (!dualPool || typeof dualPool !== "object" || !dualPool.schema) return null;
  const opportunity = dualPool.opportunity || {};
  return {
    schema: dualPool.schema,
    as_of: dualPool.as_of ?? null,
    policy: dualPool.policy ?? null,
    core: dualPool.core ?? null,
    counts: dualPool.counts ?? null,
    opportunity: {
      schema: opportunity.schema ?? null,
      as_of: opportunity.as_of ?? null,
      source: opportunity.source ?? null,
      training_membership_effect: opportunity.training_membership_effect ?? null,
      candidate_count: opportunity.candidate_count ?? null,
      candidates: (opportunity.candidates || []).map((row) => ({
        rank: row.rank ?? null,
        symbol: row.symbol ?? null,
        name: row.name ?? null,
        scanner_score: row.scanner_score ?? null,
        candidate_stage: row.candidate_stage ?? null,
        chase_risk_level: row.chase_risk_level ?? null,
        research_gate: row.research_gate ?? null,
        pool_context: row.pool_context ?? null
      }))
    },
    compatibility: dualPool.compatibility ?? null
  };
}

function compactUniverseMeta(universeMeta = {}, payload = {}) {
  const um = universeMeta || {};
  const sp = um.scan_performance || {};
  const funnel = um.funnel || {};
  const dualPool = um.dual_pool ?? payload.dual_pool;
  const wallMs = sp.wall_ms ?? sp.wallMs ?? null;
  const rt = um.realtime_overlay || sp.realtime_overlay || null;
  return {
    scanner_depth: payload.scanner_depth ?? um.scanner_depth ?? null,
    alpha_validation_level: payload.alpha_validation_level ?? um.alpha_validation_level ?? null,
    selected_source: um.selected_source ?? null,
    source_origin: um.source_origin ?? null,
    scan_performance: {
      wall_ms: wallMs,
      fetch_ms: sp.fetch_ms ?? sp.fetchMs ?? null,
      compute_ms: sp.compute_ms ?? sp.computeMs ?? null,
      layered_scan: sp.layered_scan ?? null,
      realtime_overlay: rt
        ? {
            enabled: rt.enabled ?? null,
            quote_top_n: rt.quote_top_n ?? null,
            quoted: rt.quoted ?? null,
            skipped: rt.skipped ?? null,
            unavailable: rt.unavailable ?? null
          }
        : null,
      ...(Number.isFinite(wallMs) && wallMs > 60000
        ? { duration_note: "扫描完成，但耗时较长，主要瓶颈是数据拉取。" }
        : {})
    },
    funnel: {
      pre_pool_size: funnel.pre_pool_count ?? um.pre_pool_size ?? null,
      deep_scan_size: funnel.deep_scan_count ?? um.scanned_count ?? null,
      output_count: funnel.output_count ?? null,
      snapshot_source: funnel.snapshot_source ?? um.snapshot_source ?? null,
      bulk_snapshot_preference: funnel.bulk_snapshot_preference ?? null,
      snapshot_ok: funnel.snapshot_ok ?? null
    },
    dual_pool: dualPool
      ? {
          schema: dualPool.schema ?? null,
          as_of: dualPool.as_of ?? null,
          core: dualPool.core ?? null,
          counts: dualPool.counts ?? null
        }
      : null
  };
}

function compactResearchQueue(queue = []) {
  return (queue || []).map((item) => ({
    rank: item.rank,
    symbol: item.symbol,
    name: item.name,
    candidate_stage: item.candidate_stage ?? null,
    final_score: item.final_score ?? null,
    early_signal_score: item.early_signal_score ?? null,
    chase_risk_score: item.chase_risk_score ?? null,
    chase_risk_level: item.chase_risk_level ?? null,
    realtime_overlay_score: item.realtime_overlay_score ?? null,
    attention_score: item.attention_score ?? null,
    priority_score: item.priority_score,
    queue_tier: item.queue_tier,
    candidate_type: item.candidate_type,
    validation_layer: item.validation_layer,
    next_tool: item.next_tool,
    why_research: item.why_research ?? [],
    why_not_buy_now: item.why_not_buy_now ?? [],
    blocking_risks: item.blocking_risks ?? [],
    required_checks: item.required_checks ?? [],
    pool_context: item.pool_context ?? null
  }));
}

function compactScanPayload(payload, options = {}) {
  if (!payload || typeof payload !== "object") return payload;
  if (resolveScanOutputMode(options) === "full") return payload;

  const limit = options.limit ?? options.topN ?? null;
  const sliceN = (arr) => {
    if (!Array.isArray(arr)) return [];
    return limit != null ? arr.slice(0, limit) : arr;
  };

  const out = {
    ok: true,
    mode: payload.mode || "scan_top",
    output_mode: "compact",
    generated_at: payload.generated_at ?? null,
    scanner_depth: payload.scanner_depth ?? null,
    alpha_validation_level: payload.alpha_validation_level ?? null,
    analysis_scope: buildAnalysisScope(payload),
    summary: compactSummary(payload.summary, payload),
    universe_meta: compactUniverseMeta(payload.universe_meta, payload),
    dual_pool: compactDualPool(payload.dual_pool),
    market_ecology: compactMarketEcology(payload.market_ecology),
    strategy_router: compactStrategyRouter(payload.strategy_router),
    research_queue: compactResearchQueue(payload.research_queue),
    confirmation_candidates: sliceN(payload.confirmation_candidates).map((r, i) => compactScanRow(r, i + 1)),
    early_watch_candidates: sliceN(payload.early_watch_candidates).map((r, i) => compactScanRow(r, i + 1)),
    extended_candidates: sliceN(payload.extended_candidates).map((r, i) => compactScanRow(r, i + 1)),
    strong_candidates: sliceN(payload.strong_candidates).map((r, i) => compactScanRow(r, i + 1)),
    watch_candidates: sliceN(payload.watch_candidates).map((r, i) => compactScanRow(r, i + 1)),
    rejected_candidates: sliceN(payload.rejected_candidates).map((r, i) => compactScanRow(r, i + 1)),
    recommendations: sliceN(payload.recommendations).map((r, i) => compactScanRow(r, r.rank ?? i + 1)),
    scan_report_text: payload.scan_report_text ?? null,
    output_file: payload.output_file ?? null
  };

  return out;
}

function compactBestCandidatesPayload(scan, options = {}) {
  if (!scan || typeof scan !== "object") return scan;
  if (resolveScanOutputMode(options) === "full") {
    return {
      ok: true,
      output_mode: "full",
      generated_at: scan.generated_at,
      summary: scan.summary,
      universe_meta: scan.universe_meta,
      research_queue: scan.research_queue,
      recommendations: scan.recommendations,
      strong_candidates: scan.strong_candidates,
      watch_candidates: scan.watch_candidates
    };
  }
  const topN = options.top_n ?? options.topN ?? 5;
  return {
    ok: true,
    output_mode: "compact",
    mode: "best_candidates",
    analysis_scope: buildAnalysisScope(scan),
    generated_at: scan.generated_at ?? null,
    summary: compactSummary(scan.summary, scan),
    universe_meta: compactUniverseMeta(scan.universe_meta, scan),
    dual_pool: compactDualPool(scan.dual_pool),
    market_regime: scan.market_regime ?? scan.universe_meta?.market_regime ?? null,
    market_ecology: compactMarketEcology(scan.market_ecology),
    strategy_router: compactStrategyRouter(scan.strategy_router),
    research_queue: compactResearchQueue(scan.research_queue).slice(0, topN),
    confirmation_candidates: (scan.confirmation_candidates || []).slice(0, topN).map((r, i) => compactScanRow(r, i + 1)),
    early_watch_candidates: (scan.early_watch_candidates || []).slice(0, topN).map((r, i) => compactScanRow(r, i + 1)),
    extended_candidates: (scan.extended_candidates || []).slice(0, topN).map((r, i) => compactScanRow(r, i + 1)),
    recommendations: (scan.recommendations || []).slice(0, topN).map((r, i) => compactScanRow(r, r.rank ?? i + 1)),
    strong_candidates: (scan.strong_candidates || []).slice(0, topN).map((r, i) => compactScanRow(r, i + 1)),
    watch_candidates: (scan.watch_candidates || []).slice(0, topN).map((r, i) => compactScanRow(r, i + 1))
  };
}

function payloadHasHeavySeries(payload) {
  if (!payload) return false;
  const text = JSON.stringify(payload);
  return (
    text.includes("rolling_ic") &&
    (text.includes('"series"') || text.includes('"windows"'))
  );
}

function payloadHasFullBundle(payload) {
  if (!payload) return false;
  const rows = []
    .concat(payload.strong_candidates || [], payload.watch_candidates || [], payload.results || [])
    .filter(Boolean);
  for (const row of rows) {
    if (row.alpha_research_bundle && typeof row.alpha_research_bundle === "object" && Object.keys(row.alpha_research_bundle).length > 2) {
      return true;
    }
    if (row.alpha_scanner?.rolling_ic?.series?.length) return true;
    if (row.checks && Object.keys(row.checks).length > 0) return true;
    if (row.indicators && Object.keys(row.indicators).length > 0) return true;
  }
  return false;
}

function parseScanJsonFromStdout(stdout) {
  if (!stdout || typeof stdout !== "string") return null;
  const marker = stdout.indexOf('{\n  "banner"');
  const alt = stdout.indexOf('{\n  "mode":');
  const alt2 = stdout.indexOf('{\n  "ok":');
  let start = -1;
  for (const idx of [alt2, alt, marker, stdout.lastIndexOf("{")]) {
    if (idx >= 0) {
      start = idx;
      break;
    }
  }
  if (start < 0) return null;
  const slice = stdout.slice(start);
  try {
    return JSON.parse(slice);
  } catch (_) {
    const end = slice.lastIndexOf("\n}\n");
    if (end > 0) {
      try {
        return JSON.parse(slice.slice(0, end + 2));
      } catch (_e) {
        return null;
      }
    }
    return null;
  }
}

function filterStderrForAgent(stderr) {
  if (!stderr) return "";
  return String(stderr)
    .split("\n")
    .filter((line) => !/^\s*\d+\/\d+\s/.test(line) && !line.includes("█") && !line.includes("bulk_snapshot"))
    .join("\n")
    .trim();
}

function detectMockOrDegraded(payload) {
  if (!payload) return false;
  const text = JSON.stringify(payload).toLowerCase();
  return (
    text.includes('"is_mock":true') ||
    text.includes('"mock"') ||
    text.includes("mock_data") ||
    text.includes("mock_fallback_blocked") ||
    text.includes('"degraded":true') ||
    text.includes('"stale":true')
  );
}

function buildInterpretationGuard(base, parsedPayload) {
  const stderr = String(base.stderr_filtered || "");
  const hardFailureText = /killed|sigkill|timeout/i.test(stderr);
  const canSayKilledOrTimeout = base.timed_out === true || (base.ok === false && hardFailureText);
  const wallMs = parsedPayload?.universe_meta?.scan_performance?.wall_ms ?? null;
  const hasMockOrDegradedData = detectMockOrDegraded(parsedPayload);
  return {
    can_say_killed_or_timeout: canSayKilledOrTimeout,
    timeout_or_killed_evidence: canSayKilledOrTimeout
      ? [base.timed_out ? "timed_out=true" : null, hardFailureText ? "stderr mentions killed/SIGKILL/timeout" : null].filter(Boolean)
      : [],
    if_slow_but_ok_say: base.ok === true && Number.isFinite(wallMs) && wallMs > 60000
      ? "扫描完成，但耗时较长，主要瓶颈是数据拉取。"
      : null,
    has_mock_or_degraded_data: hasMockOrDegradedData,
    mock_data_rule: hasMockOrDegradedData
      ? "Do not infer sector strength or market leadership from mock/degraded data; report it as unavailable/degraded and rely on real scan rows only."
      : null
  };
}

function buildWrapperScanResponse(toolName, args, spawnResult, parsedPayload) {
  const timedOut = !!(spawnResult.error && spawnResult.error.code === "ETIMEDOUT");
  const mode = resolveScanOutputMode(args);
  const base = {
    ok: spawnResult.status === 0 && !timedOut,
    tool: toolName,
    timed_out: timedOut,
    output_mode: mode,
    banner: "BACKTEST / RESEARCH ONLY",
    not_financial_advice: true,
    exit_code: spawnResult.status,
    stderr_filtered: filterStderrForAgent(spawnResult.stderr)
  };
  if (timedOut) {
    return {
      ...base,
      interpretation_guard: buildInterpretationGuard({ ...base, ok: false }, parsedPayload),
      ok: false,
      error: "timeout",
      error_detail: spawnResult.error?.message || "command timed out"
    };
  }
  if (!parsedPayload) {
    return {
      ...base,
      interpretation_guard: buildInterpretationGuard(base, parsedPayload),
      error: "failed_to_parse_scan_output",
      stdout_preview: String(spawnResult.stdout || "").slice(0, 2000)
    };
  }
  const wallMs = parsedPayload.universe_meta?.scan_performance?.wall_ms;
  if (Number.isFinite(wallMs) && wallMs > 60000) {
    base.duration_note = "扫描完成，但耗时较长，主要瓶颈是数据拉取。";
  }
  if (toolName === "scan_top") {
    const scan = mode === "full" ? parsedPayload : compactScanPayload(parsedPayload, args);
    return {
      ...base,
      interpretation_guard: buildInterpretationGuard(base, parsedPayload),
      scan,
      scan_report_text: parsedPayload.scan_report_text || null
    };
  }
  if (toolName === "best_candidates") {
    return {
      ...base,
      interpretation_guard: buildInterpretationGuard(base, parsedPayload),
      ...compactBestCandidatesPayload(parsedPayload, { ...args, top_n: args.top_n })
    };
  }
  return base;
}

module.exports = {
  buildAnalysisScope,
  HEAVY_KEYS,
  resolveScanOutputMode,
  compactScanRow,
  compactMarketEcology,
  compactStrategyRouter,
  compactScanPayload,
  compactBestCandidatesPayload,
  payloadHasHeavySeries,
  payloadHasFullBundle,
  parseScanJsonFromStdout,
  filterStderrForAgent,
  buildInterpretationGuard,
  buildWrapperScanResponse
};
