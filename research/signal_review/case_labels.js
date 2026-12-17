"use strict";

const { sessionOf } = require("./normalize");

function labelConfig(input) {
  const config = input.label_config || {};
  return {
    noise_count: config.noise_count == null ? 5 : config.noise_count,
    density_sessions: config.density_sessions == null ? 20 : config.density_sessions,
    rule_version: config.rule_version || "signal_review.labels.v1"
  };
}

function sessionsAfter(input, session, count) {
  const calendar = (Array.isArray(input.calendar) && input.calendar.length
    ? [...input.calendar]
    : [...new Set((input.bars || []).map((bar) => bar.session))]).sort();
  return calendar.filter((item) => item > session).slice(0, count);
}

function labelZonePath(input, zone) {
  const atr = zone.frozen_atr;
  if (!(typeof atr === "number" && Number.isFinite(atr) && atr > 0)) {
    return { zone_id: zone.zone_id, label: "pending", reason: "frozen_atr_missing" };
  }
  const knownSession = sessionOf(zone.known_time);
  const windowSessions = sessionsAfter(input, knownSession, 5);
  if (windowSessions.length < 5) return { zone_id: zone.zone_id, label: "pending", reason: "window_incomplete" };
  const bars = new Map((input.bars || []).map((bar) => [bar.session, bar]));
  const window = [];
  for (const session of windowSessions) {
    const bar = bars.get(session);
    if (!bar || bar.suspended === true) return { zone_id: zone.zone_id, label: "pending", reason: bar ? "suspended" : "missing_bar" };
    window.push(bar);
  }
  const failLevel = zone.lower - 0.25 * atr;
  const successLevel = zone.upper + atr;
  let touched = false;
  for (const bar of window) {
    if (bar.low <= zone.upper && bar.high >= zone.lower) touched = true;
    const failed = bar.close < failLevel;
    const succeeded = touched && bar.close >= successLevel;
    if (failed && succeeded) return { zone_id: zone.zone_id, label: "ambiguous", reason: "same_bar_success_and_failure" };
    if (failed) {
      return { zone_id: zone.zone_id, label: touched ? "support_failed" : "failed_without_touch", reason: null };
    }
    if (succeeded) return { zone_id: zone.zone_id, label: "support_success", reason: null };
  }
  return { zone_id: zone.zone_id, label: "noise_weak", reason: "no_success_or_failure" };
}

function densityNoise(input, config) {
  const rows = [];
  const calendar = (Array.isArray(input.calendar) && input.calendar.length
    ? [...input.calendar]
    : [...new Set((input.signals || []).map((signal) => sessionOf(signal.known_time)).filter(Boolean))]).sort();
  const groups = new Map();
  for (const signal of input.signals || []) {
    const key = `${signal.symbol}|${signal.zone_id || ""}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(sessionOf(signal.known_time));
  }
  for (const [key, sessions] of groups) {
    const ordered = sessions.filter(Boolean).sort();
    for (const end of ordered) {
      const endIndex = Math.max(0, calendar.indexOf(end));
      const start = calendar[Math.max(0, endIndex - config.density_sessions + 1)] || ordered[0];
      const count = ordered.filter((session) => session >= start && session <= end).length;
      if (count > config.noise_count) {
        rows.push({ key, label: "noise_density", count, last_session: end, threshold: config.noise_count });
        break;
      }
    }
  }
  return rows;
}

function missLabels(input) {
  const refs = input.reference_events;
  if (!Array.isArray(refs)) return { recall: "unavailable", misses: [], reason: "reference_set_missing" };
  if (!refs.length) return { recall: "unavailable", misses: [], reason: "reference_set_empty" };
  for (const ref of refs) {
    if (!ref.labeler || !ref.rule_version || !ref.reviewed_on) {
      return { recall: "unavailable", misses: [], reason: "reference_provenance_incomplete" };
    }
  }
  const misses = [];
  for (const ref of refs) {
    const matched = (input.signals || []).some((signal) => signal.symbol === ref.symbol && signal.zone_id === ref.zone_id);
    if (!matched) misses.push({ ...ref, label: "miss" });
  }
  return { recall: "available", misses, reason: null };
}

function labelReview(input, outcomes) {
  const config = labelConfig(input);
  const zoneRows = (input.zones || []).map((zone) => labelZonePath(input, zone));
  const noise = [
    ...densityNoise(input, config),
    ...zoneRows.filter((row) => row.label === "noise_weak")
  ];
  const misses = missLabels(input);
  const buckets = {
    support_success: zoneRows.filter((row) => row.label === "support_success"),
    support_failed: zoneRows.filter((row) => row.label === "support_failed" || row.label === "failed_without_touch"),
    miss: misses.misses,
    noise
  };
  return {
    rule_version: config.rule_version,
    recall: misses.recall,
    recall_reason: misses.reason,
    buckets,
    rows: zoneRows,
    outcome_count: (outcomes || []).length,
    mature_success_denominator: buckets.support_success.length + buckets.support_failed.length
  };
}

module.exports = { labelReview, labelZonePath };
