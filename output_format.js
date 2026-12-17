/**
 * CLI output modes: full | compact | summary
 */
const config = require("./config.json");

const OUTPUT_MODES = new Set(["full", "compact", "summary"]);

function normalizeOutputMode(raw) {
  const v = String(raw || "").trim().toLowerCase();
  if (OUTPUT_MODES.has(v)) return v;
  return null;
}

function resolveOutputMode(options = {}) {
  const fromOpt = normalizeOutputMode(options.outputMode ?? options.output_mode);
  if (fromOpt) return fromOpt;
  const fromEnv = normalizeOutputMode(process.env.OPENCLAW_OUTPUT_MODE);
  if (fromEnv) return fromEnv;
  const fromCfg = normalizeOutputMode(config.cli?.default_output_mode);
  return fromCfg || "full";
}

function parseOutputToken(token) {
  const low = String(token || "").trim().toLowerCase();
  if (OUTPUT_MODES.has(low)) return low;
  if (/^output_mode=(full|compact|summary)$/.test(low)) return low.split("=")[1];
  return null;
}

function compactAlphaResearchReport(report) {
  const diag = report.alpha_research_bundle?.factor_diagnostics || {};
  const { compactFactorTearsheet } = require("./research/factor_tearsheet");
  const out = {
    ok: report.ok,
    symbol: report.symbol,
    one_liner: buildAlphaResearchOneLiner(report),
    date_range: report.date_range,
    data_source: report.data_source,
    factor_mode: report.factor_mode,
    factor_health: diag.factor_health,
    rank_ic: diag.rank_ic,
    factor_acceptance: report.factor_acceptance,
    factor_tearsheet: compactFactorTearsheet(report.factor_tearsheet),
    sentiment_summary: report.sentiment_summary,
    multimodal_snapshot: report.multimodal_snapshot
      ? {
          fused: report.multimodal_snapshot.fused,
          weights: report.multimodal_snapshot.weights,
          weighted: report.multimodal_snapshot.weighted,
          arm_details: report.multimodal_snapshot.arm_details
        }
      : null,
    data_warnings: report.data_warnings,
    liquidity_metrics: report.liquidity_metrics
  };
  if (report.fundamentals_snapshot && !report.fundamentals_snapshot.skipped) {
    out.fundamentals_snapshot = report.fundamentals_snapshot;
  }
  return out;
}

function buildAlphaResearchOneLiner(report) {
  const diag = report.alpha_research_bundle?.factor_diagnostics || {};
  const orient = report.factor_orientation || {};
  const dr = report.date_range || {};
  const sent = report.sentiment_summary || {};
  const liq = report.liquidity_metrics || {};
  const ext = dr.auto_extended_end_to_latest ? " [extended]" : "";
  const f = report.fundamentals_snapshot;
  const fund =
    f && !f.skipped && f.pe != null ? ` PE=${f.pe}` : f && !f.skipped && f.pb != null ? ` PB=${f.pb}` : "";
  const shareVol = liq.share_volume_usable_ratio ?? report.share_volume_usable_ratio;
  const orientTag =
    orient.selected && orient.selected !== "momentum" ? ` orient=${orient.selected}` : "";
  return (
    `${report.symbol}${ext} | ${dr.start_date}→${dr.end_date} | ${report.data_source} | ` +
    `svol=${shareVol ?? "n/a"} liq=${liq.liquidity_usable_ratio ?? report.volume_usable_ratio ?? "n/a"} | ` +
    `IC=${diag.rank_ic ?? orient.rank_ic ?? "n/a"} raw=${orient.rank_ic_raw ?? "n/a"} health=${diag.factor_health ?? orient.factor_health ?? "n/a"}${orientTag} | ` +
    `sent=${sent.sentiment_label || "n/a"}(${sent.sentiment_score ?? "n/a"})` +
    `${fund}` +
    (report.data_warnings?.length ? ` | warn=${report.data_warnings.join(",")}` : "")
  );
}

function buildAlphaResearchTextSummary(report) {
  return buildAlphaResearchOneLiner(report);
}

function compactWalkForward(wf) {
  if (!wf || typeof wf !== "object") return wf;
  return {
    enabled: wf.enabled,
    reason: wf.reason || null,
    train_days: wf.train_days,
    test_days: wf.test_days,
    step_days: wf.step_days,
    summary: wf.summary || null
  };
}

function compactBacktestResult(report) {
  if (!report || typeof report !== "object") return report;
  const compact = { ...report, output_mode: "compact" };
  delete compact.equity_curve_preview;
  delete compact.decision_trace_preview;
  delete compact.signal_funnel;
  if (Array.isArray(report.equity_curve_preview) && report.equity_curve_preview.length) {
    compact.equity_curve_points = report.equity_curve_preview.length;
    compact.equity_curve_endpoints = [
      report.equity_curve_preview[0],
      report.equity_curve_preview[report.equity_curve_preview.length - 1]
    ];
  }
  if (Array.isArray(report.trades_preview)) compact.trades_preview = report.trades_preview.slice(-3);
  if (report.walk_forward) compact.walk_forward = compactWalkForward(report.walk_forward);
  compact.omitted_fields = ["equity_curve_preview", "decision_trace_preview", "signal_funnel", "walk_forward.segments"];
  return compact;
}

function compactCompareResult(report) {
  if (!report || typeof report !== "object") return report;
  const compact = { ...report, output_mode: "compact" };
  delete compact.metrics;
  compact.omitted_fields = ["metrics", "metrics.equity_curve_preview", "metrics.decision_trace_preview", "metrics.signal_funnel"];
  return compact;
}

function compactCompareBasketResult(report) {
  if (!report || typeof report !== "object") return report;
  return {
    ...report,
    output_mode: "compact",
    strategies: (report.strategies || []).map((row) => ({
      strategy: row.strategy,
      basket_avg_return_pct: row.basket_avg_return_pct,
      basket_avg_max_drawdown_pct: row.basket_avg_max_drawdown_pct,
      basket_total_trades: row.basket_total_trades
    })),
    omitted_fields: ["strategies.by_symbol"]
  };
}

function compactPairBacktestResult(report) {
  if (!report || typeof report !== "object") return report;
  return {
    ...report,
    output_mode: "compact",
    trade_preview: Array.isArray(report.trade_preview) ? report.trade_preview.slice(-5) : report.trade_preview,
    curve_preview: Array.isArray(report.curve_preview) ? report.curve_preview.slice(-5) : report.curve_preview
  };
}

function buildBacktestTextSummary(report) {
  if (!report || typeof report !== "object") return "";
  return `${report.symbol} ${report.start_date}→${report.end_date} ${report.strategy} | ` +
    `ret=${report.total_return_pct}% ann=${report.annualized_return_pct}% ` +
    `sharpe=${report.sharpe_ratio} dd=${report.max_drawdown_pct}% trades=${report.trade_count}`;
}

function buildCompareTextSummary(report) {
  if (!report || typeof report !== "object") return "";
  const rows = Array.isArray(report.baseline_vs_new) ? report.baseline_vs_new : [];
  const table = rows.map((m) =>
    `${m.strategy} ret=${m.total_return_pct}% sharpe=${m.sharpe_ratio} dd=${m.max_drawdown_pct}% trades=${m.trade_count ?? m.basket_total_trades}`
  ).join(" ; ");
  return `${report.symbol || (report.symbols || []).join(",")} ${report.start_date}→${report.end_date} winner=${report.winner_strategy} | ${table}`;
}

function emitReport(report, options = {}) {
  const mode = resolveOutputMode(options);
  const banner = options.banner;
  if (banner) {
    console.log(banner);
  }
  if (mode === "summary") {
    const line = options.textSummary || buildAlphaResearchOneLiner(report);
    console.log(line);
    return;
  }
  const payload =
    mode === "compact" && options.compactFn ? options.compactFn(report) : report;
  console.log(JSON.stringify(payload, null, mode === "compact" ? 0 : 2));
}

module.exports = {
  OUTPUT_MODES,
  resolveOutputMode,
  parseOutputToken,
  compactAlphaResearchReport,
  compactBacktestResult,
  compactCompareResult,
  compactCompareBasketResult,
  compactPairBacktestResult,
  buildBacktestTextSummary,
  buildCompareTextSummary,
  buildAlphaResearchTextSummary,
  buildAlphaResearchOneLiner,
  emitReport
};
