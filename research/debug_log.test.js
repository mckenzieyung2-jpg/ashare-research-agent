const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");

function loadDebugLog() {
  delete require.cache[require.resolve("./debug_log")];
  return require("./debug_log");
}

describe("debug_log", () => {
  let origDebug;
  let origUrl;
  let origFetch;
  let fetchCalls;

  beforeEach(() => {
    origDebug = process.env.DEBUG_ALPHA_RESEARCH;
    origUrl = process.env.ALPHA_RESEARCH_DEBUG_URL;
    fetchCalls = [];
    origFetch = global.fetch;
    global.fetch = (...args) => {
      fetchCalls.push(args);
      return Promise.reject(new Error("network blocked in test"));
    };
  });

  afterEach(() => {
    if (origDebug === undefined) delete process.env.DEBUG_ALPHA_RESEARCH;
    else process.env.DEBUG_ALPHA_RESEARCH = origDebug;
    if (origUrl === undefined) delete process.env.ALPHA_RESEARCH_DEBUG_URL;
    else process.env.ALPHA_RESEARCH_DEBUG_URL = origUrl;
    global.fetch = origFetch;
    delete require.cache[require.resolve("./debug_log")];
  });

  it("does nothing when DEBUG_ALPHA_RESEARCH is unset", () => {
    delete process.env.DEBUG_ALPHA_RESEARCH;
    delete process.env.ALPHA_RESEARCH_DEBUG_URL;
    const { debugAlphaResearch } = loadDebugLog();
    assert.doesNotThrow(() => debugAlphaResearch({ message: "x" }));
    assert.equal(fetchCalls.length, 0);
  });

  it("does not fetch when DEBUG=1 but URL missing", () => {
    process.env.DEBUG_ALPHA_RESEARCH = "1";
    delete process.env.ALPHA_RESEARCH_DEBUG_URL;
    const { debugAlphaResearch } = loadDebugLog();
    assert.doesNotThrow(() => debugAlphaResearch({ message: "x" }));
    assert.equal(fetchCalls.length, 0);
  });

  it("attempts fetch when DEBUG=1 and URL configured", () => {
    process.env.DEBUG_ALPHA_RESEARCH = "1";
    process.env.ALPHA_RESEARCH_DEBUG_URL = "http://example.test/ingest";
    const { debugAlphaResearch } = loadDebugLog();
    debugAlphaResearch({
      hypothesisId: "H1",
      location: "test",
      message: "test",
      data: { a: 1 }
    });
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0][0], "http://example.test/ingest");
    const body = JSON.parse(fetchCalls[0][1].body);
    assert.equal(body.hypothesisId, "H1");
    assert.ok(body.timestamp != null);
  });

  it("swallows fetch rejection without throwing to caller", () => {
    process.env.DEBUG_ALPHA_RESEARCH = "1";
    process.env.ALPHA_RESEARCH_DEBUG_URL = "http://example.test/ingest";
    const { debugAlphaResearch } = loadDebugLog();
    assert.doesNotThrow(() => debugAlphaResearch({ message: "x" }));
  });
});
