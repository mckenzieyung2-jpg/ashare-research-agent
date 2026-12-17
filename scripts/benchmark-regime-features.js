#!/usr/bin/env node
"use strict";

const { performance } = require("node:perf_hooks");
const {
  buildRegimeProbSeries,
  buildRegimeProbSeriesLegacy,
  createRegimeFeatureCache
} = require("../research/ml_feature_builder");

function deterministicBars(length) {
  let price = 10;
  return Array.from({ length }, (_, index) => {
    price *=
      1 +
      0.0004 +
      Math.sin(index / 17) * 0.006 +
      Math.cos(index / 43) * 0.003;
    return {
      date: new Date(Date.UTC(2020, 0, 1 + index)).toISOString().slice(0, 10),
      close: price
    };
  });
}

function measure(fn, iterations) {
  const samples = [];
  for (let index = 0; index < iterations; index += 1) {
    const started = performance.now();
    fn();
    samples.push(performance.now() - started);
  }
  samples.sort((a, b) => a - b);
  return {
    iterations,
    median_ms: samples[Math.floor(samples.length / 2)],
    min_ms: samples[0],
    max_ms: samples.at(-1)
  };
}

function main() {
  const length = Math.max(100, Number(process.argv[2] || 1000));
  const iterations = Math.max(3, Number(process.argv[3] || 15));
  const bars = deterministicBars(length);
  buildRegimeProbSeriesLegacy(bars, 60);
  buildRegimeProbSeries(bars, 60);
  const legacy = measure(
    () => buildRegimeProbSeriesLegacy(bars, 60),
    iterations
  );
  const optimized = measure(
    () => buildRegimeProbSeries(bars, 60),
    iterations
  );
  const cache = createRegimeFeatureCache();
  buildRegimeProbSeries(bars, 60, cache);
  const cached = measure(
    () => buildRegimeProbSeries(bars, 60, cache),
    iterations
  );
  process.stdout.write(
    `${JSON.stringify(
      {
        bars: length,
        legacy,
        optimized,
        cached,
        speedup_uncached:
          legacy.median_ms / Math.max(optimized.median_ms, Number.EPSILON),
        speedup_cached:
          legacy.median_ms / Math.max(cached.median_ms, Number.EPSILON)
      },
      null,
      2
    )}\n`
  );
}

main();
