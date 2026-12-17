"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  resetBridgeRuntime,
  getBridgeRuntimeSnapshot,
  getHeavyTaskQueue,
  getResourceObservatory,
  runHeavySync
} = require("./index");

test("resource observatory tracks wall/cpu time, peak RSS, and cache counters", () => {
  resetBridgeRuntime({ concurrency: 1 });
  const observatory = getResourceObservatory();
  const span = observatory.beginSpan("unit");
  observatory.recordSubprocessSpawn(2);
  observatory.recordCacheHit(3);
  observatory.recordCacheMiss(1);
  const ended = observatory.endSpan(span, { ok: true });
  assert.ok(ended.wall_time_ms >= 0);
  assert.ok(ended.cpu_time_ms >= 0);
  assert.ok(ended.peak_rss_bytes > 0);
  assert.equal(ended.subprocess_spawns, 2);
  assert.equal(ended.cache_hits, 3);
  assert.equal(ended.cache_misses, 1);
  const snapshot = observatory.snapshot();
  assert.equal(snapshot.cache_hit_rate, 0.75);
});

test("heavy task queue serializes synchronous work at concurrency 1", () => {
  resetBridgeRuntime({ concurrency: 1 });
  const order = [];
  runHeavySync("a", () => {
    order.push("a");
    return 1;
  });
  runHeavySync("b", () => {
    order.push("b");
    return 2;
  });
  assert.deepEqual(order, ["a", "b"]);
  const snapshot = getBridgeRuntimeSnapshot();
  assert.equal(snapshot.queue.concurrency, 1);
  assert.equal(snapshot.observatory.completed_tasks, 2);
});

test("heavy task queue allows limited parallel async work", async () => {
  resetBridgeRuntime({ concurrency: 2 });
  const queue = getHeavyTaskQueue();
  let active = 0;
  let peak = 0;
  const task = () =>
    new Promise((resolve) => {
      active += 1;
      peak = Math.max(peak, active);
      setTimeout(() => {
        active -= 1;
        resolve(active);
      }, 20);
    });
  await Promise.all([
    queue.runAsync("t1", task),
    queue.runAsync("t2", task),
    queue.runAsync("t3", task)
  ]);
  assert.ok(peak >= 2);
  assert.equal(queue.getState().active, 0);
});
