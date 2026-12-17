"use strict";

/**
 * Lightweight runtime resource observer for Bridge heavy tasks.
 * Tracks wall time, CPU time, peak RSS, subprocess spawns, and cache hits.
 */
class ResourceObservatory {
  constructor() {
    this.reset();
  }

  reset() {
    this._wallStartMs = null;
    this._cpuStart = null;
    this._peakRssBytes = 0;
    this._subprocessSpawns = 0;
    this._cacheHits = 0;
    this._cacheMisses = 0;
    this._activeSpans = 0;
    this._completedTasks = 0;
    this._lastTask = null;
  }

  _sampleRss() {
    const rss = Number(process.memoryUsage?.().rss);
    if (Number.isFinite(rss) && rss > this._peakRssBytes) {
      this._peakRssBytes = rss;
    }
    return rss;
  }

  beginSpan(taskName) {
    this._activeSpans += 1;
    this._sampleRss();
    return {
      task: String(taskName || "unknown"),
      wallStartMs: Date.now(),
      cpuStart: process.cpuUsage()
    };
  }

  endSpan(span, extra = {}) {
    if (!span) return null;
    this._activeSpans = Math.max(0, this._activeSpans - 1);
    this._completedTasks += 1;
    this._sampleRss();
    const wallEndMs = Date.now();
    const cpuEnd = process.cpuUsage(span.cpuStart);
    const observation = {
      task: span.task,
      wall_time_ms: wallEndMs - span.wallStartMs,
      cpu_time_ms: (cpuEnd.user + cpuEnd.system) / 1000,
      peak_rss_bytes: this._peakRssBytes,
      subprocess_spawns: this._subprocessSpawns,
      cache_hits: this._cacheHits,
      cache_misses: this._cacheMisses,
      ...extra
    };
    this._lastTask = observation;
    return observation;
  }

  recordSubprocessSpawn(count = 1) {
    this._subprocessSpawns += Math.max(0, Number(count) || 0);
    this._sampleRss();
  }

  recordCacheHit(count = 1) {
    this._cacheHits += Math.max(0, Number(count) || 0);
  }

  recordCacheMiss(count = 1) {
    this._cacheMisses += Math.max(0, Number(count) || 0);
  }

  snapshot() {
    this._sampleRss();
    const cacheTotal = this._cacheHits + this._cacheMisses;
    return {
      schema: "bridge_resource_observatory.v1",
      peak_rss_bytes: this._peakRssBytes,
      subprocess_spawns: this._subprocessSpawns,
      cache_hits: this._cacheHits,
      cache_misses: this._cacheMisses,
      cache_hit_rate: cacheTotal > 0 ? this._cacheHits / cacheTotal : null,
      completed_tasks: this._completedTasks,
      active_spans: this._activeSpans,
      last_task: this._lastTask
    };
  }
}

const globalObservatory = new ResourceObservatory();

function getResourceObservatory() {
  return globalObservatory;
}

function resetResourceObservatory() {
  globalObservatory.reset();
  return globalObservatory;
}

module.exports = {
  ResourceObservatory,
  getResourceObservatory,
  resetResourceObservatory
};
