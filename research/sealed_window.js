/**
 * Runtime firewall for the sealed outer holdout.
 * Development paths must not read or score dates on/after sealed_outer_start
 * unless the caller explicitly opts into sealed access.
 */
const config = require("../config.json");

function resolveSealedHoldoutPolicy(overrides = {}) {
  const cfg = config.sealed_holdout || {};
  return {
    enabled: (overrides.enabled ?? cfg.enabled) !== false,
    development_end: String(overrides.development_end || cfg.development_end || "2026-04-10").slice(0, 10),
    sealed_outer_start: String(overrides.sealed_outer_start || cfg.sealed_outer_start || "2026-04-20").slice(0, 10),
    forward_horizon: Number(overrides.forward_horizon ?? cfg.forward_horizon ?? 5)
  };
}

function assertDevelopmentWindow(settings = {}, options = {}) {
  const allowSealed = options.allow_sealed_access === true || settings.allow_sealed_access === true;
  const policy = resolveSealedHoldoutPolicy({
    development_end: settings.development_end,
    sealed_outer_start: settings.sealed_outer_start,
    forward_horizon: settings.forward_horizon
  });
  const result = {
    ok: true,
    allow_sealed_access: allowSealed,
    enabled: policy.enabled,
    development_end: policy.development_end,
    sealed_outer_start: policy.sealed_outer_start
  };
  if (!policy.enabled || allowSealed) return result;
  if (!policy.development_end || !policy.sealed_outer_start) {
    throw new Error("sealed firewall: development_end and sealed_outer_start are required");
  }
  if (policy.development_end >= policy.sealed_outer_start) {
    throw new Error(
      `sealed firewall: development_end ${policy.development_end} must be < sealed_outer_start ${policy.sealed_outer_start}`
    );
  }
  return result;
}

function assertDatasetEndDate(endDate, options = {}) {
  if (options.allow_sealed_access === true) return { ok: true, allow_sealed_access: true };
  const enforce =
    options.enforce_sealed_holdout === true || options.research_mode === "development";
  if (!enforce) return { ok: true, enforced: false };
  const policy = resolveSealedHoldoutPolicy(options);
  if (!policy.enabled) return { ok: true, enabled: false };
  const end = endDate ? String(endDate).slice(0, 10) : null;
  if (end && end >= policy.sealed_outer_start) {
    throw new Error(
      `sealed firewall: end_date ${end} must be < sealed_outer_start ${policy.sealed_outer_start}`
    );
  }
  return { ok: true, enforced: true, policy };
}

function clampResearchEndDate(endDate, options = {}) {
  const policy = resolveSealedHoldoutPolicy(options);
  const end = endDate ? String(endDate).slice(0, 10) : null;
  if (!end || !policy.enabled || options.allow_sealed_access === true) {
    return { endDate: end, clamped: false, sealed_holdout_touched: false, policy };
  }
  const developmentMode = options.research_mode === "development" || options.clamp_to_development === true;
  const sealedTouched = end >= policy.sealed_outer_start;
  if (developmentMode && sealedTouched) {
    return {
      endDate: policy.development_end,
      clamped: true,
      sealed_holdout_touched: true,
      policy
    };
  }
  return { endDate: end, clamped: false, sealed_holdout_touched: sealedTouched, policy };
}

module.exports = {
  resolveSealedHoldoutPolicy,
  assertDevelopmentWindow,
  assertDatasetEndDate,
  clampResearchEndDate
};
