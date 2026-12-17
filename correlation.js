const { resolveSymbolBarsForRange } = require("./data_provider");
const { corr, spearmanCorr } = require("./research/utils");
const config = require("./config.json");

/**
 * Compute single-day returns on each symbol's own contiguous bar sequence.
 * Return at date D is (close[D] - close[prev]) / close[prev] on that symbol's calendar.
 */
function computeDailyReturnsByDate(bars) {
  const sorted = (bars || [])
    .slice()
    .sort((a, b) => String(a.date).localeCompare(String(b.date)));
  const byDate = new Map();
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = sorted[i - 1];
    const cur = sorted[i];
    const c0 = prev.close;
    const c1 = cur.close;
    if (!Number.isFinite(c0) || !Number.isFinite(c1) || c0 <= 0) continue;
    const dateKey = String(cur.date).slice(0, 10);
    byDate.set(dateKey, (c1 - c0) / c0);
  }
  return byDate;
}

function alignCloseReturns(barsBySymbol) {
  const symbols = Object.keys(barsBySymbol);
  if (symbols.length < 2) return { dates: [], returns: {} };

  const returnMaps = {};
  for (const sym of symbols) {
    returnMaps[sym] = computeDailyReturnsByDate(barsBySymbol[sym]);
  }

  let commonDates = null;
  for (const sym of symbols) {
    const dateSet = new Set(returnMaps[sym].keys());
    if (commonDates === null) {
      commonDates = dateSet;
    } else {
      commonDates = new Set([...commonDates].filter((d) => dateSet.has(d)));
    }
  }

  const dates = [...(commonDates || [])].sort();
  if (dates.length < 5) {
    console.warn(
      `[correlation] alignCloseReturns: insufficient aligned single-day return dates (${dates.length}) after per-symbol computation`
    );
    return { dates: [], returns: {} };
  }

  const returns = {};
  for (const sym of symbols) {
    returns[sym] = dates.map((d) => returnMaps[sym].get(d));
  }
  return { dates, returns };
}

function buildMatrix(symbols, returns) {
  const matrix = {};
  for (const a of symbols) {
    matrix[a] = {};
    for (const b of symbols) {
      if (a === b) {
        matrix[a][b] = { pearson: 1, spearman: 1 };
      } else {
        matrix[a][b] = {
          pearson: Number(corr(returns[a], returns[b]).toFixed(4)),
          spearman: Number(spearmanCorr(returns[a], returns[b]).toFixed(4))
        };
      }
    }
  }
  return matrix;
}

function findCandidatePairs(symbols, matrix, options = {}) {
  const lowThreshold = Number(options.low_corr_threshold ?? 0.3);
  const negThreshold = Number(options.negative_corr_threshold ?? -0.2);
  const pairs = [];
  for (let i = 0; i < symbols.length; i += 1) {
    for (let j = i + 1; j < symbols.length; j += 1) {
      const a = symbols[i];
      const b = symbols[j];
      const cell = matrix[a][b];
      if (!cell) continue;
      let tag = null;
      if (cell.pearson <= negThreshold) tag = "negative";
      else if (Math.abs(cell.pearson) <= lowThreshold) tag = "low";
      if (tag) {
        pairs.push({ symbol_a: a, symbol_b: b, pearson: cell.pearson, spearman: cell.spearman, tag });
      }
    }
  }
  return pairs.sort((x, y) => Math.abs(x.pearson) - Math.abs(y.pearson));
}

function computeCorrelationMatrix(symbolsInput, days = 120, options = {}) {
  const tool = "correlation_matrix";
  const symbols = [...new Set(symbolsInput.map((s) => String(s).trim()).filter(Boolean))];
  if (symbols.length < 2) {
    return {
      ok: false,
      tool,
      data: null,
      error: "At least two symbols required",
      metadata: { symbol_count: symbols.length }
    };
  }

  const lookbackDays = Number(days) || 120;
  const end = new Date();
  const start = new Date(end);
  start.setDate(start.getDate() - lookbackDays - 30);
  const startDate = start.toISOString().slice(0, 10);
  const endDate = end.toISOString().slice(0, 10);

  const barsBySymbol = {};
  const sources = {};
  for (const sym of symbols) {
    try {
      const { source, bars } = resolveSymbolBarsForRange(sym, startDate, endDate, { useCase: "backtest" });
      barsBySymbol[sym] = bars.slice(-lookbackDays - 1);
      sources[sym] = source;
    } catch (e) {
      return {
        ok: false,
        tool,
        data: null,
        error: `Failed to load bars for ${sym}: ${e.message}`,
        metadata: { symbols, days: lookbackDays }
      };
    }
  }

  const { dates, returns } = alignCloseReturns(barsBySymbol);
  if (!dates.length || symbols.some((s) => !returns[s] || returns[s].length < 5)) {
    return {
      ok: false,
      tool,
      data: null,
      error: "Insufficient overlapping bars for correlation",
      metadata: { symbols, aligned_days: dates.length }
    };
  }

  const matrix = buildMatrix(symbols, returns);
  const candidate_pairs = findCandidatePairs(symbols, matrix, options);

  return {
    ok: true,
    tool,
    data: {
      symbols,
      days: lookbackDays,
      aligned_observations: returns[symbols[0]].length,
      date_range: { start: dates[0], end: dates[dates.length - 1] },
      sources,
      matrix,
      candidate_pairs,
      default_symbols: config.default_symbols
    },
    error: null,
    metadata: {
      simulation_only: true,
      note: "BACKTEST / RESEARCH ONLY — price correlation for pairs research, not auto-trading"
    }
  };
}

module.exports = {
  computeCorrelationMatrix,
  alignCloseReturns,
  computeDailyReturnsByDate,
  buildMatrix,
  findCandidatePairs
};
