const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const REGISTRY_PATH = path.join(__dirname, "parameter_registry.json");
const ALLOWED_STATUSES = new Set(["validated", "experimental", "retired"]);

function stableObject(value) {
  if (Array.isArray(value)) return value.map(stableObject);
  if (!value || typeof value !== "object") return value;
  return Object.keys(value).sort().reduce((out, key) => {
    out[key] = stableObject(value[key]);
    return out;
  }, {});
}

function parameterHash(parameters) {
  return crypto.createHash("sha256").update(JSON.stringify(stableObject(parameters || {}))).digest("hex");
}

function loadParameterRegistry(registryPath = REGISTRY_PATH) {
  const parsed = JSON.parse(fs.readFileSync(registryPath, "utf8"));
  const sets = Array.isArray(parsed.parameter_sets) ? parsed.parameter_sets : [];
  for (const set of sets) {
    if (!set.id || !set.strategy || !ALLOWED_STATUSES.has(set.status)) {
      throw new Error(`Invalid parameter registry entry: ${set.id || "unknown"}`);
    }
  }
  return { ...parsed, parameter_sets: sets };
}

function writeRegistryAtomic(registry, registryPath = REGISTRY_PATH) {
  const dir = path.dirname(registryPath);
  const tmpPath = path.join(dir, `.${path.basename(registryPath)}.${process.pid}.${Date.now()}.tmp`);
  const payload = `${JSON.stringify(registry, null, 2)}\n`;
  fs.writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
  try {
    fs.renameSync(tmpPath, registryPath);
  } finally {
    if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
  }
  return registry;
}

function withRegistryLock(registryPath, callback) {
  const lockPath = `${registryPath}.lock`;
  let fd;
  try {
    fd = fs.openSync(lockPath, "wx", 0o600);
  } catch (error) {
    if (error.code === "EEXIST") throw new Error(`Parameter registry is locked: ${lockPath}`);
    throw error;
  }
  try {
    return callback();
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.unlinkSync(lockPath); } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
}

function persistCandidateParameterSet(candidate, options = {}) {
  if (!candidate || candidate.status !== "experimental") {
    throw new Error("Only experimental candidates may be persisted without human review");
  }
  const registryPath = options.registryPath || REGISTRY_PATH;
  return withRegistryLock(registryPath, () => {
    const registry = loadParameterRegistry(registryPath);
    const existing = registry.parameter_sets.find((row) => row.id === candidate.id);
    if (existing && existing.parameter_hash !== candidate.parameter_hash) {
      throw new Error(`Parameter set id collision with different hash: ${candidate.id}`);
    }
    if (!existing) registry.parameter_sets.push(JSON.parse(JSON.stringify(candidate)));
    registry.updated_at = options.at || new Date().toISOString();
    writeRegistryAtomic(registry, registryPath);
    return { persisted: true, created: !existing, parameter_set_id: candidate.id, registry_path: registryPath };
  });
}

function transitionParameterSetFile(id, nextStatus, review = {}, options = {}) {
  const registryPath = options.registryPath || REGISTRY_PATH;
  return withRegistryLock(registryPath, () => {
    const registry = loadParameterRegistry(registryPath);
    const current = registry.parameter_sets.find((row) => row.id === id);
    if (nextStatus === "validated") {
      if (!current?.validation?.promotion_gate_passed || !current?.validation?.outer_holdout) {
        throw new Error("Validation requires a passed promotion gate and sealed outer holdout evidence");
      }
    }
    const transitioned = transitionParameterSet(registry, id, nextStatus, review);
    writeRegistryAtomic(transitioned, registryPath);
    return transitioned.parameter_sets.find((row) => row.id === id);
  });
}

function scopeMatches(scope = {}, context = {}) {
  const symbol = scope.symbol || "*";
  const market = scope.market || "*";
  const regime = scope.regime || "*";
  return (symbol === "*" || symbol === context.symbol) &&
    (market === "*" || market === (context.market || "CN_A")) &&
    (regime === "*" || regime === (context.regime || "*"));
}

function resolveParameterSet(options = {}) {
  const registry = options.registry || loadParameterRegistry(options.registryPath);
  const strategy = options.strategy;
  const explicitId = options.parameterSetId || null;
  const allowExperimental = options.allowExperimental === true;
  let selected = null;

  if (explicitId) {
    selected = registry.parameter_sets.find((row) => row.id === explicitId) || null;
    if (!selected) throw new Error(`Unknown parameter_set_id: ${explicitId}`);
    if (selected.strategy !== strategy) throw new Error(`Parameter set ${explicitId} belongs to ${selected.strategy}, not ${strategy}`);
    if (selected.status === "retired") throw new Error(`Parameter set ${explicitId} is retired`);
    if (selected.status === "experimental" && !allowExperimental) {
      throw new Error(`Parameter set ${explicitId} is experimental; allow_experimental=true is required`);
    }
  } else {
    selected = registry.parameter_sets
      .filter((row) => row.strategy === strategy && row.status === "validated" && scopeMatches(row.scope, options))
      .sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")))[0] || null;
  }

  if (!selected) {
    return {
      parameters: {},
      provenance: {
        resolution: "strategy_defaults",
        parameter_set_id: null,
        parameter_set_version: null,
        parameter_set_status: "unregistered_default",
        parameter_hash: parameterHash({}),
        registry_schema_version: registry.schema_version || null
      }
    };
  }

  return {
    parameters: JSON.parse(JSON.stringify(selected.parameters || {})),
    provenance: {
      resolution: explicitId ? "explicit_registry_id" : "latest_validated_scope_match",
      parameter_set_id: selected.id,
      parameter_set_version: selected.version || null,
      parameter_set_status: selected.status,
      parameter_hash: parameterHash(selected.parameters),
      trained_until: selected.trained_until || null,
      registry_schema_version: registry.schema_version || null
    }
  };
}

function buildCandidateParameterSet(input = {}) {
  const status = input.status || "experimental";
  if (!ALLOWED_STATUSES.has(status)) throw new Error(`Invalid parameter status: ${status}`);
  const parameters = JSON.parse(JSON.stringify(input.parameters || {}));
  const hash = parameterHash(parameters);
  return {
    id: input.id || `${input.strategy}_${input.symbol || "global"}_${hash.slice(0, 12)}`,
    version: input.version || "0.1.0",
    strategy: input.strategy,
    scope: { market: "CN_A", symbol: input.symbol || "*", regime: input.regime || "*" },
    status,
    parameters,
    parameter_hash: hash,
    validation: input.validation || {},
    trained_until: input.trainedUntil || null,
    created_at: input.createdAt || new Date().toISOString()
  };
}

function transitionParameterSet(registry, id, nextStatus, review = {}) {
  if (!ALLOWED_STATUSES.has(nextStatus)) throw new Error(`Invalid parameter status: ${nextStatus}`);
  if (!review.reviewedBy || !review.reason) throw new Error("Parameter status transition requires reviewedBy and reason");
  const allowed = {
    experimental: new Set(["validated", "retired"]),
    validated: new Set(["retired"]),
    retired: new Set()
  };
  const cloned = JSON.parse(JSON.stringify(registry));
  const row = cloned.parameter_sets.find((item) => item.id === id);
  if (!row) throw new Error(`Unknown parameter_set_id: ${id}`);
  if (!allowed[row.status]?.has(nextStatus)) throw new Error(`Invalid parameter transition: ${row.status} -> ${nextStatus}`);
  row.status = nextStatus;
  row.lifecycle = [
    ...(Array.isArray(row.lifecycle) ? row.lifecycle : []),
    {
      from: registry.parameter_sets.find((item) => item.id === id).status,
      to: nextStatus,
      reviewed_by: review.reviewedBy,
      reason: review.reason,
      at: review.at || new Date().toISOString()
    }
  ];
  cloned.updated_at = review.at || new Date().toISOString();
  return cloned;
}

module.exports = {
  REGISTRY_PATH,
  ALLOWED_STATUSES,
  parameterHash,
  loadParameterRegistry,
  writeRegistryAtomic,
  persistCandidateParameterSet,
  transitionParameterSetFile,
  resolveParameterSet,
  buildCandidateParameterSet,
  transitionParameterSet
};
