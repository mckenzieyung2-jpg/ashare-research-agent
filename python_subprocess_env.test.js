"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  getBlasThreadEnv,
  resolveBlasThreadCount,
  resolveLightgbmThreadCount,
  getPythonSubprocessEnv
} = require("./python_subprocess_env");

test("blas and lightgbm thread env defaults to governed two-thread execution", () => {
  const env = getBlasThreadEnv();
  assert.equal(env.OMP_NUM_THREADS, "2");
  assert.equal(env.OPENBLAS_NUM_THREADS, "2");
  assert.equal(env.ASHARE_BLAS_THREADS, "2");
  assert.equal(env.ASHARE_LIGHTGBM_THREADS, "2");
  assert.equal(resolveBlasThreadCount(), "2");
  assert.equal(resolveLightgbmThreadCount(), "2");
});

test("python subprocess env always carries blas thread caps", () => {
  const env = getPythonSubprocessEnv();
  assert.equal(env.OMP_NUM_THREADS, "2");
  assert.equal(env.ASHARE_LIGHTGBM_THREADS, "2");
});

test("python subprocess env strips API keys but keeps TUSHARE_TOKEN", () => {
  const prevDeepseek = process.env.DEEPSEEK_API_KEY;
  const prevOpenAi = process.env.OPENAI_API_KEY;
  const prevTushare = process.env.TUSHARE_TOKEN;
  process.env.DEEPSEEK_API_KEY = "sk-test-should-not-leak";
  process.env.OPENAI_API_KEY = "sk-openai-should-not-leak";
  process.env.TUSHARE_TOKEN = "keep-tushare";
  try {
    const env = getPythonSubprocessEnv();
    assert.equal(env.DEEPSEEK_API_KEY, undefined);
    assert.equal(env.OPENAI_API_KEY, undefined);
    assert.equal(env.TUSHARE_TOKEN, "keep-tushare");
  } finally {
    if (prevDeepseek === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = prevDeepseek;
    if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevOpenAi;
    if (prevTushare === undefined) delete process.env.TUSHARE_TOKEN;
    else process.env.TUSHARE_TOKEN = prevTushare;
  }
});
