"use strict";

const config = require("../../config.json");
const { getResourceObservatory } = require("./resource_observatory");

function resolveHeavyTaskConcurrency() {
  const bridge = config.bridge_runtime || {};
  const ml = config.ml_alpha || {};
  const raw = bridge.heavy_task_concurrency ?? ml.heavy_task_concurrency ?? 1;
  return Math.max(1, Math.floor(Number(raw) || 1));
}

class HeavyTaskQueue {
  constructor(concurrency = 1) {
    this.concurrency = Math.max(1, Math.floor(Number(concurrency) || 1));
    this._pending = [];
    this._active = 0;
    this._syncChain = Promise.resolve();
    this._observatory = getResourceObservatory();
  }

  getState() {
    return {
      concurrency: this.concurrency,
      active: this._active,
      pending: this._pending.length
    };
  }

  _drain() {
    while (this._active < this.concurrency && this._pending.length > 0) {
      const entry = this._pending.shift();
      this._active += 1;
      Promise.resolve()
        .then(() => entry.fn())
        .then(entry.resolve, entry.reject)
        .finally(() => {
          this._active -= 1;
          this._drain();
        });
    }
  }

  runAsync(taskName, fn) {
    const observatory = this._observatory;
    return new Promise((resolve, reject) => {
      this._pending.push({
        fn: async () => {
          const span = observatory.beginSpan(taskName);
          try {
            const result = await fn();
            observatory.endSpan(span, { ok: true });
            return result;
          } catch (error) {
            observatory.endSpan(span, { ok: false, error: error?.message || String(error) });
            throw error;
          }
        },
        resolve,
        reject
      });
      this._drain();
    });
  }

  /**
   * Serialize synchronous heavy work (e.g. spawnSync Python runners).
   * Returns { result, observation }.
   */
  runSync(taskName, fn) {
    const observatory = this._observatory;
    const run = () => {
      const span = observatory.beginSpan(taskName);
      let result;
      let thrown;
      try {
        result = fn();
      } catch (error) {
        thrown = error;
      }
      const observation = observatory.endSpan(span, {
        ok: !thrown,
        error: thrown ? thrown.message || String(thrown) : null
      });
      if (thrown) throw thrown;
      return { result, observation };
    };

    const previous = this._syncChain;
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    this._syncChain = previous.then(() => gate);
    try {
      return run();
    } finally {
      release();
    }
  }
}

let globalQueue = null;

function getHeavyTaskQueue() {
  if (!globalQueue) {
    globalQueue = new HeavyTaskQueue(resolveHeavyTaskConcurrency());
  }
  return globalQueue;
}

function resetHeavyTaskQueue(concurrency) {
  globalQueue = new HeavyTaskQueue(
    concurrency == null ? resolveHeavyTaskConcurrency() : concurrency
  );
  return globalQueue;
}

module.exports = {
  HeavyTaskQueue,
  resolveHeavyTaskConcurrency,
  getHeavyTaskQueue,
  resetHeavyTaskQueue
};
