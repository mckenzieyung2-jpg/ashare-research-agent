/**
 * Extended backtest performance metrics.
 */
const { calcRoundTripStats } = require("./strategy_review");

function dailyReturns(equitySeries) {
  return buildDailyReturnSeries(equitySeries).returns;
}

/**
 * Build daily return series with optional trading-day keys (YYYY-MM-DD at bar i).
 * Return at index i-1 in output corresponds to equity move into tradingDays[i].
 */
function buildDailyReturnSeries(equitySeries, tradingDays = null) {
  const dates = [];
  const returns = [];
  for (let i = 1; i < equitySeries.length; i += 1) {
    const prev = equitySeries[i - 1];
    const cur = equitySeries[i];
    if (!Number.isFinite(prev) || prev <= 0 || !Number.isFinite(cur)) continue;
    const dateKey =
      Array.isArray(tradingDays) && tradingDays[i]
        ? String(tradingDays[i]).slice(0, 10)
        : String(i);
    dates.push(dateKey);
    returns.push((cur - prev) / prev);
  }
  return { dates, returns };
}

/**
 * Intersect strategy/benchmark return series by trading date; drop date gaps on either side.
 */
function alignReturnSeriesByDate(strategySeries, benchmarkSeries) {
  const benchMap = new Map();
  for (let i = 0; i < benchmarkSeries.dates.length; i += 1) {
    benchMap.set(benchmarkSeries.dates[i], benchmarkSeries.returns[i]);
  }
  const strategyReturns = [];
  const benchmarkReturns = [];
  const dates = [];
  let droppedStrategyOnly = 0;
  for (let i = 0; i < strategySeries.dates.length; i += 1) {
    const d = strategySeries.dates[i];
    if (!benchMap.has(d)) {
      droppedStrategyOnly += 1;
      continue;
    }
    const sr = strategySeries.returns[i];
    const br = benchMap.get(d);
    if (!Number.isFinite(sr) || !Number.isFinite(br)) continue;
    dates.push(d);
    strategyReturns.push(sr);
    benchmarkReturns.push(br);
  }
  const droppedBenchmarkOnly = Math.max(0, benchmarkSeries.dates.length - dates.length - droppedStrategyOnly);
  return {
    dates,
    strategyReturns,
    benchmarkReturns,
    alignedCount: dates.length,
    droppedStrategyOnly,
    droppedBenchmarkOnly
  };
}

function sharpeFromReturns(returns) {
  if (!returns.length) return 0;
  const m = returns.reduce((a, b) => a + b, 0) / returns.length;
  const v = Math.sqrt(returns.reduce((acc, x) => acc + (x - m) ** 2, 0) / returns.length);
  if (v <= 0) return 0;
  return Number(((m / v) * Math.sqrt(252)).toFixed(4));
}

function sortinoFromReturns(returns) {
  if (!returns.length) return 0;
  const m = returns.reduce((a, b) => a + b, 0) / returns.length;
  const downside = returns.filter((x) => x < 0);
  if (!downside.length) return m > 0 ? 99 : 0;
  const ds = Math.sqrt(downside.reduce((a, x) => a + x ** 2, 0) / downside.length);
  if (ds <= 0) return 0;
  return Number(((m / ds) * Math.sqrt(252)).toFixed(4));
}

function maxDrawdownPct(equitySeries) {
  let peak = equitySeries[0] || 0;
  let maxDd = 0;
  for (const eq of equitySeries) {
    if (eq > peak) peak = eq;
    if (peak > 0) {
      const dd = (peak - eq) / peak;
      if (dd > maxDd) maxDd = dd;
    }
  }
  return Number((maxDd * 100).toFixed(4));
}

function annualizedReturnPct(equitySeries) {
  if (!equitySeries || equitySeries.length < 2) return 0;
  const start = equitySeries[0];
  const end = equitySeries[equitySeries.length - 1];
  if (!(start > 0) || !(end > 0)) return 0;
  const days = Math.max(1, equitySeries.length);
  return Number(((Math.pow(end / start, 252 / days) - 1) * 100).toFixed(4));
}

function sharpeRatio(equitySeries, precomputedReturns = null) {
  const rs = precomputedReturns || dailyReturns(equitySeries);
  return sharpeFromReturns(rs);
}

function sortinoRatio(equitySeries, precomputedReturns = null) {
  const rs = precomputedReturns || dailyReturns(equitySeries);
  return sortinoFromReturns(rs);
}

function roundTripPnlList(trades) {
  const lotsBySymbol = {};
  const pnls = [];
  for (const t of trades) {
    if (!lotsBySymbol[t.symbol]) lotsBySymbol[t.symbol] = [];
    if (t.action === "BUY") {
      lotsBySymbol[t.symbol].push({ shares: t.shares, price: t.price });
      continue;
    }
    if (t.action !== "SELL") continue;
    let remain = t.shares;
    const lots = lotsBySymbol[t.symbol];
    while (remain > 0 && lots.length) {
      const lot = lots[0];
      const matched = Math.min(remain, lot.shares);
      pnls.push((t.price - lot.price) * matched);
      lot.shares -= matched;
      remain -= matched;
      if (lot.shares === 0) lots.shift();
    }
  }
  return pnls;
}

function profitFactor(trades) {
  const pnls = roundTripPnlList(trades);
  const wins = pnls.filter((p) => p > 0).reduce((a, b) => a + b, 0);
  const losses = Math.abs(pnls.filter((p) => p < 0).reduce((a, b) => a + b, 0));
  if (losses <= 0) return wins > 0 ? 99 : 0;
  return Number((wins / losses).toFixed(4));
}

function avgWinLoss(trades) {
  const pnls = roundTripPnlList(trades);
  const wins = pnls.filter((p) => p > 0);
  const losses = pnls.filter((p) => p < 0);
  return {
    avg_win_cny: wins.length ? Number((wins.reduce((a, b) => a + b, 0) / wins.length).toFixed(2)) : null,
    avg_loss_cny: losses.length ? Number((losses.reduce((a, b) => a + b, 0) / losses.length).toFixed(2)) : null
  };
}

function streakStats(trades) {
  const pnls = roundTripPnlList(trades);
  let maxWin = 0;
  let maxLoss = 0;
  let curWin = 0;
  let curLoss = 0;
  for (const p of pnls) {
    if (p > 0) {
      curWin += 1;
      curLoss = 0;
      if (curWin > maxWin) maxWin = curWin;
    } else if (p < 0) {
      curLoss += 1;
      curWin = 0;
      if (curLoss > maxLoss) maxLoss = curLoss;
    } else {
      curWin = 0;
      curLoss = 0;
    }
  }
  return { max_win_streak: maxWin, max_loss_streak: maxLoss };
}

function calmarRatio(equitySeries) {
  const cagr = annualizedReturnPct(equitySeries) / 100;
  const mdd = maxDrawdownPct(equitySeries) / 100;
  if (mdd <= 0) return cagr > 0 ? 99 : 0;
  return Number((cagr / mdd).toFixed(4));
}

function alphaBeta(strategyReturns, benchmarkReturns) {
  const n = strategyReturns.length;
  if (n !== benchmarkReturns.length) {
    console.warn(
      `[backtest_metrics] alphaBeta: length mismatch strategy=${n} benchmark=${benchmarkReturns.length}; refusing misaligned covariance`
    );
    return { alpha: null, beta: null, aligned_samples: n };
  }
  if (n < 5) return { alpha: null, beta: null, aligned_samples: n };
  const ms = strategyReturns.reduce((a, b) => a + b, 0) / n;
  const mb = benchmarkReturns.reduce((a, b) => a + b, 0) / n;
  let cov = 0;
  let varB = 0;
  for (let i = 0; i < n; i += 1) {
    cov += (strategyReturns[i] - ms) * (benchmarkReturns[i] - mb);
    varB += (benchmarkReturns[i] - mb) ** 2;
  }
  cov /= n;
  varB /= n;
  const beta = varB > 0 ? cov / varB : 0;
  const alpha = ms - beta * mb;
  return {
    alpha: Number((alpha * 252).toFixed(6)),
    beta: Number(beta.toFixed(4)),
    aligned_samples: n
  };
}

function buildExtendedMetrics(equitySeries, trades, benchmarkEquitySeries = null, options = {}) {
  const tradingDays = options.tradingDays || null;
  const strategyDaily = buildDailyReturnSeries(equitySeries, tradingDays);
  const dailyRs = strategyDaily.returns;

  const rt = calcRoundTripStats(
    trades.map((t) => ({
      symbol: t.symbol,
      action: t.action,
      shares: t.shares,
      price: t.price
    }))
  );
  const { avg_win_cny, avg_loss_cny } = avgWinLoss(trades);
  const streaks = streakStats(trades);
  const ann = annualizedReturnPct(equitySeries);
  const mdd = maxDrawdownPct(equitySeries);
  const metrics = {
    sortino_ratio: sortinoFromReturns(dailyRs),
    profit_factor: profitFactor(trades),
    calmar_ratio: calmarRatio(equitySeries),
    avg_win_cny,
    avg_loss_cny,
    max_win_streak: streaks.max_win_streak,
    max_loss_streak: streaks.max_loss_streak,
    annualized_return_pct: ann,
    max_drawdown_pct: mdd,
    sharpe_ratio: sharpeFromReturns(dailyRs),
    win_rate_pct: rt.success_rate
  };
  if (benchmarkEquitySeries && benchmarkEquitySeries.length >= 5) {
    const benchmarkDaily = buildDailyReturnSeries(benchmarkEquitySeries, tradingDays);
    const aligned = alignReturnSeriesByDate(strategyDaily, benchmarkDaily);
    if (aligned.droppedStrategyOnly > 0 || aligned.droppedBenchmarkOnly > 0) {
      console.warn(
        `[backtest_metrics] benchmark alignment dropped date gaps: strategy_only=${aligned.droppedStrategyOnly} benchmark_only=${aligned.droppedBenchmarkOnly} aligned=${aligned.alignedCount}`
      );
    }
    const ab = alphaBeta(aligned.strategyReturns, aligned.benchmarkReturns);
    metrics.alpha = ab.alpha;
    metrics.beta = ab.beta;
    metrics.benchmark_aligned_samples = ab.aligned_samples;
    metrics.benchmark_note = "buy_and_hold_same_symbol_date_aligned";
  }
  return metrics;
}

module.exports = {
  buildExtendedMetrics,
  buildDailyReturnSeries,
  alignReturnSeriesByDate,
  sortinoRatio,
  sortinoFromReturns,
  profitFactor,
  calmarRatio,
  alphaBeta,
  dailyReturns,
  sharpeFromReturns,
  maxDrawdownPct,
  annualizedReturnPct,
  sharpeRatio
};
