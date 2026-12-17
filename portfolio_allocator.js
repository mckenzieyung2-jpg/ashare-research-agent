const config = require("./config.json");
const { lastValid, atr } = require("./indicators");
const { alignCloseReturns, buildMatrix } = require("./correlation");

function round(v, d = 4) {
  if (!Number.isFinite(v)) return null;
  return Number(v.toFixed(d));
}

function normalizeWeights(rows, scoreGetter) {
  const scored = rows.map((row) => ({ row, s: Math.max(0, Number(scoreGetter(row) || 0)) }));
  const total = scored.reduce((a, b) => a + b.s, 0);
  if (total <= 0) {
    const eq = rows.length ? 1 / rows.length : 0;
    return rows.map((row) => ({
      symbol: row.symbol,
      name: row.name,
      sector: row.sector || row.industry || "unknown",
      weight: round(eq, 6),
      score: 0,
      allocation_reason: ["equal_fallback_no_positive_score"]
    }));
  }
  return scored.map((item) => ({
    symbol: item.row.symbol,
    name: item.row.name,
    sector: item.row.sector || item.row.industry || "unknown",
    weight: round(item.s / total, 6),
    score: round(item.s, 6),
    allocation_reason: []
  }));
}

/**
 * Adaptive iterative cap: lock weights at maxWeight, redistribute overflow
 * proportionally to uncapped assets until convergence.
 */
function iterativeCapAllocation(weights, maxWeight, minThreshold, maxIterations = 64) {
  if (!weights.length) return [];

  let rows = weights
    .map((w) => ({
      ...w,
      weight: Math.max(0, Number(w.weight) || 0)
    }))
    .filter((w) => w.weight > 0);

  const initTotal = rows.reduce((a, b) => a + b.weight, 0);
  if (initTotal <= 0) return [];
  rows = rows.map((w) => ({ ...w, weight: w.weight / initTotal }));

  for (let iter = 0; iter < maxIterations; iter += 1) {
    const capped = [];
    const free = [];
    let cappedSum = 0;

    for (const row of rows) {
      if (row.weight < minThreshold) continue;
      if (row.weight >= maxWeight - 1e-10) {
        capped.push({ ...row, weight: maxWeight });
        cappedSum += maxWeight;
      } else {
        free.push({ ...row });
      }
    }

    const budget = 1 - cappedSum;
    if (budget < -1e-8) {
      console.warn(
        `[portfolio_allocator] cap_budget_exceeded: capped_sum=${round(cappedSum, 6)}, max_weight=${maxWeight}`
      );
      break;
    }

    if (free.length === 0) {
      rows = capped;
      if (iter > 0) {
        console.warn(`[portfolio_allocator] iterative_cap_converged: iterations=${iter + 1}, free=0`);
      }
      break;
    }

    const freeSum = free.reduce((a, b) => a + b.weight, 0);
    if (freeSum <= 0) {
      rows = capped;
      break;
    }

    const nextFree = free.map((row) => ({
      ...row,
      weight: (row.weight / freeSum) * budget
    }));
    rows = [...capped, ...nextFree];

    const overflow = nextFree.some((row) => row.weight > maxWeight + 1e-10);
    if (!overflow) {
      if (iter > 0) {
        console.warn(`[portfolio_allocator] iterative_cap_converged: iterations=${iter + 1}`);
      }
      break;
    }

    if (iter === maxIterations - 1) {
      console.warn(`[portfolio_allocator] iterative_cap_max_iterations: limit=${maxIterations}`);
    }
  }

  if (!rows.length) return [];
  const cappedSum = rows.reduce((a, b) => a + b.weight, 0);
  if (cappedSum <= 0) return [];
  if (Math.abs(cappedSum - 1) > 1e-6 && cappedSum < 1) {
    console.warn(
      `[portfolio_allocator] iterative_cap_underinvested: allocated=${round(cappedSum, 6)}, remainder_cash=${round(1 - cappedSum, 6)}`
    );
  }
  return rows.map((w) => ({ ...w, weight: round(w.weight, 6) }));
}

function applySectorCap(weights, maxSectorWeight, maxIterations = 32) {
  if (!weights.length || !Number.isFinite(maxSectorWeight) || maxSectorWeight >= 1) return weights;
  let rows = weights.map((w) => ({ ...w }));
  for (let iter = 0; iter < maxIterations; iter += 1) {
    const bySector = new Map();
    for (const row of rows) {
      const key = row.sector || "unknown";
      bySector.set(key, (bySector.get(key) || 0) + row.weight);
    }
    let adjusted = false;
    for (const [sector, sum] of bySector.entries()) {
      if (sum <= maxSectorWeight + 1e-10) continue;
      const scale = maxSectorWeight / sum;
      for (const row of rows) {
        if ((row.sector || "unknown") === sector) {
          row.weight *= scale;
          row.allocation_reason = [...(row.allocation_reason || []), `sector_cap:${sector}`];
        }
      }
      adjusted = true;
    }
    if (!adjusted) break;
    const total = rows.reduce((a, b) => a + b.weight, 0);
    if (total <= 0) return [];
    rows = rows.map((w) => ({ ...w, weight: w.weight / total }));
  }
  return rows;
}

function buildBarsBySymbol(rows) {
  const barsBySymbol = {};
  for (const row of rows) {
    if (Array.isArray(row._bars) && row._bars.length >= 20) {
      barsBySymbol[row.symbol] = row._bars;
    }
  }
  return barsBySymbol;
}

function applyCorrelationPenalty(weights, rows, options = {}) {
  const threshold = Number(options.correlation_penalty_threshold ?? 0.65);
  const strength = Number(options.correlation_penalty_strength ?? 0.35);
  const barsBySymbol = options.barsBySymbol || buildBarsBySymbol(rows);
  const symbols = weights.map((w) => w.symbol).filter((s) => barsBySymbol[s]);
  if (symbols.length < 2) return weights;

  const { dates, returns } = alignCloseReturns(barsBySymbol);
  if (!dates.length) return weights;
  const matrix = buildMatrix(symbols, returns);
  const next = weights.map((w) => ({ ...w, allocation_reason: [...(w.allocation_reason || [])] }));

  for (let i = 0; i < symbols.length; i += 1) {
    for (let j = i + 1; j < symbols.length; j += 1) {
      const a = symbols[i];
      const b = symbols[j];
      const rho = Math.abs(Number(matrix[a]?.[b]?.pearson ?? 0));
      if (rho <= threshold) continue;
      const wa = next.find((w) => w.symbol === a);
      const wb = next.find((w) => w.symbol === b);
      if (!wa || !wb) continue;
      const penalty = 1 - strength * Math.min(1, (rho - threshold) / (1 - threshold));
      if (wa.score <= wb.score) {
        wa.weight *= penalty;
        wa.allocation_reason.push(`correlation_penalty_vs_${b}:${round(rho, 3)}`);
      } else {
        wb.weight *= penalty;
        wb.allocation_reason.push(`correlation_penalty_vs_${a}:${round(rho, 3)}`);
      }
    }
  }

  const total = next.reduce((acc, w) => acc + w.weight, 0);
  if (total <= 0) return weights;
  return next.map((w) => ({ ...w, weight: round(w.weight / total, 6) }));
}

function applyAtrRiskBudget(weights, rows, atrRiskBudget) {
  if (!Number.isFinite(atrRiskBudget) || atrRiskBudget <= 0) return weights;
  const enriched = weights.map((w) => {
    const row = rows.find((r) => r.symbol === w.symbol) || {};
    const atrPct = resolveRowAtrPct(row);
    return { ...w, atr_pct: atrPct, allocation_reason: [...(w.allocation_reason || [])] };
  });
  const risk = enriched.reduce(
    (acc, w) => acc + w.weight * (Number.isFinite(w.atr_pct) ? w.atr_pct : 0.03),
    0
  );
  if (risk <= atrRiskBudget + 1e-8) return enriched;
  const scale = atrRiskBudget / risk;
  return enriched.map((w) => ({
    ...w,
    weight: round(w.weight * scale, 6),
    allocation_reason: [...w.allocation_reason, `atr_risk_budget_scale:${round(scale, 4)}`]
  }));
}

function resolveRowAtrPct(row) {
  const ind = row.indicators || {};
  if (Number.isFinite(ind.atr_pct) && ind.atr_pct > 0) return ind.atr_pct;
  if (Number.isFinite(ind.atr) && Number.isFinite(ind.close) && ind.close > 0) {
    return Math.max(ind.atr / ind.close, 0.003);
  }
  const bars = row._bars;
  if (Array.isArray(bars) && bars.length >= 14) {
    const close = bars[bars.length - 1]?.close;
    const atrVal = lastValid(atr(bars, 14));
    if (Number.isFinite(atrVal) && Number.isFinite(close) && close > 0) {
      return Math.max(atrVal / close, 0.003);
    }
  }
  const vol = Number(ind.volatility);
  if (Number.isFinite(vol) && vol > 0) return vol;
  return null;
}

function inverseVolScore(row) {
  const atrPct = resolveRowAtrPct(row);
  if (!Number.isFinite(atrPct) || atrPct <= 0) return 0;
  return 1 / atrPct;
}

function computeInverseVolWeights(rows) {
  return normalizeWeights(rows, (row) => inverseVolScore(row));
}

function computeRiskParityLite(rows) {
  return normalizeWeights(rows, (row) => {
    const quality = Number(row.data_quality?.score || row.data_quality_score || 70);
    const iv = inverseVolScore(row);
    return iv * (quality / 100);
  });
}

function computeEqualWeight(rows) {
  return normalizeWeights(rows, () => 1);
}

function annotateBaseReasons(weights, mode) {
  return weights.map((w) => ({
    ...w,
    allocation_reason:
      w.allocation_reason && w.allocation_reason.length
        ? w.allocation_reason
        : [`base_mode:${mode}`, `inverse_vol_score:${round(w.score, 4)}`]
  }));
}

function allocatePortfolio(candidates = [], options = {}) {
  const cfg = config.portfolio_allocator || {};
  const mode = options.mode || cfg.mode || "inverse_vol";
  const maxWeight = Number(options.max_weight_per_asset || cfg.max_weight_per_asset || 0.25);
  const minThreshold = Number(options.min_weight_threshold || cfg.min_weight_threshold || 0.02);
  const maxSymbols = Number(options.max_symbols || cfg.max_symbols || 8);
  const maxSectorWeight = Number(options.max_sector_weight || cfg.max_sector_weight || 0.35);
  const atrRiskBudget = Number(options.atr_risk_budget || cfg.atr_risk_budget || 0.12);
  const corrThreshold = Number(options.correlation_penalty_threshold || cfg.correlation_penalty_threshold || 0.65);
  const corrStrength = Number(options.correlation_penalty_strength || cfg.correlation_penalty_strength || 0.35);

  const rows = (candidates || []).filter(Boolean).slice(0, maxSymbols);
  let rawWeights;
  if (mode === "equal_weight") rawWeights = computeEqualWeight(rows);
  else if (mode === "risk_parity_lite") rawWeights = computeRiskParityLite(rows);
  else rawWeights = computeInverseVolWeights(rows);

  rawWeights = annotateBaseReasons(rawWeights, mode);
  rawWeights = applyCorrelationPenalty(rawWeights, rows, {
    correlation_penalty_threshold: corrThreshold,
    correlation_penalty_strength: corrStrength,
    barsBySymbol: options.barsBySymbol
  });

  let finalWeights = iterativeCapAllocation(rawWeights, maxWeight, minThreshold);
  finalWeights = applySectorCap(finalWeights, maxSectorWeight);
  finalWeights = applyAtrRiskBudget(finalWeights, rows, atrRiskBudget);

  const allocatedWeightSum = finalWeights.reduce((acc, w) => acc + w.weight, 0);
  const hhi = finalWeights.reduce((acc, w) => acc + w.weight * w.weight, 0);
  const concentrationWarning = hhi > 0.22;
  const portfolioRisk = concentrationWarning ? "elevated" : hhi > 0.16 ? "moderate" : "balanced";
  const portfolioAtrRisk = finalWeights.reduce((acc, w) => {
    const row = rows.find((r) => r.symbol === w.symbol);
    const atrPct = resolveRowAtrPct(row || {});
    return acc + w.weight * (Number.isFinite(atrPct) ? atrPct : 0.03);
  }, 0);

  return {
    allocation_mode: mode,
    max_weight_per_asset: maxWeight,
    max_sector_weight: maxSectorWeight,
    max_symbols: maxSymbols,
    min_weight_threshold: minThreshold,
    atr_risk_budget: atrRiskBudget,
    correlation_penalty_threshold: corrThreshold,
    weights: finalWeights,
    allocation_reason: finalWeights.map((w) => ({
      symbol: w.symbol,
      reasons: w.allocation_reason || []
    })),
    allocation_summary: {
      symbol_count: finalWeights.length,
      portfolio_atr_risk: round(portfolioAtrRisk, 6),
      atr_budget_utilization: round(portfolioAtrRisk / atrRiskBudget, 4)
    },
    allocated_weight_sum: round(allocatedWeightSum, 6),
    remainder_cash_weight: round(Math.max(0, 1 - allocatedWeightSum), 6),
    portfolio_risk: {
      hhi: round(hhi, 6),
      level: portfolioRisk
    },
    concentration_warning: concentrationWarning
  };
}

module.exports = {
  allocatePortfolio,
  iterativeCapAllocation,
  resolveRowAtrPct,
  applySectorCap,
  applyCorrelationPenalty,
  applyAtrRiskBudget
};
