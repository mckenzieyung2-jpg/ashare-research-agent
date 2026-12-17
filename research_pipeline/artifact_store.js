/**
 * Shared artifact paths and atomic JSON persistence for research_pipeline.
 */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const config = require("../config.json");

function todayYmd() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function resolveArtifactsRoot(options = {}) {
  const rel = options.artifacts_dir || options.artifactsDir || config.research_pipeline?.artifacts_dir || "artifacts";
  if (path.isAbsolute(rel)) return rel;
  return path.join(__dirname, "..", rel);
}

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

function atomicWriteJson(filePath, payload) {
  ensureDir(path.dirname(filePath));
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  fs.renameSync(tmpPath, filePath);
  return payload;
}

function readJsonFile(filePath, fallback = null) {
  if (!fs.existsSync(filePath)) return fallback;
  try {
    const text = fs.readFileSync(filePath, "utf8");
    if (!text.trim()) return fallback;
    return JSON.parse(text);
  } catch (e) {
    console.warn(`[research_pipeline] failed to read ${filePath}: ${e.message}`);
    return fallback;
  }
}

function hashPayload(payload) {
  return crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 16);
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== "object") return value;
  return Object.keys(value).sort().reduce((out, key) => {
    if (value[key] !== undefined) out[key] = stableValue(value[key]);
    return out;
  }, {});
}

function stableStringify(payload) {
  return JSON.stringify(stableValue(payload));
}

function hashPayloadFull(payload) {
  return crypto.createHash("sha256").update(stableStringify(payload)).digest("hex");
}

function newId(prefix) {
  const ts = Date.now().toString(36).toUpperCase();
  const rnd = crypto.randomBytes(3).toString("hex").toUpperCase();
  return `${prefix}_${ts}_${rnd}`;
}

function buildReproducibilityFingerprint(input = {}) {
  const cfg = input.cfg || input.config || config;
  const factorStyle = String(input.factorStyle || input.factor_style || "scanner").toLowerCase();
  const runnerMode = String(
    input.runnerMode || input.runner_mode || cfg.research_pipeline?.default_runner_mode || "alpha_research"
  );
  const useCase = String(
    input.useCase ||
      input.use_case ||
      cfg.alpha_research?.data_source_use_case ||
      "alpha_research"
  ).trim();
  const promotionGateCfg = input.promotionGateCfg || cfg.research_pipeline?.promotion_gate || {};

  const fingerprint = {
    factor_style: factorStyle,
    runner_mode: runnerMode,
    data_source_use_case: useCase,
    alpha_research: cfg.alpha_research || {},
    factor_acceptance_gate: cfg.factor_acceptance_gate || {},
    research_quality_score: cfg.research_quality_score || {},
    promotion_gate: promotionGateCfg,
    research_pipeline: {
      default_runner_mode: cfg.research_pipeline?.default_runner_mode || "alpha_research",
      artifacts_dir: cfg.research_pipeline?.artifacts_dir || "artifacts"
    }
  };

  const feature_set_version = hashPayload({
    factor_style: factorStyle,
    alpha_research: fingerprint.alpha_research,
    factor_acceptance_gate: fingerprint.factor_acceptance_gate
  });

  const config_hash = hashPayload({
    ...fingerprint,
    feature_set_version
  });

  const gateCfg = fingerprint.factor_acceptance_gate || {};
  const rqsCfg = fingerprint.research_quality_score || {};
  const promoCfg = fingerprint.promotion_gate || {};

  const fingerprint_summary = {
    factor_style: factorStyle,
    runner_mode: runnerMode,
    data_source_use_case: useCase,
    gate_thresholds: {
      min_rank_ic: gateCfg.min_rank_ic ?? null,
      min_samples: gateCfg.min_samples ?? null,
      min_ic_ir: gateCfg.min_ic_ir ?? null,
      min_factor_health: gateCfg.min_factor_health ?? null
    },
    rqs_weights: {
      data_quality: rqsCfg.data_quality ?? null,
      ic_stability: rqsCfg.ic_stability ?? null,
      robustness: rqsCfg.robustness ?? null,
      regime_fit: rqsCfg.regime_fit ?? null,
      overfit_penalty: rqsCfg.overfit_penalty ?? null
    },
    promotion_thresholds: {
      min_research_quality_score: promoCfg.min_research_quality_score ?? null,
      min_samples: promoCfg.min_samples ?? null,
      min_rank_ic_ir: promoCfg.min_rank_ic_ir ?? null,
      reject_on_mock_data: promoCfg.reject_on_mock_data ?? null,
      reject_on_degraded_data: promoCfg.reject_on_degraded_data ?? null,
      reject_unstable_robustness: promoCfg.reject_unstable_robustness ?? null,
      reject_severe_overfit: promoCfg.reject_severe_overfit ?? null,
      require_regime_fit: promoCfg.require_regime_fit ?? null
    }
  };

  return {
    config_hash,
    feature_set_version,
    fingerprint,
    fingerprint_summary
  };
}

function diffReproducibilitySummary(prev = {}, next = {}) {
  const prevSummary = prev.fingerprint_summary || prev;
  const nextSummary = next.fingerprint_summary || next;
  const changed_keys = [];

  const keys = new Set([
    ...Object.keys(prevSummary || {}),
    ...Object.keys(nextSummary || {})
  ]);

  for (const key of keys) {
    if (key === "gate_thresholds" || key === "rqs_weights" || key === "promotion_thresholds") {
      const prevNested = prevSummary[key] || {};
      const nextNested = nextSummary[key] || {};
      const nestedKeys = new Set([...Object.keys(prevNested), ...Object.keys(nextNested)]);
      for (const nk of nestedKeys) {
        if (JSON.stringify(prevNested[nk]) !== JSON.stringify(nextNested[nk])) {
          changed_keys.push(`${key}.${nk}`);
        }
      }
    } else if (JSON.stringify(prevSummary[key]) !== JSON.stringify(nextSummary[key])) {
      changed_keys.push(key);
    }
  }

  const prevFeature = prev.feature_set_version ?? prevSummary.feature_set_version;
  const nextFeature = next.feature_set_version ?? nextSummary.feature_set_version;

  return {
    changed_keys,
    same_feature_set: prevFeature === nextFeature
  };
}

module.exports = {
  todayYmd,
  resolveArtifactsRoot,
  ensureDir,
  atomicWriteJson,
  readJsonFile,
  hashPayload,
  hashPayloadFull,
  stableStringify,
  newId,
  buildReproducibilityFingerprint,
  diffReproducibilitySummary
};
