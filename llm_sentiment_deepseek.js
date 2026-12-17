/**
 * DeepSeek sentiment: aggregate score + per-headline scores for multimodal alpha.
 */
const fs = require("fs");
const path = require("path");
const config = require("./config.json");

const DEEPSEEK_API_KEY_FILE = path.join(__dirname, ".deepseek_api_key");

const DEEPSEEK_CONFIG = {
  baseUrl: config.deepseek?.base_url || "https://api.deepseek.com/v1",
  model: config.deepseek?.model || "deepseek-chat",
  temperature: config.deepseek?.temperature ?? 0.3,
  maxTokens: config.deepseek?.max_tokens || 700,
  timeoutMs: config.deepseek?.timeout_ms || 20000
};

const NAME_MAP = {
  "600519.SH": "贵州茅台",
  "000001.SZ": "平安银行",
  "002594.SZ": "比亚迪"
};

function getApiKey() {
  const fromCfg = String(config.deepseek?.api_key || "").trim();
  if (fromCfg) return fromCfg;
  const fromEnv = String(process.env.DEEPSEEK_API_KEY || "").trim();
  if (fromEnv) return fromEnv;
  try {
    return fs.readFileSync(DEEPSEEK_API_KEY_FILE, "utf8").trim();
  } catch (_) {
    return "";
  }
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function buildSentimentPrompt(symbol, name, headlines) {
  const newsText = headlines
    .map((h, i) => {
      const d = h.published_at ? ` [${h.published_at}]` : "";
      return `${i}. ${h.title}${d}`;
    })
    .join("\n");

  return `你是一位专业的A股情绪分析师。分析 ${name}(${symbol}) 的以下新闻标题（研究用途）。

新闻列表：
${newsText}

只输出 JSON：
{
  "sentiment_score": 0.0,
  "confidence": 0.0,
  "summary": "",
  "key_factors": [],
  "risk_signals": [],
  "opportunity_signals": [],
  "headline_scores": [{"index": 0, "score": 0.0}]
}

要求：
- sentiment_score 与 headline_scores 均在 -1 到 1
- headline_scores 覆盖每条新闻 index（0 到 ${headlines.length - 1}）
- 越新的新闻在 headline_scores 中权重可略高`;
}

function applyHeadlineScores(headlines, llmResult) {
  const out = headlines.map((h) => ({ ...h }));
  const list = Array.isArray(llmResult.headline_scores) ? llmResult.headline_scores : [];
  let applied = 0;
  for (const item of list) {
    const idx = Number(item.index);
    const sc = Number(item.score);
    if (!Number.isInteger(idx) || idx < 0 || idx >= out.length || !Number.isFinite(sc)) continue;
    out[idx].score = clamp(sc, -1, 1);
    applied += 1;
  }
  const agg = Number(llmResult.sentiment_score);
  if (applied === 0 && Number.isFinite(agg) && out.length) {
    out[out.length - 1].score = clamp(agg, -1, 1);
  }
  return out;
}

function shouldRunDeepSeek(options = {}) {
  const mode = String(config.sentiment?.deepseek_on_scan || "always").toLowerCase();
  if (options.force_deepseek) return true;
  if (options.skip_deepseek) return false;
  if (mode === "off") return false;
  if (mode === "cache_only" && options.from_scan && !options.cache_llm) return false;
  return true;
}

async function analyzeSentimentWithDeepSeek(symbol, headlines, options = {}) {
  if (!shouldRunDeepSeek(options)) {
    throw new Error("DeepSeek skipped by config (deepseek_on_scan)");
  }
  const apiKey = getApiKey();
  if (!apiKey) {
    throw new Error("DeepSeek API key not configured (DEEPSEEK_API_KEY or .deepseek_api_key)");
  }
  if (!headlines || !headlines.length) {
    return getNeutralSentiment(symbol, "无新闻数据");
  }

  if (options.cache_llm && Number.isFinite(options.cache_llm.sentiment_score)) {
    return {
      ...options.cache_llm,
      symbol,
      from_cache: true,
      analyzed_at: options.cache_llm.analyzed_at || new Date().toISOString()
    };
  }

  const name = NAME_MAP[symbol] || symbol;
  const prompt = buildSentimentPrompt(symbol, name, headlines);

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), DEEPSEEK_CONFIG.timeoutMs);

  try {
    const response = await fetch(`${DEEPSEEK_CONFIG.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model: DEEPSEEK_CONFIG.model,
        messages: [
          { role: "system", content: "你是A股情绪分析师，只输出合法 JSON。" },
          { role: "user", content: prompt }
        ],
        temperature: DEEPSEEK_CONFIG.temperature,
        max_tokens: DEEPSEEK_CONFIG.maxTokens,
        response_format: { type: "json_object" }
      }),
      signal: controller.signal
    });

    clearTimeout(timeoutId);

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`DeepSeek API ${response.status}: ${errorText}`);
    }

    const data = await response.json();
    const content = data.choices?.[0]?.message?.content;
    if (!content) throw new Error("DeepSeek empty response");

    const parsed = JSON.parse(content);
    return {
      symbol,
      source: "deepseek_llm",
      sentiment_score: clamp(Number(parsed.sentiment_score) || 0, -1, 1),
      confidence: clamp(Number(parsed.confidence) || 0.5, 0, 1),
      summary: parsed.summary || "",
      key_factors: parsed.key_factors || [],
      risk_signals: parsed.risk_signals || [],
      opportunity_signals: parsed.opportunity_signals || [],
      headline_scores: parsed.headline_scores || [],
      raw_response: config.sentiment?.include_llm_raw ? content : undefined,
      analyzed_at: new Date().toISOString()
    };
  } catch (error) {
    clearTimeout(timeoutId);
    if (error.name === "AbortError") throw new Error("DeepSeek API timeout");
    throw error;
  }
}

function getNeutralSentiment(symbol, reason = "") {
  return {
    symbol,
    source: "deepseek_llm",
    sentiment_score: 0,
    confidence: 0.3,
    summary: reason || "中性情绪",
    key_factors: [],
    risk_signals: [],
    opportunity_signals: [],
    headline_scores: [],
    analyzed_at: new Date().toISOString()
  };
}

async function batchAnalyzeSentiment(tasks, concurrency = 3) {
  const results = [];
  for (let i = 0; i < tasks.length; i += concurrency) {
    const batch = tasks.slice(i, i + concurrency);
    const batchResults = await Promise.all(
      batch.map((task) =>
        analyzeSentimentWithDeepSeek(task.symbol, task.headlines, task.options || {}).catch((err) => ({
          symbol: task.symbol,
          error: err.message,
          ...getNeutralSentiment(task.symbol, err.message)
        }))
      )
    );
    results.push(...batchResults);
    if (i + concurrency < tasks.length) {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  return results;
}

module.exports = {
  analyzeSentimentWithDeepSeek,
  batchAnalyzeSentiment,
  applyHeadlineScores,
  getNeutralSentiment,
  shouldRunDeepSeek,
  getApiKey,
  buildSentimentPrompt,
  DEEPSEEK_CONFIG
};
