"use strict";

const { spawnSync } = require("child_process");
const { getPythonSubprocessEnv } = require("../../python_subprocess_env");
const {
  getResourceObservatory,
  resetResourceObservatory
} = require("./resource_observatory");
const {
  getHeavyTaskQueue,
  resetHeavyTaskQueue,
  resolveHeavyTaskConcurrency
} = require("./heavy_task_queue");

function resetBridgeRuntime(options = {}) {
  resetResourceObservatory();
  resetHeavyTaskQueue(options.concurrency);
  return getBridgeRuntimeSnapshot();
}

function getBridgeRuntimeSnapshot() {
  return {
    schema: "bridge_runtime.v1",
    queue: getHeavyTaskQueue().getState(),
    observatory: getResourceObservatory().snapshot()
  };
}

/**
 * Run a synchronous heavy task through the global queue with observation.
 */
function runHeavySync(taskName, fn) {
  const queue = getHeavyTaskQueue();
  return queue.runSync(taskName, fn);
}

/**
 * Run a synchronous Python heavy task through the global queue with observation.
 */
function runPythonHeavySync(taskName, fn) {
  const observatory = getResourceObservatory();
  const { result, observation } = runHeavySync(taskName, () => {
    observatory.recordSubprocessSpawn(1);
    return fn();
  });
  return { output: result, bridge_runtime: observation };
}

function spawnPythonHeavySync(taskName, pythonCommand, scriptPath, payload, spawnOptions = {}) {
  const { output, bridge_runtime } = runPythonHeavySync(taskName, () => {
    const input = typeof payload === "string" ? payload : JSON.stringify(payload);
    const timeoutMs = Math.max(1000, Number(spawnOptions.timeout_ms ?? spawnOptions.timeout ?? 180000));
    const result = spawnSync(pythonCommand, [scriptPath], {
      input,
      encoding: "utf8",
      maxBuffer: spawnOptions.maxBuffer || 32 * 1024 * 1024,
      timeout: timeoutMs,
      env: spawnOptions.env || getPythonSubprocessEnv(spawnOptions.pythonEnv || {}),
      ...spawnOptions.spawn
    });
    if (result.error) {
      return { ok: false, error: result.error.message || String(result.error) };
    }
    if (result.status !== 0) {
      return {
        ok: false,
        error: String(result.stderr || `python exit ${result.status}`).trim()
      };
    }
    try {
      const line = String(result.stdout || "")
        .trim()
        .split("\n")
        .filter(Boolean)
        .pop();
      return line ? JSON.parse(line) : { ok: false, error: "empty python output" };
    } catch (error) {
      return { ok: false, error: `parse failed: ${error.message}` };
    }
  });
  return { ...output, bridge_runtime };
}

module.exports = {
  getResourceObservatory,
  resetResourceObservatory,
  getHeavyTaskQueue,
  resetHeavyTaskQueue,
  resolveHeavyTaskConcurrency,
  resetBridgeRuntime,
  getBridgeRuntimeSnapshot,
  runHeavySync,
  runPythonHeavySync,
  spawnPythonHeavySync
};
