const config = require("./config.json");
const { getSignalFromBars } = require("./signal_engine");
const { ema, rsi, bollingerBands, lastValid, sma, atr } = require("./indicators");

function round4(v) {
  return Number.isFinite(v) ? Number(v.toFixed(4)) : null;
}

function scoreFromTanh(normalizedInput, center = 50, halfRange = 50) {
  return Math.max(0, Math.min(100, center + halfRange * Math.tanh(normalizedInput)));
}

function resolveAtrPct(bars, closes) {
  const close = closes[closes.length - 1];
  const atrVal = lastValid(atr(bars, 14));
  if (Number.isFinite(atrVal) && Number.isFinite(close) && close > 0) {
    return Math.max(atrVal / close, 0.003);
  }
  return 0.02;
}

function isBullishOrFlatBar(bar) {
  if (!bar) return false;
  const op = bar.open;
  const cl = bar.close;
  if (!Number.isFinite(op) || !Number.isFinite(cl)) return false;
  return cl >= op;
}

function emaMacdVolStrategy(bars, source) {
  const signal = getSignalFromBars(bars, source);
  return {
    name: "ema_macd_vol",
    action: signal.action,
    reason: signal.reasons[0] || "EMA/MACD/volatility composite",
    details: signal
  };
}

function maCrossStrategy(bars, source) {
  if (!bars || bars.length < 35) {
    return {
      name: "ma_cross_10_30",
      action: "HOLD",
      reason: "Insufficient data for MA(10/30)",
      details: { source }
    };
  }
  const closes = bars.map((b) => b.close);
  const ma10Series = sma(closes, 10);
  const ma30Series = sma(closes, 30);
  const len = closes.length;
  const ma10 = ma10Series[len - 1];
  const ma30 = ma30Series[len - 1];
  const prevMa10 = ma10Series[len - 2];
  const prevMa30 = ma30Series[len - 2];

  if (ma10 == null || ma30 == null || prevMa10 == null || prevMa30 == null) {
    return {
      name: "ma_cross_10_30",
      action: "HOLD",
      reason: "MA warmup incomplete",
      details: { source }
    };
  }

  let action = "HOLD";
  let reason = "MA spread neutral";

  if (prevMa10 <= prevMa30 && ma10 > ma30) {
    action = "BUY";
    reason = "MA10 crossed above MA30";
  } else if (prevMa10 >= prevMa30 && ma10 < ma30) {
    action = "SELL";
    reason = "MA10 crossed below MA30";
  }

  return {
    name: "ma_cross_10_30",
    action,
    reason,
    details: {
      source,
      ma10: round4(ma10),
      ma30: round4(ma30),
      prev_ma10: round4(prevMa10),
      prev_ma30: round4(prevMa30)
    }
  };
}

function momentum20Strategy(bars, source) {
  if (!bars || bars.length < 25) {
    return { name: "momentum_20", action: "HOLD", reason: "Insufficient data", details: { source } };
  }
  const closes = bars.map((b) => b.close);
  const volumes = bars.map((b) => b.volume);
  const latest = bars[bars.length - 1];
  const hi20 = Math.max(...closes.slice(-20));
  const avgVol = volumes.slice(-21, -1).reduce((a, b) => a + b, 0) / Math.max(1, volumes.slice(-21, -1).length);
  const volRatio = avgVol > 0 ? latest.volume / avgVol : 0;
  const ema10 = lastValid(ema(closes, 10));
  const bullishBar = isBullishOrFlatBar(latest);

  let action = "HOLD";
  let reason = "No momentum signal";
  const warnings = [];
  const breakoutCandidate = latest.close >= hi20 * 0.998 && volRatio > 1.5;
  if (breakoutCandidate && bullishBar) {
    action = "BUY";
    reason = "20-day high with volume confirmation (bullish close)";
  } else if (breakoutCandidate && !bullishBar) {
    action = "HOLD";
    reason = "20-day high rejected: bearish intraday bar (fake breakout filter)";
    warnings.push("fake_breakout_blocked: 20-day high with bearish intraday bar");
  } else if (ema10 != null && latest.close < ema10) {
    action = "SELL";
    reason = "Price below EMA10 (momentum decay)";
  }

  return {
    name: "momentum_20",
    action,
    reason,
    details: {
      source,
      high_20d: hi20,
      volume_ratio: round4(volRatio),
      ema10,
      bullish_bar: bullishBar,
      fake_breakout_blocked: breakoutCandidate && !bullishBar,
      warnings
    }
  };
}

function meanReversionStrategy(bars, source) {
  if (!bars || bars.length < 25) {
    return { name: "mean_reversion", action: "HOLD", reason: "Insufficient data", details: { source } };
  }
  const closes = bars.map((b) => b.close);
  const rsiSeries = rsi(closes, 14);
  const bb = bollingerBands(closes, 20, 2);
  const r = rsiSeries[rsiSeries.length - 1];
  const band = bb[bb.length - 1];
  const close = closes[closes.length - 1];

  let action = "HOLD";
  let reason = "RSI/BB neutral";
  if (r != null && band?.lower != null && r < 30 && close <= band.lower) {
    action = "BUY";
    reason = "RSI oversold at lower Bollinger band";
  } else if (r != null && band?.upper != null && r > 70 && close >= band.upper) {
    action = "SELL";
    reason = "RSI overbought at upper Bollinger band";
  }

  return {
    name: "mean_reversion",
    action,
    reason,
    details: { source, rsi: r, bb_lower: band?.lower, bb_upper: band?.upper, close }
  };
}

function breakoutStrategy(bars, source, state = {}) {
  if (!bars || bars.length < 25) {
    return { name: "breakout", action: "HOLD", reason: "Insufficient data", details: { source } };
  }
  const closes = bars.map((b) => b.close);
  const volumes = bars.map((b) => b.volume);
  const latest = bars[bars.length - 1];
  const prevHi20 = Math.max(...closes.slice(-21, -1));
  const avgVol = volumes.slice(-21, -1).reduce((a, b) => a + b, 0) / Math.max(1, volumes.slice(-21, -1).length);
  const volRatio = avgVol > 0 ? latest.volume / avgVol : 0;
  const breakoutCfg = config.strategies?.breakout || {};
  const stopPct = Number(breakoutCfg.stop_loss_pct ?? config.stop_loss_pct ?? 0.06);
  const bufferPct = Number(breakoutCfg.breakout_buffer_pct ?? 0.02);
  const entryRef = state.breakout_entry || null;
  const bufferFloor = entryRef != null ? entryRef * (1 - bufferPct) : null;
  const bullishBar = isBullishOrFlatBar(latest);

  let action = "HOLD";
  let reason = "No breakout";
  let fakeBreakoutBlocked = false;
  const warnings = [];

  if (entryRef && latest.close <= entryRef * (1 - stopPct)) {
    action = "SELL";
    reason = "Breakout stop loss hit";
  } else if (entryRef && bufferFloor != null && latest.close < bufferFloor) {
    action = "SELL";
    reason = `Breakout failed below buffered floor (${(bufferPct * 100).toFixed(1)}% buffer)`;
    warnings.push(
      `buffer_exit: close=${latest.close} < floor=${bufferFloor.toFixed(4)} entry=${entryRef} buffer_pct=${bufferPct}`
    );
  } else if (latest.close > prevHi20 && volRatio > 1.35) {
    if (bullishBar) {
      action = "BUY";
      reason = "Volume breakout above 20-day high (bullish close)";
    } else {
      action = "HOLD";
      reason = "Breakout rejected: bearish intraday bar (fake breakout filter)";
      fakeBreakoutBlocked = true;
      warnings.push(
        `fake_breakout_blocked: close=${latest.close} open=${latest.open} prev_high_20=${prevHi20}`
      );
    }
  }

  return {
    name: "breakout",
    action,
    reason,
    details: {
      source,
      prev_high_20: prevHi20,
      volume_ratio: round4(volRatio),
      breakout_ref: entryRef,
      breakout_buffer_pct: bufferPct,
      breakout_buffer_floor: bufferFloor != null ? round4(bufferFloor) : null,
      bullish_bar: bullishBar,
      fake_breakout_blocked: fakeBreakoutBlocked,
      warnings
    }
  };
}

function multiFactorStrategy(bars, source) {
  if (!bars || bars.length < 65) {
    return { name: "multi_factor", action: "HOLD", reason: "Insufficient data", details: { source } };
  }
  const closes = bars.map((b) => b.close);
  const volumes = bars.map((b) => b.volume);
  const cfg = config.strategies?.multi_factor || {};
  const w = cfg.weights || { trend: 0.35, momentum: 0.3, volatility: 0.15, volume: 0.2 };
  const buyT = Number(cfg.buy_threshold ?? 65);
  const sellT = Number(cfg.sell_threshold ?? 35);
  const atrPct = resolveAtrPct(bars, closes);
  const close = closes[closes.length - 1];

  const e20 = lastValid(ema(closes, 20));
  const e60 = lastValid(ema(closes, 60));
  const trendSpread = e20 != null && e60 != null && e60 !== 0 ? (e20 - e60) / Math.abs(e60) : 0;
  const trendScore = scoreFromTanh(trendSpread / Math.max(atrPct, 0.003));

  const prev5 = closes[closes.length - 6];
  const mom = prev5 > 0 ? (close - prev5) / prev5 : 0;
  const momentumScore = scoreFromTanh(mom / Math.max(atrPct * 2.5, 0.003));

  const avgVol = volumes.slice(-21, -1).reduce((a, b) => a + b, 0) / Math.max(1, volumes.slice(-21, -1).length);
  const vr = avgVol > 0 ? volumes[volumes.length - 1] / avgVol : 1;
  const volumeScore = scoreFromTanh((vr - 1) / 0.75);

  const rets = [];
  for (let i = closes.length - 20; i < closes.length; i += 1) {
    if (i > 0) rets.push((closes[i] - closes[i - 1]) / closes[i - 1]);
  }
  const realizedVol20d = rets.length ? Math.sqrt(rets.reduce((a, x) => a + x ** 2, 0) / rets.length) : 0;
  const volScore = scoreFromTanh((atrPct * 1.5 - realizedVol20d) / Math.max(atrPct, 0.003));

  const composite =
    trendScore * w.trend + momentumScore * w.momentum + volScore * w.volatility + volumeScore * w.volume;

  let action = "HOLD";
  let reason = `Multi-factor score ${composite.toFixed(1)} neutral`;
  if (composite >= buyT) {
    action = "BUY";
    reason = `Multi-factor score ${composite.toFixed(1)} >= ${buyT}`;
  } else if (composite <= sellT) {
    action = "SELL";
    reason = `Multi-factor score ${composite.toFixed(1)} <= ${sellT}`;
  }

  return {
    name: "multi_factor",
    action,
    reason,
    details: {
      source,
      composite_score: Number(composite.toFixed(2)),
      trend_score: Number(trendScore.toFixed(2)),
      momentum_score: Number(momentumScore.toFixed(2)),
      volatility_score: Number(volScore.toFixed(2)),
      volume_score: Number(volumeScore.toFixed(2)),
      atr_pct: Number(atrPct.toFixed(6)),
      weights: { ...w },
      effective_parameters: { buy_threshold: buyT, sell_threshold: sellT, weights: { ...w } },
      raw_inputs: {
        trend_spread: round4(trendSpread),
        momentum_return_5d: round4(mom),
        realized_vol_20d: round4(realizedVol20d),
        volume_ratio: round4(vr)
      },
      normalization: "tanh_atr_adaptive",
      score_normalization: "tanh_atr_adaptive"
    }
  };
}

// Price-volume resonance timing (华创证券《成交量的奥秘：另类价量共振指标的择时》).
// Long while HMA price momentum x HMA volume momentum exceeds a trend/shake threshold.
const VPR_DEFAULTS = Object.freeze({
  bma_window: 50,
  ama_window: 100,
  lag: 3,
  fast_window: 5,
  slow_window: 90,
  threshold_trend: 1.125,
  threshold_shake: 1.275,
  require_bullish_entry: true,
  stop_loss_pct: null
});
const VPR_PAPER = Object.freeze({ require_bullish_entry: false, stop_loss_pct: 0 });

function wma(values, period) {
  const n = values.length;
  const out = new Array(n).fill(null);
  const p = Math.floor(period);
  if (p < 1) return out;
  const denom = (p * (p + 1)) / 2;
  for (let i = p - 1; i < n; i += 1) {
    let acc = 0;
    let ok = true;
    for (let k = 0; k < p; k += 1) {
      const v = values[i - p + 1 + k];
      if (v == null || !Number.isFinite(v)) {
        ok = false;
        break;
      }
      acc += v * (k + 1);
    }
    out[i] = ok ? acc / denom : null;
  }
  return out;
}

function hma(values, period) {
  const half = wma(values, Math.floor(period / 2));
  const full = wma(values, period);
  const diff = values.map((_, i) => (half[i] != null && full[i] != null ? 2 * half[i] - full[i] : null));
  return wma(diff, Math.floor(Math.sqrt(period)));
}

function resonanceVolumeSeries(bars) {
  const shareUsable = bars.filter((b) => b.volume_usable !== false && Number(b.volume) > 0).length;
  if (bars.length && shareUsable / bars.length >= 0.9) {
    return { field: "volume", values: bars.map((b) => (Number(b.volume) > 0 ? Number(b.volume) : null)) };
  }
  return { field: "amount", values: bars.map((b) => (Number(b.amount) > 0 ? Number(b.amount) : null)) };
}

function resolveVprParameters(strategyParameters = {}) {
  const cfg = config.strategies?.volume_price_resonance || {};
  const variant = strategyParameters.variant || cfg.variant || "adapted";
  const merged = {
    ...VPR_DEFAULTS,
    stop_loss_pct: Number(config.stop_loss_pct ?? 0.06),
    ...cfg,
    ...(variant === "paper" ? VPR_PAPER : {}),
    ...strategyParameters
  };
  return { ...merged, variant };
}

function buildResonanceSeries(bars, params) {
  const closes = bars.map((b) => b.close);
  const volume = resonanceVolumeSeries(bars);
  const bma = hma(closes, params.bma_window);
  const volFast = hma(volume.values, 5);
  const volSlow = hma(volume.values, params.ama_window);
  const fast = sma(closes, params.fast_window);
  const slow = sma(closes, params.slow_window);
  const n = bars.length;
  const vm = new Array(n).fill(null);
  const threshold = new Array(n).fill(null);
  for (let i = 0; i < n; i += 1) {
    const prior = i - params.lag >= 0 ? bma[i - params.lag] : null;
    if (bma[i] != null && prior != null && prior > 0 && volFast[i] != null && volSlow[i] != null && volSlow[i] > 0) {
      vm[i] = (bma[i] / prior) * (volFast[i] / volSlow[i]);
    }
    if (fast[i] != null && slow[i] != null) {
      threshold[i] = fast[i] > slow[i] ? params.threshold_trend : params.threshold_shake;
    }
  }
  return { vm, threshold, volume_field: volume.field };
}

function resonanceSeriesFor(bars, params, cache = null) {
  const key = [
    params.bma_window,
    params.ama_window,
    params.lag,
    params.fast_window,
    params.slow_window,
    params.threshold_trend,
    params.threshold_shake
  ].join(":");
  if (cache) {
    cache.volumePriceResonance = cache.volumePriceResonance || {};
    if (!cache.volumePriceResonance[key]) cache.volumePriceResonance[key] = buildResonanceSeries(bars, params);
    return cache.volumePriceResonance[key];
  }
  return buildResonanceSeries(bars, params);
}

function volumePriceResonanceAt(bars, i, source, state = {}, strategyParameters = {}, cache = null) {
  const name = "volume_price_resonance";
  const params = resolveVprParameters(strategyParameters);
  const series = resonanceSeriesFor(bars, params, cache);
  const vm = series.vm[i];
  const thr = series.threshold[i];
  if (vm == null || thr == null) {
    return { name, action: "HOLD", reason: "Resonance warmup incomplete", details: { source, variant: params.variant } };
  }
  const latest = bars[i];
  const above = vm > thr;
  const positionKnown = Number.isFinite(state.position_shares);
  const inPosition = positionKnown && state.position_shares > 0;
  const prevVm = series.vm[i - 1];
  const prevThr = series.threshold[i - 1];
  const prevAbove = prevVm != null && prevThr != null && prevVm > prevThr;
  const stopPct = Number(params.stop_loss_pct);
  const entryPrice = Number(state.avg_entry_price);

  let action = "HOLD";
  let reason = above ? "Resonance above threshold" : "Resonance below threshold";
  const warnings = [];
  if (inPosition && stopPct > 0 && entryPrice > 0 && latest.close <= entryPrice * (1 - stopPct)) {
    action = "SELL";
    reason = `Stop loss ${(stopPct * 100).toFixed(1)}% below entry`;
  } else if (inPosition && !above) {
    action = "SELL";
    reason = `Resonance ${vm.toFixed(3)} <= threshold ${thr}`;
  } else if (!positionKnown && !above && prevAbove) {
    action = "SELL";
    reason = `Resonance fell to ${vm.toFixed(3)} <= threshold ${thr}`;
  } else if (!inPosition && above) {
    if (params.require_bullish_entry && !isBullishOrFlatBar(latest)) {
      reason = "Resonance entry rejected: bearish signal bar";
      warnings.push("bearish_entry_bar_blocked");
    } else {
      action = "BUY";
      reason = `Resonance ${vm.toFixed(3)} > threshold ${thr}`;
    }
  }
  return {
    name,
    action,
    reason,
    details: {
      source,
      variant: params.variant,
      resonance: round4(vm),
      threshold: thr,
      regime_filter: thr === params.threshold_trend ? "trend" : "shake",
      volume_field: series.volume_field,
      effective_parameters: {
        bma_window: params.bma_window,
        ama_window: params.ama_window,
        lag: params.lag,
        fast_window: params.fast_window,
        slow_window: params.slow_window,
        threshold_trend: params.threshold_trend,
        threshold_shake: params.threshold_shake,
        require_bullish_entry: params.require_bullish_entry,
        stop_loss_pct: stopPct
      },
      warnings
    }
  };
}

function volumePriceResonanceStrategy(bars, source, state = {}, strategyParameters = {}) {
  if (!bars || !bars.length) {
    return { name: "volume_price_resonance", action: "HOLD", reason: "Insufficient data", details: { source } };
  }
  return volumePriceResonanceAt(bars, bars.length - 1, source, state, strategyParameters);
}

const STRATEGIES = {
  ema_macd_vol: emaMacdVolStrategy,
  ma_cross_10_30: maCrossStrategy,
  momentum_20: momentum20Strategy,
  mean_reversion: meanReversionStrategy,
  breakout: breakoutStrategy,
  multi_factor: multiFactorStrategy
};

// Research candidates are callable by name but stay out of the default compare set,
// the tool enum, and the Strategy Router until admission gates pass.
const RESEARCH_STRATEGIES = {
  volume_price_resonance: volumePriceResonanceStrategy
};

function getStrategyNames() {
  return Object.keys(STRATEGIES);
}

function getResearchStrategyNames() {
  return Object.keys(RESEARCH_STRATEGIES);
}

function resolveStrategy(name) {
  const strategyName = (name || "ema_macd_vol").trim();
  const fn = STRATEGIES[strategyName] || RESEARCH_STRATEGIES[strategyName];
  if (!fn) {
    throw new Error(
      `Unknown strategy: ${name}. Available: ${[...getStrategyNames(), ...getResearchStrategyNames()].join(", ")}`
    );
  }
  return { strategyName, fn };
}

function getStrategySignal(name, bars, source, extraState = {}, options = {}) {
  const { strategyName, fn } = resolveStrategy(name);
  const cache = options.indicatorCache;
  const endIndex = options.endIndex;
  if (cache && Number.isInteger(endIndex) && endIndex >= 0) {
    const out = fnFromCache(strategyName, cache, endIndex, source, extraState, options.strategyParameters || {});
    return { ...out, name: strategyName };
  }
  const out = fn(bars, source, extraState, options.strategyParameters || {});
  return { ...out, name: strategyName };
}

function fnFromCache(strategyName, cache, i, source, state = {}, strategyParameters = {}) {
  const bars = cache.bars;
  if (!bars || i < 0 || i >= bars.length) {
    return { name: strategyName, action: "HOLD", reason: "Insufficient data", details: { source } };
  }
  if (strategyName === "volume_price_resonance") {
    return volumePriceResonanceAt(bars, i, source, state, strategyParameters, cache);
  }
  if (strategyName === "ema_macd_vol") {
    const { getSignalFromCache } = require("./signal_engine");
    const signal = getSignalFromCache(cache, i, source);
    return {
      name: strategyName,
      action: signal.action,
      reason: signal.reasons[0] || "EMA/MACD/volatility composite",
      details: signal
    };
  }
  if (strategyName === "ma_cross_10_30") {
    if (i < 34) {
      return { name: strategyName, action: "HOLD", reason: "Insufficient data for MA(10/30)", details: { source } };
    }
    const ma10 = cache.ma10[i];
    const ma30 = cache.ma30[i];
    const prevMa10 = cache.ma10[i - 1];
    const prevMa30 = cache.ma30[i - 1];
    if (ma10 == null || ma30 == null || prevMa10 == null || prevMa30 == null) {
      return { name: strategyName, action: "HOLD", reason: "MA warmup incomplete", details: { source } };
    }
    let action = "HOLD";
    let reason = "MA spread neutral";
    if (prevMa10 <= prevMa30 && ma10 > ma30) {
      action = "BUY";
      reason = "MA10 crossed above MA30";
    } else if (prevMa10 >= prevMa30 && ma10 < ma30) {
      action = "SELL";
      reason = "MA10 crossed below MA30";
    }
    return {
      name: strategyName,
      action,
      reason,
      details: { source, ma10: round4(ma10), ma30: round4(ma30), prev_ma10: round4(prevMa10), prev_ma30: round4(prevMa30) }
    };
  }
  if (strategyName === "momentum_20") {
    if (i < 24) {
      return { name: strategyName, action: "HOLD", reason: "Insufficient data", details: { source } };
    }
    const closes = cache.closes;
    const latest = bars[i];
    const hi20 = Math.max(...closes.slice(i - 19, i + 1));
    const volRatio = cache.volumeRatio[i] ?? 0;
    const ema10 = cache.ema10[i];
    const bullishBar = isBullishOrFlatBar(latest);
    let action = "HOLD";
    let reason = "No momentum signal";
    const volumeThreshold = Number(strategyParameters.volume_ratio_threshold ?? 1.5);
    const breakoutCandidate = latest.close >= hi20 * 0.998 && volRatio > volumeThreshold;
    if (breakoutCandidate && bullishBar) {
      action = "BUY";
      reason = "20-day high with volume confirmation (bullish close)";
    } else if (breakoutCandidate && !bullishBar) {
      reason = "20-day high rejected: bearish intraday bar (fake breakout filter)";
    } else if (ema10 != null && latest.close < ema10) {
      action = "SELL";
      reason = "Price below EMA10 (momentum decay)";
    }
    return { name: strategyName, action, reason, details: { source, high_20d: hi20, volume_ratio: round4(volRatio), ema10 } };
  }
  if (strategyName === "mean_reversion") {
    if (i < 24) {
      return { name: strategyName, action: "HOLD", reason: "Insufficient data", details: { source } };
    }
    const r = cache.rsi[i];
    const band = cache.bb[i];
    const close = cache.closes[i];
    let action = "HOLD";
    let reason = "RSI/BB neutral";
    const buyRsi = Number(strategyParameters.buy_rsi ?? 30);
    const sellRsi = Number(strategyParameters.sell_rsi ?? 70);
    if (r != null && band?.lower != null && r < buyRsi && close <= band.lower) {
      action = "BUY";
      reason = "RSI oversold at lower Bollinger band";
    } else if (r != null && band?.upper != null && r > sellRsi && close >= band.upper) {
      action = "SELL";
      reason = "RSI overbought at upper Bollinger band";
    }
    return { name: strategyName, action, reason, details: { source, rsi: r, bb_lower: band?.lower, bb_upper: band?.upper, close } };
  }
  if (strategyName === "breakout") {
    if (i < 24) {
      return { name: strategyName, action: "HOLD", reason: "Insufficient data", details: { source } };
    }
    const closes = cache.closes;
    const latest = bars[i];
    const prevHi20 = Math.max(...closes.slice(i - 20, i));
    const volRatio = cache.volumeRatio[i] ?? 0;
    const breakoutCfg = config.strategies?.breakout || {};
    const stopPct = Number(strategyParameters.stop_loss_pct ?? breakoutCfg.stop_loss_pct ?? config.stop_loss_pct ?? 0.06);
    const bufferPct = Number(strategyParameters.breakout_buffer_pct ?? breakoutCfg.breakout_buffer_pct ?? 0.02);
    const volumeThreshold = Number(strategyParameters.volume_ratio_threshold ?? 1.35);
    const entryRef = state.breakout_entry || null;
    const bufferFloor = entryRef != null ? entryRef * (1 - bufferPct) : null;
    const bullishBar = isBullishOrFlatBar(latest);
    let action = "HOLD";
    let reason = "No breakout";
    if (entryRef && latest.close <= entryRef * (1 - stopPct)) {
      action = "SELL";
      reason = "Breakout stop loss hit";
    } else if (entryRef && bufferFloor != null && latest.close < bufferFloor) {
      action = "SELL";
      reason = `Breakout failed below buffered floor (${(bufferPct * 100).toFixed(1)}% buffer)`;
    } else if (latest.close > prevHi20 && volRatio > volumeThreshold) {
      if (bullishBar) {
        action = "BUY";
        reason = "Volume breakout above 20-day high (bullish close)";
      } else {
        reason = "Breakout rejected: bearish intraday bar (fake breakout filter)";
      }
    }
    return { name: strategyName, action, reason, details: { source, prev_high_20: prevHi20, volume_ratio: round4(volRatio), breakout_ref: entryRef } };
  }
  if (strategyName === "multi_factor") {
    if (i < 64) {
      return { name: strategyName, action: "HOLD", reason: "Insufficient data", details: { source } };
    }
    const closes = cache.closes;
    const volumes = cache.volumes;
    const cfg = config.strategies?.multi_factor || {};
    const w = strategyParameters.weights || cfg.weights || { trend: 0.35, momentum: 0.3, volatility: 0.15, volume: 0.2 };
    const buyT = Number(strategyParameters.buy_threshold ?? cfg.buy_threshold ?? 65);
    const sellT = Number(strategyParameters.sell_threshold ?? cfg.sell_threshold ?? 35);
    const close = closes[i];
    const atrVal = cache.atr[i];
    const atrPct = Number.isFinite(atrVal) && close > 0 ? Math.max(atrVal / close, 0.003) : 0.02;
    const e20 = cache.ema20[i];
    const e60 = cache.ema60[i];
    const trendSpread = e20 != null && e60 != null && e60 !== 0 ? (e20 - e60) / Math.abs(e60) : 0;
    const trendScore = scoreFromTanh(trendSpread / Math.max(atrPct, 0.003));
    const prev5 = closes[i - 5];
    const mom = prev5 > 0 ? (close - prev5) / prev5 : 0;
    const momentumScore = scoreFromTanh(mom / Math.max(atrPct * 2.5, 0.003));
    const avgVol = volumes.slice(i - 20, i).reduce((a, b) => a + b, 0) / Math.max(1, 20);
    const vr = avgVol > 0 ? volumes[i] / avgVol : 1;
    const volumeScore = scoreFromTanh((vr - 1) / 0.75);
    const rets = [];
    for (let j = i - 19; j <= i; j += 1) {
      if (j > 0) rets.push((closes[j] - closes[j - 1]) / closes[j - 1]);
    }
    const realizedVol20d = rets.length ? Math.sqrt(rets.reduce((a, x) => a + x ** 2, 0) / rets.length) : 0;
    const volScore = scoreFromTanh((atrPct * 1.5 - realizedVol20d) / Math.max(atrPct, 0.003));
    const composite = trendScore * w.trend + momentumScore * w.momentum + volScore * w.volatility + volumeScore * w.volume;
    let action = "HOLD";
    let reason = `Multi-factor score ${composite.toFixed(1)} neutral`;
    if (composite >= buyT) {
      action = "BUY";
      reason = `Multi-factor score ${composite.toFixed(1)} >= ${buyT}`;
    } else if (composite <= sellT) {
      action = "SELL";
      reason = `Multi-factor score ${composite.toFixed(1)} <= ${sellT}`;
    }
    return {
      name: strategyName,
      action,
      reason,
      details: {
        source,
        composite_score: Number(composite.toFixed(2)),
        trend_score: Number(trendScore.toFixed(2)),
        momentum_score: Number(momentumScore.toFixed(2)),
        volatility_score: Number(volScore.toFixed(2)),
        volume_score: Number(volumeScore.toFixed(2)),
        atr_pct: Number(atrPct.toFixed(6)),
        effective_parameters: { buy_threshold: buyT, sell_threshold: sellT, weights: { ...w } }
      }
    };
  }
  return { name: strategyName, action: "HOLD", reason: "Unknown strategy cache path", details: { source } };
}

module.exports = {
  getStrategyNames,
  getResearchStrategyNames,
  getStrategySignal,
  hma,
  wma
};
