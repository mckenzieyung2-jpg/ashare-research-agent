const { spearmanCorr } = require("./utils");
const { checkLiquidityForOrder } = require("../a_share_limits");
const { feeProfile, calcCosts, applyExecutionPrice } = require("../execution_costs");

function mean(values) {
  const valid = values.filter(Number.isFinite);
  return valid.length ? valid.reduce((sum, value) => sum + value, 0) / valid.length : null;
}

function median(values) {
  const valid = values.filter(Number.isFinite).slice().sort((a, b) => a - b);
  if (!valid.length) return null;
  const mid = Math.floor(valid.length / 2);
  return valid.length % 2 ? valid[mid] : (valid[mid - 1] + valid[mid]) / 2;
}

function buildPurgedDateFolds(rows, options = {}) {
  const dates = [...new Set((rows || []).map((row) => row.date).filter(Boolean))].sort();
  const minTrainDates = Math.max(20, Number(options.min_train_dates ?? 252));
  const validationDates = Math.max(5, Number(options.validation_dates ?? 40));
  const testDates = Math.max(5, Number(options.test_dates ?? 60));
  const stepDates = Math.max(1, Number(options.step_dates ?? testDates));
  const purgeDates = Math.max(
    Number(options.purge_dates ?? 5),
    Number(options.forward_horizon ?? 5)
  );
  const rowIndicesByDate = new Map();
  rows.forEach((row, index) => {
    if (!rowIndicesByDate.has(row.date)) rowIndicesByDate.set(row.date, []);
    rowIndicesByDate.get(row.date).push(index);
  });
  const folds = [];
  for (let testStart = minTrainDates; testStart + testDates <= dates.length; testStart += stepDates) {
    const validationEnd = testStart - purgeDates;
    const validationStart = validationEnd - validationDates;
    const trainEnd = validationStart - purgeDates;
    if (trainEnd < 120) continue;
    const trainDateSet = dates.slice(0, trainEnd);
    const validationDateSet = dates.slice(validationStart, validationEnd);
    const testDateSet = dates.slice(testStart, testStart + testDates);
    const indices = (dateSet) => dateSet.flatMap((date) => rowIndicesByDate.get(date) || []);
    folds.push({
      fold: folds.length + 1,
      purge_dates: purgeDates,
      train_dates: trainDateSet,
      validation_dates: validationDateSet,
      test_dates: testDateSet,
      train: indices(trainDateSet),
      validation: indices(validationDateSet),
      test: indices(testDateSet)
    });
  }
  return folds;
}

function evaluateCrossSectionalPredictions(rows, testIndices, predictions, options = {}) {
  const topFraction = Math.min(0.5, Math.max(0.02, Number(options.top_fraction ?? 0.1)));
  const costBps = Math.max(0, Number(options.one_way_cost_bps ?? 15));
  const byDate = new Map();
  testIndices.forEach((rowIndex, offset) => {
    const row = rows[rowIndex];
    const prediction = Number(predictions[offset]);
    if (!row?.date || !Number.isFinite(prediction) || !Number.isFinite(row.future_excess_return_5d)) return;
    if (!byDate.has(row.date)) byDate.set(row.date, []);
    byDate.get(row.date).push({
      symbol: row.symbol,
      prediction,
      actual: row.future_excess_return_5d,
      regime: row.regime || "unknown"
    });
  });

  const daily = [];
  let previousTop = new Set();
  for (const [date, items] of [...byDate.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (items.length < 5) continue;
    const sorted = items.slice().sort((a, b) => b.prediction - a.prediction);
    const bucketSize = Math.max(1, Math.floor(sorted.length * topFraction));
    const top = sorted.slice(0, bucketSize);
    const bottom = sorted.slice(-bucketSize);
    const topSet = new Set(top.map((item) => item.symbol));
    const overlap = [...topSet].filter((symbol) => previousTop.has(symbol)).length;
    const turnover = previousTop.size ? 1 - overlap / Math.max(previousTop.size, topSet.size) : 1;
    const topExcess = mean(top.map((item) => item.actual));
    const bottomExcess = mean(bottom.map((item) => item.actual));
    daily.push({
      date,
      regime: items[0]?.regime || "unknown",
      cross_section_size: items.length,
      rank_ic: spearmanCorr(
        items.map((item) => item.prediction),
        items.map((item) => item.actual)
      ),
      top_excess_return: topExcess,
      long_short_return: Number.isFinite(topExcess) && Number.isFinite(bottomExcess)
        ? topExcess - bottomExcess
        : null,
      top_turnover: turnover,
      top_excess_after_cost:
        Number.isFinite(topExcess) ? topExcess - turnover * (costBps / 10_000) : null
    });
    previousTop = topSet;
  }

  const rankIcs = daily.map((row) => row.rank_ic);
  const regimeStability = {};
  for (const regime of new Set(daily.map((row) => row.regime))) {
    const subset = daily.filter((row) => row.regime === regime);
    const regimeIcs = subset.map((row) => row.rank_ic).filter(Number.isFinite);
    regimeStability[regime] = {
      date_count: subset.length,
      mean_rank_ic: mean(regimeIcs),
      positive_rank_ic_ratio: regimeIcs.length
        ? regimeIcs.filter((value) => value > 0).length / regimeIcs.length
        : null,
      mean_long_short_return: mean(subset.map((row) => row.long_short_return)),
      mean_top_excess_after_cost: mean(subset.map((row) => row.top_excess_after_cost))
    };
  }
  return {
    date_count: daily.length,
    mean_daily_rank_ic: mean(rankIcs),
    median_daily_rank_ic: median(rankIcs),
    positive_rank_ic_ratio:
      rankIcs.filter(Number.isFinite).length
        ? rankIcs.filter((value) => Number.isFinite(value) && value > 0).length /
          rankIcs.filter(Number.isFinite).length
        : null,
    mean_top_excess_return: mean(daily.map((row) => row.top_excess_return)),
    mean_long_short_return: mean(daily.map((row) => row.long_short_return)),
    mean_top_turnover: mean(daily.map((row) => row.top_turnover)),
    mean_top_excess_after_cost: mean(daily.map((row) => row.top_excess_after_cost)),
    regime_stability: regimeStability,
    daily
  };
}

function maxDrawdown(equityCurve) {
  let peak = 1;
  let worst = 0;
  for (const point of equityCurve) {
    peak = Math.max(peak, point.equity);
    worst = Math.min(worst, point.equity / peak - 1);
  }
  return worst;
}

function evaluateExecutableRebalancePortfolio(rows, testIndices, predictions, barsBySymbol, options = {}) {
  const rebalanceEvery = Math.max(2, Number(options.rebalance_every_dates ?? 5));
  const topN = Math.max(1, Number(options.top_n ?? 8));
  const initialCapital = Math.max(10_000, Number(options.initial_capital ?? 1_000_000));
  const fp = feeProfile(options.fee_profile || {});
  const byDate = new Map();
  testIndices.forEach((rowIndex, offset) => {
    const row = rows[rowIndex];
    const prediction = Number(predictions[offset]);
    if (!row?.date || !row?.symbol || !Number.isFinite(prediction)) return;
    if (!byDate.has(row.date)) byDate.set(row.date, []);
    byDate.get(row.date).push({ symbol: row.symbol, prediction });
  });
  const dates = [...byDate.keys()].sort();
  const barMaps = new Map();
  for (const [symbol, bars] of Object.entries(barsBySymbol || {})) {
    barMaps.set(symbol, new Map((bars || []).map((bar, index) => [bar.date, { bar, index, bars }])));
  }
  const periods = [];
  let equity = 1;
  let benchmarkEquity = 1;
  let totalCosts = 0;
  let blockedEntries = 0;
  let blockedExits = 0;

  for (let cursor = 0; cursor + rebalanceEvery < dates.length; cursor += rebalanceEvery) {
    const signalDate = dates[cursor];
    const exitSignalDate = dates[cursor + rebalanceEvery];
    const ranked = (byDate.get(signalDate) || []).slice().sort((a, b) => b.prediction - a.prediction);
    const selected = ranked.slice(0, topN);
    const capitalPerName = initialCapital / Math.max(1, selected.length);
    const tradeReturns = [];
    const benchmarkReturns = [];
    const executions = [];

    const resolveTrade = (candidate) => {
      const map = barMaps.get(candidate.symbol);
      const signal = map?.get(signalDate);
      const exitSignal = map?.get(exitSignalDate);
      if (!signal || !exitSignal) return { ok: false, reason: "missing_signal_or_exit_bar" };
      const entryIndex = signal.index + 1;
      const exitIndex = exitSignal.index + 1;
      const entryBar = signal.bars[entryIndex];
      const exitBar = exitSignal.bars[exitIndex];
      if (!entryBar || !exitBar || entryBar.date > exitBar.date) return { ok: false, reason: "missing_t1_execution_bar" };
      const entryPrevClose = signal.bars[entryIndex - 1]?.close;
      const exitPrevClose = signal.bars[exitIndex - 1]?.close;
      const buyLiquidity = checkLiquidityForOrder("BUY", entryBar, entryPrevClose, candidate.symbol, null);
      if (!buyLiquidity.allowed || Number(entryBar.volume) <= 0) {
        return { ok: false, reason: buyLiquidity.reason || "entry_suspended", blocked_entry: true };
      }
      const sellLiquidity = checkLiquidityForOrder("SELL", exitBar, exitPrevClose, candidate.symbol, null);
      if (!sellLiquidity.allowed || Number(exitBar.volume) <= 0) {
        return { ok: false, reason: sellLiquidity.reason || "exit_suspended", blocked_exit: true };
      }
      const buy = applyExecutionPrice("BUY", Number(entryBar.open), fp, entryBar);
      const sell = applyExecutionPrice("SELL", Number(exitBar.open), fp, exitBar);
      const shares = Math.floor(capitalPerName / buy.price / 100) * 100;
      if (shares < 100) return { ok: false, reason: "capital_below_one_lot" };
      const buyNotional = shares * buy.price;
      const sellNotional = shares * sell.price;
      const buyCosts = calcCosts("BUY", buyNotional, fp);
      const sellCosts = calcCosts("SELL", sellNotional, fp);
      const netReturn = (sellNotional - sellCosts.total - buyNotional - buyCosts.total) /
        (buyNotional + buyCosts.total);
      return {
        ok: true,
        symbol: candidate.symbol,
        signal_date: signalDate,
        entry_date: entryBar.date,
        exit_date: exitBar.date,
        shares,
        net_return: netReturn,
        costs: buyCosts.total + sellCosts.total
      };
    };

    for (const candidate of selected) {
      const trade = resolveTrade(candidate);
      if (trade.blocked_entry) blockedEntries += 1;
      if (trade.blocked_exit) blockedExits += 1;
      if (trade.ok) {
        tradeReturns.push(trade.net_return);
        totalCosts += trade.costs;
        executions.push(trade);
      }
    }
    for (const candidate of ranked) {
      const trade = resolveTrade(candidate);
      if (trade.ok) benchmarkReturns.push(trade.net_return);
    }
    const periodReturn = mean(tradeReturns);
    const benchmarkReturn = mean(benchmarkReturns);
    if (!Number.isFinite(periodReturn)) continue;
    equity *= 1 + periodReturn;
    if (Number.isFinite(benchmarkReturn)) benchmarkEquity *= 1 + benchmarkReturn;
    periods.push({
      signal_date: signalDate,
      exit_signal_date: exitSignalDate,
      selected_count: selected.length,
      executed_count: executions.length,
      period_return: periodReturn,
      benchmark_return: benchmarkReturn,
      excess_return: Number.isFinite(benchmarkReturn) ? periodReturn - benchmarkReturn : null,
      equity,
      benchmark_equity: benchmarkEquity,
      executions
    });
  }

  return {
    schema: "ml_executable_rebalance_portfolio.v1",
    signal_timing: "T close",
    execution_timing: "T+1 open",
    rebalance_every_dates: rebalanceEvery,
    t1_respected: true,
    lot_size: 100,
    period_count: periods.length,
    cumulative_return: equity - 1,
    benchmark_cumulative_return: benchmarkEquity - 1,
    cumulative_excess_return: equity - benchmarkEquity,
    mean_period_return: mean(periods.map((period) => period.period_return)),
    win_rate: periods.length
      ? periods.filter((period) => period.period_return > 0).length / periods.length
      : null,
    max_drawdown: maxDrawdown(periods),
    total_costs_cny: totalCosts,
    blocked_entries: blockedEntries,
    blocked_exits: blockedExits,
    periods
  };
}

module.exports = {
  mean,
  median,
  buildPurgedDateFolds,
  evaluateCrossSectionalPredictions,
  evaluateExecutableRebalancePortfolio
};
