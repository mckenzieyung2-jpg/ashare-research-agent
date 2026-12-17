/**
 * feature_correlation: pairwise Pearson correlation for aligned factor columns.
 */
const { mean, round } = require("../utils");

function columnCorr(a, b) {
  const pairs = [];
  for (let i = 0; i < a.length; i += 1) {
    if (Number.isFinite(a[i]) && Number.isFinite(b[i])) pairs.push({ x: a[i], y: b[i] });
  }
  if (pairs.length < 10) return null;
  const xs = pairs.map((p) => p.x);
  const ys = pairs.map((p) => p.y);
  const mx = mean(xs);
  const my = mean(ys);
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < pairs.length; i += 1) {
    const xa = xs[i] - mx;
    const yb = ys[i] - my;
    num += xa * yb;
    dx += xa * xa;
    dy += yb * yb;
  }
  if (dx <= 0 || dy <= 0) return null;
  return num / Math.sqrt(dx * dy);
}

/**
 * @param {Record<string, number[]>} matrix — same length arrays; nulls skipped pairwise.
 * @returns { names: string[], matrix: number[][], high_pairs: Array<{a,b,r}> }
 */
function correlationMatrix(matrix, options = {}) {
  const threshold = Number(options.high_correlation_threshold || 0.65);
  const names = Object.keys(matrix || {}).filter((k) => Array.isArray(matrix[k]));
  if (!names.length) {
    return { names: [], matrix: [], high_pairs: [], n_effective: 0 };
  }
  const n = Math.max(...names.map((k) => matrix[k].length));
  const grid = names.map(() => names.map(() => null));
  const high_pairs = [];
  for (let i = 0; i < names.length; i += 1) {
    for (let j = i; j < names.length; j += 1) {
      const r = columnCorr(matrix[names[i]], matrix[names[j]]);
      const rr = r === null ? null : round(r, 4);
      grid[i][j] = rr;
      grid[j][i] = rr;
      if (i !== j && rr !== null && Math.abs(rr) >= threshold) {
        high_pairs.push({ a: names[i], b: names[j], r: rr });
      }
    }
  }
  high_pairs.sort((a, b) => Math.abs(b.r) - Math.abs(a.r));
  return {
    names,
    matrix: grid,
    high_pairs,
    n_bars: n
  };
}

module.exports = {
  correlationMatrix,
  columnCorr
};
