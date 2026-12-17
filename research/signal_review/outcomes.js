"use strict";

const { parseTime, sessionOf, sliceAsOf, validateInput } = require("./normalize");
const { buildManifest } = require("./manifest");
const { labelReview } = require("./case_labels");

function calendarOf(input) {
  if (Array.isArray(input.calendar) && input.calendar.length) return [...input.calendar].sort();
  return [...new Set((input.bars || []).map((bar) => bar.session))].sort();
}

function barMap(bars) {
  const map = new Map();
  for (const bar of bars || []) map.set(bar.session, bar);
  return map;
}

function emptyMetric(status, reason) {
  return { value: null, status, reason, session: null };
}

function horizonMetric(input, anchorSession, knownMs, asOfMs, h, p0) {
  const calendar = calendarOf(input).filter((session) => session > anchorSession);
  if (calendar.length < h) return emptyMetric("pending", "calendar_incomplete");
  const session = calendar[h - 1];
  const asOfSession = sessionOf(new Date(asOfMs).toISOString()) && input.as_of ? sessionOf(input.as_of) : session;
  const cutoffSession = sessionOf(input.as_of);
  if (cutoffSession && session > cutoffSession) return { ...emptyMetric("pending", "session_not_finished"), session };
  const bar = barMap(input.bars).get(session);
  if (!bar) return { ...emptyMetric("missing", "missing_bar"), session };
  const closeMs = parseTime(bar.close_time);
  if (closeMs == null || closeMs > asOfMs) return { ...emptyMetric("pending", "session_not_finished"), session };
  if (bar.suspended === true) return { ...emptyMetric("suspended", "suspended"), session };
  return { value: bar.close / p0 - 1, status: "ok", reason: null, session, close: bar.close };
}

function observedExcursion(bars, p0) {
  if (!bars.length || !(p0 > 0)) {
    return { mfe_observed: null, mae_observed: null, observed_sessions: 0 };
  }
  const highs = bars.map((bar) => bar.high);
  const lows = bars.map((bar) => bar.low);
  return {
    mfe_observed: Math.max(0, Math.max(...highs) / p0 - 1),
    mae_observed: Math.min(0, Math.min(...lows) / p0 - 1),
    observed_sessions: bars.length
  };
}

function touchStatus(signal, forwardBars, complete) {
  const stop = signal.stop_price == null ? null : signal.stop_price;
  const target = signal.target_price == null ? null : signal.target_price;
  if (stop == null && target == null) return { status: "not_configured", session: null };
  for (const bar of forwardBars) {
    const hitStop = stop != null && bar.low <= stop;
    const hitTarget = target != null && bar.high >= target;
    if (hitStop && hitTarget) return { status: "ambiguous", session: bar.session };
    if (hitStop) return { status: "stop_touched", session: bar.session };
    if (hitTarget) return { status: "target_touched", session: bar.session };
  }
  if (!complete) return { status: "pending", session: null };
  return { status: "not_touched", session: null };
}

function benchmarkExcess(input, anchorSession, knownMs, asOfMs, h, stockMetric) {
  const bench = input.benchmark_bars;
  if (!Array.isArray(bench) || bench.length === 0) {
    return { value: null, status: "missing", reason: "benchmark_missing" };
  }
  const metric = horizonMetric({ ...input, bars: bench }, anchorSession, knownMs, asOfMs, h, benchAnchor(bench, anchorSession));
  if (stockMetric.status !== "ok" || metric.status !== "ok" || metric.value == null || stockMetric.value == null) {
    return { value: null, status: "missing", reason: stockMetric.reason || metric.reason || "benchmark_or_stock_missing" };
  }
  return { value: stockMetric.value - metric.value, status: "ok", reason: null };
}

function benchAnchor(bars, anchorSession) {
  const bar = barMap(bars).get(anchorSession);
  return bar ? bar.close : null;
}

function evaluateSignal(input, signal) {
  const asOfMs = parseTime(input.as_of);
  const knownMs = parseTime(signal.known_time);
  const completed = (input.bars || []).filter((bar) => {
    const closeMs = parseTime(bar.close_time);
    return closeMs != null && closeMs <= knownMs && closeMs <= asOfMs;
  });
  if (!completed.length) {
    return {
      signal_id: signal.signal_id,
      p0: null,
      p0_session: null,
      p0_label: "参考收盘，非成交价",
      reason: "no_completed_bar_at_known_time",
      r1: emptyMetric("missing", "no_completed_bar_at_known_time"),
      r3: emptyMetric("missing", "no_completed_bar_at_known_time"),
      r5: emptyMetric("missing", "no_completed_bar_at_known_time"),
      mfe_5: null,
      mae_5: null,
      mfe_5_reason: "no_completed_bar_at_known_time",
      mae_5_reason: "no_completed_bar_at_known_time",
      mfe_observed: null,
      mae_observed: null,
      observed_sessions: 0,
      touch: { status: "not_configured", session: null }
    };
  }
  const anchor = completed[completed.length - 1];
  const p0 = anchor.close;
  const r1 = horizonMetric(input, anchor.session, knownMs, asOfMs, 1, p0);
  const r3 = horizonMetric(input, anchor.session, knownMs, asOfMs, 3, p0);
  const r5 = horizonMetric(input, anchor.session, knownMs, asOfMs, 5, p0);
  const calendar = calendarOf(input).filter((session) => session > anchor.session).slice(0, 5);
  const present = calendar.map((session) => barMap(input.bars).get(session)).filter(Boolean);
  const complete = calendar.length === 5 && present.length === 5 && r1.status === "ok" && r3.status === "ok" && r5.status === "ok";
  const observed = observedExcursion(present, p0);
  let mfe5 = null;
  let mae5 = null;
  let mfeReason = null;
  let maeReason = null;
  if (complete) {
    mfe5 = Math.max(0, Math.max(...present.map((bar) => bar.high)) / p0 - 1);
    mae5 = Math.min(0, Math.min(...present.map((bar) => bar.low)) / p0 - 1);
  } else if (r5.status === "pending" || r1.status === "pending" || r3.status === "pending") {
    mfeReason = "pending";
    maeReason = "pending";
  } else {
    mfeReason = "window_incomplete";
    maeReason = "window_incomplete";
  }
  const benchP0 = Array.isArray(input.benchmark_bars) ? benchAnchor(input.benchmark_bars, anchor.session) : null;
  const excess = {};
  if (benchP0 == null) {
    excess.excess_1 = { value: null, status: "missing", reason: "benchmark_missing" };
    excess.excess_3 = { value: null, status: "missing", reason: "benchmark_missing" };
    excess.excess_5 = { value: null, status: "missing", reason: "benchmark_missing" };
  } else {
    excess.excess_1 = benchmarkExcess(input, anchor.session, knownMs, asOfMs, 1, r1);
    excess.excess_3 = benchmarkExcess(input, anchor.session, knownMs, asOfMs, 3, r3);
    excess.excess_5 = benchmarkExcess(input, anchor.session, knownMs, asOfMs, 5, r5);
  }
  return {
    signal_id: signal.signal_id,
    channel: signal.channel,
    kind: signal.kind,
    symbol: signal.symbol,
    event_time: signal.event_time,
    known_time: signal.known_time,
    score: signal.score,
    zone_id: signal.zone_id,
    p0,
    p0_session: anchor.session,
    p0_label: "参考收盘，非成交价",
    r1,
    r3,
    r5,
    mfe_5: mfe5,
    mae_5: mae5,
    mfe_5_reason: mfeReason,
    mae_5_reason: maeReason,
    ...observed,
    ...excess,
    touch: touchStatus(signal, present, complete)
  };
}

function buildReview(rawInput, options = {}) {
  const mode = options.mode === "as-known" ? "as-known" : "review";
  const asOf = options.asOf || rawInput.as_of;
  const sliced = sliceAsOf(rawInput, asOf);
  if (!sliced.ok) return { ok: false, exitCode: 2, errors: sliced.errors };
  const validation = validateInput(sliced.input);
  if (!validation.ok) return { ok: false, exitCode: 2, errors: validation.errors };
  if (!sliced.input.bars.length) return { ok: false, exitCode: 3, errors: ["no completed bars at as_of"] };
  const focus = options.signalId
    ? sliced.input.signals.find((signal) => signal.signal_id === options.signalId) || null
    : sliced.input.signals[0] || null;
  if (options.signalId && !focus) return { ok: false, exitCode: 3, errors: ["selected signal is not visible at as_of"] };
  const outcomes = mode === "review" ? sliced.input.signals.map((signal) => evaluateSignal(sliced.input, signal)) : [];
  const labels = mode === "review" ? labelReview(sliced.input, outcomes) : { recall: "unavailable", buckets: { support_success: [], support_failed: [], miss: [], noise: [] }, rows: [] };
  const manifest = buildManifest(sliced.input, {
    capture: validation.capture,
    tradable: validation.tradable,
    mode,
    as_of: asOf,
    run_id: options.runId || null
  });
  return {
    ok: true,
    exitCode: 0,
    review: {
      schema_version: "signal_review.review.v1",
      mode,
      post_hoc: mode === "review",
      post_hoc_label: mode === "review" ? "事后观察" : null,
      symbol: sliced.input.symbol,
      as_of: asOf,
      focus_signal_id: focus ? focus.signal_id : null,
      input: sliced.input,
      outcomes,
      labels,
      manifest,
      quality: {
        degraded: outcomes.some((row) => ["excess_1", "excess_3", "excess_5"].some((key) => row[key] && row[key].status !== "ok")),
        tradable_sample: validation.tradable,
        capture: validation.capture,
        warnings: validation.tradable ? [] : ["known_time is not evidenced; retrospective chart is not a tradable sample"]
      }
    }
  };
}

module.exports = { evaluateSignal, buildReview, calendarOf };
