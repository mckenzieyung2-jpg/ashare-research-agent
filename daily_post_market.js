const fs = require("fs");
const path = require("path");
const { writeJsonAtomic } = require("./atomic_json_store");
const { runtimePath } = require("./runtime_paths");
const config = require("./config.json");
const { runMarketScan } = require("./market_scanner");
const { runPairsUniverse } = require("./pairs_trading");
const { getSentiment } = require("./sentiment_engine");
const { buildAgentSummary, runPoolConcurrent } = require("./agent_summary");
const { buildDualTrackSnapshot } = require("./dual_drive_coordinator");

const PACKET_PATH = runtimePath("reports", "daily_context_packet.json");

async function fetchSentimentBatch(symbols, concurrency = 5) {
  const list = [...new Set(symbols.filter(Boolean))];
  return runPoolConcurrent(list, concurrency, async (sym) => {
    try {
      const s = await getSentiment(sym, { from_scan: true });
      return {
        symbol: sym,
        sentiment_score: s.sentiment_score,
        sentiment_label: s.sentiment_label,
        confidence: s.confidence,
        source: s.source,
        news_source: s.news_source,
        headline_count: s.headline_count,
        top_reason: (s.top_reasons && s.top_reasons[0]) || null,
        sentiment_shift: Math.abs(s.sentiment_score || 0) >= 0.35 ? "notable" : "normal"
      };
    } catch (e) {
      return { symbol: sym, error: e.message || String(e) };
    }
  });
}

async function buildDailyContextPacket(options = {}) {
  const maxSymbols = Number(options.max_symbols ?? options.maxSymbols ?? 30);
  const scanTopK = Number(options.scan_top_k ?? options.scanTopK ?? 5);
  const pairsTopK = Number(options.pairs_top_k ?? options.pairsTopK ?? 10);
  const write = options.write !== false;
  const funnelOpts = {
    preSortBy: options.preSortBy ?? options.pre_sort_by,
    minAmount: options.minAmount ?? options.min_amount
  };

  const scanStarted = Date.now();
  const scan = await runMarketScan({
    maxSymbols,
    topN: scanTopK,
    detailLevel: "compact",
    write: false,
    ...funnelOpts
  });
  const scanEnded = Date.now();

  const pairsStarted = Date.now();
  const pairs = await runPairsUniverse(pairsTopK, maxSymbols, funnelOpts);
  const pairsEnded = Date.now();

  const topSymbols = (scan.summary?.top5 || scan.results || [])
    .map((r) => r.symbol)
    .filter(Boolean);
  const sentimentSymbols = [
    ...new Set([...(config.default_symbols || []), ...topSymbols])
  ].slice(0, Math.max(scanTopK, 5));

  const sentimentStarted = Date.now();
  const sentimentRows = await fetchSentimentBatch(sentimentSymbols, 5);
  const sentimentEnded = Date.now();

  let agentSlice = null;
  try {
    const summary = await buildAgentSummary();
    agentSlice = {
      current_cash: summary.json?.current_cash,
      agent_incubated_cash: summary.json?.agent_incubated_cash,
      current_positions: summary.json?.current_positions,
      recent_trades: summary.json?.recent_trades,
      today_signal_summary: summary.json?.today_signal_summary,
      alpha_stability_hints: summary.json?.alpha_stability_hints || [],
      risk_reminders: summary.json?.risk_reminders || [],
      dual_track: summary.json?.dual_track || null
    };
  } catch (e) {
    agentSlice = { error: e.message || String(e) };
  }

  const dualTrack = buildDualTrackSnapshot();

  const sentimentAlerts = sentimentRows.filter(
    (r) => r.sentiment_shift === "notable" || (r.confidence && r.confidence >= 0.8 && Math.abs(r.sentiment_score || 0) >= 0.25)
  );

  const packet = {
    schema_version: "daily_context_packet.v2",
    generated_at: new Date().toISOString(),
    banner: "BACKTEST / RESEARCH ONLY",
    advice: "NOT FINANCIAL ADVICE",
    simulation_only: true,
    account: {
      current_cash: dualTrack.human_cash,
      agent_incubated_cash: dualTrack.agent_incubated_cash,
      currency: config.base_currency || "CNY",
      current_positions: {
        human_real_positions: dualTrack.human_real_positions,
        agent_incubated_positions: dualTrack.agent_incubated_positions,
        merged_positions: dualTrack.merged_positions,
        merged_position_list: dualTrack.merged_position_list,
        legacy_human_flat: dualTrack.human_state.positions
      }
    },
    market_universe: {
      universe: scan.universe,
      universe_meta: scan.universe_meta,
      quality_penalty: scan.quality_penalty
    },
    scanner: {
      summary: scan.summary,
      top_candidates: (scan.results || []).slice(0, scanTopK),
      recommendations: (scan.recommendations || []).slice(0, scanTopK),
      factor_stability_top_k: (scan.results || [])
        .slice()
        .sort((a, b) => (b.alpha_stability_score || 0) - (a.alpha_stability_score || 0))
        .slice(0, scanTopK)
    },
    pairs: {
      framework: pairs.framework,
      universe_meta: pairs.universe_meta,
      top_pairs: pairs.top_pairs,
      summary: pairs.summary
    },
    sentiment: {
      display_only: true,
      by_symbol: sentimentRows,
      alerts: sentimentAlerts
    },
    agent: agentSlice,
    provenance: {
      scanner_ms: scanEnded - scanStarted,
      pairs_ms: pairsEnded - pairsStarted,
      sentiment_ms: sentimentEnded - sentimentStarted,
      data_sources: {
        scan: scan.results?.[0]?.source || "unknown",
        sentiment: sentimentRows[0]?.news_source || "unknown"
      }
    }
  };

  if (write) {
    writeJsonAtomic(PACKET_PATH, packet);
  }
  packet.output_file = path.basename(PACKET_PATH);
  return packet;
}

module.exports = {
  PACKET_PATH,
  buildDailyContextPacket,
  fetchSentimentBatch
};
