/**
 * overfit_checks: train vs test IC with embargo; optional purged k-fold CV.
 */
const { alignFactorToForwardReturns, corr, rank, round, mean, std } = require("../utils");
const { resolveAlphaResearchConfig } = require("../config_resolve");

function icPair(x, y) {
  if (x.length < 10) return { ic: null, rank_ic: null };
  return {
    ic: round(corr(x, y), 6),
    rank_ic: round(corr(rank(x), rank(y)), 6)
  };
}

/**
 * Chronological train/test with embargo gap (aligned rows) between train end and test start.
 */
function trainTestIcGap(bars, factorValues, options = {}) {
  const cfg = resolveAlphaResearchConfig(options.config || {});
  const horizon = Number(options.forward_horizon || 5);
  const trainPct = Math.min(0.9, Math.max(0.5, Number(options.train_pct || 0.7)));
  const embargo = Number(options.embargo_rows ?? options.embargo ?? horizon);
  const alignOpts = {
    winsorize: cfg.winsorize_enabled && options.winsorize !== false,
    winsorize_lower_pct: cfg.winsorize_lower_pct,
    winsorize_upper_pct: cfg.winsorize_upper_pct
  };
  const { x, y } = alignFactorToForwardReturns(bars, factorValues, horizon, alignOpts);
  if (x.length < 50) {
    return { usable: false, reason: "insufficient_samples_for_split", n: x.length };
  }
  const split = Math.floor(x.length * trainPct);
  const testStart = split + embargo;
  if (testStart >= x.length - 5) {
    return { usable: false, reason: "embargo_consumes_test_set", n: x.length, split, embargo };
  }
  const xTr = x.slice(0, split);
  const yTr = y.slice(0, split);
  const xTe = x.slice(testStart);
  const yTe = y.slice(testStart);
  if (xTe.length < 15 || xTr.length < 15) {
    return { usable: false, reason: "split_too_small", train_n: xTr.length, test_n: xTe.length, embargo };
  }
  const icTr = round(corr(xTr, yTr), 6);
  const icTe = round(corr(xTe, yTe), 6);
  const rankIcTr = round(corr(rank(xTr), rank(yTr)), 6);
  const rankIcTe = round(corr(rank(xTe), rank(yTe)), 6);
  const gap = icTr !== null && icTe !== null ? round(Math.abs(icTr) - Math.abs(icTe), 6) : null;

  let warning = null;
  if (gap !== null && gap > 0.05 && Math.abs(icTe) < 0.02) {
    warning = "train_much_stronger_than_test_abs_ic";
  } else if (icTr !== null && icTe !== null && Math.sign(icTr) !== Math.sign(icTe)) {
    warning = "ic_sign_flip_out_of_sample";
  }

  return {
    usable: true,
    n: x.length,
    train_pct: trainPct,
    embargo_rows: embargo,
    forward_horizon: horizon,
    train: { n: xTr.length, ic: icTr, rank_ic: rankIcTr },
    test: { n: xTe.length, start_index: testStart, ic: icTe, rank_ic: rankIcTe },
    abs_ic_train_minus_test: gap,
    warning,
    winsorized: alignOpts.winsorize
  };
}

/**
 * Expanding-window style purged CV: each fold test segment preceded by train-only region with embargo gap.
 */
function purgedCvIcSummary(bars, factorValues, options = {}) {
  const cfg = resolveAlphaResearchConfig(options.config || {});
  const horizon = Number(options.forward_horizon || 5);
  const k = cfg.purged_cv_folds;
  const embargo = Number(options.embargo_rows ?? options.embargo ?? horizon);
  const alignOpts = {
    winsorize: cfg.winsorize_enabled && options.winsorize !== false,
    winsorize_lower_pct: cfg.winsorize_lower_pct,
    winsorize_upper_pct: cfg.winsorize_upper_pct
  };
  const { x, y } = alignFactorToForwardReturns(bars, factorValues, horizon, alignOpts);
  const n = x.length;
  if (n < k * (cfg.min_fold_train + cfg.min_fold_test + embargo + 5)) {
    return { usable: false, reason: "insufficient_length_for_purged_cv", n, k };
  }
  const testLen = Math.floor(n / k);
  const folds = [];
  for (let i = 0; i < k; i += 1) {
    const testStart = i * testLen;
    const testEnd = i === k - 1 ? n : (i + 1) * testLen;
    const trainEnd = testStart - embargo - 1;
    if (trainEnd < cfg.min_fold_train) {
      folds.push({ fold: i, skipped: true, reason: "no_train_after_embargo" });
      continue;
    }
    const xTr = x.slice(0, trainEnd + 1);
    const yTr = y.slice(0, trainEnd + 1);
    const xTe = x.slice(testStart, testEnd);
    const yTe = y.slice(testStart, testEnd);
    if (xTe.length < cfg.min_fold_test || xTr.length < cfg.min_fold_train) {
      folds.push({ fold: i, skipped: true, reason: "fold_too_small", train_n: xTr.length, test_n: xTe.length });
      continue;
    }
    const trainIc = icPair(xTr, yTr);
    const testIc = icPair(xTe, yTe);
    folds.push({
      fold: i,
      skipped: false,
      train_n: xTr.length,
      test_n: xTe.length,
      test_index_range: [testStart, testEnd - 1],
      train_ic: trainIc.ic,
      train_rank_ic: trainIc.rank_ic,
      test_ic: testIc.ic,
      test_rank_ic: testIc.rank_ic
    });
  }
  const validTests = folds.filter((f) => !f.skipped && f.test_ic !== null).map((f) => f.test_ic);
  const validRank = folds.filter((f) => !f.skipped && f.test_rank_ic !== null).map((f) => f.test_rank_ic);
  if (!validTests.length) {
    return { usable: false, reason: "no_valid_folds", folds };
  }
  const meanTestIc = round(mean(validTests), 6);
  const stdTestIc = round(std(validTests), 6);
  const meanTestRankIc = validRank.length ? round(mean(validRank), 6) : null;
  const worstFold = folds
    .filter((f) => !f.skipped && f.test_ic !== null)
    .sort((a, b) => Math.abs(a.test_ic) - Math.abs(b.test_ic))[0];

  return {
    usable: true,
    k,
    embargo_rows: embargo,
    forward_horizon: horizon,
    folds,
    mean_test_ic: meanTestIc,
    std_test_ic: stdTestIc,
    mean_test_rank_ic: meanTestRankIc,
    worst_fold_by_abs_ic: worstFold
      ? { fold: worstFold.fold, test_ic: worstFold.test_ic, test_rank_ic: worstFold.test_rank_ic }
      : null,
    winsorized: alignOpts.winsorize
  };
}

module.exports = {
  trainTestIcGap,
  purgedCvIcSummary
};
