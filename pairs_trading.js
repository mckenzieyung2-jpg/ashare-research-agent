const { resolveSymbolData } = require("./data_provider");
const { resolveStockPool } = require("./market_scanner");
const { passesListingFilter, resolveScanFetchDays } = require("./scanner_filter_rules");
const config = require("./config.json");
const { mean, std, corr, round } = require("./research/utils");

function olsHedgeRatio(y, x) {
  const n = y.length;
  if (!n || n !== x.length) return { alpha: 0, beta: 0 };
  let sumX = 0;
  let sumY = 0;
  let sumXX = 0;
  let sumXY = 0;
  for (let i = 0; i < n; i += 1) {
    sumX += x[i];
    sumY += y[i];
    sumXX += x[i] * x[i];
    sumXY += x[i] * y[i];
  }
  const cov = sumXY - (sumX * sumY) / n;
  const varx = sumXX - (sumX * sumX) / n;
  const beta = varx > 1e-12 ? cov / varx : 0;
  const alpha = mean(y) - beta * mean(x);
  return { alpha, beta };
}

function rollingHedgeRatioSeries(pricesA, pricesB, window) {
  const n = pricesA.length;
  const out = new Array(n).fill(0);
  if (n === 0) return out;

  let sumX = 0;
  let sumY = 0;
  let sumXX = 0;
  let sumXY = 0;

  for (let i = 0; i < n; i += 1) {
    const x = pricesB[i];
    const y = pricesA[i];
    sumX += x;
    sumY += y;
    sumXX += x * x;
    sumXY += x * y;

    if (i >= window) {
      const ox = pricesB[i - window];
      const oy = pricesA[i - window];
      sumX -= ox;
      sumY -= oy;
      sumXX -= ox * ox;
      sumXY -= ox * oy;
    }

    const len = Math.min(i + 1, window);
    if (len >= 2) {
      const cov = sumXY - (sumX * sumY) / len;
      const varx = sumXX - (sumX * sumX) / len;
      out[i] = varx > 1e-12 ? cov / varx : 0;
    }
  }
  return out;
}

function buildSpreadSeries(pricesA, pricesB, options = {}) {
  const window = options.rolling_beta_window || 60;
  const betaSeries = rollingHedgeRatioSeries(pricesA, pricesB, window);
  const spread = pricesA.map((a, i) => a - betaSeries[i] * pricesB[i]);
  return {
    spread,
    beta_last: betaSeries[betaSeries.length - 1],
    beta_mode: "rolling_ols"
  };
}

function alignByDate(barsA, barsB, lookback) {
  const mapB = new Map((barsB || []).map((b) => [b.date, b]));
  const joined = [];
  for (const a of barsA || []) {
    const b = mapB.get(a.date);
    if (!b) continue;
    if (!Number.isFinite(a.close) || !Number.isFinite(b.close)) continue;
    joined.push({
      date: a.date,
      closeA: a.close,
      closeB: b.close
    });
  }
  return joined.slice(-lookback);
}

function qualityScoreOf(data) {
  const score = Number(data?.quality?.score);
  return Number.isFinite(score) ? score : 70;
}

function getPairsConfig(options = {}) {
  const cfg = config.pairs_config || {};
  const requestedMode = options.hedge_ratio_mode || cfg.hedge_ratio_mode || "rolling_ols";
  if (requestedMode !== "rolling_ols") {
    console.warn(
      `[pairs_trading] hedge_ratio_mode forced to rolling_ols (requested=${requestedMode})`
    );
  }
  return {
    lookback: options.lookback || cfg.lookback || 120,
    entry_z: options.entry_z || cfg.entry_z || 2.0,
    exit_z: options.exit_z || cfg.exit_z || 0.5,
    stop_z: options.stop_z || cfg.stop_z || 3.5,
    min_corr: options.min_corr || cfg.min_corr || 0.6,
    max_half_life: options.max_half_life || cfg.max_half_life || 80,
    stability_min_pass_rate: options.stability_min_pass_rate || cfg.stability_min_pass_rate || 0.6,
    regime_break_guard: options.regime_break_guard === undefined ? !!cfg.regime_break_guard : !!options.regime_break_guard,
    regime_break_zscore_jump: options.regime_break_zscore_jump || cfg.regime_break_zscore_jump || 2.0,
    rolling_beta_window: options.rolling_beta_window || cfg.rolling_beta_window || 60,
    hedge_ratio_mode: "rolling_ols",
    data_quality_min_for_live_research: options.data_quality_min_for_live_research || cfg.data_quality_min_for_live_research || 70
  };
}

function computeStabilityScore(pricesA, pricesB, options = {}) {
  const windows = [60, 90, 120];
  let passes = 0;
  let total = 0;
  const diagnostics = [];
  for (const w of windows) {
    if (pricesA.length < w || pricesB.length < w) continue;
    total += 1;
    const pa = pricesA.slice(-w);
    const pb = pricesB.slice(-w);
    const spreadInfo = buildSpreadSeries(pa, pb, options);
    const spread = spreadInfo.spread;
    const lag = spread.slice(0, -1);
    const diff = spread.slice(1).map((v, i) => v - spread[i]);
    const lam = olsHedgeRatio(diff, lag).beta;
    const halfLife = lam < 0 ? Math.log(2) / (-lam) : null;
    const st = std(spread);
    const z = st > 0 ? (spread[spread.length - 1] - mean(spread)) / st : 0;
    const pass = Number.isFinite(halfLife) && halfLife > 1 && halfLife < (options.max_half_life || 80);
    if (pass) passes += 1;
    diagnostics.push({
      window: w,
      half_life: round(halfLife, 4),
      zscore: round(z, 4),
      pass
    });
  }
  const passRate = total ? passes / total : 0;
  return {
    pass_rate: round(passRate, 4),
    score: Math.round(passRate * 100),
    pass: passRate >= (options.stability_min_pass_rate || 0.6),
    diagnostics
  };
}

function computeRegimeBreakRisk(spread, options = {}) {
  if (!spread || spread.length < 30 || !options.regime_break_guard) {
    return { enabled: !!options.regime_break_guard, risk_level: "low", flagged: false };
  }
  const recent = spread.slice(-20);
  const prev = spread.slice(-40, -20);
  const stdRecent = std(recent);
  const stdPrev = std(prev);
  const zRecent = stdRecent > 0 ? (recent[recent.length - 1] - mean(recent)) / stdRecent : 0;
  const zPrev = stdPrev > 0 ? (prev[prev.length - 1] - mean(prev)) / stdPrev : 0;
  const jump = Math.abs(zRecent - zPrev);
  const threshold = options.regime_break_zscore_jump || 2.0;
  const flagged = jump >= threshold;
  return {
    enabled: true,
    zscore_jump: round(jump, 4),
    threshold,
    flagged,
    risk_level: flagged ? "high" : jump >= threshold * 0.6 ? "medium" : "low"
  };
}

function evaluatePairFromAligned(symbolA, symbolB, aligned, options = {}, meta = {}) {
  const pairCfg = getPairsConfig(options);
  const entryZ = pairCfg.entry_z;
  const exitZ = pairCfg.exit_z;
  const stopZ = pairCfg.stop_z;
  const minCorr = pairCfg.min_corr;
  if (!aligned || aligned.length < 80) {
    return {
      pair: `${symbolA}|${symbolB}`,
      symbols: { a: symbolA, b: symbolB },
      action: "HOLD",
      framework: "cointegration_mean_reversion_proxy",
      checks: {
        relation_ok: false,
        mean_reverting: false
      },
      confidence: 0,
      reasons: ["Insufficient aligned bars for cointegration/mean-reversion framework"],
      errors: [...(meta.errorsA || []), ...(meta.errorsB || [])]
    };
  }

  const pricesA = aligned.map((r) => r.closeA);
  const pricesB = aligned.map((r) => r.closeB);
  const spreadInfo = buildSpreadSeries(pricesA, pricesB, pairCfg);
  const spreadSeries = spreadInfo.spread;
  const m = mean(spreadSeries);
  const s = std(spreadSeries);
  const zscore = s > 0 ? (spreadSeries[spreadSeries.length - 1] - m) / s : 0;
  const lag = spreadSeries.slice(0, -1);
  const diff = spreadSeries.slice(1).map((v, i) => v - spreadSeries[i]);
  const lambda = olsHedgeRatio(diff, lag).beta;
  const halfLife = lambda < 0 ? Math.log(2) / (-lambda) : null;

  const returnsA = [];
  const returnsB = [];
  for (let i = 1; i < pricesA.length; i += 1) {
    if (pricesA[i - 1] > 0 && pricesB[i - 1] > 0) {
      returnsA.push((pricesA[i] - pricesA[i - 1]) / pricesA[i - 1]);
      returnsB.push((pricesB[i] - pricesB[i - 1]) / pricesB[i - 1]);
    }
  }
  const returnCorr = corr(returnsA, returnsB);

  const meanReverting = Number.isFinite(halfLife) && halfLife > 1 && halfLife < pairCfg.max_half_life;
  const relationOk = Math.abs(returnCorr) >= minCorr;
  const stability = computeStabilityScore(pricesA, pricesB, pairCfg);
  const regimeBreakRisk = computeRegimeBreakRisk(spreadSeries, pairCfg);

  const reasons = [];
  if (relationOk) reasons.push(`Return correlation ok (${round(returnCorr, 4)} >= ${minCorr})`);
  else reasons.push(`Return correlation weak (${round(returnCorr, 4)} < ${minCorr})`);
  if (meanReverting) reasons.push(`Half-life ok (${round(halfLife, 2)} bars)`);
  else reasons.push(`Half-life not ideal (${round(halfLife, 2)} bars)`);
  if (!stability.pass) reasons.push(`Stability below threshold (${stability.pass_rate})`);
  if (regimeBreakRisk.flagged) reasons.push(`Regime-break guard triggered (z jump ${regimeBreakRisk.zscore_jump})`);

  if (!relationOk || !meanReverting) {
    console.warn(
      `[pairs_trading] relationship_filter_failed: ${symbolA}|${symbolB} corr=${round(returnCorr, 4)} half_life=${round(halfLife, 2)}`
    );
  }

  let action = "HOLD";
  if (relationOk && meanReverting && stability.pass && !regimeBreakRisk.flagged) {
    if (zscore >= stopZ) {
      action = "RISK_STOP_SHORT_A_LONG_B";
      reasons.push(`Z-score too high (${round(zscore, 4)}), stop condition`);
    } else if (zscore <= -stopZ) {
      action = "RISK_STOP_LONG_A_SHORT_B";
      reasons.push(`Z-score too low (${round(zscore, 4)}), stop condition`);
    } else if (zscore >= entryZ) {
      action = "OPEN_SHORT_A_LONG_B";
      reasons.push(`Z-score above entry (${round(zscore, 4)} >= ${entryZ})`);
    } else if (zscore <= -entryZ) {
      action = "OPEN_LONG_A_SHORT_B";
      reasons.push(`Z-score below entry (${round(zscore, 4)} <= -${entryZ})`);
    } else if (Math.abs(zscore) <= exitZ) {
      action = "EXIT_PAIR";
      reasons.push(`Z-score mean reversion reached exit band (|${round(zscore, 4)}| <= ${exitZ})`);
    } else {
      reasons.push("No pair-trade trigger; wait for clearer spread deviation");
    }
  } else {
    reasons.push("Relationship filter failed, skip pair opening");
  }

  const qualityA = qualityScoreOf(meta.dataA);
  const qualityB = qualityScoreOf(meta.dataB);
  const dataQuality = round((qualityA + qualityB) / 2, 2);
  const confidence = Math.min(
    100,
    Math.max(
      0,
      Math.round(
        Math.min(Math.abs(returnCorr), 1) * 35 +
          (meanReverting ? 25 : 10) +
          (Math.min(Math.abs(zscore), 3) / 3) * 15 +
          (dataQuality / 100) * 10 +
          (stability.pass_rate || 0) * 15 -
          (regimeBreakRisk.flagged ? 10 : 0)
      )
    )
  );

  const zAbs = Math.abs(zscore);
  const halfLifeScore = Number.isFinite(halfLife)
    ? Math.max(0, 1 - Math.min(Math.abs(halfLife - 15) / 30, 1))
    : 0;
  const relationScore = Math.min(Math.abs(returnCorr), 1);
  const stopPenalty = zAbs >= stopZ || regimeBreakRisk.flagged ? 0.7 : 1.0;
  const rawSpreadReturn = meanReverting
    ? Math.min(1.4, zAbs / Math.max(entryZ, 0.1)) * halfLifeScore
    : 0;
  const spreadReturn = returnCorr < 0 ? -rawSpreadReturn : rawSpreadReturn;
  const spreadTerm = Math.abs(spreadReturn) * 20;
  const rankScore = round(
    (relationScore * 35 + halfLifeScore * 20 + spreadTerm + (dataQuality / 100) * 10 + (stability.pass_rate || 0) * 15) *
      stopPenalty,
    4
  );

  return {
    pair: `${symbolA}|${symbolB}`,
    symbols: { a: symbolA, b: symbolB },
    action,
    banner: "BACKTEST / RESEARCH ONLY",
    source: { a: meta.dataA?.source || "unknown", b: meta.dataB?.source || "unknown" },
    framework: "cointegration_mean_reversion_proxy",
    checks: {
      relation_ok: relationOk,
      mean_reverting: meanReverting,
      stability_ok: stability.pass,
      regime_break_flagged: regimeBreakRisk.flagged
    },
    indicators: {
      zscore: round(zscore, 6),
      spread_mean: round(m, 6),
      spread_std: round(s, 6),
      spread_return: round(spreadReturn, 6),
      raw_spread_return: round(rawSpreadReturn, 6),
      hedge_ratio_beta: round(spreadInfo.beta_last, 6),
      half_life: round(halfLife, 4),
      return_correlation: round(returnCorr, 6)
    },
    data_quality: {
      a: meta.dataA?.quality || null,
      b: meta.dataB?.quality || null,
      average_score: dataQuality
    },
    stability,
    regime_break_risk: regimeBreakRisk,
    parameters: {
      lookback: pairCfg.lookback,
      entry_z: entryZ,
      exit_z: exitZ,
      stop_z: stopZ,
      min_corr: minCorr,
      max_half_life: pairCfg.max_half_life,
      stability_min_pass_rate: pairCfg.stability_min_pass_rate
    },
    hedge_ratio_mode: pairCfg.hedge_ratio_mode,
    confidence,
    rank_score: rankScore,
    reasons,
    errors: [...(meta.errorsA || []), ...(meta.errorsB || [])]
  };
}

function buildPairsSignal(symbolA, symbolB, options = {}) {
  const pairCfg = getPairsConfig(options);
  const lookback = pairCfg.lookback;
  const dataA = resolveSymbolData(symbolA, Math.max(lookback + 20, 160), { useCase: "signal" });
  const dataB = resolveSymbolData(symbolB, Math.max(lookback + 20, 160), { useCase: "signal" });
  const aligned = alignByDate(dataA.bars, dataB.bars, lookback);
  return evaluatePairFromAligned(symbolA, symbolB, aligned, options, {
    dataA,
    dataB,
    errorsA: dataA.errors || [],
    errorsB: dataB.errors || []
  });
}

function runPairsBacktest(symbolA, symbolB, startDate, endDate, options = {}) {
  const pairCfg = getPairsConfig(options);
  const lookback = pairCfg.lookback;
  const entryZ = pairCfg.entry_z;
  const exitZ = pairCfg.exit_z;
  const stopZ = pairCfg.stop_z;
  const maxHoldBars = options.max_hold_bars || 20;

  const dataA = resolveSymbolData(symbolA, 600, { useCase: "backtest" });
  const dataB = resolveSymbolData(symbolB, 600, { useCase: "backtest" });
  const aligned = alignByDate(dataA.bars, dataB.bars, 600).filter((r) => r.date >= startDate && r.date <= endDate);
  if (aligned.length < lookback + 20) {
    return {
      simulation_only: true,
      banner: "BACKTEST ONLY / PAPER TRADE ONLY",
      pair: `${symbolA}|${symbolB}`,
      error: "Insufficient aligned bars for pair backtest"
    };
  }

  let position = 0;
  let holdBars = 0;
  let equity = 1.0;
  const curve = [];
  const trades = [];
  let entryZAt = null;

  for (let i = lookback; i < aligned.length; i += 1) {
    const window = aligned.slice(i - lookback, i);
    const evalSnapshot = evaluatePairFromAligned(symbolA, symbolB, window, pairCfg, { dataA, dataB });
    const row = aligned[i];
    const prev = aligned[i - 1];
    const retA = (row.closeA - prev.closeA) / prev.closeA;
    const retB = (row.closeB - prev.closeB) / prev.closeB;
    const beta = Number(evalSnapshot.indicators?.hedge_ratio_beta || 0);
    const zscore = Number(evalSnapshot.indicators?.zscore || 0);
    const pairRetLongSpread = retA - beta * retB;
    const dayRet = position === 1 ? pairRetLongSpread : position === -1 ? -pairRetLongSpread : 0;
    equity *= 1 + dayRet;

    if (position === 0) {
      if (zscore >= entryZ) {
        position = -1;
        holdBars = 0;
        entryZAt = zscore;
        trades.push({ date: row.date, action: "OPEN_SHORT_A_LONG_B", zscore: round(zscore, 6) });
      } else if (zscore <= -entryZ) {
        position = 1;
        holdBars = 0;
        entryZAt = zscore;
        trades.push({ date: row.date, action: "OPEN_LONG_A_SHORT_B", zscore: round(zscore, 6) });
      }
    } else {
      holdBars += 1;
      const stopHit = Math.abs(zscore) >= stopZ;
      const exitHit = Math.abs(zscore) <= exitZ;
      const timeoutHit = holdBars >= maxHoldBars;
      if (stopHit || exitHit || timeoutHit) {
        const pnlSinceEntryApprox = position === 1 ? entryZAt - zscore : zscore - entryZAt;
        trades.push({
          date: row.date,
          action: "EXIT_PAIR",
          zscore: round(zscore, 6),
          reason: stopHit ? "stop_z" : exitHit ? "exit_z" : "max_hold_bars",
          pnl_zscore_move: round(pnlSinceEntryApprox, 6)
        });
        position = 0;
        holdBars = 0;
        entryZAt = null;
      }
    }

    curve.push({
      date: row.date,
      equity: round(equity, 8),
      zscore: round(zscore, 6),
      position
    });
  }

  const totalReturnPct = (equity - 1) * 100;
  const closedTrades = trades.filter((t) => t.action === "EXIT_PAIR");
  const wins = closedTrades.filter((t) => (t.pnl_zscore_move || 0) > 0).length;
  const winRate = closedTrades.length ? (wins / closedTrades.length) * 100 : null;

  return {
    simulation_only: true,
    banner: "BACKTEST ONLY / PAPER TRADE ONLY",
    pair: `${symbolA}|${symbolB}`,
    symbols: { a: symbolA, b: symbolB },
    source: { a: dataA.source, b: dataB.source },
    framework: "cointegration_mean_reversion_proxy",
    start_date: startDate,
    end_date: endDate,
    parameters: {
      lookback,
      entry_z: entryZ,
      exit_z: exitZ,
      stop_z: stopZ,
      max_hold_bars: maxHoldBars,
      max_half_life: pairCfg.max_half_life,
      stability_min_pass_rate: pairCfg.stability_min_pass_rate,
      hedge_ratio_mode: pairCfg.hedge_ratio_mode
    },
    metrics: {
      total_return_pct: round(totalReturnPct, 4),
      trade_events: trades.length,
      closed_round_trips: closedTrades.length,
      win_rate_pct: round(winRate, 4)
    },
    trade_preview: trades.slice(-20),
    curve_preview: curve.slice(-30),
    note: "Pairs framework uses rolling OLS hedge ratio only; research-only."
  };
}

async function runPairsUniverse(topN = 10, maxSymbols = 20, options = {}) {
  const pairCfg = getPairsConfig(options);
  const lookback = pairCfg.lookback;
  const capSymbols = Math.max(4, Number.isInteger(maxSymbols) ? maxSymbols : 20);
  const limit = Math.max(1, Number.isInteger(topN) ? topN : 10);
  const poolResolved = await resolveStockPool({
    maxSymbols: capSymbols,
    preSortBy: options.preSortBy ?? options.pre_sort_by,
    minAmount: options.minAmount ?? options.min_amount,
    scanPoolFallback: options.scanPoolFallback ?? options.scan_pool_fallback
  });
  const pool = poolResolved.pool;
  const resolvedBySymbol = new Map();
  const skippedSymbols = [];

  const lookbackDays = resolveScanFetchDays(Math.max(lookback + 20, 170));

  for (const item of pool) {
    try {
      const resolved = resolveSymbolData(item.symbol, lookbackDays, { useCase: "scan" });
      const bars = (resolved.bars || []).filter((b) => Number.isFinite(b.close));
      const listing = passesListingFilter(item, bars);
      if (!listing.pass) {
        skippedSymbols.push({
          symbol: item.symbol,
          name: item.name,
          reason: listing.reason,
          listed_trading_days: listing.listed_trading_days
        });
        continue;
      }
      if (bars.length < 100) {
        skippedSymbols.push({
          symbol: item.symbol,
          name: item.name,
          reason: "insufficient bars for pair-universe"
        });
        continue;
      }
      resolvedBySymbol.set(item.symbol, { item, resolved, bars });
    } catch (e) {
      skippedSymbols.push({
        symbol: item.symbol,
        name: item.name,
        reason: e.message
      });
    }
  }

  const symbols = [...resolvedBySymbol.keys()];
  const pairs = [];
  const skippedPairs = [];
  for (let i = 0; i < symbols.length; i += 1) {
    for (let j = i + 1; j < symbols.length; j += 1) {
      const a = resolvedBySymbol.get(symbols[i]);
      const b = resolvedBySymbol.get(symbols[j]);
      const aligned = alignByDate(a.bars, b.bars, lookback);
      if (aligned.length < 80) {
        skippedPairs.push({
          pair: `${a.item.symbol}|${b.item.symbol}`,
          reason: "insufficient aligned bars"
        });
        continue;
      }
      const evaluated = evaluatePairFromAligned(a.item.symbol, b.item.symbol, aligned, options, {
        dataA: a.resolved,
        dataB: b.resolved,
        errorsA: a.resolved.errors || [],
        errorsB: b.resolved.errors || []
      });
      if ((evaluated.data_quality?.average_score || 0) < pairCfg.data_quality_min_for_live_research) {
        skippedPairs.push({
          pair: `${a.item.symbol}|${b.item.symbol}`,
          reason: "data_quality_below_threshold"
        });
        continue;
      }
      pairs.push({
        ...evaluated,
        names: { a: a.item.name, b: b.item.name }
      });
    }
  }

  const sorted = pairs.sort((x, y) => {
    if ((y.rank_score || 0) !== (x.rank_score || 0)) return (y.rank_score || 0) - (x.rank_score || 0);
    if ((y.confidence || 0) !== (x.confidence || 0)) return (y.confidence || 0) - (x.confidence || 0);
    return Math.abs(y.indicators?.zscore || 0) - Math.abs(x.indicators?.zscore || 0);
  });
  const tradable = sorted.filter((p) => p.checks?.relation_ok && p.checks?.mean_reverting);

  return {
    banner: "BACKTEST / RESEARCH ONLY",
    advice: "NOT FINANCIAL ADVICE",
    simulation_only: true,
    framework: "cointegration_mean_reversion_proxy",
    generated_at: new Date().toISOString(),
    universe: "a_share_main_board_non_tech_market_v2",
    universe_meta: {
      max_symbols: capSymbols,
      pool_source: poolResolved.meta?.source || null,
      funnel: poolResolved.meta?.funnel || null,
      eligible_symbols: symbols.length,
      skipped_symbols: skippedSymbols.length,
      total_pairs_evaluated: pairs.length,
      skipped_pairs: skippedPairs.length
    },
    parameters: pairCfg,
    top_pairs: tradable.slice(0, limit),
    top_pairs_all: sorted.slice(0, limit),
    skipped_symbols: skippedSymbols.slice(0, 20),
    skipped_pairs: skippedPairs.slice(0, 30),
    summary: {
      candidates_found: tradable.length,
      strongest_pair: tradable[0] || null,
      top_actions: tradable.slice(0, 5).map((p) => ({
        pair: p.pair,
        action: p.action,
        rank_score: p.rank_score,
        confidence: p.confidence
      }))
    }
  };
}

module.exports = {
  buildPairsSignal,
  runPairsBacktest,
  runPairsUniverse,
  getPairsConfig,
  evaluatePairFromAligned
};
