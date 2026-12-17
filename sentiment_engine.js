const config = require("./config.json");
const newsProvider = require("./news_provider");
const llmSentiment = require("./llm_sentiment_deepseek");
const { scoreHeadlines } = require("./headline_scoring");

const DEFAULT_LOOKBACK_DAYS = 3;
const DEEPSEEK_MAX_CONCURRENT = Number(config.sentiment?.deepseek_max_concurrent || 3);

class AsyncSemaphore {
  constructor(max) {
    this.max = Math.max(1, max);
    this.running = 0;
    this.queue = [];
  }

  async acquire() {
    if (this.running < this.max) {
      this.running += 1;
      return;
    }
    await new Promise((resolve) => {
      this.queue.push(resolve);
    });
    this.running += 1;
  }

  release() {
    this.running = Math.max(0, this.running - 1);
    const next = this.queue.shift();
    if (next) next();
  }
}

const deepseekSemaphore = new AsyncSemaphore(DEEPSEEK_MAX_CONCURRENT);

async function withDeepSeekConcurrencyLimit(fn) {
  await deepseekSemaphore.acquire();
  try {
    return await fn();
  } finally {
    deepseekSemaphore.release();
  }
}

function normalizeSymbol(symbol) {
  return String(symbol || "").toUpperCase().trim();
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function classifySentiment(score) {
  if (score >= 0.25) return "positive";
  if (score <= -0.25) return "negative";
  return "neutral";
}

function buildReason(item) {
  const direction = item.score > 0 ? "positive" : item.score < 0 ? "negative" : "neutral";
  return `${direction}: ${item.title}`;
}

function resolveSourceLabel(newsSource, usedDeepseek) {
  if (!usedDeepseek) {
    if (newsSource === "mock") return "mock_sentiment";
    return `${newsSource}_headlines_only`;
  }
  if (newsSource === "sina") return "sina_deepseek";
  if (newsSource === "eastmoney") return "eastmoney_deepseek";
  return "deepseek_llm";
}

/**
 * @param {string} symbol
 * @param {object} options - lookback_days, headlines, skip_deepseek, from_scan, force_deepseek, force_refresh
 */
async function getSentiment(symbol, options = {}) {
  const normalized = normalizeSymbol(symbol);
  if (!normalized) throw new Error("Symbol is required");

  const lookbackDays = Number(
    options.lookback_days || config.sentiment?.lookback_days || config.sentiment_lookback_days || DEFAULT_LOOKBACK_DAYS
  );
  const windowDays = Number.isFinite(lookbackDays) && lookbackDays > 0 ? Math.floor(lookbackDays) : DEFAULT_LOOKBACK_DAYS;

  const fetchResult = await newsProvider.fetchHeadlines(normalized, {
    lookback_days: windowDays,
    headlines: options.headlines,
    force_refresh: options.force_refresh,
    from_scan: options.from_scan
  }).catch((error) => {
    console.warn(
      `[sentiment_engine] headline fetch failed for ${normalized}; using empty headlines: ${error.message || error}`
    );
    return { headlines: [], news_source: "mock", from_cache: false, cache_llm: null };
  });

  let headlines = fetchResult.headlines || [];
  let newsSource = fetchResult.news_source || "mock";
  let usedDeepseek = false;
  let llmResult = null;

  const wantLlm =
    config.sentiment?.source !== "mock" &&
    llmSentiment.getApiKey() &&
    llmSentiment.shouldRunDeepSeek({
      skip_deepseek: options.skip_deepseek,
      from_scan: options.from_scan,
      force_deepseek: options.force_deepseek,
      cache_llm: fetchResult.cache_llm
    });

  if (wantLlm) {
    try {
      llmResult = await withDeepSeekConcurrencyLimit(() =>
        llmSentiment.analyzeSentimentWithDeepSeek(normalized, headlines, {
          from_scan: options.from_scan,
          skip_deepseek: options.skip_deepseek,
          force_deepseek: options.force_deepseek,
          cache_llm: fetchResult.cache_llm
        })
      );
      headlines = llmSentiment.applyHeadlineScores(headlines, llmResult);
      usedDeepseek = true;
      if (!llmResult.from_cache) {
        newsProvider.updateCacheLlm(normalized, {
          sentiment_score: llmResult.sentiment_score,
          confidence: llmResult.confidence,
          summary: llmResult.summary,
          key_factors: llmResult.key_factors,
          headline_scores: llmResult.headline_scores,
          analyzed_at: llmResult.analyzed_at
        });
      }
    } catch (error) {
      usedDeepseek = false;
      llmResult = null;
      console.warn(
        `[sentiment_engine] DeepSeek degraded for ${normalized} (${error.message || error}); falling back to headline-only scoring`
      );
    }
  }

  let sentimentScore;
  let confidence;
  let scoreBreakdown = null;
  if (usedDeepseek && llmResult) {
    sentimentScore = Number(clamp(llmResult.sentiment_score, -1, 1).toFixed(4));
    confidence = Number(clamp(llmResult.confidence, 0, 1).toFixed(4));
    scoreBreakdown = {
      method: "deepseek_llm",
      sentiment_score: sentimentScore,
      confidence,
      headline_scores_from_llm: true
    };
  } else {
    const ruled = scoreHeadlines(headlines, { news_source: newsSource });
    headlines = headlines.map((h, i) => ({
      ...h,
      score: ruled.headlines[i]?.score ?? h.score ?? 0
    }));
    sentimentScore = ruled.aggregate_score;
    confidence = Number(clamp(0.35 + ruled.score_breakdown.active_headline_count * 0.12, 0.35, 0.85).toFixed(4));
    scoreBreakdown = ruled.score_breakdown;
  }

  const sortedReasons = [...headlines].sort((a, b) => Math.abs(b.score || 0) - Math.abs(a.score || 0));
  const source = resolveSourceLabel(newsSource, usedDeepseek);

  return {
    symbol: normalized,
    banner: "BACKTEST ONLY / PAPER TRADE ONLY",
    source,
    news_source: newsSource,
    sentiment_score: sentimentScore,
    sentiment_label: classifySentiment(sentimentScore),
    confidence,
    headline_count: headlines.length,
    window_days: windowDays,
    summary: llmResult?.summary,
    key_factors: llmResult?.key_factors,
    risk_signals: llmResult?.risk_signals,
    opportunity_signals: llmResult?.opportunity_signals,
    top_reasons: llmResult?.key_factors?.length
      ? llmResult.key_factors.map((f) => `LLM: ${f}`)
      : sortedReasons.slice(0, 3).map(buildReason),
    headlines: headlines.map((item) => ({
      title: item.title,
      source: item.source,
      published_at: item.published_at,
      tags: item.tags,
      score: item.score,
      date_inferred: item.date_inferred
    })),
    deepseek_analysis: llmResult?.summary,
    analyzed_at: llmResult?.analyzed_at,
    from_news_cache: fetchResult.from_cache,
    cache_stale: fetchResult.cache_stale === true,
    cache_age_minutes: fetchResult.cache_age_minutes ?? null,
    cache_ttl_minutes: fetchResult.cache_ttl_minutes ?? null,
    cache_refresh_hint:
      fetchResult.cache_stale === true
        ? `Stale cache — refresh with force_refresh=true or wait ~${Math.max(
            0,
            (fetchResult.cache_ttl_minutes ?? config.sentiment?.cache_ttl_minutes ?? 30) -
              (fetchResult.cache_age_minutes ?? 0)
          )} min`
        : fetchResult.from_cache
          ? `Cached OK (age ${fetchResult.cache_age_minutes ?? "?"} min / ttl ${fetchResult.cache_ttl_minutes ?? config.sentiment?.cache_ttl_minutes ?? 30} min)`
          : "Live fetch",
    score_breakdown: scoreBreakdown,
    note: usedDeepseek
      ? `LLM sentiment via DeepSeek with ${newsSource} headlines. Research only.`
      : "Headline/mock sentiment only (DeepSeek unavailable or skipped). Research only."
  };
}

function buildSentimentTextSummary(sentiment) {
  const lines = [
    "=== SENTIMENT SUMMARY (BACKTEST ONLY / PAPER TRADE ONLY) ===",
    `Symbol: ${sentiment.symbol}`,
    `Sentiment: ${sentiment.sentiment_label} (${sentiment.sentiment_score})`,
    `Confidence: ${sentiment.confidence}`,
    `Source: ${sentiment.source}`,
    `News: ${sentiment.news_source || "unknown"}`,
    `Window: ${sentiment.window_days} days, headlines=${sentiment.headline_count}`
  ];

  if (sentiment.summary) lines.push(`Summary: ${sentiment.summary}`);
  if (sentiment.score_breakdown) {
    lines.push(`Score breakdown: method=${sentiment.score_breakdown.method}`);
    if (sentiment.score_breakdown.weight_total != null) {
      lines.push(
        `  weighted_sum=${sentiment.score_breakdown.weighted_sum} weight_total=${sentiment.score_breakdown.weight_total} active_headlines=${sentiment.score_breakdown.active_headline_count}`
      );
    }
  }
  if (sentiment.cache_refresh_hint) lines.push(`Cache: ${sentiment.cache_refresh_hint}`);
  if (sentiment.key_factors?.length) {
    lines.push("Key factors:");
    sentiment.key_factors.forEach((f) => lines.push(`- ${f}`));
  }
  if (sentiment.risk_signals?.length) {
    lines.push("Risk signals:");
    sentiment.risk_signals.forEach((r) => lines.push(`- ${r}`));
  }
  if (sentiment.opportunity_signals?.length) {
    lines.push("Opportunity signals:");
    sentiment.opportunity_signals.forEach((o) => lines.push(`- ${o}`));
  }
  lines.push("Top reasons:");
  lines.push(...sentiment.top_reasons.map((reason) => `- ${reason}`));
  lines.push(`Note: ${sentiment.note}`);
  return lines.join("\n");
}

module.exports = {
  getSentiment,
  buildSentimentTextSummary,
  withDeepSeekConcurrencyLimit,
  DEEPSEEK_MAX_CONCURRENT
};
