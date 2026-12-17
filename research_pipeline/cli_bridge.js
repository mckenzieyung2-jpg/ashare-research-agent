const pipeline = require("./index");

const ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,127}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function requiredId(value, field) {
  const normalized = String(value || "").trim();
  if (!ID_RE.test(normalized)) throw new Error(`${field} must be a non-empty identifier`);
  return normalized;
}

function optionalDate(value, field) {
  if (value == null || String(value).trim() === "") return undefined;
  const normalized = String(value).trim();
  if (!DATE_RE.test(normalized)) throw new Error(`${field} must be YYYY-MM-DD`);
  return normalized;
}

function parseObject(raw, field) {
  if (raw == null || String(raw).trim() === "") return {};
  let parsed;
  try { parsed = JSON.parse(raw); } catch (_) { throw new Error(`${field} must be valid JSON`); }
  if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") throw new Error(`${field} must be a JSON object`);
  return parsed;
}

function parseSymbols(raw) {
  const symbols = String(raw || "").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
  if (!symbols.length || !symbols.every((s) => /^(?:\d{6}\.(?:SH|SZ)|\d{6})$/.test(s))) throw new Error("symbol must be one or more A-share symbols");
  return symbols;
}

function envelope(operation, result) {
  return {
    ok: true,
    banner: "BACKTEST / RESEARCH ONLY",
    simulation_only: true,
    operation,
    ...(result && typeof result === "object" && !Array.isArray(result) ? result : {}),
    result
  };
}

async function runResearchPipelineCli(argv = []) {
  const [operation, ...args] = argv;
  if (!operation) throw new Error("Usage: node index.js research-pipeline <operation> ...");
  switch (operation) {
    case "register": {
      const input = parseObject(args[0], "hypothesis");
      if (!String(input.title || "").trim()) throw new Error("title is required");
      return envelope(operation, pipeline.registerHypothesis(input));
    }
    case "list": return envelope(operation, pipeline.listHypotheses(parseObject(args[0], "filters")));
    case "run": return envelope(operation, await pipeline.runResearchPipeline({ hypothesis_id: requiredId(args[0], "hypothesis_id"), symbols: parseSymbols(args[1]), start_date: optionalDate(args[2], "start_date"), end_date: optionalDate(args[3], "end_date") }));
    case "promote": return envelope(operation, pipeline.promoteHypothesis(requiredId(args[0], "hypothesis_id"), requiredId(args[1], "experiment_id")));
    case "experiments": return envelope(operation, pipeline.listExperiments({ hypothesis_id: requiredId(args[0], "hypothesis_id") }));
    case "snapshot": { const snapshot = pipeline.getDatasetSnapshot(requiredId(args[0], "snapshot_id")); if (!snapshot) throw new Error(`snapshot not found: ${args[0]}`); return envelope(operation, snapshot); }
    case "review": {
      const target = requiredId(args[0], "hypothesis_id_or_decision_id");
      const request = parseObject(args[1], "review_request");
      switch (request.action || "review") {
        case "review": return envelope(operation, pipeline.buildHypothesisReview(target));
        case "seal": return envelope(operation, pipeline.sealResearchDecision({ ...request, experiment_id: requiredId(request.experiment_id, "experiment_id") }));
        case "settle": return envelope(operation, await pipeline.settleResearchDecision(request.decision_id || target, request));
        case "evaluate": return envelope(operation, pipeline.evaluateDecisions(request));
        case "memory": return envelope(operation, { settlements: pipeline.getDecisionMemory(request.as_of || new Date().toISOString()) });
        default: throw new Error(`unknown research review action: ${request.action}`);
      }
    }
    case "incubate": return envelope(operation, pipeline.startIncubation(requiredId(args[0], "hypothesis_id"), requiredId(args[1], "experiment_id")));
    case "incubation-review": return envelope(operation, pipeline.buildIncubationReview(requiredId(args[0], "hypothesis_id"), { apply_retire: args.includes("--apply-retire") }));
    case "decay-review": return envelope(operation, pipeline.buildDecayReview(requiredId(args[0], "hypothesis_id"), { apply_retire: args.includes("--apply-retire") }));
    case "retire": return envelope(operation, pipeline.retireHypothesis(requiredId(args[0], "hypothesis_id"), String(args[1] || "manual_retire")));
    default: throw new Error(`unknown research-pipeline operation: ${operation}`);
  }
}

module.exports = { runResearchPipelineCli };
