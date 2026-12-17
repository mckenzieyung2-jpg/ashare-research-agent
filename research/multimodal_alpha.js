/**
 * Multimodal alpha: technical (scanner-style) + microstructure proxy + event burst + text headline replay.
 * Text path uses headline scores + causal bar mapping (mock T-N or calendar dates); no look-ahead on OHLCV arms.
 */
const { round } = require("./utils");
const { applyIcWeightAdjustment } = require("./ic_weight_adjustment");

const LEGACY_MICRO_SCALE = 4.2;
const LEGACY_EVENT_SCALE = 6.0;
const DEFAULT_TEXT_SCALE = 3.5;

function barLiquidity(bar) {
  if (!bar) return 0;
  if (bar.volume_usable !== false && Number(bar.volume) > 0) return Number(bar.volume);
  if (Number.isFinite(bar.amount) && bar.amount > 0) return Number(bar.amount);
  return Number(bar.volume || 0);
}

function parseBarsAgoFromPublished(publishedAt) {
  const s = String(publishedAt || "").trim().toUpperCase();
  const m = s.match(/^T-(\d+)$/);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n >= 1 ? n : null;
}

/** Parse published_at to YYYY-MM-DD bar key; null if unparseable. */
function parsePublishedDateIso(publishedAt) {
  const s = String(publishedAt || "").trim();
  const mIso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (mIso) return `${mIso[1]}-${mIso[2]}-${mIso[3]}`;
  const mCompact = s.match(/^(\d{4})(\d{2})(\d{2})/);
  if (mCompact) return `${mCompact[1]}-${mCompact[2]}-${mCompact[3]}`;
  return null;
}

function parsePublishedDateTime(publishedAt) {
  const iso = parsePublishedDateIso(publishedAt);
  if (!iso) return { iso: null, afterClose: false };
  const s = String(publishedAt || "").trim();
  const tMatch = s.match(/(?:T|\s)(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  let afterClose = false;
  if (tMatch) {
    const hour = Number(tMatch[1]);
    const min = Number(tMatch[2]);
    if (Number.isFinite(hour) && Number.isFinite(min)) {
      afterClose = hour > 15 || (hour === 15 && min > 0);
    }
  }
  return { iso, afterClose };
}

/** O(N) date → last bar index map for headline / event replay lookups. */
function buildBarDateIndexMap(bars) {
  const map = new Map();
  for (let i = 0; i < bars.length; i += 1) {
    const d = String(bars[i].date || "").slice(0, 10);
    if (d) map.set(d, i);
  }
  return map;
}

function findNextTradingBarIndex(bars, isoDate) {
  if (!isoDate) return null;
  for (let i = 0; i < bars.length; i += 1) {
    const d = String(bars[i].date || "").slice(0, 10);
    if (d > isoDate) return i;
  }
  return null;
}

/**
 * Causal calendar mapping: non-trading days and post-close headlines → next trading bar.
 * Does not handle T-N (see resolveHeadlineBarIndex).
 */
function barIndexFromPublishedAt(bars, publishedAt, dateIndexMap) {
  const dt = parsePublishedDateTime(publishedAt);
  if (!dt.iso) return null;
  if (!dt.afterClose && dateIndexMap instanceof Map && dateIndexMap.has(dt.iso)) {
    return dateIndexMap.get(dt.iso);
  }
  return findNextTradingBarIndex(bars, dt.iso);
}

function resolveHeadlineBarIndex(bars, publishedAt, dateIndexMap) {
  const n = bars.length;
  const ago = parseBarsAgoFromPublished(publishedAt);
  if (ago != null) {
    const idx = n - ago;
    return idx >= 20 && idx < n ? idx : null;
  }
  const idx = barIndexFromPublishedAt(bars, publishedAt, dateIndexMap);
  if (idx != null && idx >= 20 && idx < n) return idx;
  return null;
}

/** A-share one-word limit board: hi===lo, assign extreme CLV by limit direction. */
function resolveOneWordLimitClv(bar, prevClose) {
  const cl = bar.close;
  const op = bar.open;
  if (Number.isFinite(prevClose) && prevClose > 0 && Number.isFinite(cl)) {
    const ret = (cl - prevClose) / prevClose;
    if (ret >= 0.095) return 1.0;
    if (ret <= -0.095) return -1.0;
  }
  if (Number.isFinite(op) && Number.isFinite(cl)) {
    if (cl > op) return 1.0;
    if (cl < op) return -1.0;
  }
  return 0;
}

/** Rolling z-score using only [i-lookback+1, i] — causal, no future bars. */
function rollingZScoreSeries(series, lookback = 60, clip = 3) {
  const n = (series || []).length;
  const out = new Array(n).fill(null);
  const lb = Math.max(5, Number(lookback) || 60);
  const clipVal = clip == null ? null : Number(clip);
  const minFinite = Math.max(10, Math.floor(lb * 0.25));

  for (let i = 0; i < n; i += 1) {
    if (i < lb - 1) continue;
    const cur = series[i];
    if (cur == null || !Number.isFinite(cur)) continue;

    const window = [];
    for (let j = i - lb + 1; j <= i; j += 1) {
      const v = series[j];
      if (v != null && Number.isFinite(v)) window.push(v);
    }
    if (window.length < minFinite) continue;

    const mean = window.reduce((a, v) => a + v, 0) / window.length;
    const variance = window.reduce((a, v) => a + (v - mean) ** 2, 0) / window.length;
    const std = Math.sqrt(variance);
    if (!(std > 1e-12)) {
      out[i] = 0;
      continue;
    }
    let z = (cur - mean) / std;
    if (clipVal != null && Number.isFinite(clipVal)) {
      z = Math.max(-clipVal, Math.min(clipVal, z));
    }
    out[i] = round(z, 6);
  }
  return out;
}

function resolveNormalizationMode(multimodal, options = {}) {
  const mode = String(
    multimodal?.normalization ?? options.normalization ?? "rolling_zscore"
  ).toLowerCase();
  return mode === "legacy" ? "legacy" : "rolling_zscore";
}

/** Intraday-style pressure from daily OHLC (causal at bar i). */
function microstructureSentimentFactor(bars) {
  return bars.map((b, i) => {
    if (i < 20) return null;
    const hi = b.high;
    const lo = b.low;
    const cl = b.close;
    const op = b.open;
    const vol = Number(barLiquidity(b));
    if (![hi, lo, cl].every(Number.isFinite) || hi < lo) return null;

    let clv;
    let openBias = 0;
    if (hi === lo) {
      const prevClose = i > 0 ? bars[i - 1].close : null;
      clv = resolveOneWordLimitClv(b, prevClose);
      if (clv > 0) openBias = 1;
      else if (clv < 0) openBias = -1;
    } else {
      clv = ((cl - lo) - (hi - cl)) / (hi - lo);
      openBias = Number.isFinite(op) ? (cl - op) / (hi - lo) : 0;
    }

    const vols = bars.slice(i - 20, i).map((x) => barLiquidity(x));
    const m = vols.reduce((a, x) => a + x, 0) / 20;
    const v2 = vols.reduce((a, x) => a + (x - m) ** 2, 0) / 20;
    const std = Math.sqrt(v2) || 1e-9;
    const z = (vol - m) / std;
    const raw = 0.55 * clv + 0.25 * Math.tanh(z / 2.2) + 0.2 * Math.max(-1, Math.min(1, openBias));
    return round(Math.max(-1.5, Math.min(1.5, raw)), 6);
  });
}

/** Sudden positive/negative tape vs volume — order-flow / attention proxy without L2 data. */
function eventCatalystFactor(bars) {
  return bars.map((b, i) => {
    if (i < 21) return null;
    const prev = bars[i - 1];
    const r1 = prev.close > 0 ? (b.close - prev.close) / prev.close : 0;
    const vols = bars.slice(i - 20, i).map((x) => barLiquidity(x));
    const vm = vols.reduce((a, x) => a + x, 0) / 20;
    const vr = vm > 0 ? barLiquidity(b) / vm : 1;
    let score = 0;
    if (r1 > 0.018 && vr > 1.35) {
      score += Math.tanh((r1 - 0.018) * 42) * Math.min(1.8, (vr - 1) * 0.55);
    }
    if (r1 < -0.024 && vr > 1.55) {
      score -= 0.42 * Math.tanh(-r1 * 28);
    }
    return round(Math.max(-1, Math.min(1, score)), 6);
  });
}

/**
 * Causal headline "mood" state: impulses on mapped bars + exponential decay (no future headlines).
 */
function headlineSentimentFactorSeries(bars, headlines, options = {}) {
  const n = bars.length;
  const impulses = bars.map(() => null);
  if (!Array.isArray(headlines) || !headlines.length) {
    return bars.map(() => null);
  }
  const dateIndexMap = buildBarDateIndexMap(bars);
  for (const h of headlines) {
    const idx = resolveHeadlineBarIndex(bars, h.published_at, dateIndexMap);
    if (idx == null) continue;
    const sc = Number(h.score || 0);
    if (!Number.isFinite(sc)) continue;
    impulses[idx] = (impulses[idx] || 0) + sc;
  }
  const decay = Number(options.headline_decay_per_bar ?? 0.82);
  const d = Number.isFinite(decay) && decay > 0 && decay < 1 ? decay : 0.82;
  const out = bars.map(() => null);
  let acc = 0;
  for (let i = 20; i < n; i += 1) {
    acc = acc * d + (impulses[i] || 0);
    out[i] = round(Math.max(-2.25, Math.min(2.25, acc)), 6);
  }
  return out;
}

function normalizeWeights(w) {
  const def = { technical: 0.35, microstructure: 0.15, event: 0.1, text_sentiment: 0.4 };
  const src = w && typeof w === "object" ? { ...def, ...w } : def;
  let sum =
    Number(src.technical || 0) +
    Number(src.microstructure || 0) +
    Number(src.event || 0) +
    Number(src.text_sentiment || 0);
  if (!Number.isFinite(sum) || sum <= 0) sum = 1;
  return {
    technical: Number(src.technical || 0) / sum,
    microstructure: Number(src.microstructure || 0) / sum,
    event: Number(src.event || 0) / sum,
    text_sentiment: Number(src.text_sentiment || 0) / sum
  };
}

function resolveRegimeMultimodalWeights(regimeSummary, baseWeights, icContext = {}, configRoot = null) {
  const base = normalizeWeights(baseWeights);
  const composite = String(regimeSummary?.regime || "sideways").toLowerCase();
  const table = {
    trending_up: { technical: 0.38, microstructure: 0.18, event: 0.12, text_sentiment: 0.32 },
    sideways: { technical: 0.35, microstructure: 0.15, event: 0.1, text_sentiment: 0.4 },
    high_vol_down: { technical: 0.28, microstructure: 0.12, event: 0.15, text_sentiment: 0.45 },
    unknown: base
  };
  const regimeW = normalizeWeights(table[composite] || base);
  const cfg = configRoot || (() => {
    try {
      return require("../config.json").alpha_research || {};
    } catch (_) {
      return {};
    }
  })();
  if (icContext && (icContext.rank_ic != null || icContext.rank_ic_raw != null)) {
    return applyIcWeightAdjustment(regimeW, icContext, cfg);
  }
  return regimeW;
}

function microstructureDetailAt(bars, i) {
  if (i < 20) return null;
  const b = bars[i];
  const hi = b.high;
  const lo = b.low;
  const cl = b.close;
  const op = b.open;
  const vol = barLiquidity(b);
  if (![hi, lo, cl].every(Number.isFinite) || hi < lo) return null;
  let clv;
  let openBias = 0;
  if (hi === lo) {
    const prevClose = i > 0 ? bars[i - 1].close : null;
    clv = resolveOneWordLimitClv(b, prevClose);
    if (clv > 0) openBias = 1;
    else if (clv < 0) openBias = -1;
  } else {
    clv = ((cl - lo) - (hi - cl)) / (hi - lo);
    openBias = Number.isFinite(op) ? (cl - op) / (hi - lo) : 0;
  }
  const vols = bars.slice(i - 20, i).map((x) => barLiquidity(x));
  const m = vols.reduce((a, x) => a + x, 0) / 20;
  const v2 = vols.reduce((a, x) => a + (x - m) ** 2, 0) / 20;
  const std = Math.sqrt(v2) || 1e-9;
  const volumeZ = (vol - m) / std;
  return {
    description: "Daily OHLC pressure proxy (CLV + liquidity z-score + open bias)",
    clv: round(clv, 4),
    volume_z: round(volumeZ, 4),
    open_bias: round(openBias, 4),
    liquidity: round(vol, 2),
    liquidity_mean_20d: round(m, 2)
  };
}

function eventDetailAt(bars, i) {
  if (i < 21) return null;
  const b = bars[i];
  const prev = bars[i - 1];
  const r1 = prev.close > 0 ? (b.close - prev.close) / prev.close : 0;
  const vols = bars.slice(i - 20, i).map((x) => barLiquidity(x));
  const vm = vols.reduce((a, x) => a + x, 0) / 20;
  const volumeRatio = vm > 0 ? barLiquidity(b) / vm : 1;
  return {
    description: "Abnormal daily return with elevated turnover vs 20d average (attention/order-flow proxy)",
    daily_return: round(r1, 6),
    volume_ratio_vs_20d: round(volumeRatio, 4),
    triggers: {
      bullish: "return > 1.8% and volume_ratio > 1.35",
      bearish: "return < -2.4% and volume_ratio > 1.55"
    },
    fired_bullish: r1 > 0.018 && volumeRatio > 1.35,
    fired_bearish: r1 < -0.024 && volumeRatio > 1.55
  };
}

function armAt(series, i, fallback = 0) {
  const v = series[i];
  return v != null && Number.isFinite(v) ? v : fallback;
}

function computeWeightedAt(i, normalized, w, mode, textScale) {
  const t = armAt(normalized.technical, i, 0);
  const m = armAt(normalized.microstructure, i, 0);
  const e = armAt(normalized.event, i, 0);
  const n = armAt(normalized.text, i, 0);
  if (mode === "legacy") {
    return {
      technical: round(w.technical * t, 6),
      microstructure: round(w.microstructure * m * LEGACY_MICRO_SCALE, 6),
      event: round(w.event * e * LEGACY_EVENT_SCALE, 6),
      text_sentiment: round(w.text_sentiment * n * textScale, 6)
    };
  }
  return {
    technical: round(w.technical * t, 6),
    microstructure: round(w.microstructure * m, 6),
    event: round(w.event * e, 6),
    text_sentiment: round(w.text_sentiment * n, 6)
  };
}

/**
 * Single-pass multimodal decomposition (shared by fusion + snapshot).
 */
function computeMultimodalComponents(bars, multimodal, technicalSeries, options = {}) {
  const baseW = multimodal && multimodal.weights;
  const icContext = options.ic_context || multimodal?.ic_context || null;
  const configRoot = options.configRoot || multimodal?.configRoot || null;
  const w =
    options.regime_summary || multimodal?.regime_summary
      ? resolveRegimeMultimodalWeights(
          options.regime_summary || multimodal.regime_summary,
          baseW,
          icContext,
          configRoot
        )
      : icContext
        ? applyIcWeightAdjustment(normalizeWeights(baseW), icContext, configRoot || {})
        : normalizeWeights(baseW);
  const mode = resolveNormalizationMode(multimodal, options);
  const textScale = Number(
    multimodal && multimodal.text_sentiment_scale != null
      ? multimodal.text_sentiment_scale
      : DEFAULT_TEXT_SCALE
  );
  const lookback = Number(multimodal?.rolling_zscore_lookback ?? options.rolling_zscore_lookback ?? 60);
  const clip = Number(multimodal?.rolling_zscore_clip ?? options.rolling_zscore_clip ?? 3);

  const microRaw = microstructureSentimentFactor(bars);
  const eventRaw = eventCatalystFactor(bars);
  const textRaw = headlineSentimentFactorSeries(bars, multimodal && multimodal.headlines, multimodal || {});

  const raw_arms = {
    technical: technicalSeries,
    microstructure: microRaw,
    event: eventRaw,
    text: textRaw
  };

  let normalized_arms;
  if (mode === "legacy") {
    normalized_arms = {
      technical: technicalSeries,
      microstructure: microRaw,
      event: eventRaw,
      text: textRaw
    };
  } else {
    normalized_arms = {
      technical: rollingZScoreSeries(technicalSeries, lookback, clip),
      microstructure: rollingZScoreSeries(microRaw, lookback, clip),
      event: rollingZScoreSeries(eventRaw, lookback, clip),
      text: rollingZScoreSeries(textRaw, lookback, clip)
    };
  }

  const fused = bars.map((_, i) => {
    if (normalized_arms.technical[i] == null || !Number.isFinite(normalized_arms.technical[i])) {
      return null;
    }
    const weighted = computeWeightedAt(i, normalized_arms, w, mode, textScale);
    return round(
      weighted.technical + weighted.microstructure + weighted.event + weighted.text_sentiment,
      6
    );
  });

  return {
    technical: technicalSeries,
    microstructure: microRaw,
    event: eventRaw,
    text: textRaw,
    raw_arms,
    normalized_arms,
    fused,
    weights: w,
    normalization_mode: mode
  };
}

function buildFusedScannerFactorInput(bars, multimodal, technicalSeries, options = {}) {
  return computeMultimodalComponents(bars, multimodal, technicalSeries, options).fused;
}

function lastIndexWithValue(series) {
  for (let i = series.length - 1; i >= 0; i -= 1) {
    if (series[i] != null && Number.isFinite(series[i])) return i;
  }
  return -1;
}

/** Optional UI / agent payload: last-bar decomposition (all arms evaluated at same i). */
function lastBarMultimodalSnapshot(bars, multimodal, technicalSeries, options = {}) {
  const comp = computeMultimodalComponents(bars, multimodal, technicalSeries, options);
  const i = lastIndexWithValue(comp.fused);
  if (i < 20) return null;

  const textScale = Number(
    multimodal && multimodal.text_sentiment_scale != null
      ? multimodal.text_sentiment_scale
      : DEFAULT_TEXT_SCALE
  );
  const weighted = computeWeightedAt(i, comp.normalized_arms, comp.weights, comp.normalization_mode, textScale);
  const raw_arms = {
    technical: comp.raw_arms.technical[i],
    microstructure: comp.raw_arms.microstructure[i],
    event: comp.raw_arms.event[i],
    text: comp.raw_arms.text[i]
  };
  const normalized_arms = {
    technical: comp.normalized_arms.technical[i],
    microstructure: comp.normalized_arms.microstructure[i],
    event: comp.normalized_arms.event[i],
    text: comp.normalized_arms.text[i]
  };

  return {
    bar_index: i,
    date: bars[i] && bars[i].date ? String(bars[i].date).slice(0, 10) : null,
    normalization_mode: comp.normalization_mode,
    weights: comp.weights,
    weight_basis:
      comp.weights?.weight_basis ||
      (options.ic_context || multimodal?.ic_context
        ? "ic_adjusted"
        : options.regime_summary || multimodal?.regime_summary
          ? "regime_adjusted"
          : "config"),
    regime: options.regime_summary?.regime || multimodal?.regime_summary?.regime || null,
    raw_arms,
    normalized_arms,
    weighted,
    fused: comp.fused[i],
    arm_details: {
      event: eventDetailAt(bars, i),
      microstructure: microstructureDetailAt(bars, i),
      text: {
        description: "Headline sentiment impulses with exponential decay (causal bar mapping)"
      }
    },
    arms: {
      technical: raw_arms.technical,
      microstructure: raw_arms.microstructure,
      event: raw_arms.event,
      text_state: raw_arms.text
    }
  };
}

module.exports = {
  parseBarsAgoFromPublished,
  parsePublishedDateIso,
  parsePublishedDateTime,
  buildBarDateIndexMap,
  barIndexFromPublishedAt,
  findNextTradingBarIndex,
  resolveHeadlineBarIndex,
  resolveOneWordLimitClv,
  rollingZScoreSeries,
  resolveNormalizationMode,
  microstructureSentimentFactor,
  eventCatalystFactor,
  headlineSentimentFactorSeries,
  computeMultimodalComponents,
  buildFusedScannerFactorInput,
  resolveRegimeMultimodalWeights,
  microstructureDetailAt,
  eventDetailAt,
  lastBarMultimodalSnapshot,
  normalizeWeights
};
