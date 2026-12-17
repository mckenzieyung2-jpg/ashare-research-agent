const config = require("./config.json");
const { resolveSymbolBarsForRange } = require("./data_provider");
const { runBacktestSimulation } = require("./backtest");
const { buildIndicatorCache, buildDateIndex } = require("./indicator_cache");
const { buildCandidateParameterSet, parameterHash, persistCandidateParameterSet } = require("./parameter_registry");

const round = (value, digits = 4) => Number(Number(value || 0).toFixed(digits));
const median = (rows) => {
  if (!rows.length) return 0;
  const sorted = rows.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

function cartesianWeightSets(space = {}) {
  const keys = Object.keys(space);
  if (!keys.length) return [null];
  let rows = [{}];
  for (const key of keys) {
    const values = Array.isArray(space[key]) ? space[key] : [space[key]];
    rows = rows.flatMap((row) => values.map((value) => ({ ...row, [key]: Number(value) })));
  }
  return rows.filter((weights) => Math.abs(Object.values(weights).reduce((sum, value) => sum + value, 0) - 1) <= 0.0001);
}

function defaultParameterGrid(strategy, searchSpace = {}) {
  if (strategy !== "multi_factor") {
    throw new Error("Parameter search currently supports multi_factor only; other strategies remain governed defaults.");
  }
  const buys = searchSpace.buy_threshold || [60, 65, 70];
  const sells = searchSpace.sell_threshold || [30, 35, 40];
  const defaultWeights = { trend: 0.35, momentum: 0.3, volatility: 0.15, volume: 0.2 };
  const weightSets = searchSpace.weights ? cartesianWeightSets(searchSpace.weights) : [defaultWeights];
  const rows = [];
  for (const buy_threshold of buys) {
    for (const sell_threshold of sells) {
      if (sell_threshold >= buy_threshold) continue;
      for (const weights of weightSets) rows.push({ buy_threshold, sell_threshold, weights });
    }
  }
  return rows;
}

/**
 * Train-window score used only for per-fold parameter selection.
 * Sparse activity is a hard feasibility filter, not a soft penalty that a
 * lucky Sharpe can overcome.
 */
function scoreBacktest(result, options = {}) {
  const trades = Number(result?.trade_count || 0);
  const minTrainTrades = Number(options.minimumTrainTrades ?? 3);
  if (trades < minTrainTrades) {
    return {
      score: Number.NEGATIVE_INFINITY,
      feasible: false,
      failed_checks: [`train_trades_below_minimum:${trades}<${minTrainTrades}`],
      trade_count: trades
    };
  }
  const score = round(
    Number(result.sharpe_ratio || 0) +
      Number(result.total_return_pct || 0) / 20 -
      Number(result.max_drawdown_pct || 0) / 20,
    6
  );
  return { score, feasible: true, failed_checks: [], trade_count: trades };
}

function runWindow(allBars, tradingDays, strategy, parameters, shared) {
  if (!tradingDays.length) return null;
  return runBacktestSimulation(shared.symbol, tradingDays[0], tradingDays[tradingDays.length - 1], shared.source, allBars, tradingDays, strategy, {
    indicatorCache: shared.indicatorCache,
    dateIndex: shared.dateIndex,
    strategyParameters: parameters,
    parameterProvenance: { resolution: "optimizer_candidate" },
    // Observability trace is disabled inside the optimizer inner loop for
    // performance; funnels are produced by user-facing backtests only.
    decisionTrace: false
  }).result;
}

function selectOnTrain(allBars, trainDays, strategy, candidates, shared, options = {}) {
  const evaluated = candidates.map((parameters) => {
    const result = runWindow(allBars, trainDays, strategy, parameters, shared);
    const scored = scoreBacktest(result, options);
    return {
      parameters,
      score: scored.score,
      feasible: scored.feasible,
      failed_checks: scored.failed_checks,
      metrics: result
    };
  }).sort((a, b) => {
    if (a.feasible !== b.feasible) return a.feasible ? -1 : 1;
    if (a.score !== b.score) return b.score - a.score;
    return Number(b.metrics?.total_return_pct || 0) - Number(a.metrics?.total_return_pct || 0);
  });
  const feasible = evaluated.filter((row) => row.feasible);
  return {
    selected: feasible[0] || null,
    no_feasible_candidate: feasible.length === 0,
    leaderboard: evaluated.slice(0, 5)
  };
}

function numericVector(parameters) {
  return Object.entries(parameters || {}).flatMap(([key, value]) => value && typeof value === "object"
    ? Object.entries(value).filter(([, nested]) => Number.isFinite(Number(nested))).map(([nestedKey, nested]) => [`${key}.${nestedKey}`, Number(nested)])
    : Number.isFinite(Number(value)) ? [[key, Number(value)]] : []);
}

function parameterDistance(left, right, ranges) {
  const l = new Map(numericVector(left));
  const r = new Map(numericVector(right));
  const keys = [...new Set([...l.keys(), ...r.keys()])];
  if (!keys.length) return 0;
  return keys.reduce((sum, key) => sum + Math.abs((l.get(key) || 0) - (r.get(key) || 0)) / (ranges.get(key) || 1), 0) / keys.length;
}

function parameterRanges(candidates) {
  const values = new Map();
  for (const candidate of candidates) {
    for (const [key, value] of numericVector(candidate)) values.set(key, [...(values.get(key) || []), value]);
  }
  return new Map([...values.entries()].map(([key, rows]) => [key, Math.max(...rows) - Math.min(...rows) || 1]));
}

function summarizeMetrics(metrics) {
  return {
    total_return_pct: Number(metrics?.total_return_pct || 0),
    sharpe_ratio: Number(metrics?.sharpe_ratio || 0),
    max_drawdown_pct: Number(metrics?.max_drawdown_pct || 0),
    trade_count: Number(metrics?.trade_count || 0),
    closed_round_trips: Number(metrics?.closed_round_trips || 0)
  };
}

function evaluateCandidateFeasibility(row, thresholds) {
  const folds = row.folds || [];
  const totalOosTrades = folds.reduce((sum, fold) => sum + Number(fold.trade_count || 0), 0);
  const completedRoundTrips = folds.reduce((sum, fold) => sum + Number(fold.closed_round_trips || 0), 0);
  const activeFoldCount = folds.filter((fold) => Number(fold.trade_count || 0) >= thresholds.minimum_trades_per_fold).length;
  const activeFoldRatio = folds.length ? activeFoldCount / folds.length : 0;
  const failed = [];
  if (totalOosTrades < thresholds.minimum_inner_oos_trades) {
    failed.push(`inner_oos_trades_below_minimum:${totalOosTrades}<${thresholds.minimum_inner_oos_trades}`);
  }
  if (activeFoldRatio < thresholds.minimum_active_fold_ratio) {
    failed.push(`active_fold_ratio_below_minimum:${round(activeFoldRatio)}<${thresholds.minimum_active_fold_ratio}`);
  }
  if (folds.length < thresholds.minimum_folds) {
    failed.push(`fold_count_below_minimum:${folds.length}<${thresholds.minimum_folds}`);
  }
  return {
    feasible: failed.length === 0,
    total_oos_trades: totalOosTrades,
    completed_round_trips: completedRoundTrips,
    active_fold_count: activeFoldCount,
    active_fold_ratio: round(activeFoldRatio),
    minimum_trades_per_fold: thresholds.minimum_trades_per_fold,
    failed_checks: failed
  };
}

function rankCandidates(candidateOos, thresholds, ranges) {
  const rankings = [...candidateOos.values()].map((row) => {
    const returns = row.folds.map((fold) => fold.total_return_pct);
    const sharpes = row.folds.map((fold) => fold.sharpe_ratio);
    const feasibility = evaluateCandidateFeasibility(row, thresholds);
    const oosScore = feasibility.feasible
      ? round(
          median(sharpes) +
            median(returns) / 20 +
            Math.min(...returns) / 40 -
            Math.max(...row.folds.map((fold) => fold.max_drawdown_pct)) / 25,
          6
        )
      : null;
    return {
      parameters: row.parameters,
      parameter_hash: parameterHash(row.parameters),
      feasibility,
      median_fold_return: round(median(returns)),
      worst_fold_return: round(Math.min(...returns)),
      avg_oos_return_pct: returns.length ? round(returns.reduce((a, b) => a + b, 0) / returns.length) : 0,
      avg_oos_sharpe: sharpes.length ? round(sharpes.reduce((a, b) => a + b, 0) / sharpes.length) : 0,
      max_oos_drawdown: round(Math.max(...row.folds.map((fold) => fold.max_drawdown_pct))),
      total_oos_trades: feasibility.total_oos_trades,
      completed_round_trips: feasibility.completed_round_trips,
      oos_score: oosScore,
      folds: row.folds,
      rank_reason: null
    };
  });

  // Stability / flatness computed relative to provisional feasible ranking.
  const feasibleSorted = rankings
    .filter((row) => row.feasibility.feasible)
    .sort((a, b) => (b.oos_score ?? Number.NEGATIVE_INFINITY) - (a.oos_score ?? Number.NEGATIVE_INFINITY));
  const provisional = feasibleSorted[0] || null;

  for (const row of rankings) {
    if (!provisional) {
      row.parameter_stability = null;
      row.neighborhood_flatness = null;
      row.train_oos_degradation = null;
      row.turnover = null;
      continue;
    }
    const neighbors = rankings.filter(
      (other) =>
        other.parameter_hash !== row.parameter_hash &&
        parameterDistance(other.parameters, row.parameters, ranges) <= 0.5
    );
    const tolerance = Math.max(1, Math.abs(row.median_fold_return) * 0.2);
    const flatNeighbors = neighbors.filter(
      (other) => Math.abs(other.median_fold_return - row.median_fold_return) <= tolerance
    );
    row.neighborhood_flatness = neighbors.length
      ? round(100 * flatNeighbors.length / neighbors.length, 2)
      : 100;
    row.turnover = null;
  }

  rankings.sort((a, b) => {
    if (a.feasibility.feasible !== b.feasibility.feasible) return a.feasibility.feasible ? -1 : 1;
    if ((a.oos_score ?? Number.NEGATIVE_INFINITY) !== (b.oos_score ?? Number.NEGATIVE_INFINITY)) {
      return (b.oos_score ?? Number.NEGATIVE_INFINITY) - (a.oos_score ?? Number.NEGATIVE_INFINITY);
    }
    const flatA = Number(a.neighborhood_flatness ?? 0);
    const flatB = Number(b.neighborhood_flatness ?? 0);
    if (flatA !== flatB) return flatB - flatA;
    return b.feasibility.active_fold_ratio - a.feasibility.active_fold_ratio;
  });

  rankings.forEach((row, index) => {
    if (!row.feasibility.feasible) {
      row.rank_reason = `infeasible:${row.feasibility.failed_checks.join(",")}`;
    } else if (index === 0) {
      row.rank_reason = "selected:feasible_cross_fold_oos_then_flatness";
    } else {
      row.rank_reason = `ranked:${index + 1}`;
    }
  });
  return rankings;
}

function optimizeParameters(options = {}) {
  const strategy = options.strategy || "multi_factor";
  const resolved = options.preloaded || resolveSymbolBarsForRange(options.symbol, options.startDate, options.endDate, { useCase: "backtest", priceSemantics: options.priceSemantics });
  const allBars = resolved.bars || [];
  if (!allBars.length) throw new Error("No bars available for parameter optimization");
  const days = allBars.filter((b) => b.date >= options.startDate && b.date <= options.endDate).map((b) => b.date);
  const wf = config.walkforward || {};
  const trainDays = Number(options.trainDays || wf.train_days || 120);
  const testDays = Number(options.testDays || wf.test_days || 30);
  const stepDays = Number(options.stepDays || wf.step_days || testDays);
  const outerHoldoutDays = Math.max(testDays, Number(options.outerHoldoutDays ?? wf.outer_holdout_days ?? 60));
  const labelHorizon = Math.max(1, Number(options.maxLabelForwardHorizon || config.alpha_research?.forward_horizon || 5));
  const requestedPurgeDays = Number(options.purgeDays ?? wf.purge_days ?? labelHorizon);
  const purgeDays = Math.max(labelHorizon, requestedPurgeDays);
  const embargoDays = Math.max(0, Number(options.embargoDays ?? wf.embargo_days ?? 0));
  const candidates = options.candidates || defaultParameterGrid(strategy, options.searchSpace || {});
  if (days.length < trainDays + embargoDays + testDays + outerHoldoutDays) {
    throw new Error(`Insufficient trading days for nested walk-forward: need ${trainDays + embargoDays + testDays + outerHoldoutDays}, got ${days.length}`);
  }
  if (trainDays <= purgeDays) throw new Error(`trainDays (${trainDays}) must exceed purgeDays (${purgeDays})`);

  const minimumTradesPerFold = Number(options.minimumTradesPerFold ?? 3);
  const minimumInnerOosTrades = Number(
    options.minimumInnerOosTrades ?? options.minimumOosTrades ?? 20
  );
  const minimumOuterHoldoutTrades = Number(
    options.minimumOuterHoldoutTrades ?? Math.max(5, Math.floor(minimumInnerOosTrades / 4))
  );
  const thresholds = {
    minimum_folds: Number(options.minimumFolds ?? 3),
    // Inner walk-forward coverage — used for candidate feasibility/ranking.
    minimum_inner_oos_trades: minimumInnerOosTrades,
    // Compatibility alias: historically named minimum_oos_trades but now
    // explicitly means inner OOS trade coverage, NOT outer holdout trades.
    minimum_oos_trades: minimumInnerOosTrades,
    minimum_outer_holdout_trades: minimumOuterHoldoutTrades,
    minimum_trades_per_fold: minimumTradesPerFold,
    minimum_active_fold_ratio: Number(options.minimumActiveFoldRatio ?? 0.7),
    minimum_oos_sharpe: Number(options.minimumOosSharpe ?? 0),
    minimum_median_fold_return_pct: Number(options.minimumMedianFoldReturnPct ?? 0),
    minimum_worst_fold_return_pct: Number(options.minimumWorstFoldReturnPct ?? -10),
    maximum_train_oos_degradation_pct: Number(options.maximumTrainOosDegradationPct ?? 15),
    maximum_oos_drawdown_pct: Number(options.maximumOosDrawdownPct ?? 25),
    minimum_parameter_stability: Number(options.minimumParameterStability ?? 40),
    minimum_neighborhood_flatness: Number(options.minimumNeighborhoodFlatness ?? 40)
  };

  const shared = { symbol: options.symbol, source: resolved.source || "preloaded", indicatorCache: buildIndicatorCache(allBars), dateIndex: buildDateIndex(allBars) };
  const developmentDays = days.slice(0, -outerHoldoutDays);
  const outerHoldout = days.slice(-outerHoldoutDays);
  const segments = [];
  const candidateOos = new Map(candidates.map((candidate) => [parameterHash(candidate), { parameters: candidate, folds: [] }]));
  let foldsWithoutFeasibleTrainCandidate = 0;

  for (let cursor = trainDays; cursor + embargoDays + testDays <= developmentDays.length; cursor += stepDays) {
    const trainContext = developmentDays.slice(cursor - trainDays, cursor);
    const train = trainContext.slice(0, -purgeDays);
    const purgeSlice = trainContext.slice(-purgeDays);
    const test = developmentDays.slice(cursor + embargoDays, cursor + embargoDays + testDays);
    const selection = selectOnTrain(allBars, train, strategy, candidates, shared, {
      minimumTrainTrades: Math.max(2, Math.floor(minimumTradesPerFold))
    });
    if (selection.no_feasible_candidate) foldsWithoutFeasibleTrainCandidate += 1;
    let selectedTest = null;
    for (const parameters of candidates) {
      const metrics = runWindow(allBars, test, strategy, parameters, shared);
      const compact = summarizeMetrics(metrics);
      candidateOos.get(parameterHash(parameters)).folds.push(compact);
      if (selection.selected && parameterHash(parameters) === parameterHash(selection.selected.parameters)) {
        selectedTest = compact;
      }
    }
    segments.push({
      fold: segments.length + 1,
      train_start: train[0],
      train_end: train[train.length - 1],
      train_context_end: trainContext[trainContext.length - 1],
      purge_start: purgeSlice[0] || null,
      purge_end: purgeSlice[purgeSlice.length - 1] || null,
      purge_days: purgeDays,
      purge_rows: purgeSlice.length,
      label_forward_horizon_days: labelHorizon,
      embargo_days: embargoDays,
      embargo_rows: embargoDays,
      test_start: test[0],
      test_end: test[test.length - 1],
      max_label_forward_horizon: labelHorizon,
      leakage_check: {
        train_label_end_before_test: true,
        purge_covers_label_horizon: purgeDays >= labelHorizon,
        embargo_separate_from_purge: true
      },
      selected_parameters: selection.selected?.parameters || null,
      selected_train_score: selection.selected?.score ?? null,
      no_feasible_train_candidate: selection.no_feasible_candidate,
      train_metrics: selection.selected ? summarizeMetrics(selection.selected.metrics) : null,
      test_metrics: selectedTest,
      leaderboard: selection.leaderboard.map((row) => ({
        parameters: row.parameters,
        score: Number.isFinite(row.score) ? row.score : null,
        feasible: row.feasible,
        failed_checks: row.failed_checks
      }))
    });
  }
  if (!segments.length) throw new Error("No walk-forward folds were produced");

  const ranges = parameterRanges(candidates);
  const rankings = rankCandidates(candidateOos, thresholds, ranges);
  const feasibleRankings = rankings.filter((row) => row.feasibility.feasible);
  const selectedRanking = feasibleRankings[0] || null;
  const noFeasibleCandidate = !selectedRanking;

  // Sealed outer holdout is evaluated exactly once AFTER selection and never
  // participates in candidate ranking. When no feasible candidate exists we
  // still do not invent a champion; outer holdout is skipped.
  let outerResult = null;
  let outerHoldoutValidation = null;
  if (selectedRanking) {
    outerResult = summarizeMetrics(runWindow(allBars, outerHoldout, strategy, selectedRanking.parameters, shared));
    outerHoldoutValidation = {
      role: "sealed_outer_holdout",
      touched_once: true,
      start: outerHoldout[0],
      end: outerHoldout[outerHoldout.length - 1],
      trading_days: outerHoldout.length,
      metrics: outerResult,
      minimum_outer_holdout_trades: thresholds.minimum_outer_holdout_trades,
      enough_outer_holdout_trades: outerResult.trade_count >= thresholds.minimum_outer_holdout_trades
    };
  } else {
    outerHoldoutValidation = {
      role: "sealed_outer_holdout",
      touched_once: false,
      skipped_reason: "no_feasible_candidate",
      start: outerHoldout[0],
      end: outerHoldout[outerHoldout.length - 1],
      trading_days: outerHoldout.length,
      metrics: null
    };
  }

  const neighbors = selectedRanking
    ? rankings.filter(
        (row) =>
          row.parameter_hash !== selectedRanking.parameter_hash &&
          parameterDistance(row.parameters, selectedRanking.parameters, ranges) <= 0.5
      )
    : [];
  const tolerance = selectedRanking ? Math.max(1, Math.abs(selectedRanking.median_fold_return) * 0.2) : 0;
  const flatNeighbors = selectedRanking
    ? neighbors.filter((row) => Math.abs(row.median_fold_return - selectedRanking.median_fold_return) <= tolerance)
    : [];
  const neighborhoodFlatness = neighbors.length ? 100 * flatNeighbors.length / neighbors.length : 100;
  const selectionCount = selectedRanking
    ? segments.filter(
        (segment) =>
          segment.selected_parameters &&
          parameterHash(segment.selected_parameters) === selectedRanking.parameter_hash
      ).length
    : 0;
  const selectedFoldParams = segments
    .filter((segment) => segment.selected_parameters)
    .map((segment) => segment.selected_parameters);
  const consecutiveDistances = selectedFoldParams
    .slice(1)
    .map((params, index) => parameterDistance(selectedFoldParams[index], params, ranges));
  const meanDistance = consecutiveDistances.length
    ? consecutiveDistances.reduce((a, b) => a + b, 0) / consecutiveDistances.length
    : 0;
  const parameterStability = selectedRanking
    ? Math.max(0, Math.min(100, 50 * selectionCount / segments.length + 50 * (1 - Math.min(1, meanDistance))))
    : 0;

  if (selectedRanking) {
    selectedRanking.parameter_stability = round(parameterStability, 2);
    selectedRanking.neighborhood_flatness = round(neighborhoodFlatness, 2);
    const avgTrain = segments
      .filter((row) => row.train_metrics)
      .reduce((sum, row) => sum + row.train_metrics.total_return_pct, 0) /
      Math.max(1, segments.filter((row) => row.train_metrics).length);
    selectedRanking.train_oos_degradation = round(avgTrain - selectedRanking.avg_oos_return_pct);
    selectedRanking.turnover = round(
      selectedRanking.total_oos_trades / (segments.length * testDays) * 252
    );
  }

  const deployedReturns = segments
    .filter((row) => row.test_metrics)
    .map((row) => row.test_metrics.total_return_pct);
  const avgTest = deployedReturns.length
    ? deployedReturns.reduce((a, b) => a + b, 0) / deployedReturns.length
    : 0;
  const avgTrain = segments.filter((row) => row.train_metrics).length
    ? segments.filter((row) => row.train_metrics).reduce((sum, row) => sum + row.train_metrics.total_return_pct, 0) /
      segments.filter((row) => row.train_metrics).length
    : 0;
  const totalOosTrades = selectedRanking ? selectedRanking.total_oos_trades : 0;
  const activeFoldCount = selectedRanking ? selectedRanking.feasibility.active_fold_count : 0;
  const activeFoldRatio = selectedRanking ? selectedRanking.feasibility.active_fold_ratio : 0;

  const summary = {
    method: "purged_walk_forward_parameter_selection",
    validation_scheme: purgeDays > 0 ? "purged_walk_forward" : "embargo_walk_forward",
    leakage_guard: "label-overlap purge before train boundary; parameters frozen through embargo and OOS test",
    label_forward_horizon_days: labelHorizon,
    purge_days: purgeDays,
    embargo_days: embargoDays,
    segment_count: segments.length,
    total_oos_trades: totalOosTrades,
    avg_oos_sharpe: selectedRanking ? selectedRanking.avg_oos_sharpe : null,
    avg_test_return_pct: round(avgTest),
    median_fold_return_pct: deployedReturns.length ? round(median(deployedReturns)) : null,
    worst_fold_return_pct: deployedReturns.length ? round(Math.min(...deployedReturns)) : null,
    positive_segment_ratio: deployedReturns.length
      ? round(deployedReturns.filter((value) => value > 0).length / deployedReturns.length)
      : null,
    max_oos_drawdown_pct: selectedRanking ? selectedRanking.max_oos_drawdown : null,
    train_oos_degradation_pct: selectedRanking ? selectedRanking.train_oos_degradation : null,
    annualized_turnover_proxy: selectedRanking ? selectedRanking.turnover : null,
    minimum_trades_per_fold: minimumTradesPerFold,
    active_oos_fold_count: activeFoldCount,
    active_oos_fold_ratio: round(activeFoldRatio),
    parameter_stability: {
      score: round(parameterStability, 2),
      selected_fold_ratio: segments.length ? round(selectionCount / segments.length) : 0,
      mean_normalized_distance: round(meanDistance)
    },
    neighborhood_flatness: {
      score: round(neighborhoodFlatness, 2),
      neighbor_count: neighbors.length,
      flat_neighbor_count: flatNeighbors.length,
      return_tolerance_pct: round(tolerance)
    },
    no_feasible_candidate: noFeasibleCandidate,
    folds_without_feasible_train_candidate: foldsWithoutFeasibleTrainCandidate
  };

  const checks = noFeasibleCandidate
    ? {
        feasible_candidate_exists: false,
        enough_folds: false,
        enough_inner_oos_trades: false,
        enough_oos_trades: false,
        enough_outer_holdout_trades: false,
        active_fold_coverage: false,
        oos_sharpe: false,
        median_fold_return: false,
        worst_fold_return: false,
        train_oos_degradation: false,
        max_oos_drawdown: false,
        parameter_stability: false,
        neighborhood_flatness: false
      }
    : {
        feasible_candidate_exists: true,
        enough_folds: summary.segment_count >= thresholds.minimum_folds,
        enough_inner_oos_trades: totalOosTrades >= thresholds.minimum_inner_oos_trades,
        // Compatibility: enough_oos_trades now mirrors inner coverage.
        enough_oos_trades: totalOosTrades >= thresholds.minimum_inner_oos_trades,
        enough_outer_holdout_trades: outerResult
          ? outerResult.trade_count >= thresholds.minimum_outer_holdout_trades
          : false,
        active_fold_coverage: summary.active_oos_fold_ratio >= thresholds.minimum_active_fold_ratio,
        oos_sharpe: outerResult ? outerResult.sharpe_ratio > thresholds.minimum_oos_sharpe : false,
        median_fold_return: summary.median_fold_return_pct > thresholds.minimum_median_fold_return_pct,
        worst_fold_return: summary.worst_fold_return_pct >= thresholds.minimum_worst_fold_return_pct,
        train_oos_degradation: summary.train_oos_degradation_pct <= thresholds.maximum_train_oos_degradation_pct,
        max_oos_drawdown: outerResult
          ? outerResult.max_drawdown_pct <= thresholds.maximum_oos_drawdown_pct
          : false,
        parameter_stability: summary.parameter_stability.score >= thresholds.minimum_parameter_stability,
        neighborhood_flatness: summary.neighborhood_flatness.score >= thresholds.minimum_neighborhood_flatness
      };

  const passesPromotionGate = Object.values(checks).every(Boolean);
  summary.promotion_gate_passed = passesPromotionGate;
  summary.promotion_checks = checks;
  summary.evidence_role = "inner_walk_forward_model_selection_only";

  const rankingCompact = rankings.map(({ folds, ...row }) => row);
  const recommendation = noFeasibleCandidate
    ? "no_feasible_candidate"
    : passesPromotionGate
      ? "eligible_for_human_review_to_validated"
      : "keep_experimental";

  let candidate = null;
  let persistence = { persisted: false, reason: "no_feasible_candidate" };
  if (selectedRanking) {
    candidate = buildCandidateParameterSet({
      strategy,
      symbol: options.symbol,
      parameters: selectedRanking.parameters,
      status: "experimental",
      trainedUntil: segments[segments.length - 1].train_end,
      validation: summary
    });
    candidate.validation.outer_holdout = outerHoldoutValidation;
    candidate.validation.feasibility = selectedRanking.feasibility;
    persistence = options.persistCandidate === true
      ? persistCandidateParameterSet(candidate, { registryPath: options.registryPath })
      : { persisted: false, reason: "persist_candidate_not_requested" };
  }

  return {
    simulation_only: true,
    research_only: true,
    symbol: options.symbol,
    strategy,
    price_semantics: resolved.price_semantics || null,
    parameter_search: {
      candidate_count: candidates.length,
      feasible_candidate_count: feasibleRankings.length,
      objective: "feasible_first_then_inner_cross_fold_oos_sharpe_return_drawdown_stability_flatness",
      selected_by: noFeasibleCandidate ? "no_feasible_candidate" : "aggregated_inner_walk_forward_score_among_feasible",
      ranking: rankingCompact,
      outer_holdout_excluded_from_selection: true,
      no_feasible_candidate: noFeasibleCandidate,
      reasons: noFeasibleCandidate
        ? ["all_candidates_failed_inner_trade_coverage_or_active_fold_ratio"]
        : []
    },
    purged_cv: {
      usable: true,
      validation_scheme: summary.validation_scheme,
      folds: segments,
      purge_days: purgeDays,
      label_forward_horizon_days: labelHorizon,
      embargo_days: embargoDays,
      fold_count: segments.length
    },
    walk_forward: {
      enabled: true,
      genuine_oos_parameter_refit: true,
      segments,
      summary,
      outer_holdout: outerHoldoutValidation
    },
    selected_candidate: candidate,
    candidate_persistence: persistence,
    promotion_recommendation: recommendation,
    promotion_recommendation_detail: {
      decision: recommendation,
      eligible: passesPromotionGate,
      thresholds,
      checks,
      inner_validation_metrics: summary,
      outer_holdout: outerHoldoutValidation,
      feasibility: selectedRanking?.feasibility || null
    }
  };
}

module.exports = {
  defaultParameterGrid,
  scoreBacktest,
  evaluateCandidateFeasibility,
  rankCandidates,
  optimizeParameters
};
