const fs = require("fs");
const path = require("path");
const { writeJsonAtomic } = require("./atomic_json_store");
const { runtimePath } = require("./runtime_paths");
const config = require("./config.json");
const { addCalendarDays } = require("./data_provider");
const { runMarketScan } = require("./market_scanner");
const { runBacktest } = require("./backtest");
const { allocatePortfolio } = require("./portfolio_allocator");
const { buildAgentSummary } = require("./agent_summary");
const research = require("./research");
const { evaluateFactorAcceptance } = require("./research/factor_acceptance_gate");
const { computeResearchQualityScore } = require("./research/research_quality_score");
const { loadBarsSession, toDataPayload } = require("./research/bars_session");
const { buildResearchValidationReport, writeResearchValidationReport } = require("./research/research_validation_report");

const REPORT_PATH = runtimePath("reports", "full_pipeline_check_report.json");
const VALIDATION_REPORT_PATH = runtimePath("reports", "research_validation_report.json");
const BANNER = "BACKTEST / RESEARCH ONLY";
const ADVICE = "NOT FINANCIAL ADVICE";

function stackShort(err) {
  if (!err || !err.stack) return null;
  return err.stack.split("\n").slice(0, 3).join("\n");
}

function defaultSymbolRecommendations(limit = 3) {
  return (config.default_symbols || []).slice(0, limit).map((sym) => ({
    symbol: sym,
    name: sym,
    final_score: 50,
    indicators: { atr_pct: 0.02, volatility: 0.02 }
  }));
}

async function resolveMaybePromise(value) {
  return Promise.resolve(value);
}

async function resolveBarsFromDataPayload(dataPayload, symbol, startDate, endDate, warnings) {
  if (dataPayload?.bars?.length) {
    return {
      source: dataPayload.source,
      bars: dataPayload.bars,
      quality: dataPayload.quality,
      bars_source: dataPayload.bars_source || "data_payload"
    };
  }
  warnings.push("data_payload_missing_refetch_bars");
  const session = await loadBarsSession({ symbol, startDate, endDate, useCase: "backtest" });
  return {
    source: session.source,
    bars: session.bars,
    quality: session.quality,
    bars_source: "refetch"
  };
}

function stageResult(name, fn) {
  const started = Date.now();
  return Promise.resolve()
    .then(fn)
    .then((data) => ({
      stage: name,
      ok: true,
      duration_ms: Date.now() - started,
      data
    }))
    .catch((err) => ({
      stage: name,
      ok: false,
      duration_ms: Date.now() - started,
      error: err.message || String(err),
      stack_short: stackShort(err)
    }));
}

async function runFullPipelineCheck(options = {}) {
  const cfg = config.full_pipeline_check || {};
  const symbol = options.symbol || cfg.symbol || config.default_symbols?.[0] || "600519.SH";
  const endDate = new Date().toISOString().slice(0, 10);
  const startDate = addCalendarDays(endDate, -(Number(cfg.backtest_days || 90) + 30));
  const backtestStart = addCalendarDays(endDate, -(Number(cfg.backtest_days || 90)));
  const arCfg = config.alpha_research || {};
  const warnings = [];
  let scanPayload = null;
  let dataPayload = null;
  let barsSession = null;

  const stages = [];

  stages.push(
    await stageResult("data", async () => {
      barsSession = await loadBarsSession({ symbol, startDate, endDate, useCase: "backtest" });
      if (!barsSession.bars.length) throw new Error("no bars loaded");
      dataPayload = toDataPayload(barsSession);
      dataPayload.bars_source = "bars_session";
      return {
        symbol,
        source: barsSession.source,
        bar_count: barsSession.bars.length,
        data_quality_score: barsSession.quality?.score ?? null,
        session_key: barsSession.key
      };
    })
  );

  stages.push(
    await stageResult("scan", async () => {
      scanPayload = await runMarketScan({
        maxSymbols: Number(cfg.scan_max_symbols || 5),
        fastScan: true,
        write: false
      });
      const valid = (scanPayload.results || []).filter((r) => !r.skipped);
      return {
        scanned: scanPayload.summary?.scanned ?? 0,
        valid: scanPayload.summary?.valid ?? valid.length,
        rejected_factor_count: scanPayload.summary?.rejected_factor_count ?? 0,
        current_regime: scanPayload.summary?.current_regime || null,
        regime_probs: scanPayload.summary?.regime_probs || null,
        top_symbol: valid[0]?.symbol || null,
        recommendation_count: (scanPayload.recommendations || []).length
      };
    })
  );

  if (!stages.find((s) => s.stage === "scan" && s.ok)) {
    warnings.push("scan_stage_failed_allocation_may_use_default_symbols");
  }

  stages.push(
    await stageResult("alpha_research", async () => {
      const dataStage = stages.find((s) => s.stage === "data");
      if (!dataStage?.ok) throw new Error("data stage failed");
      const { source, bars, bars_source } = await resolveBarsFromDataPayload(
        dataPayload,
        symbol,
        startDate,
        endDate,
        warnings
      );
      if (!bars.length) throw new Error("no bars for alpha_research");
      const { runAlphaResearchReport } = require("./research/alpha_research_runner");
      const arReport = await runAlphaResearchReport(symbol, {
        dateRange: { startDate, endDate },
        config: arCfg
      });
      if (!arReport.ok) throw new Error(arReport.error || "alpha_research failed");
      const bundle = arReport.alpha_research_bundle;
      const gate = evaluateFactorAcceptance({
        factor_diagnostics: bundle.factor_diagnostics,
        rolling_ic: bundle.rolling_ic,
        robustness: bundle.robustness,
        overfit: bundle.overfit,
        decay: bundle.decay,
        purged_cv: bundle.purged_cv,
        feature_correlation: arReport.feature_correlation
      });
      const qualityScore =
        dataPayload?.quality?.score ?? dataStage.data?.data_quality_score ?? null;
      const rqs = computeResearchQualityScore(bundle, gate, { score: qualityScore });
      const fund = arReport.fundamentals_snapshot || {};
      const hasFundField = ["pe", "pb", "roe"].some((k) => fund[k] != null);
      const v41Checks = {
        factor_orientation_present: Boolean(arReport.factor_orientation?.selected),
        share_volume_usable_ratio: arReport.share_volume_usable_ratio ?? null,
        fundamentals_field_present: hasFundField || fund.skipped === true,
        orientation_unstable_field_present:
          arReport.factor_orientation != null &&
          Object.prototype.hasOwnProperty.call(arReport.factor_orientation, "orientation_unstable")
      };
      if (v41Checks.share_volume_usable_ratio == null) {
        warnings.push("v41_check_missing_share_volume_usable_ratio");
      }
      return {
        symbol,
        source,
        bars_source,
        factor_lineage: bundle.factor_lineage,
        factor_orientation: arReport.factor_orientation,
        share_volume_usable_ratio: arReport.share_volume_usable_ratio,
        volume_enrichment_source: arReport.volume_enrichment?.source || null,
        fundamentals_snapshot: fund.skipped ? { skipped: true } : { pe: fund.pe, pb: fund.pb, roe: fund.roe },
        v41_checks: v41Checks,
        factor_acceptance: gate,
        research_quality_score: rqs.score,
        regime: bundle.regime,
        regime_stratified: bundle.regime_stratified
      };
    })
  );

  stages.push(
    await stageResult("validation", async () => {
      const dataStage = stages.find((s) => s.stage === "data");
      if (!dataStage?.ok || !barsSession) throw new Error("data stage failed");
      const validationReport = buildResearchValidationReport({
        symbol,
        bars: barsSession.bars,
        data_quality: barsSession.quality,
        factor_style: "scanner",
        forward_horizon: Number(arCfg.forward_horizon || 5)
      });
      validationReport.bars_session = {
        key: barsSession.key,
        bar_count: barsSession.bars.length,
        source: barsSession.source
      };
      writeResearchValidationReport(validationReport, VALIDATION_REPORT_PATH);
      return {
        research_quality_score: validationReport.research_quality_score,
        validation_warnings: validationReport.warnings,
        output_file: path.basename(VALIDATION_REPORT_PATH)
      };
    })
  );

  stages.push(
    await stageResult("backtest", async () => {
      const result = await resolveMaybePromise(
        runBacktest(symbol, backtestStart, endDate, "ema_macd_vol", { barsSession })
      );
      return {
        symbol,
        trade_count: result.trade_count,
        total_return_pct: result.total_return_pct,
        regime: result.regime || null,
        bars_source: result.bars_source || null
      };
    })
  );

  stages.push(
    await stageResult("allocation", async () => {
      const scanStage = stages.find((s) => s.stage === "scan");
      let recommendations = [];
      let recommendation_source = "none";

      if (scanStage?.ok && scanPayload) {
        recommendations = scanPayload.recommendations || scanPayload.results || [];
        recommendation_source = "scan_payload";
      } else if (scanPayload) {
        recommendations = scanPayload.recommendations || scanPayload.results || [];
        recommendation_source = "scan_payload_degraded";
        warnings.push("allocation_reused_scan_payload_after_scan_stage_error");
      } else {
        warnings.push("scan_payload_unavailable_using_default_symbols");
      }

      if (!recommendations.length) {
        recommendations = defaultSymbolRecommendations(3);
        recommendation_source = "default_symbols_fallback";
        warnings.push("allocation_used_default_symbols_fallback");
      }

      const alloc = allocatePortfolio(recommendations);
      return {
        allocation_mode: alloc.allocation_mode,
        symbol_count: alloc.weights?.length || 0,
        allocated_weight_sum: alloc.allocated_weight_sum,
        portfolio_atr_risk: alloc.allocation_summary?.portfolio_atr_risk ?? null,
        recommendation_source
      };
    })
  );

  stages.push(
    await stageResult("agent_summary", async () => {
      const summary = await buildAgentSummary();
      return {
        has_text: Boolean(summary.text),
        has_json: Boolean(summary.json),
        market_regime: summary.json?.market_regime || null,
        research_quality_score: summary.json?.research_quality_score ?? null
      };
    })
  );

  const okCount = stages.filter((s) => s.ok).length;
  const report = {
    banner: BANNER,
    advice: ADVICE,
    simulation_only: true,
    not_financial_advice: true,
    generated_at: new Date().toISOString(),
    symbol,
    ok: okCount === stages.length,
    degraded: okCount > 0 && okCount < stages.length,
    warnings: [...new Set(warnings)],
    stages_passed: okCount,
    stages_total: stages.length,
    stages,
    output_file: path.basename(REPORT_PATH),
    validation_report_file: path.basename(VALIDATION_REPORT_PATH)
  };

  writeJsonAtomic(REPORT_PATH, report);
  return report;
}

module.exports = {
  REPORT_PATH,
  VALIDATION_REPORT_PATH,
  runFullPipelineCheck,
  stackShort,
  resolveBarsFromDataPayload,
  resolveMaybePromise
};
