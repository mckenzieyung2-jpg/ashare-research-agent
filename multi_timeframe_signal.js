const { resolveSymbolData, resolveSymbolHourlyData } = require("./data_provider");
const { diagnoseBarsFactor } = require("./factor_diagnostics");
const { buildMtfStyleFactorInput } = require("./research/factor_lab");
const { getSignalFromBars } = require("./signal_engine");
const { macd, atr } = require("./indicators");

function ema(values, period) {
  const k = 2 / (period + 1);
  const result = [];
  let prev = values[0];
  for (let i = 0; i < values.length; i += 1) {
    const val = values[i];
    prev = i === 0 ? val : val * k + prev * (1 - k);
    result.push(prev);
  }
  return result;
}

function round(value, digits = 4) {
  if (!Number.isFinite(value)) return null;
  return Number(value.toFixed(digits));
}

function last(values) {
  return values[values.length - 1];
}

function lastFinite(values) {
  for (let i = values.length - 1; i >= 0; i -= 1) {
    if (Number.isFinite(values[i])) return values[i];
  }
  return null;
}

function qualityLabel(score) {
  if (!Number.isFinite(score)) return "unknown";
  if (score >= 90) return "high";
  if (score >= 75) return "medium";
  if (score >= 60) return "low";
  return "very_low";
}

function qualityWarning(prefix, quality) {
  if (!quality) return `${prefix}: quality is unavailable`;
  if (quality.acceptable) return null;
  const issueText = (quality.issues || []).length ? quality.issues.join(", ") : "unknown_reason";
  return `${prefix}: quality below threshold (${quality.score}), issues=${issueText}`;
}

/** Legacy 5-bar swing low (kept for fallback). */
function getPrevSwingLow(bars, lookback = 5) {
  const prior = bars.slice(-(lookback + 1), -1);
  if (!prior.length) return null;
  return Math.min(...prior.map((bar) => bar.low));
}

/**
 * Most recent pivot low before the latest bar (left/right bars must be higher lows).
 */
function getPivotSwingLow(bars, left = 2, right = 2) {
  if (!bars || bars.length < left + right + 2) return getPrevSwingLow(bars);
  const searchEnd = bars.length - 1 - right;
  for (let i = searchEnd; i >= left; i -= 1) {
    const pivotLow = bars[i].low;
    if (!Number.isFinite(pivotLow)) continue;
    let isPivot = true;
    for (let j = i - left; j <= i + right; j += 1) {
      if (j === i) continue;
      if (!Number.isFinite(bars[j].low) || bars[j].low < pivotLow) {
        isPivot = false;
        break;
      }
    }
    if (isPivot) return pivotLow;
  }
  return getPrevSwingLow(bars);
}

function isBullishBar(bar) {
  return bar && Number.isFinite(bar.close) && Number.isFinite(bar.open) && bar.close > bar.open;
}

function clamp(value, min = 0, max = 100) {
  return Math.max(min, Math.min(max, value));
}

function closeLocationValue(bar) {
  const range = Number(bar?.high) - Number(bar?.low);
  if (!Number.isFinite(range) || range <= 0 || !Number.isFinite(Number(bar?.close))) return null;
  return clamp((Number(bar.close) - Number(bar.low)) / range, 0, 1);
}

function mean(values) {
  const finite = values.filter(Number.isFinite);
  return finite.length ? finite.reduce((sum, value) => sum + value, 0) / finite.length : null;
}

function sampleStd(values) {
  const finite = values.filter(Number.isFinite);
  if (finite.length < 2) return null;
  const avg = mean(finite);
  const variance = finite.reduce((sum, value) => sum + (value - avg) ** 2, 0) / (finite.length - 1);
  return Math.sqrt(variance);
}

function rollingReturnZScore(closes, horizon = 5, history = 40) {
  if (!Array.isArray(closes) || closes.length < horizon + 3) return null;
  const returns = [];
  const start = Math.max(horizon, closes.length - history - horizon);
  for (let i = start; i < closes.length; i += 1) {
    const base = Number(closes[i - horizon]);
    const value = Number(closes[i]);
    if (Number.isFinite(base) && base > 0 && Number.isFinite(value)) returns.push(value / base - 1);
  }
  if (returns.length < 3) return null;
  const current = returns.at(-1);
  const reference = returns.slice(0, -1);
  const avg = mean(reference);
  const std = sampleStd(reference);
  if (!Number.isFinite(std) || std <= 1e-9) return 0;
  return (current - avg) / std;
}

function classifyEmaDistanceAtr(distanceAtr) {
  if (!Number.isFinite(distanceAtr)) return "unknown";
  if (distanceAtr < -0.5) return "below_support";
  if (distanceAtr <= 0.5) return "near";
  if (distanceAtr <= 1.0) return "acceptable";
  if (distanceAtr <= 1.5) return "extended";
  return "chase_risk";
}

function buildReboundAssessment({ latestHour, prevHour, hourlyEma20, atr60m, volumeRatio60m }) {
  const clv = closeLocationValue(latestHour);
  const tolerance = Number.isFinite(atr60m) ? 0.25 * atr60m : 0;
  const touchedSupport =
    Number.isFinite(Number(latestHour?.low)) &&
    Number.isFinite(hourlyEma20) &&
    Number(latestHour.low) <= hourlyEma20 + tolerance;
  const reclaimedSupport =
    Number.isFinite(Number(latestHour?.close)) &&
    Number.isFinite(hourlyEma20) &&
    Number(latestHour.close) >= hourlyEma20;
  const closeAbovePrevious =
    Number.isFinite(Number(latestHour?.close)) &&
    Number.isFinite(Number(prevHour?.close)) &&
    Number(latestHour.close) > Number(prevHour.close);
  const bullishBody = isBullishBar(latestHour);
  const strongClose = Number.isFinite(clv) && clv >= 0.65;
  const volumeConfirmation = Number.isFinite(volumeRatio60m) && volumeRatio60m >= 1.0;
  const score = Math.round(clamp(
    (touchedSupport ? 20 : 0) +
    (reclaimedSupport ? 20 : 0) +
    (closeAbovePrevious ? 15 : 0) +
    (bullishBody ? 10 : 0) +
    (strongClose ? 20 : 0) +
    (volumeConfirmation ? 15 : 0)
  ));
  const confirmed = score >= 70 && touchedSupport && reclaimedSupport && closeAbovePrevious && strongClose;
  return {
    score,
    confirmed,
    touched_support: touchedSupport,
    reclaimed_support: reclaimedSupport,
    close_above_previous: closeAbovePrevious,
    bullish_body: bullishBody,
    close_location_value: round(clv, 4),
    strong_close: strongClose,
    volume_confirmation: volumeConfirmation,
    threshold: 70
  };
}

function buildBreakoutAssessment({
  daily_trend,
  latestHour,
  prior20High,
  atr60m,
  volumeRatio60m,
  extensionRiskScore = 0
}) {
  const close = Number(latestHour?.close);
  const clv = closeLocationValue(latestHour);
  const marginAtr = Number.isFinite(close) && Number.isFinite(prior20High) && Number.isFinite(atr60m) && atr60m > 0
    ? (close - prior20High) / atr60m
    : null;
  const brokeResistance = Number.isFinite(close) && Number.isFinite(prior20High) && close > prior20High;
  const meaningfulBreak = brokeResistance && Number.isFinite(marginAtr) && marginAtr >= 0.1;
  const volumeConfirmation = Number.isFinite(volumeRatio60m) && volumeRatio60m >= 1.3;
  const strongClose = Number.isFinite(clv) && clv >= 0.65;
  const trendEligible = daily_trend === "strong_uptrend";
  const notOverextended = Number(extensionRiskScore) < 75;
  const score = Math.round(clamp(
    (trendEligible ? 20 : 0) +
    (brokeResistance ? 20 : 0) +
    (meaningfulBreak ? 15 : 0) +
    (volumeConfirmation ? 20 : 0) +
    (strongClose ? 15 : 0) +
    (isBullishBar(latestHour) ? 5 : 0) +
    (notOverextended ? 5 : 0)
  ));
  const triggered =
    score >= 80 && trendEligible && meaningfulBreak && volumeConfirmation && strongClose && notOverextended;
  return {
    score,
    triggered,
    broke_resistance: brokeResistance,
    meaningful_break: meaningfulBreak,
    breakout_margin_atr: round(marginAtr, 4),
    volume_confirmation: volumeConfirmation,
    strong_close: strongClose,
    close_location_value: round(clv, 4),
    trend_eligible: trendEligible,
    not_overextended: notOverextended,
    threshold: 80
  };
}

function buildExtensionRisk({ emaDistanceAtr, returnZScore5, volumeRatio60m, latestHour }) {
  const distanceComponent = !Number.isFinite(emaDistanceAtr)
    ? 0
    : clamp((emaDistanceAtr - 0.5) / 1.5, 0, 1) * 45;
  const returnComponent = !Number.isFinite(returnZScore5)
    ? 0
    : clamp((returnZScore5 - 0.5) / 2.5, 0, 1) * 30;
  const volumeComponent = !Number.isFinite(volumeRatio60m)
    ? 0
    : clamp((volumeRatio60m - 1.2) / 1.8, 0, 1) * 20;
  const clv = closeLocationValue(latestHour);
  const closingPressureComponent = Number.isFinite(clv) && clv >= 0.85 && isBullishBar(latestHour) ? 5 : 0;
  const score = Math.round(clamp(
    distanceComponent + returnComponent + volumeComponent + closingPressureComponent
  ));
  return {
    score,
    level: score >= 75 ? "high" : score >= 50 ? "medium" : score >= 25 ? "low" : "minimal",
    veto_new_entry: score >= 75,
    veto_threshold: 75,
    components: {
      ema_distance_atr: round(distanceComponent, 2),
      short_return_zscore: round(returnComponent, 2),
      volume_spike: round(volumeComponent, 2),
      closing_pressure: round(closingPressureComponent, 2)
    },
    inputs: {
      ema_distance_atr: round(emaDistanceAtr, 4),
      return_5bar_zscore: round(returnZScore5, 4),
      volume_ratio_60m: round(volumeRatio60m, 4)
    }
  };
}

function classifyDailyTrend({ ema5, ema20, ema60, close, macdHist }) {
  const dailyTrendUp = Number.isFinite(ema5) && Number.isFinite(ema20) && ema5 > ema20;
  const dailyTrendDown = Number.isFinite(ema5) && Number.isFinite(ema20) && ema5 < ema20;

  let daily_trend = "neutral";
  if (
    Number.isFinite(ema20) &&
    Number.isFinite(ema60) &&
    Number.isFinite(close) &&
    Number.isFinite(macdHist) &&
    ema20 > ema60 &&
    close > ema20 &&
    macdHist > 0
  ) {
    daily_trend = "strong_uptrend";
  } else if (
    (Number.isFinite(ema20) && Number.isFinite(ema60) && ema20 < ema60) ||
    (Number.isFinite(close) && Number.isFinite(ema20) && close < ema20)
  ) {
    daily_trend = "downtrend";
  } else if (dailyTrendUp || (Number.isFinite(close) && Number.isFinite(ema20) && close > ema20)) {
    daily_trend = "weak_uptrend";
  }

  return { daily_trend, dailyTrendUp, dailyTrendDown };
}

function resolveEntryType({
  daily_trend,
  pulledBackNearEma20,
  bullishHourlyRebound,
  breakoutAboveHigh,
  volumeRatio60m,
  latestHour,
  reboundAssessment = null,
  breakoutAssessment = null,
  extensionRisk = null
}) {
  if (extensionRisk?.veto_new_entry) return "none";
  if (breakoutAssessment?.triggered) return "breakout_entry";
  if (reboundAssessment?.confirmed && (daily_trend === "strong_uptrend" || daily_trend === "weak_uptrend")) {
    return "pullback_entry";
  }
  const bullish = isBullishBar(latestHour);
  const breakoutOk =
    daily_trend === "strong_uptrend" &&
    breakoutAboveHigh &&
    Number.isFinite(volumeRatio60m) &&
    volumeRatio60m > 1.3 &&
    bullish;

  if (breakoutOk) return "breakout_entry";

  const pullbackOk =
    (daily_trend === "strong_uptrend" || daily_trend === "weak_uptrend") &&
    pulledBackNearEma20 &&
    bullishHourlyRebound;

  if (pullbackOk) return "pullback_entry";
  return "none";
}

function buildEntryState({
  daily_trend,
  emaDistanceAtr,
  reboundAssessment,
  breakoutAssessment,
  extensionRisk
}) {
  const trendEligible = daily_trend === "strong_uptrend" || daily_trend === "weak_uptrend";
  const belowSupport = Number.isFinite(emaDistanceAtr) && emaDistanceAtr < -0.5;
  const pullbackZone = Number.isFinite(emaDistanceAtr) && emaDistanceAtr >= -0.5 && emaDistanceAtr <= 0.75;
  const acceptableZone = Number.isFinite(emaDistanceAtr) && emaDistanceAtr > 0.75 && emaDistanceAtr <= 1.0;
  const breakoutScore = Number(breakoutAssessment?.score || 0);
  const reboundScore = Number(reboundAssessment?.score || 0);
  const rawSetupQuality = Math.round(clamp(Math.max(breakoutScore, reboundScore)));
  let setupType = "none";
  if (breakoutAssessment?.broke_resistance || breakoutScore >= 60) setupType = "breakout";
  else if (pullbackZone || reboundAssessment?.touched_support) setupType = "pullback";
  const setupQuality = setupType === "none" ? 0 : rawSetupQuality;

  let entryState = "WATCH";
  let entryTrigger = "WAIT";
  let finalAction = "WAIT_SETUP";
  const reasonCodes = [];

  if (!trendEligible || belowSupport) {
    entryState = "INVALID";
    finalAction = "NO_ENTRY";
    if (!trendEligible) reasonCodes.push("TREND_NOT_ELIGIBLE");
    if (belowSupport) reasonCodes.push("EMA20_SUPPORT_LOST");
  } else if (extensionRisk?.veto_new_entry || (Number.isFinite(emaDistanceAtr) && emaDistanceAtr > 1.0)) {
    entryState = "EXTENDED";
    entryTrigger = "VETOED";
    finalAction = "NO_NEW_ENTRY";
    reasonCodes.push("PRICE_EXTENDED");
    if (extensionRisk?.veto_new_entry) reasonCodes.push("CHASE_RISK_VETO");
  } else if (breakoutAssessment?.triggered || reboundAssessment?.confirmed) {
    entryState = "TRIGGERED";
    entryTrigger = "CONFIRMED";
    finalAction = "ENTRY_READY";
    reasonCodes.push(breakoutAssessment?.triggered ? "BREAKOUT_CONFIRMED" : "PULLBACK_REBOUND_CONFIRMED");
  } else if (setupQuality >= 55 || acceptableZone) {
    entryState = "SETUP";
    reasonCodes.push(setupType === "breakout" ? "BREAKOUT_SETUP_INCOMPLETE" : "PULLBACK_SETUP_INCOMPLETE");
  } else if (pullbackZone) {
    entryState = "PULLBACK";
    reasonCodes.push("PULLBACK_IN_PROGRESS");
  } else {
    reasonCodes.push("WAITING_FOR_SETUP");
  }

  if (setupType === "pullback" && !reboundAssessment?.confirmed) reasonCodes.push("NO_REBOUND_CONFIRMATION");
  if (setupType === "breakout" && !breakoutAssessment?.triggered) reasonCodes.push("NO_BREAKOUT_CONFIRMATION");

  return {
    schema: "mtf_entry_state.v2",
    entry_state: entryState,
    setup_type: setupType,
    setup_quality: setupQuality,
    entry_trigger: entryTrigger,
    final_action: finalAction,
    position_action: "NONE",
    position_context_required: true,
    reason_codes: [...new Set(reasonCodes)],
    allowed_states: ["INVALID", "WATCH", "EXTENDED", "PULLBACK", "SETUP", "TRIGGERED", "ENTERED"],
    note: "ENTERED and OPEN/ADD/HOLD/REDUCE/EXIT require position-aware execution context"
  };
}

function resolveExitSignal({
  daily_trend,
  hourlyBreakdown,
  closeBelowHourlyEma20,
  factorHealth,
  dailyTrendDown,
  dailyCloseBelowEma20
}) {
  const detailedDailyEvidence = typeof dailyTrendDown === "boolean" && typeof dailyCloseBelowEma20 === "boolean";
  const confirmedDailyBreakdown = daily_trend === "downtrend" && (
    !detailedDailyEvidence || (dailyTrendDown && dailyCloseBelowEma20)
  );
  let exit_signal = "none";
  if (confirmedDailyBreakdown) {
    exit_signal = "sell";
  } else if (hourlyBreakdown) {
    exit_signal = "reduce";
  } else if (closeBelowHourlyEma20 || daily_trend === "downtrend") {
    exit_signal = "warning";
  }
  if (factorHealth === "weak" && exit_signal === "none") {
    exit_signal = "warning";
  }
  return exit_signal;
}

function resolveExitState(exitSignal) {
  if (exitSignal === "sell" || exitSignal === "reduce") return "TRIGGERED";
  if (exitSignal === "warning") return "WARNING";
  return "SAFE";
}

function resolveAction({ exit_signal, entry_type }) {
  if (exit_signal === "sell") return "SELL";
  if (entry_type !== "none" && (exit_signal === "none" || exit_signal === "warning")) return "BUY";
  return "HOLD";
}

function buildConfidenceComponents({
  daily_trend,
  entry_type,
  dataQualityScore,
  factorHealth,
  exit_signal,
  entry_state = null,
  setup_quality = null,
  exit_state = null
}) {
  const trend_confidence =
    daily_trend === "strong_uptrend" ? 88 :
    daily_trend === "weak_uptrend" ? 62 :
    daily_trend === "downtrend" ? 22 : 45;

  const entry_confidence =
    entry_type === "breakout_entry" ? 82 :
    entry_type === "pullback_entry" ? 72 : 28;

  const data_quality_confidence = Number.isFinite(dataQualityScore) ? dataQualityScore : 50;

  const factor_health_confidence =
    factorHealth === "strong" ? 86 :
    factorHealth === "good" ? 72 :
    factorHealth === "weak" ? 38 : 55;

  const effectiveExitState = exit_state || resolveExitState(exit_signal);
  const directionBase =
    daily_trend === "strong_uptrend" ? 0.65 :
    daily_trend === "weak_uptrend" ? 0.3 :
    daily_trend === "downtrend" ? -0.65 : 0;
  const entryTilt = entry_state === "TRIGGERED" ? 0.25 : entry_state === "SETUP" ? 0.1 : 0;
  const exitTilt = effectiveExitState === "TRIGGERED" ? -0.3 : effectiveExitState === "WARNING" ? -0.1 : 0;
  const signal_direction = round(clamp(directionBase + entryTilt + exitTilt, -1, 1), 4);
  const signal_strength = Math.round(clamp(Math.abs(signal_direction) * 100));
  const structural_evidence_confidence =
    effectiveExitState === "TRIGGERED" ? 85 :
    entry_state === "TRIGGERED" ? Number(setup_quality || 75) :
    entry_state === "SETUP" || entry_state === "PULLBACK" ? Number(setup_quality || 55) :
    !entry_state && entry_type !== "none" ? 75 :
    effectiveExitState === "WARNING" ? 65 : 50;
  const evidence_confidence = Math.round(clamp(
    data_quality_confidence * 0.55 +
    factor_health_confidence * 0.2 +
    structural_evidence_confidence * 0.25
  ));
  const final_confidence = evidence_confidence;

  return {
    schema: "mtf_confidence_decomposition.v2",
    signal_direction,
    signal_strength,
    evidence_confidence,
    structural_evidence_confidence,
    trend_confidence,
    entry_confidence,
    data_quality_confidence,
    factor_health_confidence,
    final_confidence,
    legacy_final_confidence: true,
    interpretation: "direction is signed bias; strength is magnitude; evidence_confidence is reliability, not direction"
  };
}

function buildMultiTimeframeSignal(symbol, options = {}) {
  const dailyLookback = options.dailyLookback || 80;
  const hourlyLookback = options.hourlyLookback || 80;
  const pullbackTolerance = options.pullbackTolerance || 0.015;
  const daily = resolveSymbolData(symbol, dailyLookback, { useCase: "mtf" });
  const hourly = resolveSymbolHourlyData(symbol, hourlyLookback, { useCase: "mtf" });
  const reasons = [];
  const quality = {
    daily: daily.quality || null,
    hourly: hourly.quality || null
  };
  const dailyQualityWarning = qualityWarning("Daily data", quality.daily);
  const hourlyQualityWarning = qualityWarning("60m data", quality.hourly);
  const baseConfidenceScore = Math.round(
    ((Number(quality.daily?.score) || 0) + (Number(quality.hourly?.score) || 0)) / 2
  );
  const baseConfidence = qualityLabel(baseConfidenceScore);

  if (!daily.bars || daily.bars.length < 30) {
    return {
      symbol,
      action: "HOLD",
      legacy_action_deprecated: true,
      market_signal: { signal_direction: 0, signal_strength: 0 },
      execution_state: {
        schema: "mtf_execution_state.v2",
        entry_state: "INVALID",
        exit_state: "SAFE",
        position_action: "NONE",
        final_action: "NO_ENTRY",
        reason_codes: ["INSUFFICIENT_DAILY_DATA"],
        position_context_required: true
      },
      banner: "BACKTEST / RESEARCH ONLY",
      source: { daily: daily.source, hourly: hourly.source },
      reasons: ["Insufficient daily bars for EMA5/EMA20 trend confirmation"],
      data_quality: quality,
      confidence: {
        score: baseConfidenceScore,
        level: baseConfidence,
        meaning: "evidence_confidence"
      },
      errors: [...(daily.errors || []), ...(hourly.errors || [])]
    };
  }

  if (!hourly.bars || hourly.bars.length < 25) {
    return {
      symbol,
      action: "HOLD",
      legacy_action_deprecated: true,
      market_signal: { signal_direction: 0, signal_strength: 0 },
      execution_state: {
        schema: "mtf_execution_state.v2",
        entry_state: "INVALID",
        exit_state: "SAFE",
        position_action: "NONE",
        final_action: "NO_ENTRY",
        reason_codes: ["INSUFFICIENT_HOURLY_DATA"],
        position_context_required: true
      },
      banner: "BACKTEST / RESEARCH ONLY",
      source: { daily: daily.source, hourly: hourly.source },
      reasons: ["Insufficient 60m bars for pullback and rebound confirmation"],
      data_quality: quality,
      confidence: {
        score: baseConfidenceScore,
        level: baseConfidence,
        meaning: "evidence_confidence"
      },
      errors: [...(daily.errors || []), ...(hourly.errors || [])]
    };
  }

  if (dailyQualityWarning) reasons.push(dailyQualityWarning);
  if (hourlyQualityWarning) reasons.push(hourlyQualityWarning);

  const dailyCloses = daily.bars.map((bar) => bar.close);
  const dailyEma5 = last(ema(dailyCloses, 5));
  const dailyEma20 = last(ema(dailyCloses, 20));
  const dailyEma60 = last(ema(dailyCloses, 60));
  const { hist: macdHistSeries } = macd(dailyCloses);
  const dailyMacdHist = lastFinite(macdHistSeries);
  const dailyClose = last(daily.bars).close;

  const { daily_trend, dailyTrendUp, dailyTrendDown } = classifyDailyTrend({
    ema5: dailyEma5,
    ema20: dailyEma20,
    ema60: dailyEma60,
    close: dailyClose,
    macdHist: dailyMacdHist
  });

  const hourlyCloses = hourly.bars.map((bar) => bar.close);
  const hourlyVolumes = hourly.bars.map((bar) => bar.volume || 0);
  const hourlyEma20 = last(ema(hourlyCloses, 20));
  const latestHour = last(hourly.bars);
  const prevHour = hourly.bars[hourly.bars.length - 2];
  const atr60Series = atr(hourly.bars, 14);
  const atr60m = lastFinite(atr60Series);
  const pivotSwingLow = getPivotSwingLow(hourly.bars.slice(0, -1));
  const breakdownFloor =
    Number.isFinite(pivotSwingLow) && Number.isFinite(atr60m)
      ? pivotSwingLow - 0.5 * atr60m
      : pivotSwingLow;

  const distanceToHourlyEma20 = hourlyEma20
    ? (latestHour.close - hourlyEma20) / hourlyEma20
    : null;
  const emaDistanceAtr = Number.isFinite(atr60m) && atr60m > 0 && Number.isFinite(hourlyEma20)
    ? (latestHour.close - hourlyEma20) / atr60m
    : null;
  const emaDistanceBand = classifyEmaDistanceAtr(emaDistanceAtr);

  const avgVol60 =
    hourlyVolumes.slice(-21, -1).reduce((a, b) => a + b, 0) /
    Math.max(1, hourlyVolumes.slice(-21, -1).length);
  const volumeRatio60m = avgVol60 > 0 ? latestHour.volume / avgVol60 : null;
  const priorHighValues = hourly.bars.slice(-21, -1).map((b) => b.high).filter(Number.isFinite);
  const prior20High = priorHighValues.length ? Math.max(...priorHighValues) : null;
  const returnZScore5 = rollingReturnZScore(hourlyCloses, 5, 40);
  const extension_risk = buildExtensionRisk({
    emaDistanceAtr,
    returnZScore5,
    volumeRatio60m,
    latestHour
  });
  const rebound_assessment = buildReboundAssessment({
    latestHour,
    prevHour,
    hourlyEma20,
    atr60m,
    volumeRatio60m
  });
  const breakout_assessment = buildBreakoutAssessment({
    daily_trend,
    latestHour,
    prior20High,
    atr60m,
    volumeRatio60m,
    extensionRiskScore: extension_risk.score
  });
  const pulledBackNearEma20 = Number.isFinite(emaDistanceAtr) && emaDistanceAtr >= -0.5 && emaDistanceAtr <= 0.5;
  const bullishHourlyRebound = rebound_assessment.confirmed;
  const breakoutAboveHigh = breakout_assessment.broke_resistance;

  const hourlyBreakdown =
    Number.isFinite(breakdownFloor) && Number.isFinite(latestHour.close) && latestHour.close < breakdownFloor;
  const closeBelowHourlyEma20 =
    Number.isFinite(hourlyEma20) && Number.isFinite(latestHour.close) && latestHour.close < hourlyEma20;

  const factorInput = buildMtfStyleFactorInput(daily.bars);
  const factorDiagnostics = diagnoseBarsFactor(daily.bars, factorInput);
  const dailySignal = getSignalFromBars(daily.bars, daily.source, { quality: quality.daily });

  const entry_assessment = buildEntryState({
    daily_trend,
    emaDistanceAtr,
    reboundAssessment: rebound_assessment,
    breakoutAssessment: breakout_assessment,
    extensionRisk: extension_risk
  });

  const entry_type = resolveEntryType({
    daily_trend,
    pulledBackNearEma20,
    bullishHourlyRebound,
    breakoutAboveHigh,
    volumeRatio60m,
    latestHour,
    reboundAssessment: rebound_assessment,
    breakoutAssessment: breakout_assessment,
    extensionRisk: extension_risk
  });

  const exit_signal = resolveExitSignal({
    daily_trend,
    hourlyBreakdown,
    closeBelowHourlyEma20,
    factorHealth: factorDiagnostics.factor_health,
    dailyTrendDown,
    dailyCloseBelowEma20: Number.isFinite(dailyClose) && Number.isFinite(dailyEma20) && dailyClose < dailyEma20
  });
  const exit_state = resolveExitState(exit_signal);

  const action = resolveAction({ exit_signal, entry_type });

  const confidence_components = buildConfidenceComponents({
    daily_trend,
    entry_type,
    dataQualityScore: baseConfidenceScore,
    factorHealth: factorDiagnostics.factor_health,
    exit_signal,
    entry_state: entry_assessment.entry_state,
    setup_quality: entry_assessment.setup_quality,
    exit_state
  });

  const confidenceFactors = [...(dailySignal.confidence?.factors || [])];
  if (factorDiagnostics.factor_health === "strong") confidenceFactors.push("factor_health_strong");
  if (factorDiagnostics.factor_health === "weak") confidenceFactors.push("factor_health_weak");
  confidenceFactors.push(`daily_trend=${daily_trend}`);
  confidenceFactors.push(`entry_type=${entry_type}`);
  confidenceFactors.push(`entry_state=${entry_assessment.entry_state}`);
  confidenceFactors.push(`exit_signal=${exit_signal}`);

  const adjustedConfidenceScore = confidence_components.final_confidence;
  const adjustedConfidence = qualityLabel(adjustedConfidenceScore);

  if (daily_trend === "strong_uptrend") {
    reasons.push("Daily strong_uptrend: EMA20>EMA60, close>EMA20, MACD histogram>0");
  } else if (daily_trend === "weak_uptrend") {
    reasons.push("Daily weak_uptrend: EMA5>EMA20 or close>EMA20 without full trend alignment");
  } else if (daily_trend === "downtrend") {
    reasons.push("Daily downtrend: EMA20<EMA60 or close<EMA20");
  } else {
    reasons.push("Daily trend neutral: no clear uptrend filter passed");
  }

  if (dailyTrendUp) {
    reasons.push("Daily EMA5 above EMA20: major trend is up (legacy check)");
  } else {
    reasons.push("Daily EMA5 not above EMA20: major trend is not confirmed up (legacy check)");
  }

  if (entry_type === "pullback_entry") {
    reasons.push(`60m pullback_entry: composite rebound score ${rebound_assessment.score}/100 confirmed at EMA20 support`);
  } else if (entry_type === "breakout_entry") {
    reasons.push(`60m breakout_entry: breakout score ${breakout_assessment.score}/100 confirms resistance, volume and closing strength`);
  } else if (pulledBackNearEma20) {
    reasons.push(`60m price is ${round(emaDistanceAtr, 2)} ATR from EMA20 (${emaDistanceBand}); waiting for composite rebound confirmation`);
  } else {
    reasons.push(`60m price is ${round(emaDistanceAtr, 2)} ATR from EMA20 (${emaDistanceBand}); fixed 1.5% gate is not used`);
  }

  if (bullishHourlyRebound) {
    reasons.push(`Composite rebound confirmed (${rebound_assessment.score}/100): support touch/reclaim, structure and strong close passed`);
  } else {
    reasons.push(`Composite rebound not confirmed (${rebound_assessment.score}/100); a single green candle is insufficient`);
  }

  if (extension_risk.veto_new_entry) {
    reasons.push(`New entry vetoed: extension risk ${extension_risk.score}/100 (${extension_risk.level})`);
  } else {
    reasons.push(`Extension risk ${extension_risk.score}/100 (${extension_risk.level}); veto threshold=${extension_risk.veto_threshold}`);
  }

  if (exit_signal === "sell") {
    reasons.push("exit_signal=sell: daily downtrend");
  } else if (exit_signal === "reduce") {
    reasons.push(
      `exit_signal=reduce: 60m close below pivot swing low with ATR buffer (floor=${round(breakdownFloor, 4)})`
    );
  } else if (exit_signal === "warning") {
    if (closeBelowHourlyEma20) {
      reasons.push("exit_signal=warning: 60m close below EMA20 without ATR-buffer breakdown");
    }
    if (factorDiagnostics.factor_health === "weak") {
      reasons.push("exit_signal=warning: factor health weak reduces confidence (no forced sell)");
    }
    if (daily_trend === "downtrend" && !closeBelowHourlyEma20) {
      reasons.push("exit_signal=warning: long trend is not aligned, but daily price structure has not confirmed an exit breakdown");
    }
  }

  if (factorDiagnostics.factor_health === "strong") {
    reasons.push("Factor health strong: medium-term edge is stable");
  }
  if (factorDiagnostics.factor_health === "weak") {
    reasons.push("Factor health weak: reduce confidence on directional trigger");
  }

  return {
    symbol,
    schema: "mtf_execution_signal.v2",
    action,
    legacy_action_deprecated: true,
    legacy_action_note: "BUY/HOLD/SELL is retained only for compatibility; use market_signal and execution_state",
    entry_type,
    exit_signal,
    entry_state: entry_assessment.entry_state,
    exit_state,
    setup_type: entry_assessment.setup_type,
    setup_quality: entry_assessment.setup_quality,
    market_signal: {
      signal_direction: confidence_components.signal_direction,
      signal_strength: confidence_components.signal_strength,
      interpretation: "signed market bias only; not a position-aware action"
    },
    execution_state: {
      ...entry_assessment,
      schema: "mtf_execution_state.v2",
      exit_state,
      final_action: exit_state === "TRIGGERED" ? "RISK_REVIEW" : entry_assessment.final_action,
      reason_codes: [
        ...entry_assessment.reason_codes,
        ...(exit_state === "TRIGGERED" ? ["EXIT_TRIGGER_PRESENT"] : exit_state === "WARNING" ? ["EXIT_WARNING_PRESENT"] : [])
      ]
    },
    rebound_assessment,
    breakout_assessment,
    extension_risk,
    daily_trend,
    banner: "BACKTEST / RESEARCH ONLY",
    advice: "NOT FINANCIAL ADVICE",
    simulation_only: true,
    source: {
      daily: daily.source,
      hourly: hourly.source
    },
    rules: {
      entry_policy: "state_machine",
      entry_states: ["INVALID", "WATCH", "EXTENDED", "PULLBACK", "SETUP", "TRIGGERED", "ENTERED"],
      pullback_requires: ["trend_eligible", "ema_distance_atr_in_support_zone", "rebound_score_gte_70"],
      breakout_requires: ["strong_uptrend", "breakout_margin_gte_0_1_atr", "volume_ratio_gte_1_3", "close_location_gte_0_65", "extension_risk_lt_75"],
      sell_requires_any: [
        "daily_ema5_lt_ema20",
        "hourly_close_below_previous_swing_low"
      ],
      entry_types: ["pullback_entry", "breakout_entry"],
      exit_signals: ["none", "warning", "reduce", "sell"]
    },
    checks: {
      daily_ema5_gt_ema20: dailyTrendUp,
      hourly_close_near_ema20: pulledBackNearEma20,
      hourly_bullish_rebound: bullishHourlyRebound,
      hourly_ema_distance_atr_band: emaDistanceBand,
      rebound_score_gte_70: rebound_assessment.score >= 70,
      breakout_score_gte_80: breakout_assessment.score >= 80,
      extension_risk_veto: extension_risk.veto_new_entry,
      daily_ema5_lt_ema20: dailyTrendDown,
      hourly_close_below_previous_swing_low: hourlyBreakdown,
      daily_strong_uptrend: daily_trend === "strong_uptrend",
      daily_weak_uptrend: daily_trend === "weak_uptrend",
      daily_downtrend: daily_trend === "downtrend",
      hourly_breakout_above_20bar_high: breakoutAboveHigh,
      hourly_volume_ratio_gt_1_3: Number.isFinite(volumeRatio60m) && volumeRatio60m > 1.3,
      hourly_close_below_ema20: closeBelowHourlyEma20,
      hourly_atr_buffer_breakdown: hourlyBreakdown
    },
    indicators: {
      daily: {
        last_close: round(dailyClose, 4),
        ema5: round(dailyEma5, 4),
        ema20: round(dailyEma20, 4),
        ema60: round(dailyEma60, 4),
        macd_histogram: round(dailyMacdHist, 6),
        close_above_ema20: Number.isFinite(dailyClose) && Number.isFinite(dailyEma20) && dailyClose > dailyEma20
      },
      hourly: {
        latest_datetime: latestHour.datetime,
        open: round(latestHour.open, 4),
        close: round(latestHour.close, 4),
        ema20: round(hourlyEma20, 4),
        distance_to_ema20_pct: round(distanceToHourlyEma20 * 100, 4),
        distance_to_ema20_atr: round(emaDistanceAtr, 4),
        ema_distance_band: emaDistanceBand,
        return_5bar_zscore: round(returnZScore5, 4),
        close_location_value: rebound_assessment.close_location_value,
        previous_swing_low: round(pivotSwingLow, 4),
        pivot_swing_low: round(pivotSwingLow, 4),
        atr60m: round(atr60m, 4),
        breakdown_floor: round(breakdownFloor, 4),
        volume_ratio_60m: round(volumeRatio60m, 4),
        high_20bar: round(prior20High, 4)
      }
    },
    parameters: {
      daily_lookback: dailyLookback,
      hourly_lookback: hourlyLookback,
      legacy_pullback_tolerance_pct: round(pullbackTolerance * 100, 2),
      legacy_pullback_tolerance_used_for_decision: false,
      ema_distance_atr_bands: { near: 0.5, acceptable: 1.0, extended: 1.5 },
      rebound_score_threshold: rebound_assessment.threshold,
      breakout_score_threshold: breakout_assessment.threshold,
      extension_veto_threshold: extension_risk.veto_threshold,
      pivot_left: 2,
      pivot_right: 2,
      breakdown_atr_buffer: 0.5
    },
    factor_diagnostics: factorDiagnostics,
    data_quality: quality,
    confidence: {
      score: adjustedConfidenceScore,
      level: adjustedConfidence,
      factors: confidenceFactors,
      meaning: "evidence_confidence",
      legacy_score_alias: true
    },
    confidence_decomposition: {
      signal_direction: confidence_components.signal_direction,
      signal_strength: confidence_components.signal_strength,
      evidence_confidence: confidence_components.evidence_confidence,
      data_quality_confidence: confidence_components.data_quality_confidence,
      factor_health_confidence: confidence_components.factor_health_confidence,
      structural_evidence_confidence: confidence_components.structural_evidence_confidence
    },
    confidence_components,
    reasons,
    errors: [...(daily.errors || []), ...(hourly.errors || [])]
  };
}

function buildMultiTimeframeTextSummary(signal) {
  const cc = signal.confidence_components || {};
  const execution = signal.execution_state || {};
  const market = signal.market_signal || {};
  return [
    "=== MULTI-TIMEFRAME SIGNAL (BACKTEST / RESEARCH ONLY) ===",
    "NOT FINANCIAL ADVICE",
    `Symbol: ${signal.symbol}`,
    `Market signal: direction=${market.signal_direction ?? "n/a"}, strength=${market.signal_strength ?? "n/a"}`,
    `Execution state: entry=${execution.entry_state || "unknown"}, exit=${execution.exit_state || "unknown"}, setup=${execution.setup_type || "none"}, final=${execution.final_action || "unknown"}`,
    `Position action: ${execution.position_action || "NONE"} (position context required=${execution.position_context_required !== false})`,
    `Legacy action (deprecated): ${signal.action}`,
    `Daily trend: ${signal.daily_trend || "unknown"}`,
    `Entry type: ${signal.entry_type || "none"}`,
    `Exit signal: ${signal.exit_signal || "none"}`,
    `Sources: daily=${signal.source?.daily || "unknown"}, hourly=${signal.source?.hourly || "unknown"}`,
    `Evidence confidence: ${signal.confidence?.level || "unknown"} (${signal.confidence?.score ?? "n/a"})${
      signal.confidence?.factors?.length ? ` | factors: ${signal.confidence.factors.join(", ")}` : ""
    }`,
    `Confidence decomposition: direction=${cc.signal_direction ?? "n/a"}, strength=${cc.signal_strength ?? "n/a"}, evidence=${cc.evidence_confidence ?? "n/a"}, data=${cc.data_quality_confidence ?? "n/a"}, factor=${cc.factor_health_confidence ?? "n/a"}, structure=${cc.structural_evidence_confidence ?? "n/a"}`,
    `Extension risk: ${signal.extension_risk?.level || "unknown"} (${signal.extension_risk?.score ?? "n/a"}), veto_new_entry=${signal.extension_risk?.veto_new_entry ?? "n/a"}`,
    `Data quality: daily=${signal.data_quality?.daily?.score ?? "n/a"}, hourly=${signal.data_quality?.hourly?.score ?? "n/a"}`,
    "Checks:",
    ...Object.entries(signal.checks || {}).map(([key, value]) => `- ${key}: ${value}`),
    "Reasons:",
    ...(signal.reasons || []).map((reason) => `- ${reason}`)
  ].join("\n");
}

module.exports = {
  buildMultiTimeframeSignal,
  buildMultiTimeframeTextSummary,
  getPivotSwingLow,
  getPrevSwingLow,
  classifyDailyTrend,
  classifyEmaDistanceAtr,
  closeLocationValue,
  rollingReturnZScore,
  buildReboundAssessment,
  buildBreakoutAssessment,
  buildExtensionRisk,
  buildEntryState,
  resolveEntryType,
  resolveExitSignal,
  resolveExitState,
  resolveAction,
  buildConfidenceComponents
};
