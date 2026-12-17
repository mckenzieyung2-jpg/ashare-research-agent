/**
 * Lightweight execution review / TCA-like attribution for paper incubation.
 */
const fs = require("fs");
const path = require("path");
const { readTrades } = require("../trade_journal");
const { barLiquidity, resolveSlippageRate, feeProfile } = require("../execution_costs");
const {
  resolveArtifactsRoot,
  ensureDir,
  atomicWriteJson,
  readJsonFile,
  newId
} = require("./artifact_store");

const PAPER_OWNERS = new Set(["AGENT"]);

function executionReviewsDir(hypothesisId, options = {}) {
  return path.join(resolveArtifactsRoot(options), "execution_reviews", hypothesisId);
}

function executionReviewPath(hypothesisId, reviewId, options = {}) {
  return path.join(executionReviewsDir(hypothesisId, options), `${reviewId}.json`);
}

function liquidityBucket(barLike) {
  const liq = barLiquidity(barLike);
  if (!Number.isFinite(liq) || liq <= 0) return "low";
  if (liq < 30_000_000) return "low";
  if (liq < 100_000_000) return "medium";
  return "high";
}

function urgencyProxy(slippageRate, fp = feeProfile()) {
  const base = fp.slippageRate;
  const slip = Number(slippageRate) || base;
  if (slip >= base * 2) return "stressed";
  if (slip >= base * 1.3) return "elevated";
  return "normal";
}

function inferDecisionPrice(trade = {}) {
  if (trade.close_price != null && Number.isFinite(Number(trade.close_price))) {
    return Number(trade.close_price);
  }
  const price = Number(trade.price);
  const slip = Number(trade.slippage_rate ?? feeProfile().slippageRate);
  if (!Number.isFinite(price)) return null;
  const action = String(trade.action || "").toUpperCase();
  if (action === "BUY") return Number((price / (1 + slip)).toFixed(4));
  if (action === "SELL") return Number((price / (1 - slip)).toFixed(4));
  return price;
}

function computeDragProxy(action, decisionPrice, executionPrice) {
  if (!Number.isFinite(decisionPrice) || decisionPrice === 0 || !Number.isFinite(executionPrice)) {
    return null;
  }
  const act = String(action || "").toUpperCase();
  let ratio;
  if (act === "BUY") ratio = (executionPrice - decisionPrice) / decisionPrice;
  else if (act === "SELL") ratio = (decisionPrice - executionPrice) / decisionPrice;
  else return null;
  return Number((ratio * 10000).toFixed(2));
}

function classifyTradeAttribution(trade = {}, incubation = {}, options = {}) {
  const symbols = new Set((incubation.symbols || []).map((s) => String(s).toUpperCase()));
  const sym = String(trade.symbol || "").toUpperCase();
  const reasons = [];

  if (symbols.size && !symbols.has(sym)) {
    return { included: false, exclusion_reason: "symbol_outside_incubation_set" };
  }

  const startedAt = incubation.started_at ? new Date(incubation.started_at).getTime() : 0;
  if (startedAt && trade.timestamp) {
    const ts = new Date(trade.timestamp).getTime();
    if (Number.isFinite(ts) && ts < startedAt) {
      return { included: false, exclusion_reason: "before_incubation_started_at" };
    }
  }

  if (trade.hypothesis_id && trade.hypothesis_id !== incubation.hypothesis_id) {
    return { included: false, exclusion_reason: "hypothesis_tag_mismatch" };
  }
  if (trade.incubation_id && trade.incubation_id !== incubation.incubation_id) {
    return { included: false, exclusion_reason: "incubation_tag_mismatch" };
  }

  const owner = trade.owner != null ? String(trade.owner).toUpperCase() : null;
  if (owner && !PAPER_OWNERS.has(owner) && options.require_paper_owner !== false) {
    return { included: false, exclusion_reason: "non_agent_owner" };
  }

  let attribution_confidence = "low";
  if (
    trade.incubation_id === incubation.incubation_id ||
    trade.hypothesis_id === incubation.hypothesis_id
  ) {
    attribution_confidence = "high";
  } else if (owner === "AGENT" && symbols.has(sym)) {
    attribution_confidence = "medium";
  } else if (!owner && symbols.has(sym)) {
    attribution_confidence = "low";
    reasons.push("missing_owner_tag");
  }

  if (trade.note && !String(trade.note).includes("PAPER")) {
    reasons.push("note_not_paper_trade");
    if (attribution_confidence === "medium") attribution_confidence = "low";
  }

  return { included: true, attribution_confidence, attribution_notes: reasons };
}

function loadTradesForReview(incubation = {}, options = {}) {
  let source;
  if (Array.isArray(options.trades)) {
    source = options.trades;
  } else {
    const filters = {};
    if (incubation.hypothesis_id) filters.hypothesis_id = incubation.hypothesis_id;
    if (incubation.incubation_id) filters.incubation_id = incubation.incubation_id;
    source = readTrades(filters);
  }
  const matched = [];
  const excluded = [];
  const attribution_summary = { high: 0, medium: 0, low: 0, excluded: 0 };

  for (const trade of source) {
    const verdict = classifyTradeAttribution(trade, incubation, options);
    if (!verdict.included) {
      excluded.push({
        symbol: trade.symbol,
        timestamp: trade.timestamp,
        reason: verdict.exclusion_reason
      });
      attribution_summary.excluded += 1;
      continue;
    }
    matched.push({ ...trade, _attribution_confidence: verdict.attribution_confidence });
    attribution_summary[verdict.attribution_confidence] += 1;
  }

  return { matched, excluded, attribution_summary };
}

function attributeTrade(trade = {}) {
  const decisionPrice = inferDecisionPrice(trade);
  const executionPrice = Number(trade.price);
  const fp = feeProfile();
  const barLike = { volume: trade.volume, amount: trade.amount, volume_usable: trade.volume_usable };
  const slip = Number(trade.slippage_rate ?? resolveSlippageRate(barLike, fp));

  return {
    symbol: String(trade.symbol || "").toUpperCase(),
    action: String(trade.action || "").toUpperCase(),
    timestamp: trade.timestamp || null,
    decision_price: decisionPrice,
    modeled_execution_price: executionPrice,
    fee_total: Number(trade.fee_total ?? 0),
    slippage_rate: slip,
    realized_drag_proxy: computeDragProxy(trade.action, decisionPrice, executionPrice),
    liquidity_bucket: liquidityBucket(barLike),
    urgency_proxy: urgencyProxy(slip, fp),
    attribution_confidence: trade._attribution_confidence || trade.attribution_confidence || "unknown",
    owner: trade.owner || null
  };
}

function summarizeTrades(trades = [], meta = {}) {
  const attributed = trades.map(attributeTrade);
  const drags = attributed.map((t) => t.realized_drag_proxy).filter((v) => Number.isFinite(v));
  const meanDrag = drags.length
    ? Number((drags.reduce((a, b) => a + b, 0) / drags.length).toFixed(2))
    : null;
  const totalFees = Number(
    attributed.reduce((sum, t) => sum + (Number(t.fee_total) || 0), 0).toFixed(4)
  );

  const bySymbol = {};
  for (const row of attributed) {
    if (!bySymbol[row.symbol]) bySymbol[row.symbol] = { trade_count: 0, mean_drag_bps: null, drags: [] };
    bySymbol[row.symbol].trade_count += 1;
    if (Number.isFinite(row.realized_drag_proxy)) bySymbol[row.symbol].drags.push(row.realized_drag_proxy);
  }
  for (const sym of Object.keys(bySymbol)) {
    const d = bySymbol[sym].drags;
    bySymbol[sym].mean_drag_bps = d.length
      ? Number((d.reduce((a, b) => a + b, 0) / d.length).toFixed(2))
      : null;
    delete bySymbol[sym].drags;
  }

  const overallConfidence =
    meta.attribution_summary?.high > 0
      ? "high"
      : meta.attribution_summary?.medium > 0
        ? "medium"
        : attributed.length
          ? "low"
          : "none";

  let signal_vs_execution_note = "No trades in incubation window — execution drag not assessable.";
  if (overallConfidence === "low" && attributed.length) {
    signal_vs_execution_note =
      "Trades matched by symbol/time only (low attribution_confidence); treat drag metrics as indicative, not definitive.";
  } else if (attributed.length) {
    if (meanDrag != null && Math.abs(meanDrag) < 5) {
      signal_vs_execution_note =
        "Execution drag is minimal; observed P&L variance is likely signal-driven rather than cost-driven.";
    } else if (meanDrag != null && meanDrag > 10) {
      signal_vs_execution_note =
        "Execution drag is material (positive bps on buys / adverse fills); review liquidity and urgency before blaming alpha.";
    } else if (meanDrag != null && meanDrag < -10) {
      signal_vs_execution_note =
        "Modeled execution appears favorable vs decision price; focus on signal quality rather than costs.";
    } else {
      signal_vs_execution_note =
        "Moderate execution drag; compare against promotion research metrics before scaling.";
    }
  }

  return {
    trade_count: attributed.length,
    mean_drag_bps: meanDrag,
    total_fees: totalFees,
    by_symbol: bySymbol,
    trades: attributed,
    signal_vs_execution_note,
    attribution_confidence: overallConfidence,
    attribution_summary: meta.attribution_summary || null,
    excluded_trades: meta.excluded || []
  };
}

function buildExecutionReview(hypothesisId, incubation = {}, options = {}) {
  if (!hypothesisId) throw new Error("hypothesis_id required");
  const loaded = loadTradesForReview(incubation, options);
  const summary = summarizeTrades(loaded.matched, loaded);
  const review_id = newId("EXR");
  const record = {
    review_id,
    hypothesis_id: hypothesisId,
    incubation_id: incubation.incubation_id || null,
    assessed_at: new Date().toISOString(),
    window: {
      started_at: incubation.started_at || null,
      symbols: incubation.symbols || []
    },
    filters_applied: {
      owner: "AGENT",
      symbol_set: incubation.symbols || [],
      started_at: incubation.started_at || null
    },
    ...summary
  };

  const filePath = executionReviewPath(hypothesisId, review_id, options);
  ensureDir(path.dirname(filePath));
  atomicWriteJson(filePath, record);
  return { review_id, record, path: filePath };
}

function getExecutionReview(hypothesisId, reviewId, options = {}) {
  return readJsonFile(executionReviewPath(hypothesisId, reviewId, options), null);
}

function getLatestExecutionReview(hypothesisId, options = {}) {
  const dir = executionReviewsDir(hypothesisId, options);
  if (!fs.existsSync(dir)) return null;
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .reverse();
  if (!files.length) return null;
  return readJsonFile(path.join(dir, files[0]), null);
}

module.exports = {
  buildExecutionReview,
  getExecutionReview,
  getLatestExecutionReview,
  attributeTrade,
  summarizeTrades,
  loadTradesForReview,
  classifyTradeAttribution
};
