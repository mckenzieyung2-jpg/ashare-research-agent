"use strict";

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const SESSION = /^\d{4}-\d{2}-\d{2}$/;
const CHANNELS = new Set(["shadow", "production"]);
const KINDS = new Set(["support", "resistance", "breakout", "candidate"]);
const CAPTURES = new Set(["live_recorded", "replayed", "retrospective"]);

function isFinitePositive(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function parseTime(value) {
  if (typeof value !== "string" || !ISO_TIME.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function sessionOf(iso) {
  const match = String(iso || "").match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : null;
}

function inferCapture(input) {
  const declared = input.provenance && input.provenance.capture;
  if (CAPTURES.has(declared)) return declared;
  if (input.synthetic === true || (input.provenance && input.provenance.replayed === true)) return "replayed";
  if (input.provenance && input.provenance.known_time_evidence === true) return "live_recorded";
  return "retrospective";
}

function validateInput(input) {
  const errors = [];
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, errors: ["input must be an object"], capture: "retrospective", tradable: false };
  }
  if (input.schema_version !== "signal_review.input.v1") errors.push("schema_version must be signal_review.input.v1");
  const asOf = parseTime(input.as_of);
  if (asOf == null) errors.push("as_of must be a timezone-qualified datetime");
  if (typeof input.synthetic !== "boolean") errors.push("synthetic must be boolean");
  for (const key of ["symbol", "snapshot_id", "source", "price_basis"]) {
    if (typeof input[key] !== "string" || !input[key]) errors.push(`${key} is required`);
  }
  if (!Array.isArray(input.bars) || input.bars.length === 0) errors.push("bars must be a non-empty array");
  if (!Array.isArray(input.signals)) errors.push("signals must be an array");
  if (!Array.isArray(input.zones)) errors.push("zones must be an array");

  const sessions = [];
  for (const [index, bar] of (input.bars || []).entries()) {
    if (!bar || typeof bar !== "object") {
      errors.push(`bars[${index}] must be an object`);
      continue;
    }
    if (!SESSION.test(bar.session || "")) errors.push(`bars[${index}].session must be YYYY-MM-DD`);
    const openMs = parseTime(bar.open_time);
    const closeMs = parseTime(bar.close_time);
    if (openMs == null || closeMs == null) errors.push(`bars[${index}] times must include a timezone`);
    if (openMs != null && closeMs != null && closeMs < openMs) errors.push(`bars[${index}] close_time is before open_time`);
    if (asOf != null && closeMs != null && closeMs > asOf) errors.push(`bars[${index}] close_time is after as_of`);
    for (const field of ["open", "high", "low", "close"]) {
      if (!isFinitePositive(bar[field])) errors.push(`bars[${index}].${field} must be a finite positive number`);
    }
    if (!(typeof bar.volume === "number" && Number.isFinite(bar.volume) && bar.volume >= 0)) {
      errors.push(`bars[${index}].volume must be >= 0`);
    }
    if (isFinitePositive(bar.low) && isFinitePositive(bar.high) && isFinitePositive(bar.open) && isFinitePositive(bar.close)) {
      if (!(bar.low <= Math.min(bar.open, bar.close) && Math.max(bar.open, bar.close) <= bar.high && bar.low <= bar.high)) {
        errors.push(`bars[${index}] OHLC is inconsistent`);
      }
    }
    sessions.push(bar.session);
  }
  const unique = new Set(sessions);
  if (unique.size !== sessions.length) errors.push("bar sessions must be unique");
  const ordered = [...sessions];
  if (ordered.some((session, index) => index > 0 && session < ordered[index - 1])) {
    errors.push("bar sessions must be sorted ascending");
  }

  for (const [index, signal] of (input.signals || []).entries()) {
    if (!signal || typeof signal !== "object") {
      errors.push(`signals[${index}] must be an object`);
      continue;
    }
    for (const key of ["signal_id", "symbol", "model_version"]) {
      if (typeof signal[key] !== "string" || !signal[key]) errors.push(`signals[${index}].${key} is required`);
    }
    if (!CHANNELS.has(signal.channel)) errors.push(`signals[${index}].channel is invalid`);
    if (!KINDS.has(signal.kind)) errors.push(`signals[${index}].kind is invalid`);
    const eventMs = parseTime(signal.event_time);
    const knownMs = parseTime(signal.known_time);
    const cutoffMs = parseTime(signal.data_cutoff);
    if (eventMs == null || knownMs == null || cutoffMs == null) errors.push(`signals[${index}] times must include a timezone`);
    if (eventMs != null && knownMs != null && eventMs > knownMs) errors.push(`signals[${index}] event_time is after known_time`);
    if (knownMs != null && asOf != null && knownMs > asOf) errors.push(`signals[${index}] known_time is after as_of`);
    if (cutoffMs != null && knownMs != null && cutoffMs > knownMs) errors.push(`signals[${index}] data_cutoff is after known_time`);
    if (!(signal.score === null || (typeof signal.score === "number" && Number.isFinite(signal.score)))) {
      errors.push(`signals[${index}].score must be a number or null`);
    }
    if (!(signal.zone_id === null || typeof signal.zone_id === "string")) errors.push(`signals[${index}].zone_id must be a string or null`);
    if (input.symbol && signal.symbol && signal.symbol !== input.symbol) errors.push(`signals[${index}].symbol does not match envelope`);
  }

  for (const [index, zone] of (input.zones || []).entries()) {
    if (!zone || typeof zone !== "object") {
      errors.push(`zones[${index}] must be an object`);
      continue;
    }
    if (typeof zone.zone_id !== "string" || !zone.zone_id) errors.push(`zones[${index}].zone_id is required`);
    if (!isFinitePositive(zone.lower) || !isFinitePositive(zone.upper) || !(zone.lower < zone.upper)) {
      errors.push(`zones[${index}] bounds must satisfy 0 < lower < upper`);
    }
    if (parseTime(zone.known_time) == null) errors.push(`zones[${index}].known_time must include a timezone`);
    if (!(zone.invalidated_at === null || parseTime(zone.invalidated_at) != null)) {
      errors.push(`zones[${index}].invalidated_at must be null or a timezone-qualified datetime`);
    }
  }

  const capture = inferCapture(input);
  const evidence = input.provenance && input.provenance.known_time_evidence === true;
  const tradable = capture !== "retrospective" && evidence === true;
  return { ok: errors.length === 0, errors, capture, tradable };
}

function sliceAsOf(input, asOf) {
  const asOfMs = parseTime(asOf);
  if (asOfMs == null) return { ok: false, errors: ["as_of must be a timezone-qualified datetime"] };
  const bars = (input.bars || []).filter((bar) => {
    const closeMs = parseTime(bar.close_time);
    return closeMs != null && closeMs <= asOfMs;
  });
  const signals = (input.signals || []).filter((signal) => {
    const knownMs = parseTime(signal.known_time);
    const eventMs = parseTime(signal.event_time);
    return knownMs != null && eventMs != null && knownMs <= asOfMs && eventMs <= asOfMs;
  });
  const zones = (input.zones || []).filter((zone) => {
    const knownMs = parseTime(zone.known_time);
    return knownMs != null && knownMs <= asOfMs;
  }).map((zone) => {
    if (zone.invalidated_at && parseTime(zone.invalidated_at) > asOfMs) {
      return { ...zone, invalidated_at: null };
    }
    return { ...zone };
  });
  const zoneEvents = (input.zone_events || []).filter((event) => {
    const knownMs = parseTime(event.known_time);
    return knownMs != null && knownMs <= asOfMs;
  });
  return {
    ok: true,
    input: {
      ...input,
      as_of: asOf,
      bars,
      signals,
      zones,
      zone_events: zoneEvents
    }
  };
}

function fromScannerFull(scan) {
  if (!scan || typeof scan !== "object") return { ok: false, errors: ["scanner payload is missing"] };
  if (scan.compact === true || scan.output_mode === "compact" || scan.output_mode === "summary") {
    return { ok: false, errors: ["compact scanner output cannot rebuild a signal journal"] };
  }
  const evaluated = scan.evaluated || scan.all_candidates || scan.candidates_full;
  if (!Array.isArray(evaluated)) {
    return { ok: false, errors: ["full scanner output needs evaluated or all_candidates recorded before top-N truncation"] };
  }
  const signals = [];
  const skipped = [];
  for (const row of evaluated) {
    const symbol = row.symbol || row.ts_code;
    if (!symbol) continue;
    if (!row.known_time || !row.event_time) {
      skipped.push({ symbol, reason: "missing_dual_time", retrospective_only: true });
      continue;
    }
    signals.push({
      signal_id: row.signal_id || `${symbol}:${row.event_time}:${row.known_time}:${row.kind || "candidate"}`,
      symbol,
      channel: row.channel === "shadow" ? "shadow" : "production",
      kind: KINDS.has(row.kind) ? row.kind : "candidate",
      event_time: row.event_time,
      known_time: row.known_time,
      data_cutoff: row.data_cutoff || row.known_time,
      model_version: row.model_version || scan.model_version || "scanner",
      score: row.score == null ? null : row.score,
      zone_id: row.zone_id || null
    });
  }
  return {
    ok: true,
    signals,
    coverage: {
      evaluated_count: evaluated.length,
      recorded_count: signals.length,
      skipped_count: skipped.length,
      display_limit: scan.limit == null ? null : scan.limit
    },
    skipped
  };
}

module.exports = {
  ISO_TIME,
  CAPTURES,
  validateInput,
  sliceAsOf,
  inferCapture,
  fromScannerFull,
  parseTime,
  sessionOf
};
