/**
 * decision_trace.v1 / signal_funnel.v1 — per-day backtest decision observability.
 *
 * This module is observability only. It must never change trade behavior:
 * the recorder consumes structured decisions produced by the simulation loop
 * and aggregates them; it takes no part in gating or execution.
 */
const DECISION_TRACE_SCHEMA = "decision_trace.v2";
const SIGNAL_FUNNEL_SCHEMA = "signal_funnel.v1";

const round4 = (v) => (Number.isFinite(v) ? Number(v.toFixed(4)) : null);

function isInsufficientDataReason(reason) {
  const r = String(reason || "").toLowerCase();
  return r.includes("insufficient data") || r.includes("warmup");
}

/**
 * Normalize one strategy signal into the trace's signal-evaluation block.
 * Component scores/thresholds are only available for score-based strategies
 * (multi_factor); other strategies report them explicitly as null, never 0.
 */
function extractSignalEvaluation(signal, strategyName) {
  const details = signal?.details || {};
  const reason = signal?.reason || null;
  const featureReady = !isInsufficientDataReason(reason);
  const composite = Number.isFinite(details.composite_score) ? details.composite_score : null;
  const effectiveParams = details.effective_parameters || {};
  const buyT = Number.isFinite(effectiveParams.buy_threshold) ? effectiveParams.buy_threshold : null;
  const sellT = Number.isFinite(effectiveParams.sell_threshold) ? effectiveParams.sell_threshold : null;
  const componentScores =
    Number.isFinite(details.trend_score) ||
    Number.isFinite(details.momentum_score) ||
    Number.isFinite(details.volatility_score) ||
    Number.isFinite(details.volume_score)
      ? {
          trend: round4(details.trend_score),
          momentum: round4(details.momentum_score),
          volatility: round4(details.volatility_score),
          volume: round4(details.volume_score)
        }
      : null;
  return {
    strategy: strategyName,
    feature_ready: featureReady,
    insufficient_data_reason: featureReady ? null : reason,
    component_scores: componentScores,
    composite_score: composite,
    effective_buy_threshold: buyT,
    effective_sell_threshold: sellT,
    distance_to_buy_threshold: composite != null && buyT != null ? round4(buyT - composite) : null,
    distance_to_sell_threshold: composite != null && sellT != null ? round4(composite - sellT) : null,
    raw_strategy_action: signal?.action || "HOLD",
    raw_strategy_reason: reason
  };
}

function emptyGateBlock() {
  return {
    regime: { label: null, as_of: null, style_match: null, buy_frequency_multiplier: null, allowed: null, blocked_reason: null, checked: false },
    liquidity: { checked: false, allowed: null, reason: null },
    risk: { checked: false, allowed: null, reasons: [] }
  };
}

function createDecisionTraceRecorder(options = {}) {
  const enabled = options.enabled !== false;
  const days = [];
  let current = null;

  return {
    enabled,
    days,
    beginDay(date, strategyName) {
      if (!enabled) return null;
      current = {
        schema_version: DECISION_TRACE_SCHEMA,
        date,
        strategy: strategyName,
        ecology_snapshot_id: options.routeDecision?.ecology_snapshot_id || null,
        ecology_snapshot_hash: options.routeDecision?.ecology_snapshot_hash || null,
        strategy_route_decision_id: options.routeDecision?.decision_id || null,
        selected_strategy_id: options.routeDecision?.selected_strategy_id || strategyName,
        excluded_strategies: options.routeDecision?.excluded_strategies || [],
        parameter_set: options.routeDecision?.parameter_set || null,
        risk_override: options.routeDecision?.risk_override || null,
        shadow_route_only: options.routeDecision ? true : null,
        feature_ready: null,
        insufficient_data_reason: null,
        component_scores: null,
        composite_score: null,
        effective_buy_threshold: null,
        effective_sell_threshold: null,
        distance_to_buy_threshold: null,
        distance_to_sell_threshold: null,
        raw_strategy_action: null,
        raw_strategy_reason: null,
        ...emptyGateBlock(),
        pending_signal: null,
        execution: { attempted: false, side: null, reference_price: null, fill_rule: null, filled: false, blocked_reason: null },
        simulated_outcome: null,
        final_state: "no_signal"
      };
      days.push(current);
      return current;
    },
    recordSignal(signal, strategyName) {
      if (!enabled || !current) return;
      Object.assign(current, extractSignalEvaluation(signal, strategyName));
      if (!current.feature_ready) {
        current.final_state = "insufficient_data";
      } else if (current.raw_strategy_action === "BUY" || current.raw_strategy_action === "SELL") {
        current.final_state = "signal_pending_execution";
      }
    },
    recordSignalSkipped(reason) {
      if (!enabled || !current) return;
      current.feature_ready = false;
      current.insufficient_data_reason = reason;
      current.raw_strategy_action = "HOLD";
      current.raw_strategy_reason = reason;
      current.final_state = "insufficient_data";
    },
    recordPendingSignalCreated(pendingSignal) {
      if (!enabled || !current) return;
      current.pending_signal = {
        action: pendingSignal.action,
        signal_date: pendingSignal.signalDate,
        regime_label: pendingSignal.regimeContext?.compositeRegime || null,
        regime_as_of: pendingSignal.regimeContext?.asOfDate || null
      };
    },
    recordExecution(decision, pendingSignal) {
      if (!enabled || !current) return;
      const regimeContext = pendingSignal?.regimeContext || {};
      current.execution = {
        attempted: true,
        side: decision.side,
        signal_date: pendingSignal?.signalDate || null,
        reference_price: decision.reference_price ?? null,
        fill_rule: decision.fill_rule || "next_bar_open",
        filled: decision.filled === true,
        price: decision.filled ? decision.price : null,
        shares: decision.filled ? decision.shares : null,
        blocked_stage: decision.blocked_stage || null,
        blocked_reason: decision.blocked_reason || null
      };
      current.regime = {
        label: regimeContext.compositeRegime || null,
        as_of: regimeContext.asOfDate || null,
        style_match: null,
        buy_frequency_multiplier: regimeContext.buySizeMultiplier ?? null,
        allowed: decision.regime ? decision.regime.allowed : null,
        blocked_reason: decision.regime && !decision.regime.allowed ? decision.regime.reason : null,
        checked: !!decision.regime
      };
      current.liquidity = decision.liquidity
        ? { checked: true, allowed: decision.liquidity.allowed === true, reason: decision.liquidity.reason || null }
        : { checked: false, allowed: null, reason: null };
      current.risk = decision.risk
        ? { checked: true, allowed: decision.risk.pass === true, reasons: decision.risk.reasons || [] }
        : { checked: false, allowed: null, reasons: [] };

      if (decision.filled) {
        current.final_state = decision.side === "BUY" ? "filled_buy" : "filled_sell";
      } else {
        const stageToState = {
          regime: "blocked_regime",
          liquidity: "blocked_liquidity",
          risk: "blocked_risk",
          t1_lock: "blocked_t1",
          cash: "blocked_cash",
          position: "blocked_position",
          reference_price: "blocked_reference_price"
        };
        current.final_state = stageToState[decision.blocked_stage] || "blocked_unknown";
      }
    },
    finishDay() {
      current = null;
    },
    recordSimulatedOutcome(outcome) {
      if (!enabled || !current) return;
      current.simulated_outcome = outcome || null;
    }
  };
}

function buildSignalFunnel(days, extras = {}) {
  const rows = days || [];
  const funnel = {
    schema_version: SIGNAL_FUNNEL_SCHEMA,
    total_trading_days: rows.length,
    feature_ready_days: 0,
    insufficient_feature_days: 0,
    buy_threshold_crosses: 0,
    sell_threshold_crosses: 0,
    neutral_score_days: 0,
    regime_blocked_buys: 0,
    liquidity_blocked_orders: 0,
    risk_blocked_orders: 0,
    t1_blocked_sells: 0,
    cash_blocked_orders: 0,
    reference_price_blocked_orders: 0,
    position_blocked_orders: 0,
    pending_signals_created: 0,
    execution_attempts: 0,
    filled_buys: 0,
    filled_sells: 0,
    completed_round_trips: Number(extras.completed_round_trips ?? 0),
    pending_signal_at_end: extras.pending_signal_at_end || null,
    no_trade_reasons: {},
    signal_density: null,
    active_day_ratio: null
  };
  const addReason = (reason) => {
    if (!reason) return;
    funnel.no_trade_reasons[reason] = (funnel.no_trade_reasons[reason] || 0) + 1;
  };
  let filledDays = 0;
  for (const day of rows) {
    if (day.feature_ready === true) funnel.feature_ready_days += 1;
    else if (day.feature_ready === false) {
      funnel.insufficient_feature_days += 1;
      addReason(day.insufficient_data_reason || "insufficient_data");
    }
    if (day.feature_ready === true) {
      if (day.raw_strategy_action === "BUY") funnel.buy_threshold_crosses += 1;
      else if (day.raw_strategy_action === "SELL") funnel.sell_threshold_crosses += 1;
      else funnel.neutral_score_days += 1;
    }
    if (day.pending_signal) funnel.pending_signals_created += 1;
    const exec = day.execution || {};
    if (exec.attempted) {
      funnel.execution_attempts += 1;
      if (exec.filled) {
        if (exec.side === "BUY") funnel.filled_buys += 1;
        else if (exec.side === "SELL") funnel.filled_sells += 1;
        filledDays += 1;
      } else {
        addReason(exec.blocked_reason || exec.blocked_stage || "blocked_unknown");
        switch (exec.blocked_stage) {
          case "regime":
            if (exec.side === "BUY") funnel.regime_blocked_buys += 1;
            break;
          case "liquidity":
            funnel.liquidity_blocked_orders += 1;
            break;
          case "risk":
            funnel.risk_blocked_orders += 1;
            break;
          case "t1_lock":
            funnel.t1_blocked_sells += 1;
            break;
          case "cash":
            funnel.cash_blocked_orders += 1;
            break;
          case "reference_price":
            funnel.reference_price_blocked_orders += 1;
            break;
          case "position":
            funnel.position_blocked_orders += 1;
            break;
          default:
            break;
        }
      }
    }
  }
  funnel.signal_density = funnel.feature_ready_days
    ? Number(((funnel.buy_threshold_crosses + funnel.sell_threshold_crosses) / funnel.feature_ready_days).toFixed(6))
    : null;
  funnel.active_day_ratio = funnel.total_trading_days
    ? Number((filledDays / funnel.total_trading_days).toFixed(6))
    : null;
  return funnel;
}

/**
 * Compact preview: keep every day where something interesting happened
 * (signal, execution attempt, block), most recent first, capped.
 */
function buildDecisionTracePreview(days, limit = 10) {
  const interesting = (days || []).filter(
    (d) => d.pending_signal || d.execution?.attempted || (d.final_state && d.final_state !== "no_signal" && d.final_state !== "insufficient_data")
  );
  const source = interesting.length ? interesting : (days || []).slice(-5);
  return source.slice(-limit).map((d) => ({
    date: d.date,
    final_state: d.final_state,
    raw_strategy_action: d.raw_strategy_action,
    composite_score: d.composite_score,
    distance_to_buy_threshold: d.distance_to_buy_threshold,
    execution: d.execution?.attempted
      ? {
          side: d.execution.side,
          filled: d.execution.filled,
          blocked_stage: d.execution.blocked_stage || null,
          blocked_reason: d.execution.blocked_reason || null
        }
      : null
  }));
}

module.exports = {
  DECISION_TRACE_SCHEMA,
  SIGNAL_FUNNEL_SCHEMA,
  extractSignalEvaluation,
  createDecisionTraceRecorder,
  buildSignalFunnel,
  buildDecisionTracePreview
};
