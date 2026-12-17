/**
 * Lightweight realtime quote overlay for scan_top only.
 * Quotes are NOT used in backtest or alpha IC — all fields marked included_in_alpha=false.
 */
const config = require("./config.json");
const { getLimitPct, calcLimitPrices, nearLimit, isLimitUpLocked } = require("./a_share_limits");
const {
  resolveChaseRiskLevel,
  resolveCandidateStage,
  isRejectedStage
} = require("./scanner_signal_stages");

const quoteCache = new Map();

function clamp(v, lo = 0, hi = 100) {
  if (!Number.isFinite(v)) return 0;
  return Math.max(lo, Math.min(hi, v));
}

function round(v, d = 1) {
  if (!Number.isFinite(v)) return null;
  return Number(v.toFixed(d));
}

function num(v, fallback = null) {
  return Number.isFinite(v) ? v : fallback;
}

function resolveOverlayConfig(options = {}) {
  const base = config.scanner?.realtime_overlay || {};
  const o = options.realtime_overlay || options.realtimeOverlay || {};
  return {
    enabled: (o.enabled ?? base.enabled) !== false,
    quote_top_n: Number(o.quote_top_n ?? o.quoteTopN ?? base.quote_top_n ?? 30),
    timeout_ms: Number(o.timeout_ms ?? o.timeoutMs ?? base.timeout_ms ?? 3000),
    concurrency: Number(o.concurrency ?? base.concurrency ?? 4),
    cache_ttl_seconds: Number(o.cache_ttl_seconds ?? o.cacheTtlSeconds ?? base.cache_ttl_seconds ?? 45),
    stale_after_seconds: Number(o.stale_after_seconds ?? base.stale_after_seconds ?? 120)
  };
}

function clearQuoteCacheForTests() {
  quoteCache.clear();
}

function cacheGet(symbol, ttlSec) {
  const hit = quoteCache.get(symbol);
  if (!hit) return null;
  if (Date.now() - hit.fetchedAt > ttlSec * 1000) {
    quoteCache.delete(symbol);
    return null;
  }
  return hit;
}

function buildUnavailableOverlay(reason = "unavailable") {
  return {
    included_in_alpha: false,
    quote_status: "unavailable",
    quote_error: reason,
    realtime_price: null,
    prev_close: null,
    intraday_return_pct: null,
    gap_pct: null,
    quote_time: null,
    quote_source: null,
    quote_age_seconds: null,
    is_stale_quote: false,
    is_limit_up_or_near_limit: false,
    limit_up_distance_pct: null
  };
}

function buildSkippedOverlay() {
  return {
    included_in_alpha: false,
    quote_status: "skipped",
    realtime_price: null,
    prev_close: null,
    intraday_return_pct: null,
    gap_pct: null,
    quote_time: null,
    quote_source: null,
    quote_age_seconds: null,
    is_stale_quote: false,
    is_limit_up_or_near_limit: false,
    limit_up_distance_pct: null
  };
}

function normalizeQuoteToOverlay(quoteRow, symbol, name, fetchedAt, cfg) {
  const last = num(quoteRow?.last, null);
  const prevClose = num(quoteRow?.prev_close, null);
  const open = num(quoteRow?.open, last);
  if (last == null || last <= 0) {
    return buildUnavailableOverlay("invalid_quote_price");
  }

  const intradayPct =
    prevClose != null && prevClose > 0 ? ((last - prevClose) / prevClose) * 100 : null;
  const gapPct =
    prevClose != null && prevClose > 0 && open != null ? ((open - prevClose) / prevClose) * 100 : null;

  const limitPct = getLimitPct(symbol, name);
  const { limitUp } = calcLimitPrices(prevClose || last, limitPct);
  let limitUpDistancePct = null;
  let nearLimitUp = false;
  if (limitUp != null && limitUp > 0) {
    limitUpDistancePct = round(((limitUp - last) / limitUp) * 100, 3);
    nearLimitUp = nearLimit(last, limitUp, 0.004);
  }

  const pseudoBar = {
    close: last,
    open: open ?? last,
    high: num(quoteRow?.high, last),
    low: num(quoteRow?.low, last),
    volume: num(quoteRow?.volume, 0)
  };
  const upperShadowRatio = upperShadowRatioFromBar(pseudoBar);
  const limitLocked =
    prevClose != null && prevClose > 0
      ? isLimitUpLocked(pseudoBar, prevClose, symbol, name)
      : false;

  const quoteTime = quoteRow?.time || quoteRow?.date
    ? `${quoteRow.date || ""} ${quoteRow.time || ""}`.trim()
    : new Date(fetchedAt).toISOString();
  const quoteAgeSeconds = 0;

  return {
    included_in_alpha: false,
    quote_status: "ok",
    realtime_price: round(last, 3),
    prev_close: prevClose != null ? round(prevClose, 3) : null,
    intraday_return_pct: intradayPct != null ? round(intradayPct, 3) : null,
    gap_pct: gapPct != null ? round(gapPct, 3) : null,
    quote_time: quoteTime,
    quote_source: quoteRow?.provider || quoteRow?.quote_source || "quote",
    quote_age_seconds: quoteAgeSeconds,
    is_stale_quote: quoteAgeSeconds > cfg.stale_after_seconds,
    is_limit_up_or_near_limit: limitLocked || nearLimitUp || (limitUpDistancePct != null && limitUpDistancePct <= 0.5),
    limit_up_distance_pct: limitUpDistancePct,
    limit_up_locked: limitLocked === true,
    upper_shadow_ratio: upperShadowRatio != null ? round(upperShadowRatio * 100, 3) : null
  };
}

function computeRealtimeOverlayScore(row, overlay) {
  if (!overlay || overlay.quote_status !== "ok") return null;
  const intra = num(overlay.intraday_return_pct, 0);
  const gap = num(overlay.gap_pct, 0);
  const finalScore = num(row.final_score, 0);

  let moveScore = 45;
  if (intra >= 1.5 && intra <= 5) moveScore = clamp(55 + intra * 6);
  else if (intra > 5 && intra <= 8) moveScore = clamp(88 - (intra - 5) * 8);
  else if (intra > 8) moveScore = clamp(35 - (intra - 8) * 3, 10, 40);
  else if (intra >= 0.5) moveScore = clamp(40 + intra * 8);

  let gapScore = 50;
  if (gap >= 0.5 && gap <= 3) gapScore = clamp(55 + gap * 5);
  else if (gap > 5) gapScore = 35;

  let contrastBoost = 0;
  if (finalScore < 55 && intra >= 2) contrastBoost = clamp((intra - 1.5) * 4 + (55 - finalScore) * 0.15, 0, 18);

  let penalty = 0;
  if (overlay.is_limit_up_or_near_limit) penalty += 25;
  if (overlay.is_stale_quote) penalty += 15;

  return round(clamp(moveScore * 0.55 + gapScore * 0.25 + contrastBoost * 2 - penalty, 0, 100), 1);
}

function intraOverheatPenalty(intradayPct, chaseRiskScore) {
  if (!Number.isFinite(intradayPct)) return 0;
  let penalty = 0;
  if (intradayPct >= 9.5) penalty += 22;
  else if (intradayPct >= 8) penalty += 16;
  else if (intradayPct >= 6.5) penalty += 10;
  else if (intradayPct >= 5.5) penalty += 6;
  if (chaseRiskScore >= 70) penalty += 4;
  return clamp(penalty, 0, 28);
}

function resolveCandidateStageWithOverlay(row, overlay) {
  if (isRejectedStage(row)) return "rejected";

  const finalScore = num(row.final_score, 0);
  const earlyScore = num(row.early_signal_score, 0);
  const chaseScore = num(row.chase_risk_score, 0);
  const chaseLevel = row.chase_risk_level;
  const overlayScore = num(row.realtime_overlay_score, null);
  const intra = num(overlay?.intraday_return_pct, null);

  if (overlay?.quote_status === "ok") {
    if (overlay.is_limit_up_or_near_limit || overlay.limit_up_locked) return "extended";
    if (intra != null && intra >= 9.5 && chaseLevel !== "low") return "extended";
  }

  if (
    overlay?.quote_status === "ok" &&
    finalScore < 58 &&
    (earlyScore >= 58 || overlayScore >= 62 || (intra != null && intra >= 2 && intra <= 7)) &&
    chaseLevel !== "high" &&
    chaseLevel !== "limit_up_blocked"
  ) {
    return "early_watch";
  }

  return resolveCandidateStage(row);
}

function mergeRealtimeIntoScores(row, overlay, marketRegime) {
  const baseEarly = num(row.early_signal_score, 0);
  const baseChase = num(row.chase_risk_score, 0);
  let early = baseEarly;
  let chase = baseChase;
  let overlayScore = null;

  if (overlay?.quote_status === "ok") {
    overlayScore = computeRealtimeOverlayScore(row, overlay);
    const intra = num(overlay.intraday_return_pct, 0);
    const finalScore = num(row.final_score, 0);

    if (finalScore < 58 && intra >= 2 && intra <= 7) {
      early = clamp(Math.max(early, 52 + intra * 4));
    }
    if (overlay.is_limit_up_or_near_limit || overlay.limit_up_locked) {
      chase = clamp(Math.max(chase, 78));
    } else if (intra >= 8) {
      chase = clamp(Math.max(chase, 72, chase + 28));
    } else if (intra >= 5.5) {
      chase = clamp(Math.max(chase, 60, chase + 18));
    }
    const shadowPct = num(overlay.upper_shadow_ratio, 0);
    const vr = num(row.volume_ratio, num(row.indicators?.volume_ratio, 0));
    if (shadowPct >= 3 && vr >= 1.8) {
      chase = clamp(Math.max(chase, chase + 12));
    }
  }

  if (overlay?.quote_status === "skipped") {
    row.quote_blind = true;
    if (row.candidate_stage === "confirmation" || num(row.chase_risk_score, 0) >= 35) {
      chase = clamp(Math.max(chase, 42));
    }
  }

  const dq = num(row.data_quality?.score ?? row.data_quality_score, 60);
  const regime = marketRegime?.overall?.regime || marketRegime?.regime || "unknown";
  let regimeAdj = 50;
  if (regime === "trending_up" || regime === "bull") regimeAdj = 62;
  else if (regime === "sideways" || regime === "high_vol_down") regimeAdj = 38;

  const overlayContrib = overlayScore != null ? overlayScore : 50;
  const overheatPenalty = overlay?.quote_status === "ok"
    ? intraOverheatPenalty(num(overlay.intraday_return_pct, 0), chase)
    : 0;
  const attention = clamp(
    num(row.final_score, 0) * 0.28 +
      early * 0.22 +
      (100 - chase) * 0.15 +
      overlayContrib * 0.15 +
      dq * 0.1 +
      regimeAdj * 0.1 -
      overheatPenalty,
    0,
    100
  );

  row.early_signal_score = round(early);
  row.chase_risk_score = round(chase);
  row.chase_risk_level = resolveChaseRiskLevel(chase, {
    limitUpLocked: overlay?.limit_up_locked === true || overlay?.is_limit_up_or_near_limit === true
  });
  row.realtime_overlay_score = overlayScore;
  row.attention_score = round(attention, 1);
  row.realtime_overheat_penalty = round(overheatPenalty, 1);
  row.realtime_overlay = overlay;
  row.candidate_stage = resolveCandidateStageWithOverlay(row, overlay);
  if (row.quote_blind && row.candidate_stage === "confirmation") {
    row.candidate_stage = resolveCandidateStage(row);
  }
  return row;
}

function upperShadowRatioFromBar(bar) {
  if (!bar || !Number.isFinite(bar.close) || bar.close <= 0) return null;
  const bodyTop = Math.max(num(bar.open, bar.close), bar.close);
  return Math.max(0, (bar.high - bodyTop) / bar.close);
}

function pickQuoteSymbols(results, quoteTopN, options = {}) {
  const valid = (results || []).filter((r) => r && !r.skipped && r.symbol);
  const deepScanSize = Number(options.deepScanSize ?? options.deep_scan_size ?? 0);
  const targetN = Math.max(quoteTopN, deepScanSize > 0 ? deepScanSize : quoteTopN);

  const stageFirst = new Set();
  for (const r of valid) {
    if (["confirmation", "early_watch", "extended"].includes(r.candidate_stage)) {
      stageFirst.add(r.symbol);
    }
  }

  const ranked = [...valid].sort((a, b) => {
    const aScore = num(a.attention_score, num(a.final_score, 0) + num(a.early_signal_score, 0) * 0.3);
    const bScore = num(b.attention_score, num(b.final_score, 0) + num(b.early_signal_score, 0) * 0.3);
    return bScore - aScore;
  });

  const seen = new Set();
  const out = [];
  for (const r of valid) {
    if (!stageFirst.has(r.symbol)) continue;
    if (seen.has(r.symbol)) continue;
    seen.add(r.symbol);
    out.push(r.symbol);
  }
  for (const r of ranked) {
    if (seen.has(r.symbol)) continue;
    seen.add(r.symbol);
    out.push(r.symbol);
    if (out.length >= targetN) break;
  }
  return out.slice(0, targetN);
}

async function fetchQuoteWithTimeout(symbol, timeoutMs, quoteFetcher, cacheTtlSec) {
  const cached = cacheGet(symbol, cacheTtlSec);
  if (cached) return { ...cached.data, quote_age_seconds: round((Date.now() - cached.fetchedAt) / 1000, 1) };

  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(buildUnavailableOverlay("timeout"));
    }, Math.max(500, timeoutMs));

    Promise.resolve()
      .then(() => quoteFetcher(symbol))
      .then((quoteRow) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!quoteRow || !Number.isFinite(Number(quoteRow.last)) || Number(quoteRow.last) <= 0) {
          resolve(buildUnavailableOverlay("invalid_quote"));
          return;
        }
        const fetchedAt = Date.now();
        const overlay = normalizeQuoteToOverlay(quoteRow, symbol, quoteRow.name, fetchedAt, {
          stale_after_seconds: 120
        });
        quoteCache.set(symbol, { fetchedAt, data: overlay });
        resolve(overlay);
      })
      .catch((e) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(buildUnavailableOverlay(e.message || String(e)));
      });
  });
}

async function fetchQuotesBatch(symbols, options = {}) {
  const cfg = resolveOverlayConfig(options);
  const quoteFetcher =
    options.quoteFetcher ||
    ((sym) => {
      const { getRealLatestBar } = require("./real_data");
      return getRealLatestBar(sym, { useCase: "quote" });
    });

  const pLimit = options.pLimit || ((n) => {
    let active = 0;
    const queue = [];
    const runNext = () => {
      while (active < n && queue.length) {
        const { fn, resolve, reject } = queue.shift();
        active += 1;
        Promise.resolve()
          .then(fn)
          .then((v) => {
            active -= 1;
            resolve(v);
            runNext();
          })
          .catch((e) => {
            active -= 1;
            reject(e);
            runNext();
          });
      }
    };
    return (fn) =>
      new Promise((resolve, reject) => {
        queue.push({ fn, resolve, reject });
        runNext();
      });
  });

  const limit = pLimit(cfg.concurrency);
  const out = new Map();
  await Promise.all(
    symbols.map((sym) =>
      limit(async () => {
        const overlay = await fetchQuoteWithTimeout(sym, cfg.timeout_ms, quoteFetcher, cfg.cache_ttl_seconds);
        out.set(sym, overlay);
      })
    )
  );
  return out;
}

async function applyRealtimeOverlayToScanResults(results, options = {}) {
  const cfg = resolveOverlayConfig(options);
  const meta = {
    enabled: cfg.enabled,
    quote_top_n: cfg.quote_top_n,
    timeout_ms: cfg.timeout_ms,
    concurrency: cfg.concurrency,
    quoted: 0,
    unavailable: 0,
    skipped: 0
  };

  if (!cfg.enabled) {
    for (const row of results || []) {
      if (row?.skipped) continue;
      row.realtime_overlay = buildSkippedOverlay();
      row.realtime_overlay_score = null;
      row.attention_score = round(
        clamp(
          num(row.final_score, 0) * 0.35 +
            num(row.early_signal_score, 0) * 0.25 +
            (100 - num(row.chase_risk_score, 0)) * 0.2 +
            num(row.data_quality?.score ?? row.data_quality_score, 60) * 0.2,
          0,
          100
        ),
        1
      );
    }
    meta.skipped = (results || []).filter((r) => !r?.skipped).length;
    return meta;
  }

  const symbols = pickQuoteSymbols(results, cfg.quote_top_n, options);
  let overlays = new Map();
  try {
    overlays = await fetchQuotesBatch(symbols, options);
  } catch (_) {
    overlays = new Map();
  }

  const marketRegime = options.marketRegime || null;
  for (const row of results || []) {
    if (row?.skipped) continue;
    if (!symbols.includes(row.symbol)) {
      row.realtime_overlay = buildSkippedOverlay();
      mergeRealtimeIntoScores(row, row.realtime_overlay, marketRegime);
      meta.skipped += 1;
      continue;
    }
    const overlay = overlays.get(row.symbol) || buildUnavailableOverlay("fetch_miss");
    if (overlay.quote_status === "ok") meta.quoted += 1;
    else meta.unavailable += 1;
    mergeRealtimeIntoScores(row, overlay, marketRegime);
  }

  return meta;
}

module.exports = {
  resolveOverlayConfig,
  clearQuoteCacheForTests,
  buildUnavailableOverlay,
  buildSkippedOverlay,
  normalizeQuoteToOverlay,
  computeRealtimeOverlayScore,
  intraOverheatPenalty,
  mergeRealtimeIntoScores,
  resolveCandidateStageWithOverlay,
  pickQuoteSymbols,
  fetchQuoteWithTimeout,
  fetchQuotesBatch,
  applyRealtimeOverlayToScanResults
};
