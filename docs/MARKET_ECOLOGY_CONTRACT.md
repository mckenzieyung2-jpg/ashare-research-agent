# Market Ecology and Behavioural Strategy Router

Status: `shadow_observability`
Schemas: `market_ecology.v2`, `strategy_router.v2`, `strategy_route_decision.v1`

## Purpose

Gabriella previously exposed individual-stock news sentiment and tape heat, but
did not provide a market-level description of retail feedback, speculative
capital relay, theme concentration, or distribution pressure. This contract
adds that missing orchestration layer without changing scanner scores,
backtests, parameter promotion, or execution.

The model is deterministic. No LLM participates in the calculation.

## Scan response fields

`scan_top` and `best_candidates` now expose:

```json
{
  "market_ecology": {
    "schema": "market_ecology.v2",
    "mode": "shadow_observability",
    "state": "hot_money_expansion",
    "confidence": 82,
    "retail_sentiment": {},
    "speculative_capital": {},
    "coverage": {},
    "drivers": [],
    "guard": {
      "changes_scanner_score": false,
      "included_in_alpha_or_backtest": false,
      "autonomous_trading_allowed": false
    }
  },
  "strategy_router": {
    "schema": "strategy_router.v1",
    "mode": "shadow_research_router",
    "ecology_state": "hot_money_expansion",
    "primary_style": "event_momentum_with_confirmation",
    "research_priority": [],
    "suppressed_styles": [],
    "admission_regime_selection": {
      "schema": "strategy_admission_router.v1",
      "preferred_strategy_ids": [],
      "eligible_strategy_ids": [],
      "suppressed_strategy_ids": [],
      "blocked_strategy_ids": [],
      "unavailable_strategy_ids": []
    },
    "retained_legacy_strategies": [
      "trend_following",
      "multi_factor",
      "mean_reversion"
    ]
  }
}
```

## Ecology states

- `institutional_trend`
- `hot_money_expansion`
- `retail_euphoria`
- `crowded_distribution`
- `panic_release`
- `oversold_repair`
- `fast_theme_rotation`
- `mixed_noise`
- `unknown`

These are research hypotheses, not market facts or trade instructions.

## Evidence boundaries

The first version consumes the current scanner cross-section and realtime quote
overlay. It does not have complete order-book, tick, board-event, or multi-day
theme-transition history. Therefore:

- `rotation_speed.available=false` until prior scan snapshots are supplied;
- `failed_breakout_rate.available=false` until board-event history is supplied;
- insufficient row coverage produces `state=unknown` rather than an invented
  ecology classification;
- upper-shadow and extended-stage evidence is labelled distribution pressure,
  not a true failed-board statistic.

## Ciceye UI guidance

The UI should display the object as a market context panel, separate from the
candidate score and research-confidence panels.

Recommended hierarchy:

1. ecology state and confidence;
2. retail temperature / chasing / panic / exhaustion;
3. leader strength / relay willingness / theme concentration;
4. strategy-router research priority and suppressed styles;
5. coverage and unavailable evidence.

Do not render the primary style as a BUY recommendation. Preserve null and
unavailable fields as “无证据/待积累”, never as zero.

`admission_regime_selection` is a separate, deterministic admission gate based
on the causal market-regime evidence. Unknown or probabilistically ambiguous
regimes return `UNAVAILABLE`; the UI must not silently fall back to a strategy.
It selects research candidates only. Fixed-vs-router OOS comparison is required
before it can influence backtest selection, parameters, scanner scores, or any
execution layer.

## Next evidence upgrade

Persist immutable daily ecology snapshots and board-event facts. Only after a
replayable history exists should rotation speed, failed-board rate, lifecycle
transition probabilities, or scanner-score effects be validated out of sample.
