const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const config = require("./config.json");
const { readJson, writeJsonAtomic, updateJsonAtomic } = require("./atomic_json_store");
const { runtimePath } = require("./runtime_paths");

const SCHEMA = "worldlens.decision-context.v2";
const LEGACY_SCHEMA = "worldlens.decision-context.v1";
const HISTORY_SCHEMA = "worldlens.decision-history.v2";
const LEGACY_HISTORY_SCHEMA = "worldlens.decision-history.v1";
const DEFAULTS = {
  enabled: true,
  official_only: true,
  decision_weight: 0.15,
  mode: "shadow_then_auto",
  shadow_days: 10,
  timeout_ms: 3000,
  cache_ttl_seconds: 300,
  minimum_coverage: 0.7,
  runner_path: process.env.WORLDLENS_RUNNER_PATH || ""
};
const ALIASES = Object.freeze({
  半导体与半导体生产设备: "电子",
  技术硬件与设备: "电子",
  软件与服务: "计算机",
  电信服务: "通信",
  金融: "非银金融",
  银行业: "银行",
  能源: "石油石化",
  原材料: "基础化工"
});

function settings(overrides = {}) {
  return { ...DEFAULTS, ...(config.worldlens_integration || {}), ...overrides };
}

function shanghaiDate(date = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit"
  }).format(date);
}

function unavailable(reason, extra = {}) {
  return {
    schema: SCHEMA, available: false, reason, freshness: "unavailable",
    mapping_quality: null, source_snapshot: null, ...extra
  };
}

function cachePath(kind, key) {
  try { return runtimePath("worldlens", `${kind}-${String(key).replace(/[^0-9A-Za-z_-]/g, "_")}.json`); }
  catch (_) { return null; }
}

function runRunner(args, cfg) {
  if (!fs.existsSync(cfg.runner_path)) return { ok: false, reason: "runner_unavailable" };
  const result = spawnSync(cfg.runner_path, args, {
    encoding: "utf8", timeout: cfg.timeout_ms, windowsHide: true,
    env: { ...process.env, TZ: "Asia/Shanghai" }
  });
  if (result.error?.code === "ETIMEDOUT") return { ok: false, reason: "runner_timeout" };
  if (result.status !== 0) return { ok: false, reason: "runner_error", detail: String(result.stderr || result.stdout || "").slice(0, 1000) };
  try { return { ok: true, value: JSON.parse(String(result.stdout || "").trim()) }; }
  catch (error) { return { ok: false, reason: "invalid_json", detail: error.message }; }
}

function cachedRunner(kind, key, args, cfg) {
  const file = cachePath(kind, key);
  const cached = file ? readJson(file, null) : null;
  if (cached && Date.now() - Number(cached.cached_at || 0) <= cfg.cache_ttl_seconds * 1000) return cached.payload;
  const payload = runRunner(args, cfg);
  if (payload.ok && file) {
    try { writeJsonAtomic(file, { cached_at: Date.now(), payload }); } catch (_) { /* cache is optional */ }
  }
  return payload;
}

function validateContext(context, expectedDate, cfg) {
  if (!context || typeof context !== "object") return unavailable("empty_context");
  if (![SCHEMA, LEGACY_SCHEMA].includes(context.schema)) return unavailable("schema_incompatible", { received_schema: context.schema || null });
  if (context.available !== true) return unavailable(context.reason || "no_official_report");
  if (cfg.official_only && context.official !== true) return unavailable("not_official");
  if (context.tradingDate !== expectedDate) return unavailable("stale_or_future_report", { received_date: context.tradingDate || null });
  const frozenAt = new Date(context.frozenAt || "");
  if (!Number.isFinite(frozenAt.getTime())) return unavailable("invalid_freeze_time");
  const freezeParts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  }).formatToParts(frozenAt).reduce((out, part) => ({ ...out, [part.type]: part.value }), {});
  if (`${freezeParts.year}-${freezeParts.month}-${freezeParts.day}` !== expectedDate
      || freezeParts.hour !== "09" || freezeParts.minute !== "10") {
    return unavailable("invalid_freeze_time");
  }
  if (!context.snapshotID || !context.modelVersion) return unavailable("missing_snapshot_or_model");
  const q = context.dataQuality || {};
  if (q.checksumValid !== true) return unavailable("checksum_invalid");
  if (q.schemaCompatible !== true) return unavailable("schema_incompatible");
  if (q.mockContaminated === true) return unavailable("mock_contamination");
  if (!Number.isFinite(Number(q.coverage)) || Number(q.coverage) < cfg.minimum_coverage) {
    return unavailable("low_coverage", { coverage: q.coverage ?? null });
  }
  return { ...context, freshness: "same_day_official", source_snapshot: context.snapshotID };
}

function loadState() {
  const fallback = {
    schema: "gabriella.worldlens-shadow.v1", availability: {}, counterfactuals: [], incidents: [], unavailable_streak: 0
  };
  try { return readJson(runtimePath("worldlens", "shadow-state.json"), fallback); }
  catch (_) { return fallback; }
}

function computeUnavailableStreak(availability = {}) {
  const dates = Object.keys(availability).sort();
  let streak = 0;
  for (let index = dates.length - 1; index >= 0; index -= 1) {
    if (availability[dates[index]]?.available === false) streak += 1;
    else break;
  }
  return streak;
}

function noteAvailability(date, available, reason) {
  const fallback = loadState();
  let file;
  try { file = runtimePath("worldlens", "shadow-state.json"); } catch (_) { return fallback; }
  try { return updateJsonAtomic(file, fallback, (state) => {
    state.availability = state.availability || {};
    state.availability[date] = { available: !!available, reason: reason || null, checked_at: new Date().toISOString() };
    state.unavailable_streak = computeUnavailableStreak(state.availability);
    return state;
  }); } catch (_) { return fallback; }
}

function fetchDecisionHistory(asOfDate, cfg = settings()) {
  const raw = cachedRunner("history", "30", ["decision-history", "--limit", "30", "--format", "json"], cfg);
  if (!raw.ok) return { contexts: [], reason: raw.reason };
  if (![HISTORY_SCHEMA, LEGACY_HISTORY_SCHEMA].includes(raw.value?.schema) || !Array.isArray(raw.value.contexts)) {
    return { contexts: [], reason: "history_schema_incompatible" };
  }
  return { contexts: raw.value.contexts.filter((row) => String(row.tradingDate || "") < asOfDate), reason: null };
}

function mean(values) {
  const rows = values.map(Number).filter(Number.isFinite);
  return rows.length ? rows.reduce((a, b) => a + b, 0) / rows.length : null;
}

function evaluateActivation(asOfDate = shanghaiDate(), cfg = settings(), state = loadState(), historyInput = null) {
  if (!cfg.enabled) return { status: "disabled", active: false, blockers: ["integration_disabled"] };
  const history = historyInput || fetchDecisionHistory(asOfDate, cfg);
  const eligible = (history.contexts || []).filter((c) => c.available && c.official && c.research?.outcomeAvailable && !c.dataQuality?.mockContaminated);
  const availabilityRows = Object.values(state.availability || {});
  const officialRate = availabilityRows.length ? availabilityRows.filter((x) => x.available).length / availabilityRows.length : 0;
  const cf = (state.counterfactuals || []).filter((x) => x.date < asOfDate);
  const mappingCoverage = mean(cf.map((x) => x.mapping_coverage));
  const rankIC = mean(eligible.map((x) => x.research?.metrics?.rankIC));
  const spread = mean(eligible.map((x) => x.research?.metrics?.topMinusBottomSpread));
  const accuracy = mean(eligible.map((x) => x.research?.metrics?.directionAccuracy));
  const fusedRankDelta = mean(cf.map((x) => x.fused_rank_ic - x.base_rank_ic));
  const fusedTopKDelta = mean(cf.map((x) => x.fused_top_k_excess_return - x.base_top_k_excess_return));
  const blockers = [];
  if (eligible.length < cfg.shadow_days) blockers.push(`outcome_days_${eligible.length}_of_${cfg.shadow_days}`);
  if (officialRate < 0.8) blockers.push("official_availability_below_80pct");
  if (mappingCoverage == null || mappingCoverage < 0.7) blockers.push("mapping_coverage_below_70pct");
  if (!(rankIC > 0)) blockers.push("worldlens_rank_ic_not_positive");
  if (!(spread > 0)) blockers.push("worldlens_spread_not_positive");
  if (!(accuracy >= 0.5)) blockers.push("worldlens_direction_accuracy_below_50pct");
  if (fusedRankDelta == null || fusedRankDelta < -0.02) blockers.push("fused_rank_ic_gate_failed");
  if (fusedTopKDelta == null || fusedTopKDelta < -0.001) blockers.push("fused_top_k_gate_failed");
  if ((state.incidents || []).length) blockers.push("integrity_incident_present");
  let active = blockers.length === 0;
  if (active && cf.length >= 20) {
    const recent = cf.slice(-20);
    const recentRankDelta = mean(recent.map((x) => x.fused_rank_ic - x.base_rank_ic));
    const recentAccuracy = mean(recent.map((x) => x.direction_accuracy));
    if (recentRankDelta < -0.03 || recentAccuracy < 0.45) {
      active = false; blockers.push("rolling_20d_retirement_gate");
    }
  }
  return {
    status: active ? "active" : "shadow", active, blockers,
    shadow_days: eligible.length, official_availability: officialRate,
    mapping_coverage: mappingCoverage, rank_ic: rankIC, spread, direction_accuracy: accuracy,
    fused_rank_ic_delta: fusedRankDelta, fused_top_k_delta: fusedTopKDelta,
    unavailable_streak: Number(state.unavailable_streak || 0), health_alert: Number(state.unavailable_streak || 0) >= 3
  };
}

function fetchDecisionContext({ date = shanghaiDate(), symbol = null, industry = null, output_mode = "compact", config: overrides = {} } = {}) {
  const cfg = settings(overrides);
  if (!cfg.enabled) return unavailable("integration_disabled", { activation: evaluateActivation(date, cfg) });
  const raw = cachedRunner("context", date, ["decision-context", "--date", date, "--format", "json"], cfg);
  if (!raw.ok) {
    const state = noteAvailability(date, false, raw.reason);
    return unavailable(raw.reason, { activation: evaluateActivation(date, cfg, state) });
  }
  const context = validateContext(raw.value, date, cfg);
  const state = noteAvailability(date, context.available, context.reason);
  const activation = evaluateActivation(date, cfg, state);
  if (!context.available || !symbol) return { ...context, activation };
  const mapping = mapSymbol(context, symbol, industry);
  if (!mapping.available) return { ...unavailable(mapping.reason), activation, source_snapshot: context.snapshotID };
  const base = {
    schema: SCHEMA, available: true, reason: null, freshness: context.freshness,
    official: true, trading_date: date, model_version: context.modelVersion,
    source_snapshot: context.snapshotID, mapping_quality: mapping.mapping_quality,
    transmission_score: mapping.transmission_score, confidence: mapping.confidence,
    contributors: mapping.contributors, activation
  };
  return output_mode === "compact" ? base : { ...base, data_quality: context.dataQuality, shocks: context.shocks };
}

function mapSymbol(context, symbol, industry) {
  const exact = (context.sectors || []).filter((s) => Array.isArray(s.members) && s.members.includes(symbol));
  let matches = exact.map((sector) => ({ sector, mapping_quality: 1, mapping_method: "worldlens_member_exact" }));
  if (!matches.length && industry) {
    const direct = (context.sectors || []).filter((s) => s.taxonomy === "申万一级" && s.sector === industry);
    matches = direct.map((sector) => ({ sector, mapping_quality: 0.8, mapping_method: "gabriella_industry_exact" }));
  }
  if (!matches.length && industry && ALIASES[industry]) {
    const alias = (context.sectors || []).filter((s) => s.taxonomy === "申万一级" && s.sector === ALIASES[industry]);
    matches = alias.map((sector) => ({ sector, mapping_quality: 0.65, mapping_method: "versioned_industry_alias" }));
  }
  if (!matches.length) return { available: false, reason: "mapping_unavailable" };
  const contributors = matches.map(({ sector, mapping_quality, mapping_method }) => {
    const weight = Number(sector.importance) * Number(sector.confidence) * mapping_quality;
    return { sector: sector.sector, taxonomy: sector.taxonomy, score: Number(sector.score), confidence: Number(sector.confidence), importance: Number(sector.importance), mapping_quality, mapping_method, weight, drivers: sector.drivers || {} };
  }).filter((x) => Number.isFinite(x.weight) && x.weight > 0 && Number.isFinite(x.score));
  const total = contributors.reduce((sum, x) => sum + x.weight, 0);
  if (!total) return { available: false, reason: "mapping_has_no_weight" };
  return {
    available: true,
    transmission_score: contributors.reduce((sum, x) => sum + x.score * x.weight, 0) / total,
    confidence: contributors.reduce((sum, x) => sum + x.confidence * x.weight, 0) / total,
    mapping_quality: contributors.reduce((sum, x) => sum + x.mapping_quality * x.weight, 0) / total,
    contributors
  };
}

function annotateScannerRows(rows, options = {}) {
  const date = options.date || shanghaiDate();
  const cfg = settings(options.config || {});
  const raw = fetchDecisionContext({ date, config: cfg });
  return rows.map((row) => {
    const base = Number.isFinite(Number(row.rank_score)) ? Number(row.rank_score) : Number(row.final_score || 0);
    const mapping = raw.available ? mapSymbol(raw, row.symbol, row.industry || row.sector) : { available: false, reason: raw.reason };
    const active = raw.activation?.active === true && mapping.available;
    const component = mapping.available ? 50 + mapping.transmission_score * mapping.confidence * mapping.mapping_quality / 2 : null;
    const counterfactual = component == null ? base : base * (1 - cfg.decision_weight) + component * cfg.decision_weight;
    return {
      ...row,
      decision_rank_score_without_worldlens: base,
      decision_rank_score: active ? Number(counterfactual.toFixed(4)) : base,
      worldlens_counterfactual_decision_rank_score: component == null ? null : Number(counterfactual.toFixed(4)),
      worldlens_component: component == null ? null : Number(component.toFixed(4)),
      worldlens_weight_applied: active ? cfg.decision_weight : 0,
      worldlens_activation_status: raw.activation?.status || "unavailable",
      worldlens: mapping.available ? { ...mapping, source_snapshot: raw.snapshotID, freshness: raw.freshness, activation: raw.activation } : { available: false, reason: mapping.reason, activation: raw.activation }
    };
  });
}

function fusePositionDecision(baseScore, context, cfg = settings()) {
  const base = Number(baseScore);
  if (!Number.isFinite(base) || !context?.available || !context.activation?.active) {
    return { base_final_decision_score: base, final_decision_score: base, worldlens_weight_applied: 0 };
  }
  const signed = context.transmission_score * context.confidence * context.mapping_quality;
  return {
    base_final_decision_score: base,
    final_decision_score: Number((base * (1 - cfg.decision_weight) + signed * cfg.decision_weight).toFixed(2)),
    worldlens_signed: Number(signed.toFixed(4)), worldlens_weight_applied: cfg.decision_weight
  };
}

function recordShadowOutcome(row) {
  let file;
  try { file = runtimePath("worldlens", "shadow-state.json"); } catch (_) { return loadState(); }
  return updateJsonAtomic(file, loadState(), (state) => {
    state.counterfactuals = (state.counterfactuals || []).filter((x) => x.date !== row.date);
    state.counterfactuals.push(row);
    state.counterfactuals.sort((a, b) => String(a.date).localeCompare(String(b.date)));
    return state;
  });
}

module.exports = {
  SCHEMA, LEGACY_SCHEMA, HISTORY_SCHEMA, LEGACY_HISTORY_SCHEMA, shanghaiDate, settings, validateContext, mapSymbol,
  fetchDecisionContext, fetchDecisionHistory, evaluateActivation, annotateScannerRows,
  fusePositionDecision, recordShadowOutcome, computeUnavailableStreak
};
