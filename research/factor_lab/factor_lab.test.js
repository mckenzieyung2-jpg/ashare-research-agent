/**
 * factor_lab equivalence + contract tests (node --test).
 * Reference paths are naive O(N^2) or slice-based; production uses O(N).
 */
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { computeIndicators } = require("../../scanner_indicators");
const factorLab = require("./index");

const TOL = 1e-9;

function makeSyntheticBars(n = 120) {
  const bars = [];
  for (let i = 0; i < n; i += 1) {
    const close = 10 + i * 0.05 + Math.sin(i / 7) * 0.35;
    bars.push({
      date: `2026-01-${String((i % 28) + 1).padStart(2, "0")}`,
      open: close - 0.1,
      high: close + 0.2,
      low: close - 0.2,
      close,
      volume: 800000 + (i % 23) * 12000 + Math.floor(Math.sin(i) * 5000)
    });
  }
  return bars;
}

function emaNaive(values, period) {
  const k = 2 / (period + 1);
  let prev = values[0];
  const out = [];
  for (let i = 0; i < values.length; i += 1) {
    prev = i === 0 ? values[i] : values[i] * k + prev * (1 - k);
    out.push(prev);
  }
  return out;
}

function assertSeriesAligned(actual, expected, label, tol = TOL) {
  assert.equal(actual.length, expected.length, `${label}: length`);
  for (let i = 0; i < actual.length; i += 1) {
    const a = actual[i];
    const e = expected[i];
    if (a == null && e == null) continue;
    if (a == null || e == null) {
      assert.fail(`${label}[${i}]: null mismatch actual=${a} expected=${e}`);
    }
    assert.ok(Math.abs(a - e) <= tol, `${label}[${i}]: ${a} vs ${e}`);
  }
}

function refVolumeSurpriseFactor(bars) {
  const vols = bars.map((b) => b.volume || 0);
  return vols.map((v, i) => {
    if (i < 20) return null;
    const slice = vols.slice(i - 20, i);
    const mean = slice.reduce((a, b) => a + b, 0) / slice.length;
    return mean > 0 ? v / mean : null;
  });
}

function refBuildMtfStyleFactorInput(bars) {
  const closes = bars.map((b) => b.close);
  return closes.map((_, idx) => {
    if (idx < 20) return null;
    const slice = closes.slice(0, idx + 1);
    const e5 = emaNaive(slice, 5)[slice.length - 1];
    const e20 = emaNaive(slice, 20)[slice.length - 1];
    const mom =
      slice.length > 5 ? (slice[slice.length - 1] - slice[slice.length - 6]) / slice[slice.length - 6] : 0;
    return ((e5 - e20) / Math.max(Math.abs(e20), 1e-6)) * 5 + mom * 20;
  });
}

function refBuildScannerStyleTechnicalFactorInput(bars) {
  return bars.map((_, idx) => {
    if (idx < 20) return null;
    const sub = bars.slice(0, idx + 1);
    const ind = computeIndicators(sub);
    return (
      ind.volume_ratio * 0.3 +
      ind.recent_return_5d * 20 +
      ((ind.ema20 - ind.ema60) / Math.max(Math.abs(ind.ema60), 1e-6)) * 5
    );
  });
}

function refLowVolatilityScoreFactor(bars) {
  const closes = bars.map((b) => b.close);
  const rets = [];
  for (let i = 1; i < closes.length; i += 1) {
    rets.push(closes[i - 1] > 0 ? (closes[i] - closes[i - 1]) / closes[i - 1] : 0);
  }
  return closes.map((_, i) => {
    if (i < 21) return null;
    const slice = rets.slice(i - 20, i);
    const m = slice.reduce((a, b) => a + b, 0) / slice.length;
    const v = Math.sqrt(slice.reduce((acc, x) => acc + (x - m) ** 2, 0) / slice.length);
    if (!Number.isFinite(v) || v < 1e-8) return null;
    return -v;
  });
}

describe("factor_lab O(N) equivalence", () => {
  const bars = makeSyntheticBars(160);

  it("volumeSurpriseFactor matches 20d causal window reference", () => {
    assertSeriesAligned(factorLab.volumeSurpriseFactor(bars), refVolumeSurpriseFactor(bars), "volumeSurprise");
  });

  it("buildMtfStyleFactorInput matches slice-EMA reference", () => {
    assertSeriesAligned(
      factorLab.buildMtfStyleFactorInput(bars),
      refBuildMtfStyleFactorInput(bars),
      "mtfFactor",
      1e-8
    );
  });

  it("buildScannerStyleTechnicalFactorInput matches computeIndicators slice reference", () => {
    const shortBars = makeSyntheticBars(80);
    assertSeriesAligned(
      factorLab.buildScannerStyleTechnicalFactorInput(shortBars),
      refBuildScannerStyleTechnicalFactorInput(shortBars),
      "scannerTechnical",
      1e-8
    );
  });

  it("lowVolatilityScoreFactor matches rolling 20d return std reference", () => {
    assertSeriesAligned(
      factorLab.lowVolatilityScoreFactor(bars),
      refLowVolatilityScoreFactor(bars),
      "lowVol",
      1e-10
    );
  });

  it("momentumOverVolFactor composes mom5 and lowVol consistently", () => {
    const mom = factorLab.momentumOverVolFactor(bars);
    const lv = factorLab.lowVolatilityScoreFactor(bars);
    const closes = bars.map((b) => b.close);
    for (let i = 0; i < bars.length; i += 1) {
      if (i < 21) {
        assert.equal(mom[i], null);
        continue;
      }
      const c0 = closes[i - 5];
      const a = c0 > 0 ? (closes[i] - c0) / c0 : null;
      const b = lv[i];
      if (!Number.isFinite(a) || !Number.isFinite(b) || Math.abs(b) < 1e-9) {
        assert.equal(mom[i], null);
      } else {
        assert.ok(Math.abs(mom[i] - a / Math.abs(b)) <= TOL);
      }
    }
  });
});

describe("factor_lab contracts", () => {
  const bars = makeSyntheticBars(100);

  it("momentumFactor20 returns finite values once EMA20 is defined", () => {
    const out = factorLab.momentumFactor20(bars);
    assert.equal(out.length, bars.length);
    assert.ok(Number.isFinite(out[out.length - 1]));
    const finiteCount = out.filter((v) => v != null && Number.isFinite(v)).length;
    assert.ok(finiteCount >= bars.length - 25);
  });

  it("reversalFactor5d bounds magnitude to 0.25", () => {
    const out = factorLab.reversalFactor5d(bars);
    for (const v of out) {
      if (v == null) continue;
      assert.ok(v <= 0.25 && v >= -0.25);
    }
  });

  it("icByHorizons returns aligned IC rows", () => {
    const factor = factorLab.buildScannerStyleFactorInput(bars);
    const rows = factorLab.icByHorizons(bars, factor, [1, 5]);
    assert.equal(rows.length, 2);
    assert.ok(rows[0].n >= 15);
    assert.ok(Number.isFinite(rows[0].ic));
    assert.ok(Number.isFinite(rows[0].rank_ic));
  });

  it("evaluateFactor returns usable diagnostics on synthetic series", () => {
    const factor = factorLab.buildMtfStyleFactorInput(bars);
    const diag = factorLab.evaluateFactor(bars, factor, { min_samples: 20 });
    assert.equal(diag.usable, true);
    assert.ok(Number.isFinite(diag.ic));
    assert.ok(["weak", "good", "strong"].includes(diag.factor_health));
  });
});

describe("factor_lab performance guard", () => {
  it("core builders finish 2000 bars within budget", () => {
    const bars = makeSyntheticBars(2000);
    const budgetMs = 250;
    const fns = [
      () => factorLab.buildMtfStyleFactorInput(bars),
      () => factorLab.buildScannerStyleTechnicalFactorInput(bars),
      () => factorLab.volumeSurpriseFactor(bars),
      () => factorLab.lowVolatilityScoreFactor(bars),
      () => factorLab.momentumOverVolFactor(bars)
    ];
    for (const fn of fns) {
      const t0 = Date.now();
      fn();
      const elapsed = Date.now() - t0;
      assert.ok(elapsed < budgetMs, `expected < ${budgetMs}ms, got ${elapsed}ms`);
    }
  });
});
