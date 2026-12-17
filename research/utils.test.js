const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { rank, spearmanCorr } = require("./utils");

describe("utils.rank average-rank for ties", () => {
  it("[1,1,2,3] → [1.5, 1.5, 3, 4]", () => {
    assert.deepEqual(rank([1, 1, 2, 3]), [1.5, 1.5, 3, 4]);
  });

  it("[5,5,5] → [2, 2, 2]", () => {
    assert.deepEqual(rank([5, 5, 5]), [2, 2, 2]);
  });

  it("[1,2,2,3] → [1, 2.5, 2.5, 4]", () => {
    assert.deepEqual(rank([1, 2, 2, 3]), [1, 2.5, 2.5, 4]);
  });

  it("is deterministic regardless of input order (same multiset)", () => {
    const a = rank([3, 1, 2, 1]);
    const b = rank([1, 1, 2, 3]);
    assert.deepEqual(a.sort((x, y) => x - y), b.sort((x, y) => x - y));
    assert.deepEqual(rank([1, 1, 2, 3]), [1.5, 1.5, 3, 4]);
  });

  it("strictly monotonic series gets sequential ranks", () => {
    assert.deepEqual(rank([10, 20, 30, 40]), [1, 2, 3, 4]);
  });
});

describe("utils.spearmanCorr", () => {
  it("returns 1 for perfectly monotonic paired series", () => {
    const x = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    const y = [2, 4, 6, 8, 10, 12, 14, 16, 18, 20];
    assert.ok(Math.abs(spearmanCorr(x, y) - 1) < 1e-9);
  });
});
