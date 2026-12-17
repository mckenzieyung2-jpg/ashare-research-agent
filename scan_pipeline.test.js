const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { runScanPipeline } = require("./scan_pipeline");

describe("scan pipeline parallel", () => {
  it("overlaps fetch and compute (total wall time less than serial sum)", async () => {
    const items = [1, 2, 3, 4];
    const out = await runScanPipeline(
      items,
      {
        fetch: (n) =>
          new Promise((resolve) => {
            setTimeout(() => resolve({ id: n, value: n * 10 }), 30);
          }),
        compute: (bundle) =>
          new Promise((resolve) => {
            setTimeout(() => resolve({ ...bundle, scored: bundle.value + 1 }), 20);
          })
      },
      { fetchConcurrency: 2, computeConcurrency: 2 }
    );
    assert.equal(out.results.length, 4);
    assert.equal(out.results[0].scored, 11);
    assert.equal(out.timing.pipeline, true);
    assert.ok(out.timing.total_ms < out.timing.fetch_ms + out.timing.compute_ms);
    assert.ok(out.timing.overlap_estimated_ms > 0);
  });
});
