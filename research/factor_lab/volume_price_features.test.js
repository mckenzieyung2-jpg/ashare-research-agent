const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { buildVolumePriceFeatures } = require("./volume_price_features");

function bars(closes, volumes) {
  return closes.map((close, i) => ({ date: `d${i}`, open: close, high: close, low: close, close, volume: volumes[i], volume_usable: true }));
}

describe("qlib-style volume-price features", () => {
  it("matches hand-computed VMA, VSTD and VSUMD", () => {
    const f = buildVolumePriceFeatures(bars([10, 11, 12, 13, 14], [100, 200, 100, 300, 200]), { windows: [3] });
    assert.ok(Math.abs(f.VMA3[4] - 200 / 200) < 1e-9);
    assert.ok(Math.abs(f.VSTD3[4] - 100 / 200) < 1e-9);
    // Volume diffs over the last 3 bars: -100, +200, -100.
    assert.ok(Math.abs(f.VSUMD3[4] - 0) < 1e-9);
    assert.equal(f.VMA3[1], null);
  });

  it("CORR is +1 when price and log volume rise together and CORD tracks co-movement", () => {
    const closes = [10, 10.5, 11, 11.5, 12, 12.5];
    const f = buildVolumePriceFeatures(bars(closes, [100, 150, 220, 330, 500, 750]), { windows: [5] });
    assert.ok(f.CORR5[5] > 0.99);
    const g = buildVolumePriceFeatures(bars([10, 11, 10, 11, 10, 11, 10], [100, 200, 100, 200, 100, 200, 100]), { windows: [5] });
    assert.ok(g.CORD5[6] > 0.99);
  });

  it("is causal and leaves gaps instead of filling unusable volume", () => {
    const closes = Array.from({ length: 30 }, (_, i) => 10 + Math.sin(i));
    const vols = Array.from({ length: 30 }, (_, i) => 1000 + i * 10);
    const full = buildVolumePriceFeatures(bars(closes, vols), { windows: [10] });
    const head = buildVolumePriceFeatures(bars(closes.slice(0, 20), vols.slice(0, 20)), { windows: [10] });
    for (const key of Object.keys(full)) assert.equal(full[key][19], head[key][19]);
    const gapped = bars(closes, vols);
    gapped[25].volume = 0;
    const g = buildVolumePriceFeatures(gapped, { windows: [10] });
    assert.equal(g.VMA10[25], null);
    assert.equal(g.WVMA10[29], null);
  });
});
