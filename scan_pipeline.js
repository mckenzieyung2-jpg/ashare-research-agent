/**
 * Pipelined scan workers: fetch and compute overlap (compute starts as each fetch completes).
 */

function createLimit(concurrency) {
  const max = Math.max(1, Number(concurrency) || 1);
  let active = 0;
  const queue = [];
  const pump = () => {
    while (active < max && queue.length) {
      active += 1;
      const job = queue.shift();
      Promise.resolve()
        .then(job.fn)
        .then(job.resolve, job.reject)
        .finally(() => {
          active -= 1;
          pump();
        });
    }
  };
  return (fn) =>
    new Promise((resolve, reject) => {
      queue.push({ fn, resolve, reject });
      pump();
    });
}

/**
 * @param {Array} items
 * @param {{ fetch: Function, compute: Function }} handlers
 * @param {{ fetchConcurrency?: number, computeConcurrency?: number }} options
 */
async function runScanPipeline(items, handlers, options = {}) {
  const list = Array.isArray(items) ? items : [];
  const fetchConc = Math.max(1, Number(options.fetchConcurrency || 8));
  const computeConc = Math.max(1, Number(options.computeConcurrency || 6));
  const limitFetch = createLimit(fetchConc);
  const limitCompute = createLimit(computeConc);
  const t0 = Date.now();
  let fetchMs = 0;
  let computeMs = 0;

  if (!list.length) {
    return {
      results: [],
      bundles: [],
      timing: {
        total_ms: 0,
        fetch_ms: 0,
        compute_ms: 0,
        items: 0,
        fetch_concurrency: fetchConc,
        compute_concurrency: computeConc,
        pipeline: true
      }
    };
  }

  const results = new Array(list.length);
  const bundles = new Array(list.length);
  const computeTasks = [];

  await Promise.all(
    list.map((item, idx) =>
      limitFetch(async () => {
        const f0 = Date.now();
        const bundle = await handlers.fetch(item);
        fetchMs += Date.now() - f0;
        bundles[idx] = bundle;
        computeTasks.push(
          limitCompute(async () => {
            const c0 = Date.now();
            results[idx] = await handlers.compute(bundle);
            computeMs += Date.now() - c0;
          })
        );
        return bundle;
      })
    )
  );

  await Promise.all(computeTasks);

  const totalMs = Date.now() - t0;
  return {
    results,
    bundles,
    timing: {
      total_ms: totalMs,
      fetch_ms: fetchMs,
      compute_ms: computeMs,
      items: list.length,
      fetch_concurrency: fetchConc,
      compute_concurrency: computeConc,
      pipeline: true,
      overlap_estimated_ms: Math.max(0, fetchMs + computeMs - totalMs)
    }
  };
}

module.exports = {
  createLimit,
  runScanPipeline
};
