/**
 * Dataset snapshot metadata — reproducibility without storing full bars (blueprint §4.3).
 */
const path = require("path");
const config = require("../config.json");
const {
  resolveArtifactsRoot,
  atomicWriteJson,
  readJsonFile,
  hashPayload,
  buildReproducibilityFingerprint
} = require("./artifact_store");

function snapshotsDir(options = {}) {
  return path.join(resolveArtifactsRoot(options), "dataset_snapshots");
}

function snapshotPath(snapshotId, options = {}) {
  return path.join(snapshotsDir(options), `${snapshotId}.json`);
}

function buildSnapshotId({
  symbols,
  startDate,
  endDate,
  useCase,
  featureSetVersion,
  perSymbolDigest
}) {
  return hashPayload({
    symbols: (symbols || []).map((s) => String(s).toUpperCase()).sort(),
    startDate: String(startDate || "").slice(0, 10),
    endDate: String(endDate || "").slice(0, 10),
    useCase: useCase || "backtest",
    featureSetVersion: featureSetVersion || "v1",
    perSymbolDigest: perSymbolDigest || null
  });
}

function summarizeSession(session = {}) {
  const quality = session.quality || {};
  const barCount = Array.isArray(session.bars) ? session.bars.length : 0;
  return {
    symbol: String(session.symbol || "").toUpperCase(),
    source: session.source || "unknown",
    bar_count: barCount,
    use_case: session.useCase || "backtest",
    session_key: session.key || null,
    quality_summary: {
      score: quality.score ?? null,
      usable: quality.usable !== false,
      warnings: quality.warnings || []
    },
    is_mock: quality.is_mock === true || session.is_mock === true,
    degraded: quality.degraded === true || session.degraded === true,
    mock_fallback_blocked: quality.mock_fallback_blocked === true
  };
}

function resolveReproducibility({ cfg, factorStyle, runnerMode, useCase, options = {} }) {
  if (options.reproducibility) return options.reproducibility;
  return buildReproducibilityFingerprint({
    cfg: cfg || config,
    factorStyle,
    runnerMode,
    useCase
  });
}

function buildSnapshotAudit({ symbols, dateRange, perSymbol, repro, batch = false }) {
  return {
    symbols: (symbols || []).map((s) => String(s).toUpperCase()),
    date_range: {
      start_date: String(dateRange?.start_date || "").slice(0, 10),
      end_date: String(dateRange?.end_date || "").slice(0, 10)
    },
    per_symbol: (perSymbol || []).map((p) => ({
      symbol: p.symbol,
      source: p.source,
      bar_count: p.bar_count,
      quality_score: p.quality_summary?.score ?? null,
      is_mock: p.is_mock === true,
      degraded: p.degraded === true
    })),
    reproducibility: {
      config_hash: repro?.config_hash || null,
      feature_set_version: repro?.feature_set_version || null,
      fingerprint_summary: repro?.fingerprint_summary || null
    },
    batch: batch === true
  };
}

function buildDatasetSnapshot({
  symbol,
  barsSession,
  config: cfgOverride,
  runnerMode,
  factorStyle,
  options = {}
} = {}) {
  const session = barsSession || {};
  const cfg = cfgOverride || config;
  const useCase = session.useCase || "alpha_research";
  const repro = resolveReproducibility({
    cfg,
    factorStyle: factorStyle || "scanner",
    runnerMode,
    useCase,
    options
  });
  const per = summarizeSession({ ...session, symbol: symbol || session.symbol });
  const symbols = [per.symbol].filter(Boolean);
  const date_range = {
    start_date: String(session.startDate || "").slice(0, 10),
    end_date: String(session.endDate || "").slice(0, 10)
  };

  const record = {
    snapshot_id: null,
    symbols,
    symbol: per.symbol,
    source: per.source,
    date_range,
    symbol_count: 1,
    bar_count: per.bar_count,
    use_case: per.use_case,
    session_key: per.session_key,
    quality_summary: per.quality_summary,
    is_mock: per.is_mock,
    degraded: per.degraded,
    mock_fallback_blocked: per.mock_fallback_blocked,
    per_symbol: [per],
    reproducibility: repro,
    config_hash: repro.config_hash,
    feature_set_version: repro.feature_set_version,
    audit: buildSnapshotAudit({
      symbols,
      dateRange: date_range,
      perSymbol: [per],
      repro,
      batch: false
    }),
    created_at: new Date().toISOString()
  };

  record.snapshot_id = buildSnapshotId({
    symbols: record.symbols,
    startDate: record.date_range.start_date,
    endDate: record.date_range.end_date,
    useCase: record.use_case,
    featureSetVersion: record.feature_set_version,
    perSymbolDigest: record.per_symbol.map((p) => ({
      symbol: p.symbol,
      source: p.source,
      bar_count: p.bar_count
    }))
  });

  const filePath = snapshotPath(record.snapshot_id, options);
  atomicWriteJson(filePath, record);
  return { snapshot_id: record.snapshot_id, record, path: filePath };
}

function buildBatchDatasetSnapshot({
  symbols = [],
  sessions = {},
  config: cfgOverride,
  runnerMode,
  factorStyle,
  dateRange,
  options = {}
} = {}) {
  const cfg = cfgOverride || config;
  const symList = symbols.map((s) => String(s).toUpperCase()).filter(Boolean);
  if (!symList.length) throw new Error("buildBatchDatasetSnapshot requires at least one symbol");

  const perSymbol = symList.map((sym) => {
    const session = sessions[sym] || sessions[sym.toUpperCase()] || {};
    return summarizeSession({ ...session, symbol: sym });
  });

  const firstSession = sessions[symList[0]] || {};
  const useCase = firstSession.useCase || "alpha_research";
  const repro = resolveReproducibility({
    cfg,
    factorStyle: factorStyle || "scanner",
    runnerMode,
    useCase,
    options
  });

  const date_range = dateRange || {
    start_date: String(firstSession.startDate || "").slice(0, 10),
    end_date: String(firstSession.endDate || "").slice(0, 10)
  };

  const record = {
    snapshot_id: null,
    symbols: symList,
    symbol: symList[0],
    source: perSymbol.map((p) => p.source).filter((v, i, a) => a.indexOf(v) === i).join("|") || "unknown",
    date_range,
    symbol_count: symList.length,
    bar_count: perSymbol.reduce((sum, p) => sum + (p.bar_count || 0), 0),
    use_case: useCase,
    session_key: perSymbol.map((p) => p.session_key).filter(Boolean).join("|") || null,
    quality_summary: {
      score: meanNullable(perSymbol.map((p) => p.quality_summary?.score)),
      usable: perSymbol.every((p) => p.quality_summary?.usable !== false),
      warnings: [...new Set(perSymbol.flatMap((p) => p.quality_summary?.warnings || []))]
    },
    is_mock: perSymbol.some((p) => p.is_mock),
    degraded: perSymbol.some((p) => p.degraded),
    mock_fallback_blocked: perSymbol.some((p) => p.mock_fallback_blocked),
    per_symbol: perSymbol,
    reproducibility: repro,
    config_hash: repro.config_hash,
    feature_set_version: repro.feature_set_version,
    audit: buildSnapshotAudit({
      symbols: symList,
      dateRange: date_range,
      perSymbol,
      repro,
      batch: true
    }),
    created_at: new Date().toISOString()
  };

  record.snapshot_id = buildSnapshotId({
    symbols: record.symbols,
    startDate: date_range.start_date,
    endDate: date_range.end_date,
    useCase: record.use_case,
    featureSetVersion: record.feature_set_version,
    perSymbolDigest: record.per_symbol.map((p) => ({
      symbol: p.symbol,
      source: p.source,
      bar_count: p.bar_count
    }))
  });

  const filePath = snapshotPath(record.snapshot_id, options);
  atomicWriteJson(filePath, record);
  return { snapshot_id: record.snapshot_id, record, path: filePath };
}

function meanNullable(values) {
  const nums = values.filter((v) => Number.isFinite(Number(v))).map(Number);
  if (!nums.length) return null;
  return Number((nums.reduce((a, b) => a + b, 0) / nums.length).toFixed(2));
}

function getDatasetSnapshot(snapshotId, options = {}) {
  return readJsonFile(snapshotPath(snapshotId, options), null);
}

module.exports = {
  buildSnapshotId,
  buildDatasetSnapshot,
  buildBatchDatasetSnapshot,
  getDatasetSnapshot,
  snapshotPath,
  summarizeSession,
  buildSnapshotAudit
};
